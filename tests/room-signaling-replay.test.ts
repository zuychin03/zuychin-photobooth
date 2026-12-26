import assert from "node:assert/strict";
import test from "node:test";
import { RoomEngineV2, type RoomV2Status } from "../lib/rtc/engine-v2";
import { encodeEnvelope } from "../lib/rtc/protocol";
import { RoomApiError, type RoomApi } from "../lib/rtc/signaling-v2";
import type { RoomSignal, RoomSignalInput, RoomState } from "../lib/server/room-contract";
import { EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, memoryJournal } from "./helpers/room-fixture";
const THIRD = "77777777-7777-4777-8777-777777777777", FOURTH = "88888888-8888-4888-8888-888888888888";
async function until(ready: () => boolean) { for (const end = performance.now() + 10000; !ready() && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 5)); assert(ready()); }
class Channel { label = "photobooth-v2"; ordered = true; readyState = "open"; bufferedAmount = 0; onmessage: ((event: { data: string }) => void) | null = null; close() {} send() {} }
class Peer {
  signalingState = "stable"; remoteDescription: RTCSessionDescriptionInit | null = null;
  descriptions: RTCSessionDescriptionInit[] = []; candidates: RTCIceCandidateInit[] = []; closed = false; refuseAddresses = false; connectionState = "new"; onconnectionstatechange: (() => void) | null = null;
  remoteGate?: Promise<void>; addressGate?: Promise<void>; channel = new Channel(); onicecandidate: ((event: { candidate: null }) => void) | null = null;
  createDataChannel() { return this.channel as unknown as RTCDataChannel; }
  async createOffer() { return { type: "offer" as const, sdp: "fixture-offer" }; }
  async createAnswer() { return { type: "answer" as const, sdp: "fixture-answer" }; }
  async setLocalDescription(value: RTCSessionDescriptionInit) { this.signalingState = value.type === "offer" ? "have-local-offer" : "stable"; this.onicecandidate?.({ candidate: null }); }
  async setRemoteDescription(value: RTCSessionDescriptionInit) {
    if (value.type === "answer" && this.signalingState !== "have-local-offer") throw new Error("duplicate_answer_in_stable");
    this.descriptions.push(value); await this.remoteGate; await this.unlessClosed(); this.remoteDescription = value; this.signalingState = value.type === "offer" ? "have-remote-offer" : "stable";
  }
  async addIceCandidate(value: RTCIceCandidateInit) { if (this.refuseAddresses) throw new Error("Unknown ufrag"); this.candidates.push(value); await this.addressGate; await this.unlessClosed(); }
  // Chrome does this too: a call that was still running when its connection closed never gets an answer.
  private async unlessClosed() { if (this.closed) await new Promise(() => {}); }
  close() { this.closed = true; }
  fail() { this.connectionState = "failed"; this.onconnectionstatechange?.(); }
}
function setup(guest = false) {
  let state: RoomState = { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: guest ? MEMBER_B : MEMBER_A, selfRole: guest ? "B" : "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + 60000, serverNow: Date.now(), capture: null, members: [{ id: MEMBER_A, role: "A", displayName: "Host", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "Guest", status: "admitted", connectionEpoch: EPOCH }] };
  const peers: Peer[] = [], messages: RoomSignal[] = [], sent: RoomSignalInput[] = [], errors: string[] = []; let polls = 0, opened = 0, floor = 0, stateReads = 0, pageSize = 16, offline = false, loseSignals = 0; const renewals: boolean[] = [], tries: string[] = []; const statuses: RoomV2Status[] = [];
  const unused = async (): Promise<never> => { throw new Error("unused"); };
  const api: RoomApi = { state: async renew => { stateReads++; renewals.push(Boolean(renew)); if (offline) throw new RoomApiError("room_unreachable", 0); return state; }, signal: async value => { tries.push(value.messageId); if (loseSignals-- > 0) throw new RoomApiError("room_unreachable", 0); sent.push(value); return { cursor: 0 }; }, poll: async cursor => { polls++; const signals = messages.filter(item => item.id > cursor).slice(0, pageSize); const page = { signals, cursor: signals.at(-1)?.id ?? Math.max(messages.at(-1)?.id ?? 0, floor), serverNow: Date.now(), resetRequired: cursor < floor }; await pollGate; return page; }, capture: unused, prepare: unused, ack: unused, commit: unused, abort: unused, control: unused };
  let gate: Promise<void> | undefined, pollGate: Promise<void> | undefined;
  const engine = new RoomEngineV2({ initial: state, scope: { kind: "device" }, iceServers: [], api, openJournal: async () => { opened++; return memoryJournal().journal; }, createPeer: () => { const peer = new Peer(); peer.remoteGate = gate; peers.push(peer); return peer as unknown as RTCPeerConnection; }, readiness: async () => false, captureShot: unused, saveShot: async () => {}, commitRemoteFrame: async () => {}, onState() {}, onStatus(value) { statuses.push(value); }, onRemoteStream() {}, onError: error => errors.push(error) });
  const signal = (payload: object, from = guest ? MEMBER_A : MEMBER_B, kind: "sdp" | "ice" = "sdp", messageId = crypto.randomUUID()) => {
    const value: RoomSignal = { id: messages.length + 1, messageId, fromMemberId: from, toMemberId: state.selfId, connectionEpoch: EPOCH, kind, createdAt: Date.now(), payload: JSON.stringify(payload) }; messages.push(value); return value;
  };
  return { engine, peers, messages, sent, errors, signal, statuses, renewals, tries, offline(value: boolean) { offline = value; }, loseSignals(value: number) { loseSignals = value; }, pageSize(value: number) { pageSize = value; }, get polls() { return polls; }, get stateReads() { return stateReads; }, floor(value: number) { floor = value; }, get opened() { return opened; }, get state() { return state; }, setState(value: RoomState) { state = value; }, gate(value?: Promise<void>) { gate = value; }, pollGate(value: Promise<void>) { pollGate = value; } };
}
const stream = { getVideoTracks: () => [] } as unknown as MediaStream;
const renewed = (state: RoomState): RoomState => ({ ...state, connectionEpoch: FOURTH, members: state.members.map(member => member.id === state.selfId ? { ...member, connectionEpoch: FOURTH } : member) });
test("duplicate SDP answers are idempotent, a bad row does not discard later ICE, and journal factory opens lazily", async () => {
  const f = setup(); assert.equal(f.opened, 0);
  const payload = { type: "answer", sdp: "answer-1", rosterRevision: 1, toConnectionEpoch: EPOCH };
  f.signal(payload); f.signal(payload); f.signal({ ...payload, sdp: "changed-without-new-epoch" });
  f.signal({ candidate: "fixture-candidate", rosterRevision: 1, toConnectionEpoch: EPOCH }, MEMBER_B, "ice");
  try {
    await f.engine.start(stream); await until(() => f.peers[0]?.candidates.length === 1);
    assert.equal(f.opened, 1); assert.equal(f.peers[0].descriptions.length, 1); assert.deepEqual(f.errors, ["unexpected_renegotiation"]);
    assert.equal(JSON.parse(f.sent[0].payload).rosterRevision, 1); assert.equal(JSON.parse(f.sent[0].payload).toConnectionEpoch, EPOCH);
  } finally { f.engine.close(); }
});
test("admission from two to three to four peers ignores retained SDP and ICE from older roster revisions", async () => {
  const f = setup();
  f.signal({ type: "answer", sdp: "old-answer", rosterRevision: 1, toConnectionEpoch: EPOCH });
  try {
    await f.engine.start(stream); await until(() => f.peers[0]?.descriptions.length === 1);
    for (const [id, role] of [[THIRD, "C"], [FOURTH, "D"]] as const) {
      const revision = f.state.rosterRevision + 1, previousCount = f.peers.length;
      f.setState({ ...f.state, rosterRevision: revision, members: [...f.state.members, { id, role, displayName: role, status: "admitted", connectionEpoch: EPOCH }] });
      f.signal({ candidate: "stale-ice", rosterRevision: revision - 1, toConnectionEpoch: EPOCH }, MEMBER_B, "ice");
      f.signal({ type: "answer", sdp: "wrong-recipient-epoch", rosterRevision: revision, toConnectionEpoch: FOURTH });
      for (const member of f.state.members.slice(1)) f.signal({ type: "answer", sdp: `fresh-${revision}-${member.role}`, rosterRevision: revision, toConnectionEpoch: EPOCH }, member.id);
      await f.engine.refresh(); await until(() => f.peers.slice(previousCount).every(peer => peer.descriptions.length === 1));
      for (const peer of f.peers.slice(previousCount)) { assert.match(peer.descriptions[0].sdp!, new RegExp(`^fresh-${revision}`)); assert.equal(peer.candidates.length, 0); }
    }
    assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});
test("closing during remote SDP application cannot emit a late answer", async () => {
  const f = setup(true); let resolve!: () => void; f.gate(new Promise<void>(done => { resolve = done; }));
  f.signal({ type: "offer", sdp: "offer", rosterRevision: 1, toConnectionEpoch: EPOCH });
  await f.engine.start(stream); await until(() => f.peers[0]?.descriptions.length === 1);
  f.engine.close(); resolve(); await new Promise(done => setTimeout(done, 10)); assert.equal(f.sent.length, 0); assert.deepEqual(f.errors, []);
});

test("Reconnect works in the middle of using the other side's answer or address", async () => {
  for (const during of ["answer", "address"]) {
    const f = setup(), answer = { type: "answer", sdp: "answer-1", rosterRevision: 1, toConnectionEpoch: EPOCH }; let resolve!: () => void; const gate = new Promise<void>(done => { resolve = done; });
    if (during === "answer") f.gate(gate);
    try {
      await f.engine.start(stream); await until(() => f.peers.length === 1); if (during === "address") f.peers[0].addressGate = gate;
      f.signal(answer); f.signal({ candidate: "candidate-1", rosterRevision: 1, toConnectionEpoch: EPOCH }, MEMBER_B, "ice");
      await until(() => during === "answer" ? f.peers[0].descriptions.length === 1 : f.peers[0].candidates.length === 1);
      f.gate(undefined); await f.engine.reconnect(); resolve(); f.signal({ ...answer, sdp: "answer-2" });
      await until(() => f.peers[1]?.descriptions.length === 1); assert.deepEqual(f.errors, []);
    } finally { f.engine.close(); }
  }
});

test("ended or removed projections close peers before any controller persistence callback can drain", async () => {
  for (const removed of [false, true]) {
    const f = setup(); await f.engine.start(stream);
    f.setState(removed ? { ...f.state, selfRole: null, members: f.state.members.map(member => member.id === MEMBER_A ? { ...member, status: "removed", role: null } : member) } : { ...f.state, status: "ended" });
    await f.engine.refresh(); assert(f.peers.every(peer => peer.closed)); assert(f.engine.peerReadiness.every(peer => !peer.connected)); f.engine.close();
  }
});
test("a new peer epoch rewinds an offer polled before the corresponding state update", async () => {
  const f = setup(true);
  const offer = f.signal({ type: "offer", sdp: "renewed-offer", rosterRevision: 1, toConnectionEpoch: EPOCH }); offer.connectionEpoch = THIRD;
  try {
    await f.engine.start(stream); await until(() => f.polls >= 1); assert.equal(f.peers[0].descriptions.length, 0);
    f.setState({ ...f.state, members: f.state.members.map(member => member.id === MEMBER_A ? { ...member, connectionEpoch: THIRD } : member) });
    await f.engine.refresh(); await until(() => f.peers[1]?.descriptions.length === 1);
    assert.equal(f.peers[1].descriptions[0].sdp, "renewed-offer"); assert(f.peers[0].closed);
    assert.equal(JSON.parse(f.sent.at(-1)!.payload).toConnectionEpoch, THIRD); assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});


test("SQL-shaped reset floor revalidates authority and still processes current SDP and ICE in that page", async () => {
  const f = setup(); f.floor(1);
  f.signal({ type: "answer", sdp: "expired-recipient", rosterRevision: 1, toConnectionEpoch: THIRD });
  f.signal({ type: "answer", sdp: "current-answer", rosterRevision: 1, toConnectionEpoch: EPOCH });
  f.signal({ candidate: "current-ice", rosterRevision: 1, toConnectionEpoch: EPOCH }, MEMBER_B, "ice");
  try {
    await f.engine.start(stream); await until(() => f.peers[0]?.candidates.length === 1);
    assert(f.stateReads >= 2); assert.deepEqual(f.peers[0].descriptions.map(value => value.sdp), ["current-answer"]);
    assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});


for (const during of ["its request", "a reset", "an earlier message"] as const) test(`a skipped offer is read again when news of the peer's new connection comes during ${during}`, async () => {
  const f = setup(true); let go!: () => void; const held = new Promise<void>(done => { go = done; });
  const renewed = () => f.setState({ ...f.state, members: f.state.members.map(member => member.id === MEMBER_A ? { ...member, connectionEpoch: FOURTH } : member) });
  f.signal({ type: "offer", sdp: "renewed-offer", rosterRevision: 1, toConnectionEpoch: EPOCH }).connectionEpoch = FOURTH;
  if (during === "an earlier message") {
    f.setState({ ...f.state, members: [...f.state.members, { id: THIRD, role: "C", displayName: "C", status: "admitted", connectionEpoch: EPOCH }] });
    f.gate(held); f.signal({ type: "answer", sdp: "answer", rosterRevision: 1, toConnectionEpoch: EPOCH }, THIRD);
  }
  try {
    await f.engine.start(stream); await until(() => f.polls >= 1);
    if (during === "a reset") { f.floor(2); renewed(); }
    else {
      if (during === "its request") { f.pollGate(held); const asked = f.polls; await until(() => f.polls > asked); } else await until(() => f.peers[1].descriptions.length === 1);
      renewed(); await f.engine.refresh(); go();
    }
    await until(() => f.peers.at(-1)!.descriptions[0]?.sdp === "renewed-offer");
    assert.equal(f.peers[0].descriptions.length, 0); assert.deepEqual(f.errors, []); assert(!f.statuses.some(status => status.kind === "recovery-required"));
  } finally { f.engine.close(); }
});
test("an expected epoch reset remains expected across every paginated floor page", async () => {
  const f = setup(); f.pageSize(1); f.floor(2);
  f.setState({ ...f.state, connectionEpoch: THIRD, members: f.state.members.map(member => member.id === MEMBER_A ? { ...member, connectionEpoch: THIRD } : member) });
  f.signal({ type: "answer", sdp: "new-answer", rosterRevision: 1, toConnectionEpoch: THIRD });
  f.signal({ candidate: "new-ice", rosterRevision: 1, toConnectionEpoch: THIRD }, MEMBER_B, "ice");
  try {
    await f.engine.start(stream); await until(() => f.peers[0]?.candidates.length === 1);
    assert(f.polls >= 2); assert(!f.statuses.some(status => status.kind === "recovery-required" && status.reason === "signalling_expired"));
  } finally { f.engine.close(); }
});
test("a room-wide floor hint cannot declare an already authenticated connected peer expired", async () => {
  const f = setup(); f.floor(1);
  try {
    await f.engine.start(stream);
    f.peers[0].channel.onmessage?.({ data: encodeEnvelope({ roomId: ROOM_ID, sessionId: SESSION_ID, memberId: MEMBER_B, connectionEpoch: EPOCH, rosterRevision: 1, seq: 1 }, "hello", { peerEpoch: EPOCH }) });
    await until(() => f.polls >= 1);
    assert(f.engine.peerReadiness.every(peer => peer.connected));
    assert(!f.statuses.some(status => status.kind === "recovery-required" && status.reason === "signalling_expired"));
  } finally { f.engine.close(); }
});

const offer = (sdp: string) => ({ type: "offer", sdp, rosterRevision: 1, toConnectionEpoch: EPOCH });
test("Reconnect pressed while offline still gets a new connection once the internet is back", async () => {
  const f = setup();
  try {
    await f.engine.start(stream); f.offline(true); await assert.rejects(f.engine.reconnect(), /room_unreachable/);
    f.offline(false); await f.engine.refresh(); await f.engine.refresh(); assert.deepEqual(f.renewals, [true, true, true, false]);
  } finally { f.engine.close(); }
});
test("an offer is only ever used once, even when older messages are read again", async () => {
  const f = setup(true); f.setState({ ...f.state, members: [...f.state.members, { id: THIRD, role: "C", displayName: "C", status: "admitted", connectionEpoch: EPOCH }] });
  f.signal(offer("first"));
  try {
    await f.engine.start(stream); await until(() => f.peers[0].descriptions.length === 1);
    f.peers[0].fail(); await f.engine.refresh(); const host = f.peers.at(-1)!;
    // Somebody else's new connection makes this device read everything again.
    f.setState({ ...f.state, members: f.state.members.map(member => member.id === THIRD ? { ...member, connectionEpoch: FOURTH } : member) });
    f.signal(offer("second")); await f.engine.refresh(); await until(() => host.descriptions.length > 0);
    assert.deepEqual(host.descriptions.map(value => value.sdp), ["second"]); assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});
test("a new offer replaces a connection the other side has already given up on", async () => {
  const f = setup(true); f.signal(offer("first"));
  try {
    await f.engine.start(stream); await until(() => f.sent.length === 1); const second = f.signal(offer("second"));
    await until(() => f.sent.length === 2); assert(f.peers[0].closed); assert.equal(f.peers.length, 2); assert.deepEqual(f.peers[1].descriptions.map(value => value.sdp), ["second"]);
    assert.deepEqual(f.sent.map(value => value.messageId), [f.messages[0].messageId, second.messageId], "an answer carries its offer's id"); assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});
test("an answer to an offer this device has given up on is ignored", async () => {
  const f = setup(), answer = (sdp: string, id: string) => f.signal({ ...offer(sdp), type: "answer" }, MEMBER_B, "sdp", id as ReturnType<typeof crypto.randomUUID>);
  try {
    await f.engine.start(stream); await until(() => f.sent.length === 1); f.peers[0].fail(); await f.engine.refresh(); await until(() => f.sent.length === 2);
    answer("late", f.sent[0].messageId); answer("current", f.sent[1].messageId);
    await until(() => f.peers[1].descriptions.length > 0); assert.deepEqual(f.peers[1].descriptions.map(value => value.sdp), ["current"]); assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});
test("an offer that got lost is sent again as the same message, and an address that can't be used isn't an error", async () => {
  const f = setup(); f.loseSignals(1);
  try {
    await f.engine.start(stream); await until(() => f.sent.length === 1); assert.deepEqual(f.tries, [f.sent[0].messageId, f.sent[0].messageId]);
    f.peers[0].refuseAddresses = true; const asked = f.polls; f.signal({ ...offer("answer"), type: "answer" }); f.signal({ candidate: "old", rosterRevision: 1, toConnectionEpoch: EPOCH }, MEMBER_B, "ice");
    await until(() => f.polls > asked + 1); assert.equal(f.peers[0].descriptions.length, 1); assert.deepEqual(f.errors, []);
  } finally { f.engine.close(); }
});
// The room's clock stands still in these tests, so only the device's own timers move.
const passing = (t: { mock: { timers: { enable(options: { apis: ("setTimeout" | "Date")[]; now: number }): void; tick(ms: number): void } } }) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  return async (ms: number) => { for (let left = ms; left > 0; left -= 250) { t.mock.timers.tick(Math.min(250, left)); for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); } };
};
test("a device whose offer or answer can't be sent gets a new connection, because nobody would try again", async t => {
  for (const guest of [false, true]) {
    const f = setup(guest), pass = passing(t); if (guest) f.signal(offer("first")); f.loseSignals(5);
    try {
      const started = f.engine.start(stream); await pass(500); await started; await pass(16000);
      assert.equal(f.tries.length, 5); f.setState(renewed(f.state)); await pass(5500);
      assert.equal(f.renewals.filter(Boolean).length, 2, guest ? "answer" : "offer"); assert.equal(f.peers.length, 2);
      if (!guest) assert.equal(f.sent.length, 1);
      assert.deepEqual(f.errors, []);
    } finally { f.engine.close(); t.mock.timers.reset(); }
  }
});
test("so does one whose connection failed before its answer got out, but not one the other side has the answer of", async t => {
  for (const lost of [true, false]) {
    const f = setup(true), pass = passing(t); f.signal(offer("first")); if (lost) f.loseSignals(99);
    try {
      const started = f.engine.start(stream); await pass(500); await started; await pass(4000);
      f.peers[0].fail(); await pass(5500); assert.equal(f.renewals.filter(Boolean).length, lost ? 2 : 1);
    } finally { f.engine.close(); t.mock.timers.reset(); }
  }
});
test("a connection that neither works nor fails is made again after a minute, but nobody waits for a camera that's off like that", async t => {
  for (const answered of [true, false]) {
    const f = setup(), pass = passing(t);
    try {
      const started = f.engine.start(stream); await pass(500); await started; if (answered) f.signal({ ...offer("answer"), type: "answer" });
      await pass(75000); assert(f.statuses.some(status => status.kind === "recovery-required" && status.reason === (answered ? "connection_timeout" : "camera_off")));
      assert.equal(f.renewals.filter(Boolean).length, answered ? 2 : 1);
    } finally { f.engine.close(); t.mock.timers.reset(); }
  }
});

test("an offer that comes after the first minute is still answered, without asking for one every second", async t => {
  const f = setup(true), pass = passing(t);
  try {
    const started = f.engine.start(stream); await pass(500); await started; await pass(62000); const asked = f.polls; await pass(30000); assert(f.polls - asked >= 4 && f.polls - asked <= 7, String(f.polls - asked));
    assert.equal(f.statuses.filter(status => status.kind === "recovery-required").length, 1, "the page hears once that the camera seems to be off");
    f.signal(offer("late")); await pass(6500); assert.equal(f.sent.length, 1); assert.equal(f.renewals.filter(Boolean).length, 1);
    const quick = f.polls; await pass(10000); assert(f.polls - quick >= 8, "and then the connection is made as quickly as ever");
  } finally { f.engine.close(); t.mock.timers.reset(); }
});
test("someone who couldn't ask for messages for a minute starts over, because an offer may have come and gone", async t => {
  const f = setup(true), pass = passing(t); let open!: () => void;
  try {
    const started = f.engine.start(stream); await pass(500); await started; f.pollGate(new Promise<void>(done => { open = done; })); await pass(62000); assert.equal(f.renewals.filter(Boolean).length, 1);
    open(); await pass(6000); assert.equal(f.renewals.filter(Boolean).length, 2);
  } finally { f.engine.close(); t.mock.timers.reset(); }
});
