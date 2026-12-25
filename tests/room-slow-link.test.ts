import assert from "node:assert/strict";
import test from "node:test";
import { CaptureRunner, type CaptureProgress } from "../lib/rtc/capture-v2";
import { RoomEngineV2, type RoomV2Status } from "../lib/rtc/engine-v2";
import { encodeEnvelope } from "../lib/rtc/protocol";
import { RoomApiError, type RoomApi } from "../lib/rtc/signaling-v2";
import { createRoomStore } from "../lib/server/room-store";
import type { RoomCapture, RoomSignal, RoomSignalInput, RoomState } from "../lib/server/room-contract";
import { EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, captureFixture, memoryJournal } from "./helpers/room-fixture";

// The live server is about 245 ms from its database, so one room request takes 500 to 800 ms.
class Channel { label = "photobooth-v2"; ordered = true; readyState = "open"; bufferedAmount = 0; onmessage: ((event: { data: string }) => void) | null = null; close() {} send() {} }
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
    const candidate = `candidate:1 1 udp 1 192.0.2.1 5000 typ ${type}`; this.localDescription!.sdp += `\n${candidate}`;
    this.onicecandidate?.({ candidate: { candidate, toJSON: () => ({ candidate }) } });
  }
  close() {}
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10));
async function until(ready: () => boolean) { for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert(ready()); }

async function room(t: { after(fn: () => void): void }, { guest = false, roundTrip = 0, slowBy = 0, early = ["host", "host", "srflx", "relay"], refuseAddresses = false, cancelDuringAck = false } = {}) {
  // Each state request moves the clock on, so a slow link costs the test no real time.
  const clock = Date.now; let skew = 0; Date.now = () => clock() + skew; t.after(() => { Date.now = clock; });
  const state: RoomState = { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: guest ? MEMBER_B : MEMBER_A, selfRole: guest ? "B" : "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + 7200000, serverNow: Date.now(), capture: null,
    members: [{ id: MEMBER_A, role: "A", displayName: "Host", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "Guest", status: "admitted", connectionEpoch: EPOCH }] };
  const sent: RoomSignalInput[] = [], errors: string[] = [], statuses: RoomV2Status[] = [], shots: { states: number; captures: number; at: number }[] = [], inbox: RoomSignal[] = [];
  const calls = { state: 0, capture: 0, ack: 0 }, unused = async (): Promise<never> => { throw new Error("unused"); };
  let answer: (() => Promise<never>) | null = null;
  const api: RoomApi = {
    state: async () => { calls.state++; if (answer) return answer(); skew += roundTrip; return { ...state, serverNow: Math.floor(Date.now() + slowBy - roundTrip / 2) }; },
    signal: async value => { if (refuseAddresses && value.kind === "ice") throw new RoomApiError("room_full", 409); sent.push(value); return { cursor: 0 }; },
    poll: async cursor => ({ signals: inbox.filter(item => item.id > cursor), cursor: inbox.length, serverNow: Date.now(), resetRequired: false }),
    capture: async () => { calls.capture++; return state.capture!; }, ack: async capture => { calls.ack++; if (cancelDuringAck) { state.capture = { ...capture, state: "aborted" }; throw new RoomApiError("state_conflict", 409); } return capture; },
    prepare: unused, commit: unused, abort: unused, control: unused,
  };
  if (guest) inbox.push({ id: 1, messageId: crypto.randomUUID(), fromMemberId: MEMBER_A, toMemberId: MEMBER_B, connectionEpoch: EPOCH, kind: "sdp", createdAt: Date.now(), payload: JSON.stringify({ type: "offer", sdp: "offer", rosterRevision: 1, toConnectionEpoch: EPOCH }) });
  const peer = new Peer(early); let journalNow = (): number => NaN;
  const engine = new RoomEngineV2({ initial: state, scope: { kind: "device" }, iceServers: [], api, openJournal: async now => { journalNow = now; return memoryJournal().journal; }, createPeer: () => peer as unknown as RTCPeerConnection,
    readiness: async () => true, captureShot: async () => { shots.push({ states: calls.state, captures: calls.capture, at: Date.now() }); throw new Error("stop_here"); }, commitRemoteFrame: async () => {},
    onState() {}, onStatus: value => statuses.push(value), onRemoteStream() {}, onError: error => errors.push(error) });
  t.after(() => engine.close());
  await engine.start({ getVideoTracks: () => [] } as unknown as MediaStream);
  if (guest) peer.ondatachannel?.({ channel: peer.channel });
  const hello = () => peer.channel.onmessage?.({ data: encodeEnvelope({ roomId: ROOM_ID, sessionId: SESSION_ID, memberId: guest ? MEMBER_A : MEMBER_B, connectionEpoch: EPOCH, rosterRevision: 1, seq: 1 }, "hello", { peerEpoch: EPOCH }) });
  return { engine, peer, state, sent, errors, statuses, shots, calls, journalNow: () => journalNow(), answer(value: () => Promise<never>) { answer = value; }, skip(ms: number) { skew += ms; }, async connect() { hello(); await until(() => engine.peerReadiness.every(item => item.connected)); } };
}
const refused = (statuses: RoomV2Status[]) => statuses.some(status => status.kind === "recovery-required" && status.reason === "clock_sync_unreliable");

test("a slow access check still takes every shot on time", async () => {
  const capture = { ...captureFixture(), fireAt: 30000, intervalMs: 2500 }, shots: number[] = [], events: CaptureProgress[] = [];
  let now = 10000;
  await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { now += 900; return true; },
    capture: async () => { shots.push(now); now += 1200; }, onProgress: event => events.push(event) }).run(capture);
  assert.deepEqual(shots, [30000, 32500]); assert.equal(events.at(-1)?.kind, "capture-complete");
});

test("a busy phone's photo is still taken when it's up to a second late, and the round goes on", async () => {
  for (const [late, taken, end] of [[900, [30900, 32500], "capture-complete"], [1100, [], "capture-incomplete"]] as const) {
    const shots: number[] = [], events: CaptureProgress[] = []; let now = 10000, first = true;
    await new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { if (first) now = 30000 + late; first = false; return true; },
      capture: async () => { shots.push(now); }, onProgress: event => events.push(event) }).run({ ...captureFixture(), fireAt: 30000, intervalMs: 2500 });
    assert.deepEqual(shots, taken); assert.equal(events.at(-1)?.kind, end);
  }
});

test("the next shot doesn't wait for the last photo to be shared, and one that can't be shared doesn't end the round", async () => {
  const capture = { ...captureFixture(), fireAt: 30000, intervalMs: 2500 }, shots: number[] = [], events: CaptureProgress[] = [];
  let now = 10000, refuse!: (error: Error) => void;
  const running = new CaptureRunner({ journal: memoryJournal().journal, expiresAt: 90000, now: () => now, wait: async ms => { now += ms; }, authorised: async () => { now += 900; return true; }, onProgress: event => events.push(event),
    capture: async (_, index) => { shots.push(now); now += 500; return () => index ? Promise.resolve() : new Promise<void>((_, reject) => { refuse = reject; }); } }).run(capture);
  await until(() => events.some(event => event.kind === "shot-saved")); assert.deepEqual(shots, [30000, 32500]);
  assert(!events.some(event => event.kind === "capture-complete" || event.kind === "capture-incomplete"));
  refuse(new Error("unavailable")); await running;
  assert.deepEqual(events.filter(event => event.kind === "shot-saved").map(event => event.index), [1]);
  assert.deepEqual(events.at(-1), { kind: "capture-incomplete", captureId: capture.captureId, shotId: "second", reason: "unavailable" });
});

test("a round is accepted when requests are slow, and refused only when they're too slow to match the clocks", async t => {
  for (const [roundTrip, accepted] of [[800, true], [1500, false]] as const) {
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

test("each shot waits for one access check, not two", async t => {
  const f = await room(t); await f.connect();
  f.state.capture = { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt: Date.now() + 2100 };
  await f.engine.refresh(); const before = { ...f.calls };
  await until(() => f.shots.length === 1);
  const { states, captures } = f.shots[0]; assert.deepEqual({ states, captures }, { states: before.state + 1, captures: before.capture });
});

test("a slow or failed check doesn't cost the photo, but losing access or 15 seconds without an answer does", async t => {
  const silence = () => new Promise<never>(() => {}), fail = (code: "unavailable" | "access_denied", status: number) => async () => { throw new RoomApiError(code, status); };
  for (const [name, answer, quiet, taken] of [["slow", silence, 4000, 1], ["failed", fail("unavailable", 503), 4000, 1], ["removed", fail("access_denied", 403), 4000, 0], ["offline", silence, 15000, 0]] as const) {
    const f = await room(t); await f.connect(); const fireAt = Date.now() + quiet + 700;
    f.state.capture = { ...captureFixture(), shotIds: ["only"], profile: { ...captureFixture().profile, shotsPerMember: 1 }, fireAt };
    await f.engine.refresh(); f.answer(answer); f.skip(quiet);
    await until(() => f.statuses.some(status => status.kind === "capture-incomplete"));
    assert.equal(f.shots.length, taken, name); if (taken) assert(f.shots[0].at >= fireAt && f.shots[0].at <= fireAt + 250, `${name}: ${f.shots[0].at - fireAt} ms after the time`);
  }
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
    const f = await room(t, { guest }); await until(() => f.sent.length > 0); await tick();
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

test("an address the server has no room for isn't shown as an error", async t => {
  const f = await room(t, { refuseAddresses: true }); f.peer.find("host"); await tick();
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
