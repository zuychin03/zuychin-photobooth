import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { CaptureRunner, type CaptureProgress } from "../lib/rtc/capture-v2";
import { RoomEngineV2, type RoomV2Status } from "../lib/rtc/engine-v2";
import { encodeChunk, encodeEnvelope, type ControlPayloads, type ControlType, type Envelope, type TransferManifest } from "../lib/rtc/protocol";
import { RoomApiError, type RoomApi } from "../lib/rtc/signaling-v2";
import { transferHash } from "../lib/rtc/transfer-store";
import { createRoomStore } from "../lib/server/room-store";
import type { RoomCapture, RoomSignal, RoomSignalInput, RoomState } from "../lib/server/room-contract";
import { EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, captureFixture, memoryJournal } from "./helpers/room-fixture";

// The live server is about 245 ms from its database, so one room request takes 500 to 800 ms.
class Channel { label = "photobooth-v2"; ordered = true; readyState = "open"; bufferedAmount = 0; onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null; close() {} send() {} addEventListener() {} removeEventListener() {} }
class Peer {
  channel = new Channel(); localDescription: { type: string; sdp: string } | null = null; remoteDescription: unknown = null;
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null; ondatachannel: ((event: { channel: unknown }) => void) | null = null;
  constructor(private readonly early: string[]) {}
  createDataChannel() { return this.channel; }
  async createOffer() { return { type: "offer", sdp: "offer" }; }
  async createAnswer() { return { type: "answer", sdp: "answer" }; }
  async setLocalDescription(value: { type: string; sdp: string }) { this.localDescription = { ...value }; setImmediate(() => { for (const type of this.early) this.find(type); }); }
  async setRemoteDescription(value: unknown) { this.remoteDescription = value; }
  find(type: string) {
    if (type === "end") { this.onicecandidate?.({ candidate: null }); return; }
    const candidate = `candidate:1 1 udp 1 192.0.2.1 5000 typ ${type}`; this.localDescription!.sdp += `\n${candidate}`;
    this.onicecandidate?.({ candidate: { candidate, toJSON: () => ({ candidate }) } });
  }
  connectionState = "new"; onconnectionstatechange: (() => void) | null = null;
  become(state: string) { this.connectionState = state; this.onconnectionstatechange?.(); }
  fail() { this.become("failed"); }
  close() {}
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10));
// By the clock: a 5 ms wait takes about 15 ms on Windows, so counting waits gave up three times sooner on Linux.
async function until(ready: () => boolean) { for (const end = performance.now() + 10000; !ready() && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 5)); assert(ready()); }

async function room(t: { after(fn: () => void): void }, { guest = false, roundTrip = 0, slowBy = 0, early = ["host", "host", "srflx", "relay"], refuseAddresses = false, cancelDuringAck = false, lostChecks = 0, loseFirst = false, fullFor = 0, holdFirst = false, third = false } = {}) {
  // Each state request moves the clock on, so a slow link costs the test no real time.
  const clock = Date.now; let skew = 0, ahead = slowBy; Date.now = () => clock() + skew; t.after(() => { Date.now = clock; });
  const state: RoomState = { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: guest ? MEMBER_B : MEMBER_A, selfRole: guest ? "B" : "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + slowBy + 7200000, serverNow: Date.now() + slowBy, capture: null,
    members: [{ id: MEMBER_A, role: "A", displayName: "Host", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "Guest", status: "admitted", connectionEpoch: EPOCH }, ...(third ? [{ id: SESSION_ID, role: "C" as const, displayName: "Third", status: "admitted" as const, connectionEpoch: EPOCH }] : [])] };
  const sent: RoomSignalInput[] = [], errors: string[] = [], statuses: RoomV2Status[] = [], shots: { states: number; captures: number; at: number }[] = [], inbox: RoomSignal[] = [];
  const calls = { state: 0, renewed: 0, capture: 0, ack: 0 }, unused = async (): Promise<never> => { throw new Error("unused"); };
  let answer: (() => Promise<never>) | null = null;
  const api: RoomApi = {
    state: async renew => { calls.state++; if (renew) calls.renewed++; if (loseFirst && calls.state === 1) throw new RoomApiError("room_unreachable", 0); if (holdFirst && calls.state === 1) await new Promise(resolve => setTimeout(resolve, 60)); if (answer) return answer(); skew += roundTrip; return { ...state, serverNow: Math.floor(Date.now() + ahead - roundTrip / 2) }; },
    signal: async value => { if (refuseAddresses && value.kind === "ice") throw new RoomApiError("room_full", 409); if (value.kind === "sdp" && fullFor-- > 0) throw new RoomApiError("room_full", 409); sent.push(value); return { cursor: 0 }; },
    poll: async cursor => ({ signals: inbox.filter(item => item.id > cursor), cursor: inbox.length, serverNow: Date.now(), resetRequired: false }),
    capture: async () => { calls.capture++; if (calls.capture <= lostChecks) throw new RoomApiError("room_unreachable", 0); return state.capture!; }, ack: async capture => { calls.ack++; if (cancelDuringAck) { state.capture = { ...capture, state: "aborted" }; throw new RoomApiError("state_conflict", 409); } return capture; },
    prepare: unused, commit: unused, abort: unused, control: unused,
  };
  if (guest) inbox.push({ id: 1, messageId: crypto.randomUUID(), fromMemberId: MEMBER_A, toMemberId: MEMBER_B, connectionEpoch: EPOCH, kind: "sdp", createdAt: Date.now(), payload: JSON.stringify({ type: "offer", sdp: "offer", rosterRevision: 1, toConnectionEpoch: EPOCH }) });
  const peer = new Peer(early), peers: Peer[] = [], made = memoryJournal(); let journalNow = (): number => NaN, journalOpened = NaN;
  const engine = new RoomEngineV2({ initial: state, scope: { kind: "device" }, iceServers: [], api, openJournal: async now => { journalNow = now; journalOpened = now() - Date.now(); return made.journal; }, createPeer: () => { peers.push(peers.length ? new Peer(early) : peer); return peers.at(-1) as unknown as RTCPeerConnection; },
    readiness: async () => true, captureShot: async () => { shots.push({ states: calls.state, captures: calls.capture, at: Date.now() }); throw new Error("stop_here"); }, saveShot: async () => {}, commitRemoteFrame: async () => {},
    onState() {}, onStatus: value => statuses.push(value), onRemoteStream() {}, onError: error => errors.push(error) });
  t.after(() => engine.close());
  const started = engine.start({ getVideoTracks: () => [] } as unknown as MediaStream); if (holdFirst) { await tick(); await engine.reconnect(); } await started;
  if (guest) peer.ondatachannel?.({ channel: peer.channel });
  let seq = 1; const other = guest ? MEMBER_A : MEMBER_B, wire: Envelope[] = [], binary: unknown[] = [], journal = made.journal;
  peer.channel.send = (data?: unknown) => { if (typeof data === "string") wire.push(JSON.parse(data) as Envelope); else binary.push(data); };
  const receive = <T extends ControlType>(type: T, payload: ControlPayloads[T]) => peer.channel.onmessage?.({ data: encodeEnvelope({ roomId: ROOM_ID, sessionId: SESSION_ID, memberId: other, connectionEpoch: EPOCH, rosterRevision: 1, seq: ++seq }, type, payload) });
  const hello = () => peer.channel.onmessage?.({ data: encodeEnvelope({ roomId: ROOM_ID, sessionId: SESSION_ID, memberId: guest ? MEMBER_A : MEMBER_B, connectionEpoch: EPOCH, rosterRevision: 1, seq: 1 }, "hello", { peerEpoch: EPOCH }) });
  // Somebody whose connection was made again. epoch: this device's own, if that's new too.
  const back = (epoch: string = EPOCH) => peers.at(-1)!.channel.onmessage?.({ data: encodeEnvelope({ roomId: ROOM_ID, sessionId: SESSION_ID, memberId: other, connectionEpoch: EPOCH, rosterRevision: 1, seq: 1 }, "hello", { peerEpoch: epoch }) });
  return { engine, api, peer, peers, back, state, sent, errors, statuses, shots, calls, wire, binary, journal, receive, journalNow: () => journalNow(), get journalOpened() { return journalOpened; }, answer(value: (() => Promise<never>) | null) { answer = value; }, skip(ms: number) { skew += ms; }, correctClock(ms: number) { skew += ms; ahead -= ms; }, hello, async connect() { hello(); await until(() => engine.peerReadiness.every(item => item.connected)); } };
}
async function started(f: Awaited<ReturnType<typeof room>>, capture: RoomCapture) { f.state.capture = { ...capture, state: "prepared", acks: [] }; await f.engine.refresh(); f.state.capture = capture; await f.engine.refresh(); }
const refused = (statuses: RoomV2Status[]) => statuses.some(status => status.kind === "recovery-required" && status.reason === "clock_sync_unreliable");

test("a slow access check still takes every shot on time", async () => {
  const capture = { ...captureFixture(), fireAt: 30000, intervalMs: 2500 }, shots: number[] = [], events: CaptureProgress[] = [];
  let now = 10000;
  await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { now += 900; return true; },
    capture: async () => { shots.push(now); now += 1200; }, onProgress: event => events.push(event) }).run(capture);
  assert.deepEqual(shots, [30000, 32500]); assert.equal(events.at(-1)?.kind, "capture-complete");
});

test("a busy phone's photo is still taken when it's up to a second late, and the round goes on", async () => {
  for (const [late, taken, end] of [[900, [30900, 32500], "capture-complete"], [1100, [32500], "capture-incomplete"]] as const) {
    const shots: number[] = [], events: CaptureProgress[] = []; let now = 10000, first = true;
    await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { if (first) now = 30000 + late; first = false; return true; },
      capture: async () => { shots.push(now); }, onProgress: event => events.push(event) }).run({ ...captureFixture(), fireAt: 30000, intervalMs: 2500 });
    assert.deepEqual(shots, taken); assert.equal(events.at(-1)?.kind, end);
  }
});

test("a page that hears of the start late takes the photos that are left, unless somebody isn't connected", async () => {
  for (const [here, taken] of [[true, [32500, 35000]], [false, []]] as const) {
    const shots: number[] = [], events: CaptureProgress[] = []; let now = 31500;
    await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => here,
      capture: async () => { shots.push(now); }, onProgress: event => events.push(event) }).run({ ...captureFixture(), shotIds: ["first", "second", "third"], fireAt: 30000, intervalMs: 2500 });
    assert.deepEqual(shots, taken); assert.equal(events.at(-1)?.kind, "capture-incomplete");
  }
});

test("the next shot doesn't wait for the last photo to be shared, and one that can't be shared doesn't end the round", async () => {
  const capture = { ...captureFixture(), fireAt: 30000, intervalMs: 2500 }, shots: number[] = [], events: CaptureProgress[] = [];
  let now = 10000, refuse!: (error: Error) => void;
  const running = new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { now += 900; return true; }, onProgress: event => events.push(event),
    capture: async (_, index) => { shots.push(now); now += 500; return { saved: Promise.resolve(), share: () => index ? Promise.resolve() : new Promise<void>((_, reject) => { refuse = reject; }) }; } }).run(capture);
  await until(() => events.some(event => event.kind === "shot-saved")); assert.deepEqual(shots, [30000, 32500]);
  assert(!events.some(event => event.kind === "capture-complete" || event.kind === "capture-incomplete"));
  refuse(new Error("unavailable")); await running;
  assert.deepEqual(events.filter(event => event.kind === "shot-saved").map(event => event.index), [1]);
  assert.deepEqual(events.at(-1), { kind: "capture-incomplete", captureId: capture.captureId, shotId: "second", reason: "unavailable" });
});

test("a round is accepted when requests are slow, and refused only when they're too slow to match the clocks", async t => {
  for (const [roundTrip, accepted] of [[800, true], [1900, true], [2300, false]] as const) {
    const f = await room(t, { roundTrip }); await f.connect();
    f.state.capture = { ...captureFixture(), state: "prepared", acks: [], fireAt: Date.now() + 20000 } satisfies RoomCapture;
    await f.engine.refresh();
    assert.equal(f.calls.ack, accepted ? 1 : 0, `${roundTrip} ms`); assert.equal(refused(f.statuses), !accepted, `${roundTrip} ms`);
  }
});

test("a guest is told once when the host cancels, with no error if its own answer was still on the way", async t => {
  for (const cancelDuringAck of [false, true]) {
    const f = await room(t, { guest: true, cancelDuringAck }); await f.connect(); const told = () => f.statuses.filter(status => status.kind === "capture-aborted").length;
    // One it never saw being set up, as after a reload.
    f.state.capture = { ...captureFixture(), captureId: crypto.randomUUID(), state: "aborted" }; await f.engine.refresh(); assert.equal(told(), 0);
    f.state.capture = { ...captureFixture(), state: "prepared", acks: [], fireAt: Date.now() + 20000 }; await f.engine.refresh();
    if (!cancelDuringAck) { assert.equal(told(), 0); f.state.capture = { ...f.state.capture, state: "aborted" }; await f.engine.refresh(); }
    await f.engine.refresh(); assert.equal(told(), 1); assert.equal(f.calls.ack, 1); assert.deepEqual(f.errors, []);
    assert.equal(f.statuses.some(status => status.kind === "capture-ready"), !cancelDuringAck);
  }
});

test("the room's time is a whole number, because the server refuses a start time that isn't", async t => {
  for (const roundTrip of [800, 801]) { const f = await room(t, { roundTrip }); assert(Number.isInteger(f.engine.serverNow), `${roundTrip} ms: ${f.engine.serverNow}`); }
});

test("photos are stored by the room's clock, so a device whose own clock is wrong can still take them", async t => {
  for (const slowBy of [300000, -300000]) { const f = await room(t, { slowBy }); assert(Math.abs(f.journalNow() - Date.now() - slowBy) < 100, `${slowBy}: ${f.journalNow() - Date.now()}`); }
});

test("a device whose clock is hours ahead still has its photos to hand over when the camera comes back on", async t => {
  const f = await room(t, { slowBy: -3 * 3600000 }); assert(Math.abs(f.journalOpened + 3 * 3600000) < 100, `opened ${f.journalOpened} ms away from its own clock`);
});

test("each shot waits for one access check, not two", async t => {
  const f = await room(t); await f.connect();
  await started(f, { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt: Date.now() + 2100 }); const before = { ...f.calls };
  await until(() => f.shots.length === 1);
  const { states, captures } = f.shots[0]; assert.deepEqual({ states, captures }, { states: before.state + 1, captures: before.capture });
});

test("a slow or failed check doesn't cost the photo, but losing access or 15 seconds without an answer does", async t => {
  const silence = () => new Promise<never>(() => {}), fail = (code: "unavailable" | "access_denied", status: number) => async () => { throw new RoomApiError(code, status); };
  for (const [name, answer, quiet, taken] of [["slow", silence, 4000, 1], ["failed", fail("unavailable", 503), 4000, 1], ["removed", fail("access_denied", 403), 4000, 0], ["offline", silence, 15000, 0]] as const) {
    const f = await room(t); await f.connect(); const fireAt = Date.now() + quiet + 700;
    await started(f, { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt }); f.answer(answer); f.skip(quiet);
    await until(() => f.statuses.some(status => status.kind === "capture-incomplete"));
    assert.equal(f.shots.length, taken, name); if (taken) assert(f.shots[0].at >= fireAt && f.shots[0].at <= fireAt + 250, `${name}: ${f.shots[0].at - fireAt} ms after the time`);
  }
});

test("pressing Reconnect while a check of the room is on its way isn't an error", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const f = await room(t); let late!: (error: Error) => void;
  f.answer(() => new Promise<never>((_, reject) => { late = reject; })); const asked = f.calls.state; t.mock.timers.tick(5000); assert.equal(f.calls.state, asked + 1);
  const again = f.engine.reconnect(); f.answer(null); late(new Error("too late")); await again;
  assert.deepEqual(f.errors, []);
});

test("nor is pressing it while older messages are being caught up on", async t => {
  const f = await room(t); let late!: (error: Error) => void; f.answer(() => new Promise<never>((_, reject) => { late = reject; })); const asked = f.calls.state;
  f.api.poll = async cursor => ({ signals: [], cursor, serverNow: Date.now(), resetRequired: true }); await until(() => f.calls.state > asked);
  const again = f.engine.reconnect(); f.answer(null); late(new Error("too late")); await again; await tick();
  assert.deepEqual(f.errors, []);
});

test("nor is a check that joins one Reconnect has overtaken", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const f = await room(t); let late!: (error: Error) => void;
  f.answer(() => new Promise<never>((_, reject) => { late = reject; })); const first = f.engine.refresh().catch(() => {}), again = f.engine.reconnect(); t.mock.timers.tick(5000);
  f.answer(null); late(new Error("too late")); await first; await again; for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.errors, []);
});

test("a message that reaches the server after this device renewed its connection isn't an error", async t => {
  const f = await room(t, { early: ["host", "end"] }); await until(() => f.sent.length === 1); const asked = f.calls.state;
  f.api.signal = async () => { throw new RoomApiError("invalid_request", 400); }; f.peer.find("relay"); await until(() => f.calls.state > asked);
  assert.deepEqual(f.errors, []);
});

const photo = (from: string, role: "A" | "B"): TransferManifest => ({ id: crypto.randomUUID(), roomId: ROOM_ID, sessionId: SESSION_ID, captureId: captureFixture().captureId, shotId: "first", memberId: from, role, mime: "image/jpeg", width: 640, height: 480, bytes: 10, sha256: "a".repeat(64), chunkSize: 16384, chunks: 1, expiresAt: Date.now() + 60000 });
async function picture(t: test.TestContext) {
  const { createImageBitmap } = globalThis; globalThis.createImageBitmap = (async () => ({ width: 32, height: 24, close() {} })) as unknown as typeof createImageBitmap; t.after(() => { globalThis.createImageBitmap = createImageBitmap; });
  return new Uint8Array(await sharp({ create: { width: 32, height: 24, channels: 3, background: "#b8677d" } }).jpeg().toBuffer());
}
test("one lost request doesn't leave a photo missing while everyone is connected", async t => {
  const f = await room(t, { guest: true, lostChecks: 1 }); f.state.capture = captureFixture(); await f.connect();
  f.receive("transfer-offer", photo(MEMBER_A, "A"));
  await until(() => f.wire.some(message => message.type === "transfer-missing")); assert.deepEqual(f.errors, []);
});

test("a photo that everyone has counts as sent, even when it took a second try", async t => {
  const f = await room(t); f.state.capture = captureFixture(); const manifest = photo(MEMBER_A, "A");
  await f.journal.reserve(manifest, "send"); await f.journal.putChunk(manifest.id, 0, new Uint8Array(10)); await f.connect();
  await until(() => f.wire.some(message => message.type === "transfer-offer")); f.receive("transfer-ack", { id: manifest.id, sha256: manifest.sha256 });
  await until(() => f.statuses.some(status => status.kind === "shot-saved")); assert.deepEqual(f.statuses.find(status => status.kind === "shot-saved"), { kind: "shot-saved", captureId: manifest.captureId, shotId: "first", index: 0 });
});

test("a photo from before someone joined isn't offered to them", async t => {
  const f = await room(t); f.state.capture = { ...captureFixture(), memberIds: [MEMBER_A, SESSION_ID], acks: [MEMBER_A, SESSION_ID] }; const manifest = photo(MEMBER_A, "A");
  await f.journal.reserve(manifest, "send"); await f.journal.putChunk(manifest.id, 0, new Uint8Array(10)); await f.connect(); await tick();
  assert(!f.wire.some(message => message.type === "transfer-offer")); assert.deepEqual(f.errors, []);
});

test("what a dropped connection was in the middle of isn't shown as an error", async t => {
  const f = await room(t, { guest: true, lostChecks: 1 }); f.state.capture = captureFixture(); await f.connect(); const pass = passing(t, f);
  f.receive("transfer-offer", photo(MEMBER_A, "A")); await pass(250); assert.equal(f.calls.capture, 1); f.peer.fail(); await pass(3000);
  assert.deepEqual(f.errors, []);
});

test("one check of the room that never gets an answer doesn't use up the time a device has", async t => {
  const f = await room(t); await f.connect(); t.mock.timers.enable({ apis: ["setTimeout"] });
  f.answer(() => { f.answer(null); return new Promise<never>(() => {}); });
  const checked = f.engine.refresh(), before = f.calls.state; t.mock.timers.tick(4000); await checked; assert.equal(f.calls.state, before + 1);
});

test("a check of the room that failed is tried again within two seconds, and isn't an error yet", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const f = await room(t), settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  f.answer(async () => { throw new RoomApiError("room_unreachable", 0); }); const asked = f.calls.state;
  t.mock.timers.tick(5000); await settle(); assert.equal(f.calls.state, asked + 1); t.mock.timers.tick(2000); await settle(); assert.equal(f.calls.state, asked + 2); assert.deepEqual(f.errors, []);
});

test("messages that arrive before a frozen page has checked the room again aren't lost", async t => {
  const f = await room(t); await f.connect(); f.skip(20000);
  f.receive("ping", { sentAt: 1 }); f.receive("ping", { sentAt: 2 });
  await until(() => f.wire.filter(message => message.type === "pong").length === 2); assert.deepEqual(f.errors, []);
});

test("a page frozen while it's getting or sending a photo goes on where it was", async t => {
  const f = await room(t, { guest: true }); f.state.capture = captureFixture(); await f.connect();
  const { capture } = f.api, { reserve, get } = f.journal; let frozen = 0; const freeze = <T>(value: T) => { frozen++; f.skip(20000); return value; };
  f.api.capture = async (...input) => freeze(await capture(...input)); f.journal.reserve = async (...input) => freeze(await reserve(...input)); f.journal.get = async (...input) => freeze(await get(...input));
  f.receive("transfer-offer", photo(MEMBER_A, "A")); await until(() => f.wire.some(message => message.type === "transfer-missing"));
  const own = photo(MEMBER_B, "B"); await reserve(own, "send"); await f.journal.putChunk(own.id, 0, new Uint8Array(10));
  f.receive("transfer-missing", { id: own.id, missing: [0] }); await until(() => f.binary.length === 1);
  await f.engine.sendSavedFrame(own.captureId, 1, new Blob([await picture(t)], { type: "image/jpeg" }));
  assert(f.wire.some(message => message.type === "transfer-offer")); assert(frozen > 5); assert.deepEqual(f.errors, []);
});

test("handing over a photo doesn't fail because somebody has just been removed", async t => {
  const f = await room(t), { capture } = f.api; f.state.capture = captureFixture(); await f.connect(); const jpeg = new Blob([await picture(t)], { type: "image/jpeg" }), asked = f.calls.state;
  f.api.capture = async (id, peerId) => { if (peerId) throw new RoomApiError("access_denied", 403); return capture(id); };
  await f.engine.sendSavedFrame(captureFixture().captureId, 0, jpeg); await until(() => f.calls.state > asked); assert.deepEqual(f.errors, []);
});

test("photos that were never queued, or only partly, are known", async t => {
  const f = await room(t), whole = photo(MEMBER_A, "A"), partly = { ...photo(MEMBER_A, "A"), shotId: "second", bytes: 16385, chunks: 2 }; f.state.capture = captureFixture();
  assert.deepEqual(await f.engine.unqueued(whole.captureId, [0, 1]), [0, 1]);
  await f.journal.reserve(whole, "send"); await f.journal.putChunk(whole.id, 0, new Uint8Array(10)); await f.journal.reserve(partly, "send"); await f.journal.putChunk(partly.id, 0, new Uint8Array(16384));
  assert.deepEqual(await f.engine.unqueued(whole.captureId, [0, 1]), [1]);
});

test("a photo from someone who has just been removed doesn't put this device out of the room", async t => {
  const f = await room(t, { guest: true }); f.state.capture = captureFixture(); await f.connect();
  const bytes = await picture(t), manifest = { ...photo(MEMBER_A, "A"), width: 32, height: 24, bytes: bytes.length, sha256: await transferHash(bytes) };
  f.receive("transfer-offer", manifest); await until(() => f.wire.some(message => message.type === "transfer-missing"));
  f.skip(6000); await f.engine.refresh(); let refused = 0; f.api.capture = async () => { refused++; throw new RoomApiError("access_denied", 403); };
  const asked = f.calls.state; f.peer.channel.onmessage?.({ data: encodeChunk(manifest.id, 0, bytes) }); await until(() => refused > 0 && f.calls.state > asked); await tick();
  assert.deepEqual(f.statuses.filter(status => status.kind === "recovery-required"), []); assert.deepEqual(f.errors, []);
});

test("a device that was out of touch for 15 seconds starts over, but only if somebody is missing", async t => {
  const f = await room(t); await f.connect(); f.skip(16000); await f.engine.refresh(); assert.equal(f.calls.renewed, 1);
  // The browser can take a few seconds to notice that the connection has gone.
  f.skip(5000); f.peer.fail(); await f.engine.refresh(); assert.equal(f.calls.renewed, 2); await f.engine.refresh(); assert.equal(f.calls.renewed, 2);
  const g = await room(t); g.skip(16000); await g.engine.refresh(); assert.equal(g.calls.renewed, 2);
});

test("an answer from before a page fell asleep doesn't count as being in touch", async t => {
  const f = await room(t); await f.connect(); const { state } = f.api;
  f.api.state = async renew => { f.api.state = state; const news = await state(renew); f.skip(90000); return news; };
  await f.engine.refresh(); f.peer.fail(); await until(() => f.calls.renewed === 2);
});

test("a photo that's sent again after a reload doesn't depend on one request", async t => {
  const f = await room(t), { capture } = f.api, jpeg = new Blob([await picture(t)], { type: "image/jpeg" }); f.state.capture = { ...captureFixture(), fireAt: Date.now() - 60000 }; await f.connect(); await f.engine.refresh(); let lost = 0;
  f.api.capture = async (...input) => { if (!lost++) throw new RoomApiError("room_unreachable", 0); return capture(...input); };
  await f.engine.sendSavedFrame(captureFixture().captureId, 0, jpeg); assert(f.wire.some(message => message.type === "transfer-offer")); assert.deepEqual(f.errors, []);
});

test("turning the camera on still works when the first request gets lost", async t => {
  const f = await room(t, { loseFirst: true }); assert.equal(f.calls.renewed, 1); await f.engine.refresh(); assert.equal(f.calls.renewed, 2); await f.connect();
});

test("being refused one message or photo doesn't count as losing the room, because the room is asked first", async t => {
  const f = await room(t, { early: ["host", "end"] }); await f.connect(); const refuse = async (): Promise<never> => { throw new RoomApiError("access_denied", 403); }, asked = f.calls.state;
  f.api.capture = refuse; f.api.signal = refuse;
  f.receive("capture-notice", { captureId: crypto.randomUUID() }); await until(() => f.calls.state === asked + 1);
  f.peer.find("host"); await until(() => f.calls.state === asked + 2);
  assert.deepEqual(f.errors, []); assert(f.engine.peerReadiness.every(item => item.connected));
});

test("a round is still set up when the host's own answer gets lost", async t => {
  const f = await room(t); await f.connect(); let lost = 1; const { ack } = f.api;
  f.api.prepare = async proposal => f.state.capture = { ...proposal, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "prepared" };
  f.api.ack = async capture => { if (lost-- > 0) throw new RoomApiError("room_unreachable", 0); return ack(capture); };
  await f.engine.prepareCapture({ ...captureFixture(), fireAt: Date.now() + 20000 }); assert(f.wire.some(message => message.type === "capture-notice")); assert.equal(f.calls.ack, 0);
  await f.engine.refresh(); assert.equal(f.calls.ack, 1); assert(f.statuses.some(status => status.kind === "capture-ready"));
});

test("a guest whose answer arrived still takes the photos, even if it never heard back", async t => {
  const f = await room(t, { guest: true }); await f.connect(); let lost = true;
  f.api.ack = async capture => { if (lost) { lost = false; throw new RoomApiError("room_unreachable", 0); } f.state.capture = { ...capture, state: "committed" }; throw new RoomApiError("state_conflict", 409); };
  f.state.capture = { ...captureFixture(), state: "prepared", acks: [], fireAt: Date.now() + 20000 }; await assert.rejects(f.engine.refresh()); await f.engine.refresh();
  assert(f.statuses.some(status => status.kind === "capture-committed")); assert.deepEqual(f.errors, []);
});

test("a page that was reloaded during a round goes on with the next photo once it's connected, and never takes one by itself", async t => {
  for (const [first, connects, taken] of [[1500, true, 1], [-1100, true, 1], [-1100, false, 0]] as const) {
    const f = await room(t, { guest: true }), capture = { ...captureFixture(), fireAt: Date.now() + first, intervalMs: 2000 }; f.state.capture = capture; await f.engine.refresh(); assert(f.statuses.some(status => status.kind === "capture-committed"));
    if (connects) await f.connect(); await until(() => f.statuses.some(status => status.kind === "capture-incomplete")); assert.equal(f.shots.length, taken, `${first} ${connects}`);
    if (taken) assert(Math.abs(f.shots[0].at - (first > 0 ? capture.fireAt : capture.fireAt + 2000)) < 300);
  }
});

test("news of the start that comes in after the camera went off doesn't start the round there", async t => {
  const f = await room(t, { guest: true }); await f.connect(); const { capture } = f.api; let answer: (() => void) | undefined, claims = 0; f.journal.claimShot = async () => { claims++; return true; };
  f.state.capture = { ...captureFixture(), fireAt: Date.now() + 100 }; f.api.capture = async (...input) => { await new Promise<void>(resolve => { answer = resolve; }); return capture(...input); };
  f.receive("capture-notice", { captureId: captureFixture().captureId }); await until(() => answer !== undefined); f.engine.close(); answer!(); await tick(); await tick();
  assert(!f.statuses.some(status => status.kind === "capture-committed")); assert.equal(claims, 0);
});

test("somebody whose connection drops after the start can be back for the photos, and nobody takes one without them", async t => {
  const over = (f: Awaited<ReturnType<typeof room>>) => f.statuses.filter(status => status.kind === "capture-incomplete");
  for (const [returns, own] of [[true, false], [true, true], [false, false]]) {
    const f = await room(t); await f.connect(); await started(f, { ...captureFixture(), shotIds: ["first"], fireAt: Date.now() + 10000 }); let epoch: string = EPOCH;
    // Either the connection breaks, or this device has the room make it a new one.
    if (own) { epoch = crypto.randomUUID(); f.state.connectionEpoch = epoch; f.state.members = f.state.members.map(member => member.id === MEMBER_A ? { ...member, connectionEpoch: epoch } : member); await f.engine.refresh(); } else f.peer.fail();
    await until(() => !f.engine.peerReadiness.some(item => item.connected)); await f.engine.refresh(); assert.deepEqual(over(f), []);
    // The check before the photo has begun, and nobody is back yet.
    f.skip(8800); await new Promise(resolve => setTimeout(resolve, 400)); assert.deepEqual(over(f), []);
    if (returns) f.back(epoch); await until(() => over(f).length === 1); assert.equal(f.shots.length, returns ? 1 : 0, `${returns} ${own}`); assert.match(JSON.stringify(over(f)), returns ? /stop_here/ : /capture_deadline_missed/);
  }
});

test("somebody who drops out in the last seconds before a photo isn't left out of it", async t => {
  const f = await room(t); await f.connect(); await started(f, { ...captureFixture(), shotIds: ["first"], fireAt: Date.now() + 10000 });
  f.skip(8600); await new Promise(resolve => setTimeout(resolve, 500)); f.peer.fail(); await until(() => f.statuses.some(status => status.kind === "capture-incomplete")); assert.equal(f.shots.length, 0);
});

test("a photo is only skipped while somebody is away, and the round goes on with the next one", async () => {
  const shots: number[] = [], events: CaptureProgress[] = []; let now = 10000;
  await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async capture => now < capture.fireAt || now > capture.fireAt + 4000, onProgress: event => events.push(event),
    capture: async () => { shots.push(now); } }).run({ ...captureFixture(), shotIds: ["first", "second", "third", "fourth"], fireAt: 30000, intervalMs: 2500 });
  assert.deepEqual(shots, [30000, 37500]); assert.deepEqual(events.at(-1), { kind: "capture-incomplete", captureId: captureFixture().captureId, shotId: "fourth", reason: "capture_deadline_missed" });
});

test("a round starts while the last photos of the one before are still being offered", async () => {
  const shots: string[] = [], events: CaptureProgress[] = [], [one, two] = [30000, 60000].map(fireAt => ({ ...captureFixture(), captureId: crypto.randomUUID(), shotIds: ["only"], fireAt })); let now = 10000, offered!: () => void;
  const runner = new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => true, onProgress: event => events.push(event),
    capture: async capture => { shots.push(capture.captureId); return { saved: Promise.resolve(), share: () => capture === one ? new Promise<void>(resolve => { offered = resolve; }) : Promise.resolve() }; } });
  const first = runner.run(one); await until(() => shots.length === 1); await tick(); await runner.run(two); offered(); await first;
  assert.deepEqual(shots, [one.captureId, two.captureId]); assert.deepEqual(events.filter(event => event.kind === "capture-complete").map(event => event.captureId), [two.captureId, one.captureId]);
});

test("a late answer to being ready doesn't take a page back out of a round that has started", async t => {
  const f = await room(t, { guest: true }); await f.connect(); const setup = { ...captureFixture(), state: "prepared" as const, acks: [], fireAt: Date.now() + 9000 }; let heard: (() => void) | null = null;
  f.api.ack = () => new Promise(resolve => { heard = () => resolve(setup); }); f.state.capture = setup; const check = f.engine.refresh(); await until(() => heard !== null);
  f.state.capture = { ...setup, state: "committed" }; f.receive("capture-notice", { captureId: setup.captureId }); await until(() => f.statuses.some(status => status.kind === "capture-committed"));
  heard!(); await check; assert(!f.statuses.some(status => status.kind === "capture-ready")); assert.deepEqual(f.errors, []);
});

test("a page that comes back after a round has finished doesn't start it again", async t => {
  const f = await room(t); f.state.capture = { ...captureFixture(), fireAt: Date.now() - 60000 };
  await f.engine.refresh(); await f.connect(); await f.engine.refresh(); await tick(); assert(!f.statuses.some(status => status.kind.startsWith("capture-")));
});

test("declining someone doesn't cut anyone's connection, and one that was still being made starts again", async t => {
  const f = await room(t); await f.connect(); f.state.rosterRevision = 2; await f.engine.refresh();
  assert(f.engine.peerReadiness.every(item => item.connected)); assert(!f.statuses.some(status => status.kind === "recovery-required"));
  f.receive("ping", { sentAt: 1 }); await until(() => f.wire.some(message => message.type === "pong")); assert.equal(f.wire.at(-1)!.rosterRevision, 1);
  const g = await room(t); await until(() => g.sent.length === 1); g.state.rosterRevision = 2; await g.engine.refresh(); await until(() => g.sent.length === 2);
  assert.deepEqual(g.sent.map(item => JSON.parse(item.payload).rosterRevision), [1, 2]);
});

test("a round that is no longer committed takes no photo", async t => {
  const f = await room(t); await f.connect();
  const capture = { ...captureFixture(), fireAt: Date.now() + 2300 };
  f.state.capture = capture; await f.engine.refresh();
  f.state.capture = { ...capture, captureId: crypto.randomUUID(), state: "aborted" };
  await until(() => f.statuses.some(status => status.kind === "capture-incomplete")); assert.equal(f.shots.length, 0);
});

test("network addresses found at once travel inside the offer or answer, and only late ones go on their own", async t => {
  for (const guest of [false, true]) {
    const f = await room(t, { guest, early: ["host", "host", "srflx", "srflx", "end"] }); await until(() => f.sent.length > 0); await tick();
    assert.deepEqual(f.sent.map(item => item.kind), ["sdp"]);
    const { type, sdp } = JSON.parse(f.sent[0].payload); assert.equal(type, guest ? "answer" : "offer"); assert.equal(sdp.match(/candidate/g).length, 4);
    f.peer.find("host"); await tick();
    assert.deepEqual(f.sent.map(item => item.kind), ["sdp", "ice"]); assert.deepEqual(f.errors, []);
  }
});

test("nothing waits for slow network addresses, and the offer still goes out without them", async t => {
  const f = await room(t, { early: ["host"] }); assert.equal(f.sent.length, 0);
  const before = f.calls.state; await f.engine.refresh(); assert.equal(f.calls.state, before + 1); assert.equal(f.sent.length, 0);
  await until(() => f.sent.length === 1); assert.equal(JSON.parse(f.sent[0].payload).sdp.match(/candidate/g).length, 1);
});

test("everybody can be reached through one relay address, so the rest leave the server's room for offers and answers", async t => {
  const f = await room(t); await until(() => f.sent.length > 0); for (const type of ["relay", "host", "relay"]) f.peer.find(type); await tick(); assert.deepEqual(f.sent.map(item => item.kind), ["sdp"]);
  const slow = await room(t, { early: ["host", "end"] }); await until(() => slow.sent.length > 0); for (const type of ["srflx", "relay", "relay", "srflx"]) slow.peer.find(type); await tick();
  assert.deepEqual(slow.sent.slice(1).map(item => JSON.parse(item.payload).candidate.split(" ").at(-1)), ["srflx", "relay"]);
});

test("a connection that closes because somebody was let in isn't somebody leaving", async t => {
  const absent = (statuses: RoomV2Status[]) => statuses.some(status => status.kind === "host-absent");
  const f = await room(t, { guest: true }); await f.connect(); const asked = f.calls.state;
  f.state.rosterRevision++; f.state.members = [...f.state.members, { id: SESSION_ID, role: "C", displayName: "Third", status: "admitted", connectionEpoch: EPOCH }];
  f.peer.become("closed"); await until(() => f.calls.state > asked); await tick(); assert(!absent(f.statuses)); assert.deepEqual(f.errors, []);
  for (const offline of [false, true]) {
    const g = await room(t, { guest: true }); await g.connect(); if (offline) g.answer(async () => { throw new RoomApiError("room_unreachable", 0); });
    g.peer.become("closed"); assert(g.engine.peerReadiness.every(item => !item.connected)); await until(() => absent(g.statuses));
  }
});

test("an address the server has no room for isn't shown as an error", async t => {
  const f = await room(t, { early: ["host", "end"], refuseAddresses: true }); await until(() => f.sent.length === 1); f.peer.find("host"); await tick();
  assert.deepEqual(f.errors, []);
});

test("room requests check the database once, a recheck always asks, and a failed check is forgotten", async t => {
  let asked = 0, version = 1;
  t.mock.method(globalThis, "fetch", async () => { asked++; return Response.json({ version, protocol: 2, ready: true, maxMembers: 4, totalPhotoBytes: 50331648, totalPhotoPixels: 37748736 }); });
  const store = () => createRoomStore({ NEXT_PUBLIC_SUPABASE_URL: "https://slow-link.example", SUPABASE_SERVICE_ROLE_KEY: "fixture" });
  await store().ready(); await store().ready(); assert.equal(asked, 1);
  await store().ready(true); assert.equal(asked, 2);
  version = 2; await assert.rejects(store().ready(true)); await assert.rejects(store().ready()); assert.equal(asked, 4);
});

test("the host's Start survives a lost request, unless there's no time left for the round", async t => {
  const f = await room(t); await f.connect(); const asked: string[] = [], proposal = { ...captureFixture(), fireAt: Date.now() + 20000 };
  f.api.prepare = async value => { asked.push(JSON.stringify(value)); if (asked.length === 1) throw new RoomApiError("room_unreachable", 0); return f.state.capture = { ...value, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "prepared" }; };
  assert.equal((await f.engine.prepareCapture(proposal)).captureId, proposal.captureId); assert.equal(asked.length, 2); assert.equal(asked[0], asked[1]); assert.equal(f.calls.ack, 1);
  asked.length = 0; await assert.rejects(f.engine.prepareCapture({ ...proposal, captureId: crypto.randomUUID(), fireAt: Date.now() + 7900 }), /room_unreachable/); assert.equal(asked.length, 1);
});

test("a connection that comes back within six seconds carries on, and one that doesn't is made again", async t => {
  for (const recovers of [true, false]) {
    const f = await room(t); await f.connect(); t.mock.timers.enable({ apis: ["setTimeout"] }); const connected = () => f.engine.peerReadiness.every(item => item.connected);
    f.peer.become("disconnected"); t.mock.timers.tick(5900); assert(connected()); if (recovers) f.peer.become("connected"); t.mock.timers.tick(200); assert.equal(connected(), recovers); for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.statuses.some(status => status.kind === "recovery-required" && status.reason === "peer_disconnected"), !recovers); if (recovers) { f.peer.become("disconnected"); f.peer.fail(); assert(!connected()); } t.mock.timers.reset();
  }
});

test("photos handed over together ask the server about a person once, and again after a few seconds", async t => {
  const f = await room(t, { guest: true, lostChecks: 1 }); f.state.capture = captureFixture(); await f.connect(); const wanted = () => f.wire.filter(message => message.type === "transfer-missing").length;
  f.receive("transfer-offer", photo(MEMBER_A, "A")); f.receive("transfer-offer", { ...photo(MEMBER_A, "A"), shotId: "second" }); await until(() => wanted() === 2); assert.equal(f.calls.capture, 2, "one lost, one answered");
  f.skip(6000); f.receive("transfer-offer", photo(MEMBER_A, "A")); await until(() => f.calls.capture === 3); assert.deepEqual(f.errors, []);
});

test("someone whose camera is off isn't a connection problem", async t => {
  for (const guest of [false, true]) {
    const f = await room(t, { guest }), told = (reason: string) => f.statuses.some(status => status.kind === "recovery-required" && status.reason === reason); await until(() => f.sent.length === 1);
    f.skip(61000); await until(() => told(guest ? "connection_timeout" : "camera_off")); assert.equal(told("connection_timeout"), guest, "an offer came in, so their camera is on");
  }
});

test("Reconnect pressed before the first answer doesn't turn the room off", async t => {
  const f = await room(t, { holdFirst: true }); assert.equal(f.calls.renewed, 2); assert.deepEqual(f.errors, []); await f.connect(); const asked = f.calls.state; await f.engine.refresh(); assert.equal(f.calls.state, asked + 1);
});

test("an offer waits until the server has room for it", async t => {
  const f = await room(t, { fullFor: 1 }); await until(() => f.sent.length === 0); await new Promise(resolve => setTimeout(resolve, 3100)); await until(() => f.sent.length === 1); assert.deepEqual(f.errors, []);
});

test("a guest told of the start still takes the first photo when the next check of the room is lost", async t => {
  const f = await room(t, { guest: true }); await f.connect(); const one = { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt: Date.now() + 2200 };
  f.state.capture = { ...one, state: "prepared", acks: [] }; await f.engine.refresh(); assert.equal(f.calls.ack, 1);
  f.state.capture = one; f.answer(async () => { throw new RoomApiError("room_unreachable", 0); }); f.receive("capture-notice", { captureId: one.captureId });
  await until(() => f.statuses.some(status => status.kind === "capture-incomplete")); assert.equal(f.shots.length, 1);
});

test("declining somebody stops a round that is being set up, on every page, but not one that has started", async t => {
  const f = await room(t); await f.connect(); f.state.capture = { ...captureFixture(), state: "prepared", acks: [], fireAt: Date.now() + 20000 }; await f.engine.refresh();
  f.state.rosterRevision = 2; f.state.capture = { ...f.state.capture, state: "aborted" }; await f.engine.refresh(); assert.equal(f.statuses.filter(status => status.kind === "capture-aborted").length, 1);
  const g = await room(t, { guest: true }), one = { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt: Date.now() + 2100 }; await g.connect();
  g.state.capture = { ...one, state: "prepared", acks: [] }; await g.engine.refresh(); g.state.rosterRevision = 2; g.state.capture = one; await g.engine.refresh(); await until(() => g.shots.length === 1);
});

test("an older answer can't turn a started round back into one that's being set up, and cancelling one round leaves the next alone", async t => {
  const f = await room(t, { guest: true }); await f.connect(); const one = { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt: Date.now() + 2300 };
  await started(f, one); f.state.capture = { ...one, state: "prepared", acks: [] }; await f.engine.refresh(); assert.equal(f.calls.ack, 1);
  const { capture } = f.api; f.api.capture = async () => ({ ...one, captureId: SESSION_ID, state: "aborted" }); f.receive("capture-notice", { captureId: SESSION_ID }); await tick(); f.api.capture = capture;
  await until(() => f.statuses.some(status => status.kind === "capture-incomplete")); assert.equal(f.shots.length, 1);
});

test("a round the server dropped while its answer was lost doesn't leave the host waiting", async t => {
  const f = await room(t); await f.connect(); let asked = 0;
  f.api.prepare = async value => { if (!asked++) throw new RoomApiError("room_unreachable", 0); return { ...value, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "aborted" }; };
  await f.engine.prepareCapture({ ...captureFixture(), fireAt: Date.now() + 20000 }); assert.equal(f.statuses.filter(status => status.kind === "capture-aborted").length, 1);
});

test("cancelling a round survives a lost request, and a cancelled one isn't asked for again", async t => {
  const f = await room(t); await f.connect(); const proposal = { ...captureFixture(), fireAt: Date.now() + 20000 }; let asked = 0, dropped = 0;
  f.api.prepare = async value => ({ ...value, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "prepared" }); await f.engine.prepareCapture(proposal);
  f.api.abort = async () => { if (!dropped++) throw new RoomApiError("room_unreachable", 0); return { ...proposal, memberIds: [MEMBER_A, MEMBER_B], acks: [], state: "aborted" }; }; await f.engine.abortCapture(proposal.captureId); assert.equal(dropped, 2);
  f.api.prepare = async () => { asked++; throw new RoomApiError("room_unreachable", 0); }; await assert.rejects(f.engine.prepareCapture({ ...proposal, captureId: crypto.randomUUID() }, () => false), /room_unreachable/); assert.equal(asked, 1);
});

test("the page hears about each person who connects, even while someone else is missing", async t => {
  const f = await room(t, { third: true }), told = () => f.statuses.filter(status => status.kind === "connecting").length; assert.equal(told(), 1);
  f.hello(); await until(() => f.engine.peerReadiness[0].connected); await until(() => told() === 2); assert(!f.statuses.some(status => status.kind === "connected"));
});

test("a device whose clock gets corrected follows the room's time again after one check", async t => {
  const f = await room(t); await f.engine.refresh(); const real = () => Date.now(); f.correctClock(-90000); await f.engine.refresh(); assert(Math.abs(f.engine.serverNow! - real() - 90000) < 100, String(f.engine.serverNow! - real()));
});

test("sending a photo waits out a short drop", async t => {
  const f = await room(t); f.state.capture = captureFixture(); await f.connect(); const own = photo(MEMBER_A, "A"); await f.journal.reserve(own, "send"); await f.journal.putChunk(own.id, 0, new Uint8Array(10));
  t.mock.timers.enable({ apis: ["setTimeout"] }); f.peer.channel.bufferedAmount = 70000; f.receive("transfer-missing", { id: own.id, missing: [0] }); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(6500); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(f.errors, []); t.mock.timers.tick(2000); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  // They ask again, so a slow connection isn't an error.
  assert.deepEqual(f.errors, []); f.peer.channel.bufferedAmount = 0; f.receive("transfer-missing", { id: own.id, missing: [0] }); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); assert.equal(f.binary.length, 1);
});

// The clock and the timers move together from here on.
const passing = (t: test.TestContext, f: { skip(ms: number): void }) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async (ms: number) => { for (let left = ms; left > 0; left -= 250) { f.skip(Math.min(250, left)); t.mock.timers.tick(Math.min(250, left)); for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); } };
};
test("a photo still comes in after a minute in which most requests get lost", async t => {
  const f = await room(t, { guest: true, lostChecks: 8 }); f.state.capture = captureFixture(); await f.connect(); const pass = passing(t, f);
  f.receive("transfer-offer", photo(MEMBER_A, "A")); await pass(60000);
  assert(f.wire.some(message => message.type === "transfer-missing")); assert.deepEqual(f.errors, []);
});

test("pieces that have arrived but wait behind something slower aren't asked for again, and the connection stays", async t => {
  const f = await room(t, { guest: true }); f.state.capture = captureFixture(); await f.connect(); const pass = passing(t, f);
  const manifest = { ...photo(MEMBER_A, "A"), bytes: 100000, chunks: 7 }, asked = () => f.wire.flatMap(message => message.type === "transfer-missing" ? [(message.payload as ControlPayloads["transfer-missing"]).missing.join()] : []);
  f.receive("transfer-offer", manifest); await pass(250); assert.deepEqual(asked(), ["0,1,2,3"]);
  let answer!: () => void; const { capture } = f.api; f.api.capture = async (...input) => { await new Promise<void>(resolve => { answer = resolve; }); return capture(...input); };
  f.receive("capture-notice", { captureId: manifest.captureId }); for (let index = 0; index < 4; index++) f.peer.channel.onmessage?.({ data: encodeChunk(manifest.id, index, new Uint8Array(16384)) });
  for (let i = 0; i < 40; i++) f.receive("ping", { sentAt: i + 1 });
  await pass(25000); assert.deepEqual(asked(), ["0,1,2,3"]);
  answer(); await pass(1000); assert.deepEqual(asked(), ["0,1,2,3", "4,5,6"]); assert.equal(f.wire.filter(message => message.type === "pong").length, 40); assert.deepEqual(f.errors, []);
});

test("a ping is answered with a whole number of milliseconds", async t => {
  const f = await room(t, { roundTrip: 801 }); await f.connect(); f.receive("ping", { sentAt: 1 }); await until(() => f.wire.some(message => message.type === "pong")); assert.deepEqual(f.errors, []);
});

test("the page knows how many of this device's photos the people here are still waiting for", async t => {
  const f = await room(t), waiting = () => f.statuses.flatMap(status => status.kind === "photos-waiting" ? [status.count] : []); f.state.capture = captureFixture(); const manifest = photo(MEMBER_A, "A");
  await f.journal.reserve(manifest, "send"); await f.journal.putChunk(manifest.id, 0, new Uint8Array(10)); await f.engine.refresh(); assert.deepEqual(waiting(), []);
  await f.connect(); await until(() => waiting().at(-1) === 1); f.receive("transfer-ack", { id: manifest.id, sha256: manifest.sha256 }); await until(() => waiting().at(-1) === 0); assert.deepEqual(waiting(), [1, 0]);
  const g = await room(t), left = () => g.statuses.flatMap(status => status.kind === "photos-waiting" ? [status.count] : []); g.state.capture = captureFixture(); await g.journal.reserve(manifest, "send"); await g.journal.putChunk(manifest.id, 0, new Uint8Array(10));
  await g.connect(); await until(() => left().at(-1) === 1); g.peer.fail(); await until(() => left().at(-1) === 0);
});
