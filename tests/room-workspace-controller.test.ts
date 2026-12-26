import assert from "node:assert/strict";
import { createStoryPlan } from "../lib/stories/model";
import test from "node:test";
import { createProject, type PhotoProject } from "../lib/projects/model";
import { RoomWorkspaceController, type RoomWorkspaceDependencies } from "../lib/rtc/workspace-controller";
import type { RoomWorkspaceStore, RoomRound } from "../lib/rtc/workspace-store";
import type { RoomEngineV2Options } from "../lib/rtc/engine-v2";
import { RoomApiError, type RoomApi } from "../lib/rtc/signaling-v2";
import type { TransferManifest } from "../lib/rtc/protocol";
import { ROOM_LIMITS, type RoomState, type RoomCaptureProposal } from "../lib/server/room-contract";
import { initialRecipeCommit, RecipeCoordinator, type RecipeProposal } from "../lib/rtc/recipe-v2";
import { EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, captureFixture } from "./helpers/room-fixture";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(ready: () => boolean) { for (const end = performance.now() + 10000; !ready() && performance.now() < end;) await new Promise(resolve => setTimeout(resolve, 2)); assert(ready()); }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
/** Both steps of a photo, as the engine does them. */
const shoot = async (options: RoomEngineV2Options, capture: ReturnType<typeof captureFixture>, index: number) => { const blob = await options.captureShot(capture, index); if (blob) await options.saveShot(capture, index, blob); return blob; };
function fixture(guest = false) {
  const members: RoomState["members"] = [{ id: MEMBER_A, role: "A", displayName: "Host", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "Guest", status: "admitted", connectionEpoch: EPOCH }];
  let state: RoomState = { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: guest ? MEMBER_B : MEMBER_A, selfRole: guest ? "B" : "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + 7200000, serverNow: Date.now(), members, capture: null };
  let project = createProject({ id: "fixture-room-draft", mode: "duo", role: guest ? "B" : "A", participants: members.map(member => ({ id: member.id, role: member.role! })) });
  let peerConnected = true, failStart = false, offline = false, engineNow: number | null = null;
  let failSave = false, failFrame = false, failShare = false, failAcceptance = false, captures = 0, commitCalls = 0, closedStore = false;
  let savedRound: RoomRound | null = null, lastRound: RoomRound | null = null, failLoad = false, unqueued: number[] = [], cameraGate: Promise<void> | null = null, frameGate: Promise<void> | null = null, shareGate: Promise<void> | null = null;
  let roundOrder: PhotoProject["sourceOrder"] | undefined;
  const savedOriginals = new Map<number, Blob>(), savedFrameReads: { role: string; index: number }[] = [];
  const proposals: RoomCaptureProposal[] = [], wanted: (() => boolean)[] = [];
  const saved: Blob[] = [], shared: Blob[] = [], duplicates: string[] = [], accepted: number[] = [], acceptedRounds: (string | undefined)[] = [], recipeWrites: number[] = [];
  let saveGate: Promise<void> | undefined, startGate: Promise<void> | undefined, openGate: Promise<void> | undefined, prepareGate: Promise<void> | undefined, commitGate: Promise<void> | undefined, abortGate: Promise<void> | undefined, reconnectGate: Promise<void> | undefined;
  const aborts: string[] = [], designsSent: string[] = [], editsSent: RecipeProposal[] = [], asked = { state: 0 };
  let others: { id: string; connected: boolean }[] | null = null, denied = false, refuseRound: Error | null = null;
  const engines: { options: RoomEngineV2Options; closed: boolean }[] = [];
  const unused = async (): Promise<never> => { throw new Error("unexpected operation"); };
  const store: RoomWorkspaceStore = {
    loadDraft: async () => ({ project, recipe: null }),
    saveRecipe: async commit => { recipeWrites.push(commit.revision); await saveGate; if (failSave) throw new Error("quota"); project = { ...project, editor: commit.recipe.editor }; return { project, recipe: commit }; },
    saveFrame: async ({ blob }) => { saved.push(blob); await frameGate; if (failFrame) throw new Error("quota"); return "photo"; },
    loadSavedFrame: async (_id, role, index) => { savedFrameReads.push({ role, index }); return savedOriginals.get(index) ?? null; },
    lastRound: async () => lastRound,
    loadRound: async () => { if (failLoad) throw new Error("storage_unavailable"); return savedRound; },
    prepareRound: async (capture, recipe) => { savedRound = { project: { ...project, id: capture.captureId, sourceOrder: roundOrder ?? project.sourceOrder }, capture, recipe, participants: project.participants, initialRecipeHash: recipe.recipeHash }; return savedRound; }, updateRoundRecipe: unused,
    acceptHostSnapshot: async (commit, captureId) => { accepted.push(commit.revision); acceptedRounds.push(captureId); if (failAcceptance) throw new Error("quota"); project = { ...project, editor: commit.recipe.editor }; return { draft: { project, recipe: commit }, round: null }; },
    close: async () => { closedStore = true; },
  };
  const reach = () => { if (offline) throw new RoomApiError("room_unreachable", 0); };
  const api: RoomApi = { state: async () => { asked.state++; if (denied) throw new RoomApiError("access_denied", 403); reach(); return state; }, signal: unused, poll: unused, prepare: unused, capture: unused, ack: unused, commit: unused, abort: unused, control: async action => { if (action !== "end") return unused(); state = { ...state, status: "ended" }; return { ended: true }; } };
  const blob = new Blob(["retained original bytes"], { type: "image/jpeg" });
  const deps: RoomWorkspaceDependencies = {
    api, openStore: async () => { await openGate; return store; }, iceServers: () => [], captureOriginal: async () => { captures++; await cameraGate; return blob; },
    openRepository: async () => ({ duplicate: async id => { duplicates.push(id); return { ...project, id: "editable-copy" }; }, close() {} }),
    createEngine: options => { const engine = { options, closed: false }; engines.push(engine); return {
      start: async () => { await startGate; if (failStart) throw new Error("temporary_start_failure"); }, close: () => { engine.closed = true; }, refresh: async () => { if (denied) throw new RoomApiError("access_denied", 403); reach(); return state; }, reconnect: async () => { await reconnectGate; reach(); },
      commitCapture: async () => { commitCalls++; await commitGate; if (commitCalls === 1) throw new Error("offline"); return state.capture!; }, prepareCapture: async (proposal, stillWanted) => { proposals.push(proposal); wanted.push(stillWanted!); await prepareGate; if (refuseRound) throw refuseRound; return { ...captureFixture(), ...proposal, state: "prepared" }; }, abortCapture: async captureId => { aborts.push(captureId); await abortGate; return { ...captureFixture(), captureId, state: "aborted" }; },
      sendRecipeCommit(commit, id) { designsSent.push(`${id}:${commit.revision}`); }, sendRecipeProposal(proposal) { editsSent.push(proposal); }, requestCapture() {},
      unqueued: async (_capture, saved) => saved.filter(index => unqueued.includes(index)),
      sendSavedFrame: async (_capture, _index, value) => { shared.push(value); await shareGate; if (failShare) throw new Error("journal_quota"); },
      get peerReadiness() { return others ? others.map(item => ({ member: { ...members[0], id: item.id }, connected: item.connected })) : [{ member: members[guest ? 0 : 1], connected: peerConnected }]; }, get serverNow() { return engineNow; },
    }; },
  };
  const controller = new RoomWorkspaceController(state, { kind: "device" }, deps);
  const connect = () => controller.connect({ readyState: 2, paused: false } as HTMLVideoElement, {} as MediaStream);
  return { controller, connect, engines, blob, saved, shared, duplicates, accepted, acceptedRounds, recipeWrites, store, api, proposals, wanted, aborts, designsSent, editsSent, asked, savedOriginals, savedFrameReads,
    roundOrder(value: PhotoProject["sourceOrder"]) { roundOrder = value; },
    failLoad(value: boolean) { failLoad = value; }, unqueued(value: number[]) { unqueued = value; }, cameraGate(value: Promise<void> | null) { cameraGate = value; }, frameGate(value: Promise<void> | null) { frameGate = value; }, shareGate(value: Promise<void> | null) { shareGate = value; }, lastRound(value: RoomRound | null) { lastRound = value; }, savedRound(value: RoomRound | null) { savedRound = value; },
    setState(value: RoomState) { state = value; }, get state() { return state; }, get captures() { return captures; }, get commitCalls() { return commitCalls; }, get closedStore() { return closedStore; },
    others(value: { id: string; connected: boolean }[] | null) { others = value; }, denied(value: boolean) { denied = value; }, refuseRound(value: Error | null) { refuseRound = value; },
    failStart(value: boolean) { failStart = value; }, offline(value: boolean) { offline = value; },
    peerConnected(value: boolean) { peerConnected = value; }, engineNow(value: number | null) { engineNow = value; },
    failSave(value: boolean) { failSave = value; }, failFrame(value: boolean) { failFrame = value; }, failShare(value: boolean) { failShare = value; }, failAcceptance(value: boolean) { failAcceptance = value; },
    saveGate(value?: Promise<void>) { saveGate = value; }, startGate(value?: Promise<void>) { startGate = value; }, openGate(value?: Promise<void>) { openGate = value; },
    prepareGate(value?: Promise<void>) { prepareGate = value; }, commitGate(value?: Promise<void>) { commitGate = value; }, abortGate(value?: Promise<void>) { abortGate = value; }, reconnectGate(value?: Promise<void>) { reconnectGate = value; },
  };
}
test("camera connection waits for storage and cancelled startup cannot reconnect later", async () => {
  const f = fixture(), gate = deferred(); f.openGate(gate.promise);
  const connection = f.connect(); f.controller.disconnect(); gate.resolve(); await connection;
  assert.equal(f.engines.length, 0); await f.connect(); assert.equal(f.engines.length, 1);
  await f.controller.close(); assert(f.closedStore);
});
test("old engine startup and queued callbacks cannot replace a newer connection", async () => {
  const f = fixture(), gate = deferred(); f.startGate(gate.promise);
  const first = f.connect(); await until(() => f.engines.length === 1);
  f.controller.disconnect(); f.startGate(); await f.connect(); gate.resolve(); await first;
  assert(f.controller.getSnapshot().cameraConnected); assert(f.engines[0].closed);
  f.engines[0].options.onError("access_denied"); f.engines[0].options.onState({ ...f.state, status: "ended", serverNow: f.state.serverNow + 1 });
  await tick(); assert.equal(f.controller.getSnapshot().room.status, "open"); assert.equal(f.controller.getSnapshot().error, null);
  await f.controller.close();
});
test("failed originals remain identical across persistence and sharing retries without recapture", async () => {
  const f = fixture(); await f.connect(); const options = f.engines[0].options, capture = captureFixture();
  f.failFrame(true); await assert.rejects(shoot(options, capture, 0), /quota/);
  const recovery = f.controller.getSnapshot().pendingLocalFrames[0]; assert.equal(recovery.persisted, false); assert.equal(f.controller.getLocalRecoveryBlob(recovery.id), f.blob);
  await assert.rejects(f.controller.openEditableCopy(), /unsaved_local/);
  await assert.rejects(f.controller.retryLocalFrames(), /quota/); assert.equal(f.captures, 1);
  f.failFrame(false); f.failShare(true); await assert.rejects(f.controller.retryLocalFrames(), /journal_quota/);
  assert.equal(f.controller.getSnapshot().pendingLocalFrames[0].persisted, true);
  const saves = f.saved.length; f.failShare(false); await f.controller.retryLocalFrames();
  assert.equal(f.saved.length, saves); assert(f.shared.every(blob => blob === f.blob)); assert.equal(f.captures, 1); assert.equal(f.controller.getSnapshot().pendingLocalFrames.length, 0);
  assert.equal(await f.controller.openEditableCopy(), "editable-copy"); assert.deepEqual(f.duplicates, ["fixture-room-draft"]); await f.controller.close();
});
test("a photo that hadn't saved when the room closed can still be saved, and isn't sent anywhere", async () => {
  const f = fixture(); await f.connect(); f.failFrame(true); await assert.rejects(shoot(f.engines[0].options, captureFixture(), 0), /quota/);
  f.setState({ ...f.state, status: "ended", serverNow: f.state.serverNow + 1 }); await f.controller.refresh();
  const press = async () => { await f.controller.action(() => f.controller.retryLocalFrames()); return [f.controller.getSnapshot().pendingLocalFrames.map(frame => frame.persisted), f.controller.getSnapshot().error !== null, f.controller.getSnapshot().status]; };
  const { status } = f.controller.getSnapshot(); assert.match(status, /ended|closed|over/);
  assert.deepEqual(await press(), [[false], true, status]); f.failFrame(false); assert.deepEqual(await press(), [[], false, status]);
  assert.equal(f.saved.at(-1), f.blob); assert.deepEqual(f.shared, []); await f.controller.close();
});
test("failed recipe write blocks replacement, and copy retries the exact pending revision", async () => {
  const f = fixture(); await f.connect(); f.failSave(true);
  await assert.rejects(f.controller.edit({ kind: "shared", patch: { caption: "Retained edit" } }), /quota/);
  await assert.rejects(f.controller.edit({ kind: "shared", patch: { caption: "Lost replacement" } }), /not_ready/);
  await assert.rejects(f.controller.openEditableCopy(), /quota/); assert.deepEqual(f.duplicates, []);
  f.failSave(false); assert.equal(await f.controller.openEditableCopy(), "editable-copy");
  assert.equal(f.controller.getSnapshot().recipe?.recipe.editor.caption, "Retained edit"); assert.deepEqual(f.recipeWrites, [0, 1, 1, 1]); await f.controller.close();
});
test("prepared commit failure remains retryable and no-camera polling consumes no attempt", async () => {
  const f = fixture(); await f.controller.start(); const capture = { ...captureFixture(), state: "prepared" as const };
  f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture }); await f.controller.refresh(); assert.equal(f.commitCalls, 0);
  await f.connect(); await f.controller.refresh(); await tick(); assert.equal(f.commitCalls, 1);
  await f.controller.refresh(); await tick(); assert.equal(f.commitCalls, 2); await f.controller.close();
});
test("a guest who missed some of the host's changes gets the latest design by itself, and a failed save can be retried", async () => {
  const f = fixture(true); await f.connect(); const initial = f.controller.getSnapshot().recipe!, project = f.controller.getSnapshot().draft!;
  const coordinator = new RecipeCoordinator(initial, () => ({ project, hostId: MEMBER_A, members: f.state.members.map(member => ({ id: member.id, role: member.role! })), availableMediaIds: new Set() }));
  const change = (caption: string) => coordinator.commit(MEMBER_A, { schemaVersion: 1, id: crypto.randomUUID(), baseRevision: coordinator.snapshot.revision, edit: { kind: "shared", patch: { caption } } });
  const receive = () => f.engines[0].options.onRecipeCommit!(coordinator.snapshot, f.state.members[0]);
  const design = () => [f.controller.getSnapshot().recipe?.revision, f.controller.getSnapshot().draft?.editor.caption];
  await change("One"); await change("Two"); await change("Three"); await receive();
  assert.deepEqual(design(), [3, "Three"]); assert.deepEqual(f.accepted, [3]); assert.deepEqual(f.duplicates, []);
  await change("Four"); await receive(); assert.deepEqual(design(), [4, "Four"]); assert.deepEqual(f.recipeWrites, [0, 4]);
  const recipe = f.controller.getSnapshot().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash };
  await f.store.prepareRound(capture, recipe); f.setState({ ...f.state, capture }); await f.controller.refresh();
  await change("Five"); await change("Six"); f.failAcceptance(true); await assert.rejects(receive(), /quota/); assert.deepEqual(design(), [4, "Four"]);
  f.failAcceptance(false); await f.controller.retrySave(); assert.deepEqual(design(), [6, "Six"]); assert.deepEqual(f.accepted, [3, 6, 6]); assert.deepEqual(f.acceptedRounds, [undefined, capture.captureId, capture.captureId]); await f.controller.close();
});
test("close waits for in-flight recipe persistence and does not broadcast its late result", async () => {
  const f = fixture(); await f.connect(); const gate = deferred(); f.saveGate(gate.promise);
  const edit = f.controller.edit({ kind: "shared", patch: { caption: "Closing" } }); await until(() => f.recipeWrites.length === 2);
  const closing = f.controller.close(); assert.equal(closing, f.controller.close()); assert.equal(f.closedStore, false);
  gate.resolve(); await assert.rejects(edit, /room_closed/); await closing; assert(f.closedStore);
});

test("queued old-engine room state is discarded after disconnect instead of ending the new session", async () => {
  const f = fixture(); await f.connect(); const gate = deferred(); f.saveGate(gate.promise);
  const edit = f.controller.edit({ kind: "shared", patch: { caption: "Saving" } }); await until(() => f.recipeWrites.length === 2);
  f.engines[0].options.onState({ ...f.state, status: "ended", serverNow: f.state.serverNow + 1 });
  f.controller.disconnect(); await f.connect(); gate.resolve(); await edit; await tick();
  assert.equal(f.controller.getSnapshot().room.status, "open"); assert(f.controller.getSnapshot().cameraConnected); await f.controller.close();
});


test("remote video arriving before hello survives readiness updates until explicit peer disconnect", async () => {
  const f = fixture(); await f.connect(); const stream = {} as MediaStream, options = f.engines[0].options; f.peerConnected(false);
  options.onRemoteStream(f.state.members[1], stream); options.onStatus({ kind: "connecting" });
  assert.equal(f.controller.remoteStreams.get(MEMBER_B), stream);
  const revision = f.controller.getSnapshot().remoteStreamRevision;
  options.onRemoteStream(f.state.members[1], stream); assert.equal(f.controller.getSnapshot().remoteStreamRevision, revision);
  options.onRemoteStream(f.state.members[1], {} as MediaStream); assert.equal(f.controller.getSnapshot().remoteStreamRevision, revision + 1);
  options.onPeerDisconnected!(f.state.members[1]); assert.equal(f.controller.remoteStreams.has(MEMBER_B), false);
  await f.controller.close();
});


test("explicit reconnect restarts a failed engine using only the still-consented stream", async () => {
  const f = fixture(); f.failStart(true); await f.connect(); assert.equal(f.controller.getSnapshot().cameraConnected, false);
  f.failStart(false); await f.controller.reconnect(); assert.equal(f.engines.length, 2); assert(f.controller.getSnapshot().cameraConnected);
  f.controller.disconnect(); await f.controller.reconnect(); assert.equal(f.engines.length, 2); await f.controller.close();
});


test("explicit new round verifies the incomplete project is durable and never overwrites its capture identity", async () => {
  const f = fixture(); await f.connect();
  const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  f.setState({ ...f.state, capture }); await f.controller.refresh();
  assert(await f.engines[0].options.readiness(capture)); await f.controller.refresh();
  const original = f.controller.getSnapshot().round!;
  await assert.rejects(f.controller.capture(), /not_ready/); assert.equal(f.proposals.length, 0);
  f.failLoad(true); await assert.rejects(f.controller.keepIncompleteRoundAndCapture(), /storage_unavailable/); assert.equal(f.proposals.length, 0);
  f.failLoad(false); await f.controller.keepIncompleteRoundAndCapture();
  assert.equal(f.proposals.length, 1); assert.notEqual(f.proposals[0].captureId, original.id);
  assert.equal((await f.store.loadRound(original.id))?.project, original);
  assert.deepEqual(original.sourceOrder, { A: [], B: [], C: [], D: [] });
  await f.controller.close();
});


test("a photo that comes in just as the host goes again doesn't stop the next round", async () => {
  const f = fixture(); await f.connect(); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh();
  const round = (await f.store.loadRound(capture.captureId))!, stored = (revision: number) => f.savedRound({ ...round, project: { ...round.project, revision } });
  stored(round.project.revision - 1); await assert.rejects(f.controller.keepIncompleteRoundAndCapture(), /state_conflict/); assert.equal(f.proposals.length, 0);
  stored(round.project.revision + 1); await f.controller.keepIncompleteRoundAndCapture(); assert.equal(f.proposals.length, 1);
  await f.controller.close();
});


test("a photo saved just before the page closed goes out once the camera is on", async () => {
  const f = fixture(); await f.connect(); f.roundOrder({ A: ["own-0", null, "own-2"], B: ["foreign-0"], C: [], D: [] });
  f.savedOriginals.set(0, f.blob); const last = new Blob(["saved, then the page closed"], { type: "image/jpeg" }); f.savedOriginals.set(2, last);
  const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); assert.deepEqual(f.shared, []);
  f.controller.disconnect(); f.unqueued([1, 2]); await f.connect(); await until(() => f.shared.length > 0); await tick();
  assert.deepEqual(f.shared, [last]); assert.equal(f.controller.getSnapshot().error, null);
  f.controller.disconnect(); f.unqueued([]); await f.connect(); await tick(); assert.equal(f.shared.length, 1);
  await f.controller.close();
});


test("a photo taken just as the camera goes off is kept, and goes out once it's back on", async () => {
  const f = fixture(); await f.connect(); f.roundOrder({ A: ["own-0"], B: [], C: [], D: [] }); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); const before = f.saved.length;
  const gate = deferred(); f.cameraGate(gate.promise); const stopped = assert.rejects(shoot(f.engines[0].options, capture, 0), /room_generation_changed/);
  f.controller.disconnect(); gate.resolve(); await stopped;
  assert.equal(f.saved.length, before + 1); assert.deepEqual(f.controller.getSnapshot().pendingLocalFrames.map(frame => frame.persisted), [true]);
  f.savedOriginals.set(0, f.blob); f.unqueued([0]); await f.connect(); await until(() => f.shared.length > 0); await tick();
  assert.deepEqual(f.shared, [f.blob]); assert.deepEqual(f.controller.getSnapshot().pendingLocalFrames, []);
  await f.controller.close();
});

test("and if the camera was back on before the round was over, it goes out when the round ends", async () => {
  const f = fixture(); await f.connect(); f.roundOrder({ A: ["own-0"], B: [], C: [], D: [] }); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash, fireAt: Date.now() + 5000 };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); const gate = deferred(), start = deferred(); f.cameraGate(gate.promise);
  const stopped = assert.rejects(shoot(f.engines[0].options, capture, 0), /room_generation_changed/); f.controller.disconnect(); gate.resolve(); await stopped; f.savedOriginals.set(0, f.blob); f.unqueued([0]);
  f.startGate(start.promise); const back = f.connect(); await until(() => f.engines.length === 2); const { onStatus } = f.engines[1].options; onStatus({ kind: "capture-committed", capture }); start.resolve(); await back; onStatus({ kind: "connected" }); await tick(); assert.deepEqual(f.shared, []);
  onStatus({ kind: "capture-incomplete", captureId: capture.captureId, reason: "capture_deadline_missed" }); await until(() => f.shared.length > 0); await tick(); assert.deepEqual(f.shared, [f.blob]); assert.deepEqual(f.controller.getSnapshot().pendingLocalFrames, []); await f.controller.close();
});

test("so does one that couldn't go out before the group changed", async () => {
  const { f, members } = await trio(), now = () => f.controller.getSnapshot(); await f.connect(); f.roundOrder({ A: ["own-0"], B: [], C: [], D: [] }); const capture = { ...captureFixture(), recipeHash: now().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh();
  const gate = deferred(); f.cameraGate(gate.promise); const stopped = assert.rejects(shoot(f.engines[0].options, capture, 0), /room_generation_changed/); f.controller.disconnect(); gate.resolve(); await stopped;
  f.setState({ ...f.state, members, rosterRevision: 2, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(now().round, null); assert.equal(now().pendingLocalFrames.length, 1);
  await f.connect(); await until(() => !now().pendingLocalFrames.length); assert.deepEqual(f.shared, [f.blob]); await f.controller.close();
});

test("photos that are sent again after a reload don't hold up the room's news or leaving", async () => {
  const f = fixture(); await f.connect(); f.roundOrder({ A: ["own-0"], B: [], C: [], D: [] }); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); f.controller.disconnect();
  const gate = deferred(); f.shareGate(gate.promise); f.savedOriginals.set(0, f.blob); f.unqueued([0]); await f.connect(); await until(() => f.shared.length > 0);
  f.setState({ ...f.state, locked: true }); const heard = f.controller.refresh(); await tick(); await tick(); const locked = f.controller.getSnapshot().room.locked;
  gate.resolve(); await heard; assert(locked); await f.controller.close();
});


test("a photo saved just before a reload goes out even if the group changed meanwhile", async () => {
  const { f, members } = await trio(), capture = captureFixture(), project = { ...createProject({ id: capture.captureId, mode: "duo", role: "A", participants: members.slice(0, 2).map(member => ({ id: member.id, role: member.role! })) }), sourceOrder: { A: ["own-0"], B: [], C: [], D: [] } };
  f.setState({ ...f.state, members, rosterRevision: 2 }); f.lastRound({ project, capture, participants: project.participants } as unknown as RoomRound); f.savedOriginals.set(0, f.blob); f.unqueued([0]);
  await f.controller.refresh(); await f.connect(); await until(() => f.shared.length === 1); assert.equal(f.controller.getSnapshot().round, null); assert.equal(f.controller.getSnapshot().error, null); await f.controller.close();
});

test("photos left behind go out once everyone is connected, when the camera came back on without the internet", async () => {
  const f = fixture(); await f.connect(); f.roundOrder({ A: ["own-0"], B: [], C: [], D: [] }); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); f.controller.disconnect();
  f.savedOriginals.set(0, f.blob); f.unqueued([0]); f.failShare(true); await f.connect(); await until(() => f.shared.length === 1); await tick(); f.engines[1].options.onStatus({ kind: "connected" }); await until(() => f.shared.length === 2); await tick();
  f.failShare(false); f.engines[1].options.onStatus({ kind: "connected" }); await until(() => f.shared.length === 3); await tick(); f.unqueued([]); f.engines[1].options.onStatus({ kind: "connected" }); await tick(); assert.equal(f.shared.length, 3); assert.equal(f.controller.getSnapshot().error, null); await f.controller.close();
});

test("the next round starting while photos are sent again isn't a failed press", async () => {
  const f = fixture(true), gate = deferred(), now = () => f.controller.getSnapshot(); await f.connect(); f.roundOrder({ A: [], B: ["own-0", "own-1"], C: [], D: [] }); f.savedOriginals.set(0, f.blob); f.savedOriginals.set(1, f.blob); const capture = { ...captureFixture(), recipeHash: now().recipe!.recipeHash };
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); f.shareGate(gate.promise); const press = f.controller.action(() => f.controller.resumeSavedOriginals()); await until(() => f.shared.length === 1);
  f.engines[0].options.onStatus({ kind: "capture-committed", capture: { ...capture, captureId: crypto.randomUUID(), fireAt: Date.now() + 9000 } }); gate.resolve(); await press; assert.equal(now().error, null); assert.match(now().status, /^Everyone's ready/); await f.controller.close();
});

test("reload recovery sends only durable own-role occupied slots and never invokes the camera", async () => {
  const f = fixture(); await f.connect();
  f.roundOrder({ A: ["own-0", null, "own-2"], B: ["foreign-0"], C: [], D: [] });
  f.savedOriginals.set(0, f.blob); const other = new Blob(["second retained original"], { type: "image/jpeg" }); f.savedOriginals.set(2, other);
  const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash };
  assert(await f.engines[0].options.readiness(capture)); f.setState({ ...f.state, capture }); await f.controller.refresh();
  f.failShare(true); await assert.rejects(f.controller.resumeSavedOriginals(), /journal_quota/); assert.equal(f.captures, 0);
  f.failShare(false); await f.controller.resumeSavedOriginals();
  assert.deepEqual(f.savedFrameReads, [{ role: "A", index: 0 }, { role: "A", index: 0 }, { role: "A", index: 2 }]);
  assert.deepEqual(f.shared, [f.blob, f.blob, other]); assert.equal(f.captures, 0); assert.equal(f.controller.getSnapshot().pendingLocalFrames.length, 0);
  f.savedOriginals.delete(0); await assert.rejects(f.controller.resumeSavedOriginals(), /saved_original_missing/);
  await f.controller.close();
});


test("a saved round discovered after startup hydrates without a roster change", async () => {
  const f = fixture(); await f.connect();
  const recipe = f.controller.getSnapshot().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash };
  const round = await f.store.prepareRound(capture, recipe);
  assert.equal(f.controller.getSnapshot().round, null);
  f.setState({ ...f.state, capture }); await f.controller.refresh();
  assert.equal(f.controller.getSnapshot().round?.id, round.project.id);
  await f.controller.close();
});

test("healed peer connections clear only connection errors and preserve failed writes or integrity errors", async () => {
  const f = fixture(); await f.connect(); const callbacks = f.engines[0].options;
  f.peerConnected(false); callbacks.onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert(f.controller.getSnapshot().error);
  f.peerConnected(true); callbacks.onStatus({ kind: "connected" }); assert.equal(f.controller.getSnapshot().error, null);
  await f.controller.action(async () => { throw new Error("storage_quota"); }); const storageError = f.controller.getSnapshot().error;
  f.peerConnected(false); callbacks.onStatus({ kind: "recovery-required", reason: "signalling_expired" });
  f.peerConnected(true); callbacks.onStatus({ kind: "connected" }); await f.controller.refresh();
  assert(storageError); assert.equal(f.controller.getSnapshot().error, storageError);
  callbacks.onError("transfer_integrity"); const integrityError = f.controller.getSnapshot().error;
  callbacks.onStatus({ kind: "connected" }); assert.equal(f.controller.getSnapshot().error, integrityError);
  callbacks.onStatus({ kind: "recovery-required", reason: "recovery_required" });
  callbacks.onStatus({ kind: "connected" }); assert.match(f.controller.getSnapshot().error!, /design changed/);
  await f.controller.close();
});

test("an error from a dropped connection goes once everyone is back, even while a photo is missing", async () => {
  const f = fixture(); await f.connect(); const { options } = f.engines[0], error = () => f.controller.getSnapshot().error;
  for (const code of ["transfer_closed", "transfer_identity"]) {
    f.peerConnected(false); options.onError(code); await f.controller.refresh(); assert(error(), code);
    f.peerConnected(true); await f.controller.refresh(); assert.equal(error(), null, code);
  }
  f.peerConnected(false); options.onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); options.onError("room_unreachable"); assert.match(error()!, /Guest isn't connected/);
  f.peerConnected(true); await f.controller.refresh(); assert.equal(error(), null);
  const recipe = f.controller.getSnapshot().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash }, round = await f.store.prepareRound(capture, recipe);
  f.setState({ ...f.state, capture }); await f.controller.refresh();
  const saved = async (photos: number) => { round.project = { ...round.project, media: Array.from({ length: photos }, () => ({ kind: "photo" })) as unknown as PhotoProject["media"] }; await options.commitRemoteFrame({ capture, manifest: { role: "B", shotId: "first" } as TransferManifest, blob: f.blob }); };
  await saved(3); options.onError("room_unreachable"); assert(error()); await f.controller.refresh(); assert.equal(error(), null, "a photo that nobody has never comes, and the others are asked for again without anyone's help");
  f.offline(true); await f.controller.action(() => f.controller.reconnect()); assert(error()); f.offline(false); await f.controller.refresh(); assert.equal(error(), null); await f.controller.close();
});

test("an error in the background doesn't bring the buttons back while a press is still running", async () => {
  const f = fixture(), gate = deferred(), page = () => f.controller.getSnapshot(); await f.connect();
  const press = f.controller.action(() => gate.promise); assert(page().busy);
  f.peerConnected(false); f.engines[0].options.onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert(page().error); assert(page().busy);
  gate.resolve(); assert(await press); assert.equal(page().busy, false); await f.controller.close();
});

test("a connection error doesn't stay with a host who has nobody left to wait for", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error, status = (reason: string) => f.engines.at(-1)!.options.onStatus({ kind: "recovery-required", reason });
  const alone = () => { f.others([]); f.setState({ ...f.state, members: f.state.members.slice(0, 1), rosterRevision: f.state.rosterRevision + 1, serverNow: f.state.serverNow + 1 }); };
  await f.connect(); f.peerConnected(false); status("peer_disconnected"); await f.controller.refresh(); assert.match(error()!, /Guest isn't connected/);
  alone(); await f.controller.refresh(); assert.equal(error(), null, "they were removed");
  status("authorisation_unavailable"); assert(error()); f.offline(true); await f.controller.refresh().catch(() => undefined); assert(error()); f.offline(false); await f.controller.refresh(); assert.equal(error(), null, "the room answers again");
  f.controller.disconnect(); f.failStart(true); await f.connect(); assert(error()); await f.controller.refresh(); assert(error(), "the camera still isn't connected"); await f.controller.close();
});

test("a check from before the camera came on isn't an error when it gets lost", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const f = fixture(); await f.controller.start(); let lose!: () => void;
  f.api.state = () => new Promise((_, reject) => { lose = () => reject(new RoomApiError("room_unreachable", 0)); }); t.mock.timers.tick(ROOM_LIMITS.statePollMs);
  await f.connect(); lose(); for (let i = 0; i < 10; i++) await tick();
  assert.equal(f.controller.getSnapshot().error, null); await f.controller.close();
});

test("turning the camera on or reconnecting while offline leaves no error once everyone is connected", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error; f.failStart(true); await f.connect(); assert(error());
  await f.controller.refresh(); assert(error(), "the camera still isn't connected");
  f.failStart(false); await f.controller.action(() => f.controller.reconnect()); assert.equal(error(), null);
  f.peerConnected(false); f.offline(true); await f.controller.action(() => f.controller.reconnect()); assert(error());
  f.offline(false); await f.controller.refresh(); assert.equal(error(), null); f.peerConnected(true); await f.controller.refresh(); assert.equal(error(), null); await f.controller.close();
});

test("a page with its camera off drops a failed check's error when the next one works", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const f = fixture(), error = () => f.controller.getSnapshot().error; await f.controller.start();
  f.offline(true); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); assert(error());
  f.offline(false); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); assert.equal(error(), null);
  f.offline(true); await f.controller.action(() => f.controller.reconnect()); assert(error());
  f.offline(false); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); assert.equal(error(), null); await f.controller.close();
});

test("guided rounds freeze four story prompts and a 15-second interval in the capture proposal", async () => {
  const f = fixture(); await f.controller.start(); await f.connect();
  await f.controller.edit({ kind: "shared", patch: { story: createStoryPlan("passing-a-smile", 12) } });
  await f.controller.capture();
  assert.equal(f.proposals.length, 1); assert.equal(f.proposals[0].shotIds.length, 4);
  assert.equal(f.proposals[0].intervalMs, 15000);
  assert.equal(f.proposals[0].recipeHash, f.controller.getSnapshot().recipe?.recipeHash);
  await assert.rejects(f.controller.edit({ kind: "shared", patch: { story: null } }), /not_ready/);
  await f.controller.close();
});

test("a round started straight after the last one waits until the server will take it, and can be cancelled first", async () => {
  await Promise.all(["nothing", "cancel", "cancel, then start again", "camera off"].map(async stop => {
    const f = fixture(); await f.connect();
    // The server refuses one until five seconds after the last photo.
    const last = captureFixture(), allowed = Date.now() + 100, fireAt = allowed - 5000 - last.intervalMs;
    f.setState({ ...f.state, capture: { ...last, fireAt, recipeHash: f.controller.getSnapshot().recipe!.recipeHash } }); await f.controller.refresh();
    const start = () => f.controller.action(() => f.controller.capture());
    await start(); assert(f.controller.getSnapshot().capturing, stop); assert.equal(f.proposals.length, 0, stop);
    if (stop === "camera off") f.controller.disconnect();
    else if (stop !== "nothing") f.controller.cancelCapture();
    assert.equal(f.controller.getSnapshot().capturing, stop === "nothing", stop); assert.equal(f.controller.getSnapshot().error, null, stop);
    if (stop === "cancel, then start again") await start();
    await new Promise(resolve => setTimeout(resolve, 700));
    const starts = stop === "nothing" || stop === "cancel, then start again";
    assert.equal(f.proposals.length, starts ? 1 : 0, stop); assert(!starts || f.proposals[0].fireAt > allowed + 20000, stop);
    await f.controller.close();
  }));
});

test("a round that couldn't reach everyone before the room closes isn't started, and the host is told why", async () => {
  for (const [left, starts] of [[80000, false], [100000, true]] as const) {
    const f = fixture(); await f.connect(); f.setState({ ...f.state, expiresAt: f.state.serverNow + left }); await f.controller.refresh();
    assert.equal(await f.controller.action(() => f.controller.capture()), starts); assert.equal(f.proposals.length, Number(starts));
    const { error, capturing } = f.controller.getSnapshot(); assert.equal(error, starts ? null : "This room closes soon, so there's no time for another round. Start a new room to keep going."); if (!starts) assert.equal(capturing, false);
    await f.controller.close();
  }
});
test("Cancel round works from the moment it's asked for, leaves the last round as it was, and the host can go again", async () => {
  for (const moment of ["while it's being set up", "while the others get ready"]) {
    const f = fixture(), prepare = deferred(), abort = deferred(); await f.connect();
    const recipe = f.controller.getSnapshot().recipe!, last = { ...captureFixture(), recipeHash: recipe.recipeHash };
    await f.store.prepareRound(last, recipe); f.setState({ ...f.state, capture: last }); await f.controller.refresh();
    const settled = (status: string) => { const { capturing, error, round, room, status: now } = f.controller.getSnapshot(); assert.deepEqual({ capturing, error, round: round?.id, capture: room.capture?.captureId, status: now }, { capturing: false, error: null, round: last.captureId, capture: last.captureId, status }, moment); };
    f.prepareGate(prepare.promise); f.abortGate(abort.promise);
    const start = () => f.controller.action(() => f.controller.keepIncompleteRoundAndCapture()), first = start();
    await until(() => f.proposals.length === 1); assert(f.controller.getSnapshot().canCancel, moment);
    if (moment === "while it's being set up") { f.controller.cancelCapture(); settled("Round cancelled."); assert.equal(f.aborts.length, 0); prepare.resolve(); await first; }
    else { prepare.resolve(); await first; f.controller.cancelCapture(); settled("Round cancelled."); }
    await until(() => f.aborts.length === 1); assert.deepEqual(f.aborts, [f.proposals[0].captureId], moment);
    // The others' answers can still arrive. They mustn't start the round, or bring it back.
    const cancelled = { ...last, ...f.proposals[0], state: "prepared" as const };
    f.engines[0].options.onStatus({ kind: "capture-ready", capture: cancelled }); assert(await f.engines[0].options.readiness(cancelled));
    for (const state of ["prepared", "aborted"] as const) { f.setState({ ...f.state, capture: { ...cancelled, state } }); await f.controller.refresh(); await tick(); settled("Round cancelled."); }
    assert.equal(f.commitCalls, 0, moment);
    // The server refuses a new round until it has dropped this one.
    await f.store.prepareRound(last, recipe); const again = start(); await tick(); assert.equal(f.proposals.length, 1, moment);
    abort.resolve(); await again; assert.equal(f.proposals.length, 2, moment); assert(f.controller.getSnapshot().capturing, moment); await f.controller.close();
  }
});

test("a round can't be cancelled once this device has started it", async () => {
  const f = fixture(), commit = deferred(); await f.connect(); f.commitGate(commit.promise); await f.controller.capture();
  assert(f.controller.getSnapshot().canCancel);
  f.setState({ ...f.state, capture: { ...captureFixture(), ...f.proposals[0], state: "prepared" } }); await f.controller.refresh(); await until(() => f.commitCalls === 1);
  assert.equal(f.controller.getSnapshot().canCancel, false); f.controller.cancelCapture(); await tick();
  assert(f.controller.getSnapshot().capturing); assert.deepEqual(f.aborts, []); commit.resolve(); await f.controller.close();
});

test("everyone is told when a round is cancelled, or runs out of time because someone wasn't ready", async () => {
  for (const guest of [true, false]) for (const [left, status] of [[15000, guest ? "The round was cancelled." : "Something changed in the room, so the round didn't start. Start it again once everyone's connected."], [900, "Someone wasn't ready in time, so the round didn't start."]] as const) {
    const f = fixture(guest); await f.connect(); if (!guest) await f.controller.capture();
    const aborted = { ...captureFixture(), ...f.proposals[0], state: "aborted" as const, fireAt: Date.now() + left };
    if (!guest) { f.engines[0].options.onStatus({ kind: "capture-aborted", capture: { ...aborted, captureId: crypto.randomUUID() } }); assert(f.controller.getSnapshot().capturing, "news of an older round"); }
    f.engines[0].options.onStatus({ kind: "capture-aborted", capture: aborted });
    const snapshot = f.controller.getSnapshot(); assert.equal(snapshot.status, status); assert.equal(snapshot.capturing, false); assert.equal(snapshot.error, null); await f.controller.close();
  }
});

test("the page moves to a new round when it starts, not when the room is next checked", async () => {
  for (const guest of [true, false]) {
    const f = fixture(guest); await f.connect(); const recipe = f.controller.getSnapshot().recipe!;
    const last = { ...captureFixture(), recipeHash: recipe.recipeHash }, next = { ...last, captureId: crypto.randomUUID() };
    await f.store.prepareRound(last, recipe); f.setState({ ...f.state, capture: last }); await f.controller.refresh();
    const shown = () => { const { room, round, savedShots } = f.controller.getSnapshot(); return [room.capture?.captureId, round?.id, savedShots]; };
    assert(await f.engines[0].options.readiness({ ...next, state: "prepared" })); assert.deepEqual(shown(), [last.captureId, last.captureId, 0]);
    f.engines[0].options.onStatus({ kind: "capture-committed", capture: next }); assert.deepEqual(shown(), [next.captureId, undefined, 0]);
    await until(() => f.controller.getSnapshot().round?.id === next.captureId);
    // An answer sent before the round started can arrive after it.
    f.setState({ ...f.state, capture: { ...next, state: "prepared" } }); await f.controller.refresh(); assert.deepEqual(shown(), [next.captureId, next.captureId, 0]); await f.controller.close();
  }
});

test("the countdown uses the clock that takes the photos, once there is one", async () => {
  const f = fixture();
  try {
    await f.connect(); f.engineNow(123456); assert.equal(f.controller.serverNow, 123456);
    f.engineNow(null); assert(Math.abs(f.controller.serverNow - Date.now()) < 1000);
  } finally { await f.controller.close(); }
});

test("a guest who has been let in is asked for their camera instead of being told to wait", async () => {
  const f = fixture(true), admitted = f.state;
  f.setState({ ...admitted, selfRole: null, members: admitted.members.map(member => member.id === MEMBER_B ? { ...member, role: null, status: "pending" } : member) });
  const controller = new RoomWorkspaceController(f.state, { kind: "device" }, { api: { state: async () => f.state } as unknown as RoomApi, openStore: async () => f.store });
  try {
    assert.match(controller.getSnapshot().status, /Waiting for the host to let you in/);
    f.setState({ ...admitted, rosterRevision: 2, serverNow: Date.now() }); await controller.start(); await controller.refresh();
    assert.match(controller.getSnapshot().status, /Turn on your camera/);
  } finally { await controller.close(); await f.controller.close(); }
});

test("ending without a camera replaces the camera prompt with the terminal room status", async () => {
  const f = fixture();
  try {
    await f.controller.start();
    assert.match(f.controller.getSnapshot().status, /Turn on your camera/);
    await f.controller.control("end");
    assert.equal(f.controller.getSnapshot().room.status, "ended");
    assert.match(f.controller.getSnapshot().status, /room has ended/);
    assert.equal(f.controller.getSnapshot().cameraConnected, false);
    assert.equal(await f.controller.openEditableCopy(), "editable-copy");
  } finally { await f.controller.close(); }
});

test("terminal room transitions preserve unsaved originals and their recovery error", async () => {
  for (const removed of [false, true]) {
    const f = fixture();
    try {
      await f.connect(); f.failFrame(true);
      await assert.rejects(shoot(f.engines[0].options, captureFixture(), 0), /quota/);
      const before = f.controller.getSnapshot();
      if (removed) {
        f.setState({ ...f.state, rosterRevision: 2, serverNow: f.state.serverNow + 1,
          members: f.state.members.map(member => member.id === f.state.selfId ? { ...member, status: "removed" } : member) });
        await f.controller.refresh();
      } else await f.controller.control("end");
      const after = f.controller.getSnapshot();
      assert.match(after.status, removed ? /no longer in this room/ : /room has ended/);
      assert.deepEqual(after.pendingLocalFrames, before.pendingLocalFrames);
      assert.equal(after.error, before.error);
      assert.equal(f.controller.getLocalRecoveryBlob(before.pendingLocalFrames[0].id), f.blob);
      assert.equal(after.cameraConnected, false);
    } finally { await f.controller.close(); }
  }
});

test("a room that runs out of time counts as ended, and being removed from one that's open doesn't", async () => {
  for (const late of [true, false]) {
    const f = fixture(true); await f.connect(); f.engineNow(Date.now() + (late ? 7201000 : 0)); f.denied(true); await f.controller.refresh();
    const { room, status, cameraConnected } = f.controller.getSnapshot();
    assert.equal(room.status, late ? "ended" : "open"); assert.match(status, late ? /This room has ended/ : /no longer in this room/); assert.equal(cameraConnected, false);
    await f.controller.close();
  }
});

test("acknowledged end is immediate during a saved edit and cannot be reopened by a newer queued refresh", async () => {
  const f = fixture(), gate = deferred();
  let edit: Promise<unknown> | undefined, refresh: Promise<unknown> | undefined;
  try {
    await f.connect(); f.saveGate(gate.promise);
    edit = f.controller.edit({ kind: "shared", patch: { caption: "Saved while ending" } });
    await until(() => f.recipeWrites.length === 2);
    const newerOpen = { ...f.state, serverNow: f.state.serverNow + 100, rosterRevision: 2 };
    f.setState(newerOpen); refresh = f.controller.refresh(); await tick();
    await f.controller.control("end");
    assert.equal(f.controller.getSnapshot().cameraConnected, false);
    assert.equal(f.controller.getSnapshot().room.status, "ended");
    gate.resolve(); await edit; await refresh;
    f.setState({ ...newerOpen, serverNow: newerOpen.serverNow + 100 });
    await f.controller.refresh();
    assert.equal(f.controller.getSnapshot().room.status, "ended");
    assert.match(f.controller.getSnapshot().status, /room has ended/);
    assert.equal(f.controller.getSnapshot().draft?.editor.caption, "Saved while ending");
    assert.equal(f.controller.getSnapshot().cameraConnected, false);
  } finally { gate.resolve(); await Promise.allSettled([edit, refresh]); await f.controller.close(); }
});

test("end during an in-flight camera-off draft load preserves terminal status and saved round", async () => {
  const f = fixture(), gate = deferred(); let refresh: Promise<unknown> | undefined;
  try {
    await f.connect(); await shoot(f.engines[0].options, captureFixture(), 0);
    f.controller.disconnect();
    const before = f.controller.getSnapshot(), loadDraft = f.store.loadDraft;
    let loading = false;
    f.store.loadDraft = async room => { loading = true; await gate.promise; return loadDraft(room); };
    f.setState({ ...f.state, rosterRevision: 2, serverNow: f.state.serverNow + 100, members: [...f.state.members, { id: MEMBER_C, role: "C", displayName: "Ann", status: "admitted", connectionEpoch: EPOCH }] });
    refresh = f.controller.refresh(); await until(() => loading);
    await f.controller.control("end");
    gate.resolve(); await refresh;
    const after = f.controller.getSnapshot();
    assert.equal(after.room.status, "ended");
    assert.match(after.status, /room has ended/);
    assert.equal(after.round, before.round);
    assert.equal(after.savedShots, before.savedShots);
    assert.equal(after.cameraConnected, false);
  } finally { gate.resolve(); await Promise.allSettled([refresh]); await f.controller.close(); }
});

const MEMBER_C = "66666666-6666-4666-8666-666666666666";
const shared = (caption: string): RecipeProposal["edit"] => ({ kind: "shared", patch: { caption } });
const place = (role: "A" | "B", dx: number): RecipeProposal["edit"] => ({ kind: "placement", role, value: { dx, dy: 0, scale: 1 } });
const proposal = (edit: RecipeProposal["edit"], baseRevision = 0): RecipeProposal => ({ schemaVersion: 1, id: crypto.randomUUID(), baseRevision, edit });
async function trio(guest = false) {
  const f = fixture(guest), members = [...f.state.members, { id: MEMBER_C, role: "C" as const, displayName: "Ann", status: "admitted" as const, connectionEpoch: EPOCH }];
  const project = createProject({ id: "fixture-trio-draft", mode: "group", role: guest ? "B" : "A", participants: members.map(member => ({ id: member.id, role: member.role! })), editor: { layoutId: "trio" } });
  const { loadDraft, saveRecipe } = f.store; let three = false;
  f.store.loadDraft = async room => { three = room.members.length === 3; return three ? { project, recipe: null } : loadDraft(room); }; f.store.saveRecipe = async recipe => three ? { project, recipe } : saveRecipe(recipe);
  return { f, members, project, recipe: await initialRecipeCommit({ project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set() }) };
}

test("each person gets the design as soon as they connect, even while somebody else hasn't", async () => {
  const { f, members } = await trio(); f.others([{ id: MEMBER_B, connected: true }, { id: MEMBER_C, connected: false }]);
  f.setState({ ...f.state, members, rosterRevision: 2 }); await f.connect(); await f.controller.refresh(); assert.deepEqual(f.designsSent, [`${MEMBER_B}:0`]);
  f.others([{ id: MEMBER_B, connected: true }, { id: MEMBER_C, connected: true }]); await f.controller.refresh(); await f.controller.refresh(); assert.deepEqual(f.designsSent.splice(0), [`${MEMBER_B}:0`, `${MEMBER_C}:0`]);
  // Gone and back between two checks of the room.
  f.engines[0].options.onPeerDisconnected!(members[1]); await f.controller.refresh(); assert.deepEqual(f.designsSent, [`${MEMBER_B}:0`]); await f.controller.close();
});

test("a design only goes to the group it was made for, and one for another group is skipped", async () => {
  const { f, members, project } = await trio(); await f.connect(); f.designsSent.length = 0;
  // Letting someone in answers with the new group before the connections have heard of it.
  f.setState({ ...f.state, members, rosterRevision: 2, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(f.controller.getSnapshot().draft?.id, project.id); assert.deepEqual(f.designsSent, []); await f.controller.close();
  const g = fixture(true), other = (await trio(true)).recipe; await g.connect(); const mine = g.controller.getSnapshot().recipe;
  await g.engines[0].options.onRecipeCommit!(other, g.state.members[0]); assert.equal(g.controller.getSnapshot().recipe, mine); assert.equal(g.controller.getSnapshot().error, null); await g.controller.close();
});

test("once the group has changed, the last round can still be opened as a copy, also after a reload", async () => {
  const { f, members } = await trio(), taken = { ...captureFixture(), state: "committed" as const }, page = () => f.controller.getSnapshot(); await f.connect();
  const { draft, recipe } = page(), round = (photos: number) => ({ project: { ...draft!, id: taken.captureId, media: Array.from({ length: photos }, () => ({ kind: "photo" })) as unknown as PhotoProject["media"] }, capture: taken, recipe: recipe!, participants: draft!.participants, initialRecipeHash: recipe!.recipeHash });
  f.savedRound(round(5)); f.lastRound(round(5)); f.setState({ ...f.state, capture: taken, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(page().round?.id, taken.captureId); assert.equal(page().earlierRound, null);
  f.setState({ ...f.state, members, rosterRevision: 2, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(page().round, null); assert.equal(page().earlierRound, taken.captureId);
  await f.controller.openEditableCopy(); assert.deepEqual(f.duplicates, [taken.captureId]); await f.controller.close();
  const reload = async (last: RoomRound | null) => { f.lastRound(last); const again = new RoomWorkspaceController(f.state, { kind: "device" }, { api: f.api, openStore: async () => f.store }); await again.start(); const { round, earlierRound } = again.getSnapshot(); await again.close(); return [round, earlierRound]; };
  assert.deepEqual(await reload(round(5)), [null, taken.captureId]); assert.deepEqual(await reload(null), [null, null]);
});

test("a host who is alone again isn't told about a design that isn't there", async () => {
  const { f, members } = await trio(); f.setState({ ...f.state, members, rosterRevision: 2 }); await f.connect(); await f.controller.refresh();
  f.setState({ ...f.state, members: members.slice(0, 1), rosterRevision: 3, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(f.controller.getSnapshot().status, "You're the only one here now.");
  f.setState({ ...f.state, members: members.slice(0, 2), rosterRevision: 4, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(f.controller.getSnapshot().status, "Turn on your camera when you're ready."); await f.controller.close();
});

test("the status line doesn't say connected once somebody, or this camera, has dropped out", async () => {
  const f = fixture(); await f.connect(); const status = () => f.controller.getSnapshot().status, { onStatus } = f.engines[0].options;
  onStatus({ kind: "connected" }); assert.match(status(), /^Connected/);
  f.peerConnected(false); onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert.equal(status(), "Waiting for Guest to reconnect.");
  f.peerConnected(true); onStatus({ kind: "connected" }); assert.match(status(), /^Connected/);
  f.controller.disconnect(); assert.equal(status(), "Turn on your camera when you're ready."); await f.controller.close();
  const { f: g, members } = await trio(), text = () => g.controller.getSnapshot().status, here = async (guest: boolean, ann: boolean) => { g.others([{ id: MEMBER_B, connected: guest }, { id: MEMBER_C, connected: ann }]); await g.controller.refresh(); };
  await g.connect(); g.setState({ ...g.state, rosterRevision: 2, members }); await here(true, true); g.engines[0].options.onStatus({ kind: "connected" }); await here(false, true); assert.equal(text(), "Waiting for Guest to reconnect."); await here(false, false); assert.equal(text(), "Waiting for Guest and Ann to reconnect."); await here(true, false); assert.equal(text(), "Waiting for Ann to reconnect."); await g.controller.close();
});

test("a page that's out of the room says so, turns the camera off and stops asking", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const outside = (f: ReturnType<typeof fixture>) => { const { room, error, cameraConnected, capturing } = f.controller.getSnapshot(); return !room.members.some(member => member.id === room.selfId && member.status !== "removed") && error === null && !cameraConnected && !capturing; };
  const quiet = async (f: ReturnType<typeof fixture>) => { const { state } = f.asked; for (let i = 0; i < 3; i++) { t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); } assert.equal(f.asked.state, state); await f.controller.close(); };
  const on = fixture(true); await on.connect(); on.denied(true); on.engines[0].options.onStatus({ kind: "recovery-required", reason: "access_denied" }); await settle();
  assert(outside(on)); assert(on.engines[0].closed); assert.match(on.controller.getSnapshot().status, /no longer in this room/); await quiet(on);
  const off = fixture(true); await off.controller.start(); off.denied(true); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); assert(outside(off)); assert.match(off.controller.getSnapshot().status, /no longer in this room/); await quiet(off);
  const waiting = fixture(true), asking = { ...waiting.state, selfRole: null, members: waiting.state.members.map(member => member.id === MEMBER_B ? { ...member, role: null, status: "pending" as const } : member) };
  const page = new RoomWorkspaceController(asking, { kind: "device" }, { api: waiting.api, openStore: async () => waiting.store }); await page.start(); waiting.denied(true); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle();
  assert.match(page.getSnapshot().status, /ask again/); assert.equal(page.getSnapshot().error, null); await page.close();
  // Nobody can remove the host, so then it ended in another tab.
  const host = fixture(); await host.connect(); host.denied(true); await host.controller.refresh(); assert(outside(host)); assert.match(host.controller.getSnapshot().status, /room has ended/); assert.equal(host.controller.getSnapshot().room.status, "ended"); await quiet(host);
  const ended = fixture(); await ended.connect(); await ended.controller.control("end"); assert.match(ended.controller.getSnapshot().status, /room has ended/); await quiet(ended);
});

test("an old failure goes with the next press or the next round, but one that needs an update stays", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error, fail = () => f.controller.action(async () => { throw new Error("not_ready"); }), { options } = (await f.connect(), f.engines[0]);
  assert.equal(await fail(), false); assert(error()); assert.equal(await f.controller.action(async () => {}), true); assert.equal(error(), null);
  await fail(); options.onStatus({ kind: "capture-committed", capture: { ...captureFixture(), fireAt: Date.now() + 5000 } }); assert.equal(error(), null); options.onStatus({ kind: "capture-complete", captureId: captureFixture().captureId });
  options.onError("update_required"); await f.controller.action(async () => {}); assert.match(error()!, /newer version/); await fail(); assert.match(error()!, /newer version/); await f.controller.close();
  const g = fixture(); await g.connect(); g.failSave(true); await g.controller.action(() => g.controller.edit({ kind: "shared", patch: { caption: "Kept" } })); const unsaved = g.controller.getSnapshot().error; assert(unsaved);
  await g.controller.action(() => g.controller.reconnect()); assert.equal(g.controller.getSnapshot().error, unsaved); await g.controller.close();
});

test("one failed step while a round is being set up is tried again without an error", async () => {
  const f = fixture(), { controller } = f; await f.connect(); const capture = { ...captureFixture(), state: "prepared" as const, fireAt: Date.now() + 20000 };
  f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture }); await controller.refresh(); await tick(); assert.equal(f.commitCalls, 1); assert.equal(controller.getSnapshot().error, null);
  await controller.refresh(); await tick(); assert.equal(f.commitCalls, 2); await controller.close();
  const g = fixture(); await g.connect(); g.offline(true); await g.controller.action(() => g.controller.capture()); assert.equal(g.proposals.length, 1); assert.equal(g.controller.getSnapshot().error, null); assert(g.controller.getSnapshot().capturing); await g.controller.close();
});

test("a photo that can't be shared doesn't end the round on this page", async () => {
  const f = fixture(); await f.connect(); const { options } = f.engines[0], snapshot = () => f.controller.getSnapshot();
  options.onStatus({ kind: "capture-committed", capture: { ...captureFixture(), fireAt: Date.now() + 5000 } }); options.onStatus({ kind: "recovery-required", reason: "transfer_checksum", transferId: crypto.randomUUID() });
  assert(snapshot().capturing); await f.controller.close();
});

test("somebody who drops out during a round doesn't end it on this page, and the error says what happens to the photos", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, capture = { ...captureFixture(), fireAt: Date.now() + 5000 };
  onStatus({ kind: "capture-committed", capture }); f.peerConnected(false); onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert(now().capturing); assert.equal(now().error, "Guest isn't connected. The photos go ahead if they're back in time.");
  onStatus({ kind: "capture-incomplete", captureId: capture.captureId, reason: "capture_authority_lost" }); assert(!now().capturing); assert.match(now().error!, /^Guest isn't connected, so photos are paused/); await f.controller.close();
});
test("the status names who's away during a round, and goes back to getting ready once they're here", async () => {
  for (const guest of [false, true]) {
    const f = fixture(guest), status = () => f.controller.getSnapshot().status, name = guest ? "Host" : "Guest"; await f.connect(); const { onStatus } = f.engines[0].options, capture = { ...captureFixture(), fireAt: Date.now() + 5000 };
    f.peerConnected(false); onStatus({ kind: "capture-committed", capture }); assert.equal(status(), `Waiting for ${name} to reconnect.`, "away when the round starts");
    f.peerConnected(true); onStatus({ kind: "connecting" }); assert.equal(status(), "Everyone's ready. Get into position!");
    f.peerConnected(false); f.engines[0].options.onPeerDisconnected!(f.state.members[guest ? 0 : 1]); assert.equal(status(), `Waiting for ${name} to reconnect.`);
    f.peerConnected(true); onStatus({ kind: "connected" }); assert.equal(status(), "Everyone's ready. Get into position!"); await f.controller.close();
  }
});
test("after the last photo the page stops asking people to get into position, also while the photos are still being sent", async () => {
  for (const missed of [false, true]) {
    const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, capture = { ...captureFixture(), fireAt: Date.now() - 1000 }, saved = missed ? /^The round got interrupted/ : /^Your photos are saved/;
    onStatus({ kind: "capture-committed", capture }); onStatus({ kind: "photos-taken", captureId: capture.captureId, missed }); assert(now().capturing); assert.match(now().status, saved); assert(now().sending);
    f.peerConnected(false); onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert.equal(now().error, "Guest isn't connected. Photos they haven't got yet go out once they're back."); f.peerConnected(true); onStatus({ kind: "connected" }); assert.match(now().status, saved);
    onStatus({ kind: "recovery-required", reason: "authorisation_unavailable" }); assert.equal(now().error, "Couldn't reach the room. Photos that aren't sent yet go out once you're back online."); onStatus({ kind: "connected" });
    onStatus({ kind: missed ? "capture-incomplete" : "capture-complete", captureId: capture.captureId, reason: "capture_deadline_missed" }); assert(!now().capturing); assert.match(now().status, saved); await f.controller.close();
  }
});
test("while a round is being set up, nobody is promised that the photos go ahead, and a round the room dropped isn't called cancelled", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options; await f.controller.action(() => f.controller.capture()); assert(now().starting);
  f.peerConnected(false); onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert.equal(now().error, "Guest isn't connected. The round can't start until they're back.");
  const setup = { ...captureFixture(), ...f.proposals[0], state: "aborted" as const, memberIds: [MEMBER_A, MEMBER_B], acks: [] }; onStatus({ kind: "capture-aborted", capture: setup }); assert(!now().capturing); const dropped = "Something changed in the room, so the round didn't start. Start it again once everyone's connected."; assert.equal(now().status, dropped); assert.equal(now().error, "Guest isn't connected, so photos are paused. Wait for them, or remove them under Who's here.");
  f.peerConnected(true); onStatus({ kind: "connected" }); assert.equal(now().status, dropped, "still there to read once the guest is back"); assert.equal(now().error, null); await f.controller.close();
  const g = fixture(true); await g.connect(); g.engines[0].options.onStatus({ kind: "capture-aborted", capture: { ...setup, fireAt: Date.now() + 9000 } }); assert.equal(g.controller.getSnapshot().status, "The round was cancelled."); await g.controller.close();
});
test("a host who is ready still reads that once somebody's connection is back, while the round is being set up", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options; await f.controller.action(() => f.controller.capture());
  onStatus({ kind: "capture-ready", capture: { ...captureFixture(), ...f.proposals[0], state: "prepared" as const, memberIds: [MEMBER_A, MEMBER_B], acks: [MEMBER_A] } }); assert.equal(now().status, "You're ready. Waiting for everyone else."); assert(now().starting);
  f.peerConnected(false); onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); f.peerConnected(true); onStatus({ kind: "connected" });
  assert.equal(now().status, "You're ready. Waiting for everyone else."); assert.equal(now().error, null); await f.controller.close();
});
test("a photo counts as taken before it's saved, so slow storage doesn't cost the next one", async () => {
  const f = fixture(), gate = deferred(), now = () => f.controller.getSnapshot(); await f.connect(); const { options } = f.engines[0], capture = captureFixture(); f.frameGate(gate.promise);
  const taken = await Promise.race([Promise.all([options.captureShot(capture, 0), options.captureShot(capture, 1)]), tick().then(tick).then(() => null)]); assert(taken, "the shutter waited for storage"); const [first, second] = taken; assert(first && second);
  assert.deepEqual(now().pendingLocalFrames.map(frame => [frame.shotIndex, frame.persisted]), [[0, false], [1, false]]);
  const saving = [options.saveShot(capture, 0, first), options.saveShot(capture, 1, second)]; await tick(); assert(now().pendingLocalFrames.every(frame => !frame.persisted)); gate.resolve(); await Promise.all(saving);
  assert.equal(f.saved.length, 2); assert(now().pendingLocalFrames.every(frame => frame.persisted)); await f.controller.close();
});
test("photos that were still being saved when the camera came back on go out by themselves", async () => {
  const f = fixture(), first = deferred(), second = deferred(), now = () => f.controller.getSnapshot(); await f.connect(); const { options } = f.engines[0], capture = captureFixture();
  const save = async (index: number, gate: Promise<void>) => { const blob = await options.captureShot(capture, index); assert(blob); f.frameGate(gate); return assert.rejects(options.saveShot(capture, index, blob), /room_generation_changed/); };
  const taken = [save(0, first.promise), save(1, second.promise)]; await tick(); f.controller.disconnect(); f.frameGate(null);
  await f.connect(); f.engines[1].options.onStatus({ kind: "connected" }); await tick(); assert.deepEqual(f.shared, []); assert.equal(now().pendingLocalFrames.length, 2);
  // The second one is ready while the first is on its way.
  const share = deferred(); f.shareGate(share.promise); first.resolve(); await taken[0]; await tick(); assert.equal(f.shared.length, 1); second.resolve(); await taken[1]; f.shareGate(null); share.resolve();
  await tick(); await tick(); assert.equal(f.shared.length, 2); assert.deepEqual(now().pendingLocalFrames, []); await f.controller.close();
});
test("the next press clears what the last one left behind, also while a saved photo still waits to be sent", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); await shoot(f.engines[0].options, captureFixture(), 0); assert.deepEqual(now().pendingLocalFrames.map(frame => frame.persisted), [true]);
  await f.controller.action(async () => { throw new Error("room_unreachable"); }); assert.match(now().error!, /^Couldn't reach the room/);
  await f.controller.action(async () => {}); assert.equal(now().error, null); await f.controller.close();
});
test("a photo the camera couldn't take is skipped without an error", async () => {
  const f = fixture(), still = Promise.reject(new Error("Camera is not ready")); still.catch(() => {}); f.cameraGate(still); await f.connect(); const { captureShot } = f.engines[0].options, capture = captureFixture();
  assert.equal(await captureShot(capture, 0), null); assert.equal(f.controller.getSnapshot().error, null); assert.deepEqual(f.controller.getSnapshot().pendingLocalFrames, []); f.cameraGate(null); assert(await captureShot(capture, 1)); await f.controller.close();
});
test("nobody is told to press Reconnect or to remove someone during a round, because both wait until it's over", async () => {
  for (const guest of [false, true]) for (const [reason, during, after] of [
    ["authorisation_unavailable", "Couldn't reach the room. The photos go ahead if you're back online in time.", /Reconnect once you're back online\.$/],
    ["connection_timeout", `${guest ? "Host" : "Guest"} isn't connected. The photos go ahead if they're back in time.`, guest ? /then reconnect\.$/ : /remove them under Who's here\.$/],
  ] as const) {
    const f = fixture(guest), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, capture = { ...captureFixture(), fireAt: Date.now() + 5000 };
    onStatus({ kind: "capture-committed", capture }); f.peerConnected(false); onStatus({ kind: "recovery-required", reason }); assert(now().capturing); assert.equal(now().error, during);
    onStatus({ kind: "capture-incomplete", captureId: capture.captureId, reason: "capture_deadline_missed" }); assert(!now().capturing); assert.match(now().error!, after); await f.controller.close();
  }
});

test("a guest keeps the countdown while the host is on their way back, and an interrupted round still says so once everyone is connected", async () => {
  const f = fixture(true), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, capture = { ...captureFixture(), fireAt: Date.now() + 5000 };
  onStatus({ kind: "capture-committed", capture }); f.peerConnected(false); onStatus({ kind: "host-absent" }); assert(now().capturing); assert.match(now().status, /^Waiting for the host/);
  f.peerConnected(true); onStatus({ kind: "connected" }); assert(now().capturing); assert.match(now().status, /Get into position/);
  onStatus({ kind: "capture-incomplete", captureId: capture.captureId, reason: "capture_authority_lost" }); assert(!now().capturing); onStatus({ kind: "connected" }); assert.match(now().status, /got interrupted/); await f.controller.close();
});

test("a round whose last photos were still being offered doesn't end the next one", async () => {
  const f = fixture(true), now = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, [one, two] = [1, 2].map(() => ({ ...captureFixture(), captureId: crypto.randomUUID(), fireAt: Date.now() + 5000 }));
  onStatus({ kind: "capture-committed", capture: one }); onStatus({ kind: "capture-committed", capture: two });
  for (const kind of ["capture-complete", "capture-incomplete"] as const) { onStatus({ kind, captureId: one.captureId, reason: "unavailable" }); assert(now().capturing, kind); assert.match(now().status, /Get into position/); }
  onStatus({ kind: "capture-complete", captureId: two.captureId }); assert(!now().capturing); await f.controller.close();
});

test("two people can edit at the same moment", async () => {
  const f = fixture(); await f.connect(); const { options } = f.engines[0], snapshot = () => f.controller.getSnapshot(); f.designsSent.length = 0;
  await f.controller.edit(shared("Host first")); await options.onRecipeProposal!(proposal(place("B", .2)), f.state.members[1]);
  assert.equal(snapshot().recipe!.revision, 2); assert.equal(snapshot().recipe!.recipe.editor.caption, "Host first"); assert.equal(snapshot().recipe!.recipe.editor.places.B?.dx, .2); assert.deepEqual(f.designsSent, [`${MEMBER_B}:1`, `${MEMBER_B}:2`]);
  // One that can't be used isn't the host's problem. The same design again tells the guest.
  await options.onRecipeProposal!(proposal(place("A", .2), 2), f.state.members[1]); assert.equal(snapshot().error, null); assert.equal(snapshot().recipe!.revision, 2); assert.equal(f.designsSent.at(-1), `${MEMBER_B}:2`); assert.equal(f.designsSent.length, 3);
  f.failSave(true); await options.onRecipeProposal!(proposal(place("B", .3), 2), f.state.members[1]); assert(snapshot().error, "the host's own device couldn't save it"); await f.controller.close();
});

test("a guest hears whether their own edit went through, and it doesn't hold up a round", async () => {
  const f = fixture(true); await f.connect(); const { options } = f.engines[0], snapshot = () => f.controller.getSnapshot(), first = snapshot().recipe!, project = snapshot().draft!;
  const host = new RecipeCoordinator(first, () => ({ project, hostId: MEMBER_A, members: project.participants, availableMediaIds: new Set() })), receive = () => options.onRecipeCommit!(host.snapshot, f.state.members[0]);
  await receive(); assert.equal(snapshot().error, null);
  await f.controller.edit(place("B", .2)); assert(snapshot().pendingProposal); assert(await options.readiness({ ...captureFixture(), recipeHash: first.recipeHash }));
  await host.commit(MEMBER_A, proposal(shared("Host"))); await receive(); assert(snapshot().pendingProposal, "somebody else's edit isn't the answer");
  await host.commit(MEMBER_B, { ...f.editsSent[0], baseRevision: 1 }); await receive(); assert(!snapshot().pendingProposal); assert.equal(snapshot().error, null); assert.equal(snapshot().recipe!.recipe.editor.places.B?.dx, .2);
  await f.controller.edit(place("B", .4)); await receive(); assert(!snapshot().pendingProposal); assert.match(snapshot().error!, /didn't go through/);
  await f.controller.edit(place("B", .4)); options.onPeerDisconnected!(f.state.members[0]); assert(!snapshot().pendingProposal); await f.controller.close();
});

test("people are named when they aren't connected", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error; await f.connect(); f.peerConnected(false); f.engines[0].options.onStatus({ kind: "recovery-required", reason: "peer_disconnected" });
  assert.match(error()!, /^Guest isn't connected.*remove them/); f.engines[0].options.onStatus({ kind: "recovery-required", reason: "connection_timeout" }); assert.match(error()!, /Guest/); await f.controller.close();
  const { f: g, members } = await trio(true); g.setState({ ...g.state, members }); g.others([{ id: MEMBER_A, connected: false }, { id: MEMBER_C, connected: false }]); await g.connect(); await g.controller.refresh(); g.engines[0].options.onStatus({ kind: "recovery-required", reason: "peer_disconnected" });
  assert.match(g.controller.getSnapshot().error!, /^Host and Ann aren't connected/); assert.doesNotMatch(g.controller.getSnapshot().error!, /remove/);
  g.others([{ id: MEMBER_A, connected: true }, { id: MEMBER_C, connected: false }]); await g.controller.refresh(); assert.match(g.controller.getSnapshot().error!, /^Ann isn't connected/); await g.controller.close();
});

test("declining someone keeps the design and the round on screen", async () => {
  const f = fixture(); await f.connect(); const recipe = f.controller.getSnapshot().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash }; await f.store.prepareRound(capture, recipe);
  f.setState({ ...f.state, capture }); await f.controller.refresh(); const before = f.controller.getSnapshot(); assert(before.round);
  f.setState({ ...f.state, rosterRevision: 2, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); const after = f.controller.getSnapshot();
  assert.equal(after.round, before.round); assert.equal(after.recipe, before.recipe); assert.equal(after.status, before.status); await f.controller.close();
});

test("a saved round that can't be opened doesn't stop the room", async () => {
  const f = fixture(); await f.connect(); f.peerConnected(false); f.failLoad(true); f.setState({ ...f.state, capture: captureFixture() }); await f.controller.refresh();
  assert.deepEqual(f.controller.getSnapshot().peers.map(peer => peer.connected), [false]); assert.equal(f.controller.getSnapshot().round, null); f.peerConnected(true); await f.controller.refresh(); assert.deepEqual(f.controller.getSnapshot().peers.map(peer => peer.connected), [true]); await f.controller.close();
});

test("what needs the camera says so while it's off", async () => {
  const guest = fixture(true); await guest.controller.start(); await guest.controller.action(() => guest.controller.edit(place("B", .2))); assert.match(guest.controller.getSnapshot().error!, /Turn on your camera/); await guest.controller.close();
  const host = fixture(), recipe = (await host.controller.start(), host.controller.getSnapshot().recipe!), capture = { ...captureFixture(), recipeHash: recipe.recipeHash }; await host.store.prepareRound(capture, recipe); host.setState({ ...host.state, capture }); await host.controller.refresh();
  await host.controller.action(() => host.controller.keepIncompleteRoundAndCapture()); assert.match(host.controller.getSnapshot().error!, /Turn on your camera/); await host.controller.close();
});

test("a request to join that ran out, and a room out of rounds, say what to do next", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error!; await f.connect(); f.api.control = async () => { throw new RoomApiError("access_denied", 403); };
  await f.controller.action(() => f.controller.control("admit", MEMBER_C)); assert.match(error(), /ask to join again/); assert(f.controller.getSnapshot().room.members.some(member => member.id === MEMBER_A));
  f.refuseRound(new RoomApiError("state_conflict", 409)); await f.controller.action(() => f.controller.capture()); assert.match(error(), /start a new room/i); assert(!f.controller.getSnapshot().capturing);
  f.setState({ ...f.state, capture: { ...captureFixture(), state: "prepared", acks: [], fireAt: Date.now() + 20000 } }); await f.controller.action(() => f.controller.capture()); assert.doesNotMatch(error(), /start a new room/i);
  // A round the server refused because the request took too long to get there.
  let clock = Date.now(); f.setState({ ...f.state, capture: null }); f.engineNow(clock); f.prepareGate({ then: (done: () => void) => { f.engineNow(clock += 18000); done(); } } as unknown as Promise<void>);
  await f.controller.action(() => f.controller.capture()); assert.match(error(), /Couldn't reach the room/); await f.controller.close();
});

test("a start that's refused just as the round in its way runs out is tried once more", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); let presses = 0; f.prepareGate({ then: (done: () => void) => { f.refuseRound(presses++ ? null : new RoomApiError("state_conflict", 409)); done(); } } as unknown as Promise<void>);
  await f.controller.action(() => f.controller.capture()); assert.equal(now().error, null); assert(now().capturing); assert.equal(new Set(f.proposals.map(proposal => proposal.captureId)).size, 2); await f.controller.close();
});

test("a cancelled round doesn't hide the last one with photos after a reload, and a deleted round leaves the page", async () => {
  const f = fixture(), cancelled = { ...captureFixture(), captureId: crypto.randomUUID(), state: "aborted" as const }, project = createProject({ id: captureFixture().captureId, mode: "duo", role: "A", participants: f.state.members.map(member => ({ id: member.id, role: member.role! })) });
  const round = { project: { ...project, media: [{ kind: "photo" }] as unknown as PhotoProject["media"] }, capture: { ...captureFixture(), state: "prepared" as const, acks: [] }, get recipe() { return snapshot().recipe; } } as unknown as RoomRound;
  f.setState({ ...f.state, capture: cancelled }); const page = new RoomWorkspaceController(f.state, { kind: "device" }, { api: f.api, openStore: async () => f.store }), snapshot = () => page.getSnapshot(); f.lastRound(round); await page.start();
  assert.equal(snapshot().round, round.project); assert.equal(snapshot().savedShots, 1); assert.equal(snapshot().room.capture?.captureId, round.capture.captureId); assert.equal(snapshot().room.capture?.state, "committed");
  await page.refresh(); assert.equal(snapshot().round, round.project); f.store.updateRoundRecipe = async () => null; await page.edit(shared("Still editing")); assert.equal(snapshot().round, null); assert.equal(snapshot().savedShots, 0); assert.equal(snapshot().recipe?.recipe.editor.caption, "Still editing"); assert.equal(snapshot().error, null); await page.close();
});

test("a person whose camera is still off is waited for by name, and isn't an error", async () => {
  const f = fixture(), page = () => f.controller.getSnapshot(); await f.connect(); f.peerConnected(false); f.engines[0].options.onStatus({ kind: "recovery-required", reason: "camera_off" });
  assert.equal(page().error, null); assert.equal(page().status, "Waiting for Guest to turn on their camera."); f.peerConnected(true); f.engines[0].options.onStatus({ kind: "connected" }); assert.match(page().status, /^Connected/); await f.controller.close();
  const { f: g, members } = await trio(false); g.setState({ ...g.state, members }); g.others([{ id: MEMBER_B, connected: false }, { id: MEMBER_C, connected: false }]); await g.connect(); await g.controller.refresh(); g.engines[0].options.onStatus({ kind: "recovery-required", reason: "camera_off" });
  assert.equal(g.controller.getSnapshot().status, "Waiting for Guest and Ann to turn on their cameras."); await g.controller.close();
});

test("a guest hears that the host is back, even while someone else is missing", async () => {
  const { f, members } = await trio(true); f.setState({ ...f.state, members }); f.others([{ id: MEMBER_A, connected: false }, { id: MEMBER_C, connected: false }]); await f.connect(); await f.controller.refresh(); const status = () => f.controller.getSnapshot().status;
  f.engines[0].options.onStatus({ kind: "host-absent" }); assert.match(status(), /^Waiting for the host to reconnect/); await f.controller.refresh(); assert.match(status(), /^Waiting for the host to reconnect/);
  f.others([{ id: MEMBER_A, connected: true }, { id: MEMBER_C, connected: false }]); f.engines[0].options.onStatus({ kind: "connecting" }); assert.equal(status(), "The host is back. Waiting for everyone else."); await f.controller.close();
});
test("once everyone is back nobody reads that somebody is still missing, also while photos are being sent", async () => {
  const { f, members } = await trio(true), now = () => f.controller.getSnapshot(), capture = { ...captureFixture(), memberIds: members.map(member => member.id) }; f.setState({ ...f.state, members, capture }); f.others([]); await f.connect(); await f.controller.refresh(); const { onStatus } = f.engines[0].options;
  const people = (host: boolean, third: boolean) => { f.others([{ id: MEMBER_A, connected: host }, { id: MEMBER_C, connected: third }]); onStatus({ kind: host && third ? "connected" : "connecting" }); };
  onStatus({ kind: "capture-committed", capture }); people(true, true); onStatus({ kind: "photos-taken", captureId: capture.captureId, missed: false }); assert(now().sending);
  for (const third of [true, false]) {
    people(false, third); onStatus({ kind: "host-absent" }); assert.match(now().status, /^Waiting for the host to reconnect/);
    people(true, third); if (!third) { assert.match(now().status, /^The host is back/); people(true, true); }
    assert.equal(now().status, "Connected. Everyone gets their own copy to edit.");
  }
  onStatus({ kind: "capture-complete", captureId: capture.captureId }); assert.match(now().status, /^Your photos are saved/); await f.controller.close();
});

test("the page keeps count of photos that people are still waiting for, also once the camera is off", async () => {
  const f = fixture(), waiting = () => f.controller.getSnapshot().photosWaiting; await f.connect(); assert.equal(waiting(), 0); f.engines[0].options.onStatus({ kind: "photos-waiting", count: 2 }); assert.equal(waiting(), 2);
  f.controller.disconnect(); assert.equal(waiting(), 2); await f.connect(); assert.equal(waiting(), 0, "the new connection counts again"); f.engines[1].options.onStatus({ kind: "photos-waiting", count: 1 });
  await f.controller.control("end"); assert.equal(waiting(), 0, "nobody can get them any more"); await f.controller.close();
});

test("when the browser closes the storage, the page says that only a refresh helps", async () => {
  for (const code of ["transfer_storage_closed", "room_workspace_closed", "Project storage closed. Reload the page before saving."]) {
    const f = fixture(), error = () => f.controller.getSnapshot().error; await f.connect(); f.engines[0].options.onError(code); assert.match(error()!, /refresh the page/, code);
    f.engines[0].options.onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); await f.controller.action(async () => {}); await f.controller.refresh(); assert.match(error()!, /refresh the page/, code); await f.controller.close();
  }
});

test("Cancel round also stops a start that is still being asked for", async () => {
  const f = fixture(), gate = deferred(); await f.connect(); f.prepareGate(gate.promise); const started = f.controller.action(() => f.controller.capture()); await until(() => f.wanted.length === 1); assert(f.wanted[0]());
  f.controller.cancelCapture(); assert(!f.wanted[0]()); gate.resolve(); await started; await f.controller.close();
});

test("a round counts as running until its last photo, on every page that knows about it", async t => {
  const f = fixture(), running = () => f.controller.getSnapshot().roundOn; await f.connect(); const recipe = f.controller.getSnapshot().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash, fireAt: Date.now() + 1000 }; await f.store.prepareRound(capture, recipe); assert(!running());
  t.mock.timers.enable({ apis: ["setTimeout"] }); f.engines[0].options.onStatus({ kind: "capture-committed", capture }); assert(running()); f.engines[0].options.onStatus({ kind: "capture-incomplete", captureId: capture.captureId, reason: "capture_deadline_missed" }); assert(running());
  t.mock.timers.tick(3100); assert(!running()); t.mock.timers.reset(); await f.controller.close();
  const g = fixture(); g.setState({ ...g.state, capture: { ...capture, fireAt: Date.now() + 60000 } }); await g.controller.start(); await g.controller.refresh(); assert(g.controller.getSnapshot().roundOn); await g.controller.close();
});

test("a page that stood still through its own round isn't stuck in it", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); await f.controller.capture(); assert(now().capturing); const [proposal] = f.proposals, over = Date.now() - 60000;
  // An older round says nothing about this one.
  f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture: { ...captureFixture(), state: "committed", fireAt: over } }); await f.controller.refresh(); assert(now().capturing);
  f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture: { ...captureFixture(), ...proposal, state: "committed", fireAt: over } }); await f.controller.refresh();
  assert(!now().capturing); assert(!now().starting); assert.match(now().status, /got interrupted/); await f.controller.close();
});

test("a round being set up stays on the host's page while somebody is away, and one that was given up shows again once it starts", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); await f.controller.capture(); const setup = { ...captureFixture(), ...f.proposals[0], state: "prepared" as const, acks: [] }, { onStatus } = f.engines[0].options;
  onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert(now().capturing); assert(now().starting); assert(now().canCancel);
  // Without the room, this page can't start it.
  onStatus({ kind: "recovery-required", reason: "authorisation_unavailable" }); assert(!now().capturing); onStatus({ kind: "capture-ready", capture: setup }); assert(now().capturing); assert(now().starting); assert(now().canCancel);
  onStatus({ kind: "recovery-required", reason: "authorisation_unavailable" }); const gate = deferred(); f.prepareGate(gate.promise); f.refuseRound(new Error("state_conflict")); const press = f.controller.action(() => f.controller.capture()); await until(() => f.proposals.length === 2);
  onStatus({ kind: "capture-committed", capture: { ...setup, state: "committed" } }); gate.resolve(); await press; assert.equal(now().error, null); assert(now().capturing); assert(!now().starting); await f.controller.close();
});

test("a round the server never heard was cancelled doesn't come back", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); await f.controller.capture(); const [proposal] = f.proposals, setup = { ...captureFixture(), ...proposal, state: "prepared" as const, acks: [] };
  f.controller.cancelCapture(); await until(() => f.aborts.length > 0); assert.deepEqual(f.aborts, [proposal.captureId]); f.engines[0].options.onStatus({ kind: "capture-ready", capture: setup }); assert(!now().capturing);
  f.refuseRound(new Error("state_conflict")); f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture: setup }); await f.controller.action(() => f.controller.capture()); assert.notEqual(now().error, null); assert(!now().capturing); await f.controller.close();
});

test("a guest who slept through a round isn't told to wait for it any more", async () => {
  const f = fixture(true), status = () => f.controller.getSnapshot().status, over = { ...captureFixture(), state: "committed" as const, fireAt: Date.now() - 60000 }, earlier = { ...over, captureId: crypto.randomUUID() }; await f.connect();
  const news = async (capture: typeof over) => { f.setState({ ...f.state, serverNow: f.state.serverNow + 1, capture }); await f.controller.refresh(); };
  f.engines[0].options.onStatus({ kind: "capture-ready", capture: { ...over, state: "prepared" } }); assert.match(status(), /^You're ready/); await news(earlier); assert.match(status(), /^You're ready/);
  await news(over); assert.match(status(), /got interrupted/); await f.controller.close();
});

test("nobody is waited for once everyone is connected, even without news from the connections", async () => {
  const f = fixture(), now = () => f.controller.getSnapshot(), news = () => f.engines[0].options.onState(f.state); await f.connect(); f.engines[0].options.onStatus({ kind: "connected" }); const { status } = now(); assert.match(status, /^Connected/);
  f.peerConnected(false); news(); await until(() => now().status === "Waiting for Guest to reconnect."); f.peerConnected(true); news(); await until(() => now().status === status); await f.controller.close();
});

test("turning the camera off while Reconnect is still busy isn't a failed press", async () => {
  const f = fixture(), gate = deferred(); await f.connect(); f.reconnectGate(gate.promise.then(() => { throw new Error("room_generation_changed"); }));
  const press = f.controller.action(() => f.controller.reconnect()); f.controller.disconnect(); gate.resolve(); await press; assert.equal(f.controller.getSnapshot().error, null);
  await f.connect(); f.reconnectGate(Promise.reject(new Error("room_unreachable"))); await f.controller.action(() => f.controller.reconnect()); assert.notEqual(f.controller.getSnapshot().error, null); await f.controller.close();
});

test("somebody who asks for photos while a round is being set up gets that round", async () => {
  const f = fixture(), gate = deferred(), now = () => f.controller.getSnapshot(), ask = () => f.engines[0].options.onCaptureRequest!(f.state.members[1]); await f.connect(); ask(); assert.equal(now().captureRequest, "Guest");
  f.prepareGate(gate.promise); const started = f.controller.action(() => f.controller.capture()); await until(() => f.wanted.length === 1); assert(now().starting);
  ask(); gate.resolve(); await started;
  const capture = { ...captureFixture(), recipeHash: now().recipe!.recipeHash, fireAt: Date.now() + 60000 }; f.engines[0].options.onStatus({ kind: "capture-committed", capture }); assert(!now().starting); assert.equal(now().captureRequest, null);
  ask(); assert.equal(now().captureRequest, "Guest", "their device may have stopped early"); await f.controller.close();
});

test("nobody waits for good for a photo that another phone missed", async t => {
  const f = fixture(), now = () => f.controller.getSnapshot(); await f.connect(); const recipe = now().recipe!, capture = { ...captureFixture(), recipeHash: recipe.recipeHash, fireAt: Date.now() + 1000 }; await f.store.prepareRound(capture, recipe);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() }); const { onStatus } = f.engines[0].options, piece = () => onStatus({ kind: "transfer-progress", transferId: "one", memberId: MEMBER_B, received: 1, total: 2 });
  onStatus({ kind: "capture-committed", capture }); onStatus({ kind: "capture-complete", captureId: capture.captureId }); t.mock.timers.tick(25000); assert(!now().quiet); assert.match(now().status, /^Your photos are saved\. Getting everyone else's/);
  piece(); t.mock.timers.tick(29000); assert(!now().quiet, "a piece came in a moment ago"); t.mock.timers.tick(2000); assert(now().quiet); assert.match(now().status, /^Your photos are saved\. Some photos are missing/);
  // They may still come.
  piece(); assert(!now().quiet); assert.match(now().status, /Getting everyone else's/); t.mock.timers.tick(31000); assert(now().quiet);
  f.peerConnected(false); onStatus({ kind: "connecting" }); assert(now().quiet); f.peerConnected(true); onStatus({ kind: "connected" }); assert(!now().quiet, "they may have it");
  // Other news about the same round doesn't start the wait again.
  t.mock.timers.tick(20000); f.engines[0].options.onState({ ...f.state, capture }); t.mock.timers.tick(11000); assert(now().quiet);
  // A story leaves more time between the photos than this wait.
  onStatus({ kind: "capture-committed", capture: { ...capture, captureId: crypto.randomUUID(), fireAt: Date.now() + 60000 } }); piece(); t.mock.timers.tick(80000); assert(!now().quiet, "the round is still going"); t.mock.timers.tick(20000); assert(now().quiet);
  t.mock.timers.reset(); await f.controller.close();
});

test("the note about the camera goes away once it's on", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error; await f.controller.start(); await f.controller.action(() => f.controller.capture()); assert.equal(error(), "Turn on your camera first, then try again.");
  await f.connect(); assert.equal(error(), null); f.engines[0].options.onError("quota"); assert.notEqual(error(), null); f.controller.disconnect(); await f.connect(); assert.notEqual(error(), null, "other problems stay"); await f.controller.close();
});

test("a start pressed too early names who's missing, and stops complaining once they're connected", async () => {
  const f = fixture(), error = () => f.controller.getSnapshot().error; await f.connect(); f.peerConnected(false); f.engines[0].options.onStatus({ kind: "connecting" }); assert.equal(error(), null);
  await f.controller.action(() => f.controller.capture()); assert.match(error() ?? "", /^Guest isn't connected/);
  f.peerConnected(true); f.engines[0].options.onStatus({ kind: "connected" }); assert.equal(error(), null); await f.controller.close();
});

test("going again over an incomplete round doesn't lock the page when the server says no", async () => {
  const f = fixture(); await f.connect(); const capture = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash }, page = () => f.controller.getSnapshot();
  await f.engines[0].options.readiness(capture); f.setState({ ...f.state, capture }); await f.controller.refresh(); f.refuseRound(new RoomApiError("state_conflict", 409));
  let answered = false; void f.controller.action(() => f.controller.keepIncompleteRoundAndCapture()).then(() => { answered = true; }); await until(() => answered);
  assert.match(page().error!, /start a new room/i); assert(!page().busy); assert(!page().capturing); await f.controller.close();
});

test("a round that was left a design behind when the page closed gets the group's design", async () => {
  const f = fixture(), taken = { ...captureFixture(), state: "committed" as const }, page = () => f.controller.getSnapshot(), updates: [string, number][] = []; await f.connect();
  const { draft, recipe } = page(), old: RoomRound = { project: { ...draft!, id: taken.captureId, media: [{ kind: "photo" }] as unknown as PhotoProject["media"] }, capture: taken, recipe: recipe!, participants: draft!.participants, initialRecipeHash: recipe!.recipeHash };
  f.store.updateRoundRecipe = async (id, commit) => { updates.push([id, commit.revision]); return { ...old, recipe: commit, project: { ...old.project, editor: commit.recipe.editor } }; };
  await f.controller.edit(shared("Newer")); assert.deepEqual(updates, []); f.savedRound(old); f.setState({ ...f.state, capture: taken, serverNow: f.state.serverNow + 1 }); await f.controller.refresh();
  assert.deepEqual(updates, [[taken.captureId, 1]]); assert.equal(page().round?.editor.caption, "Newer"); assert.equal(page().savedShots, 1); await f.controller.close();
  f.setState({ ...f.state, capture: { ...taken, captureId: crypto.randomUUID(), state: "aborted" } }); f.lastRound(old); f.store.loadDraft = async () => ({ project: draft!, recipe: page().recipe });
  const again = new RoomWorkspaceController(f.state, { kind: "device" }, { api: f.api, openStore: async () => f.store }); await again.start(); assert.equal(updates.length, 2); assert.equal(again.getSnapshot().round?.editor.caption, "Newer"); await again.close();
});

test("a group without a saved design starts from the last round it took", async () => {
  const f = fixture(), taken = { ...captureFixture(), state: "committed" as const }; await f.connect(); const blank = f.controller.getSnapshot().draft!; await f.controller.edit(shared("Our day")); const { draft, recipe } = f.controller.getSnapshot(); await f.controller.close();
  const round: RoomRound = { project: { ...draft!, id: taken.captureId, media: [{ kind: "photo" }] as unknown as PhotoProject["media"] }, capture: taken, recipe: recipe!, participants: draft!.participants, initialRecipeHash: taken.recipeHash };
  f.store.loadDraft = async () => ({ project: blank, recipe: null }); f.store.updateRoundRecipe = async (_id, commit) => ({ ...round, recipe: commit, project: { ...round.project, editor: commit.recipe.editor } });
  const reload = async (last: RoomRound, capture: RoomRound["capture"] | null = last.capture) => { f.lastRound(last); f.savedRound(last); f.setState({ ...f.state, capture }); const again = new RoomWorkspaceController(f.state, { kind: "device" }, { api: f.api, openStore: async () => f.store }); await again.start(); const page = again.getSnapshot(); await again.close(); return page; };
  const kept = await reload(round); assert.equal(kept.recipe?.recipe.editor.caption, "Our day"); assert.equal(kept.recipe?.revision, 1); assert.equal(kept.round?.editor.caption, "Our day");
  const others = await reload({ ...round, capture: { ...taken, memberIds: [MEMBER_A, MEMBER_C] } }, null); assert.equal(others.recipe?.recipe.editor.caption, "", "a round with other people says nothing about this group"); assert.equal(others.recipe?.revision, 0);
});

test("a design that couldn't be saved when the group came together is saved with the room's next news", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const f = fixture(), page = () => f.controller.getSnapshot(); f.failSave(true); await f.controller.start(); assert.equal(page().recipe, null); assert(page().error);
  f.failSave(false); t.mock.timers.tick(ROOM_LIMITS.statePollMs); await settle(); assert(page().recipe, "the page keeps asking for news"); assert.equal(page().error, null); await f.controller.edit(shared("Works")); assert.equal(page().recipe?.revision, 1); await f.controller.close();
  // The host's design can come in before that.
  const g = fixture(true), other = fixture(); await other.connect(); await other.controller.edit(shared("From the host")); const design = other.controller.getSnapshot().recipe!; await other.controller.close();
  g.failSave(true); await g.connect(); await assert.rejects(g.engines[0].options.onRecipeCommit!(design, g.state.members[0])); g.failSave(false); await g.controller.refresh(); assert.equal(g.controller.getSnapshot().recipe?.recipe.editor.caption, "From the host"); await g.controller.close();
});

test("hearing that somebody isn't connected is over once they are, also when it was the answer to a press", async () => {
  for (const code of ["host_unavailable", "peer_unavailable"]) {
    const f = fixture(true), error = () => f.controller.getSnapshot().error; await f.connect(); f.peerConnected(false); await f.controller.refresh();
    await f.controller.action(async () => { throw new Error(code); }); assert.match(error()!, /^Host isn't connected/); await f.controller.refresh(); assert.match(error()!, /^Host isn't connected/);
    f.peerConnected(true); await f.controller.refresh(); assert.equal(error(), null, code); await f.controller.close();
  }
});

test("once the server answers again nobody is told it can't be reached, also while somebody is away", async () => {
  const f = fixture(); f.peerConnected(false); await f.connect(); const { onStatus } = f.engines[0].options, error = () => f.controller.getSnapshot().error;
  const answer = async () => { f.setState({ ...f.state, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); };
  onStatus({ kind: "recovery-required", reason: "authorisation_unavailable" }); assert.match(error()!, /Couldn't check your room access/); await answer(); assert.equal(error(), null);
  for (const code of ["room_unreachable", "unavailable", "invalid_response", "rate_limited"]) { f.engines[0].options.onError(code); assert(error(), code); await answer(); assert.equal(error(), null, code); }
  f.offline(true); await f.controller.reconnect(); assert.match(error()!, /Couldn't reach the room/); f.offline(false); await answer(); assert.equal(error(), null);
  onStatus({ kind: "recovery-required", reason: "peer_disconnected" }); assert(error()); await answer(); assert(error(), "somebody who's missing is still missing"); await f.controller.close();
});

test("the status line doesn't wait for photos that are all in", async () => {
  const f = fixture(), taken = { ...captureFixture(), state: "committed" as const }, page = () => f.controller.getSnapshot(); await f.connect(); const { onStatus } = f.engines[0].options, { draft, recipe } = page();
  const round = (photos: number): RoomRound => ({ project: { ...draft!, id: taken.captureId, media: Array.from({ length: photos }, () => ({ kind: "photo" })) as unknown as PhotoProject["media"], sourceOrder: { ...draft!.sourceOrder, A: ["mine"] } }, capture: taken, recipe: recipe!, participants: draft!.participants, initialRecipeHash: recipe!.recipeHash });
  const all = taken.shotIds.length * taken.memberIds.length; f.savedOriginals.set(0, f.blob); f.savedRound(round(all)); f.setState({ ...f.state, capture: taken, serverNow: f.state.serverNow + 1 }); await f.controller.refresh(); assert.equal(page().savedShots, all);
  onStatus({ kind: "capture-complete" } as never); assert.match(page().status, /^All the photos are saved/);
  onStatus({ kind: "photos-waiting", count: 1 }); await f.controller.resumeSavedOriginals(); assert.match(page().status, /^Sending 1 saved photo\./);
  onStatus({ kind: "photos-waiting", count: 0 }); assert.match(page().status, /^All the photos are saved/); await f.controller.resumeSavedOriginals(); assert.match(page().status, /^All the photos are saved/, "everyone here has them already"); await f.controller.close();
});

test("a photo that can't be saved doesn't hold anyone back once it's downloaded", async () => {
  const f = fixture(); await f.connect(); const { readiness } = f.engines[0].options, first = { ...captureFixture(), recipeHash: f.controller.getSnapshot().recipe!.recipeHash }, next = { ...first, captureId: crypto.randomUUID() }, photos = () => f.controller.getSnapshot().pendingLocalFrames;
  f.failFrame(true); await assert.rejects(shoot(f.engines[0].options, first, 0)); assert.equal(await readiness(next), false); await assert.rejects(f.controller.openEditableCopy(), /unsaved_local/);
  f.controller.photoDownloaded(photos()[0].id); assert.deepEqual(photos().map(photo => [photo.persisted, photo.downloaded]), [[false, true]]);
  await f.controller.openEditableCopy(); assert.equal(f.duplicates.length, 1); assert.equal(await readiness(next), true);
  f.failFrame(false); await shoot(f.engines[0].options, next, 0); assert(photos().every(photo => photo.captureId === next.captureId), "the next round starts clean"); await f.controller.close();
});

test("a round that didn't start says who wasn't ready", async () => {
  const f = fixture(); await f.connect(); const capture = { ...captureFixture(), state: "aborted" as const, fireAt: Date.now() - 1000, acks: [MEMBER_A] };
  f.engines[0].options.onStatus({ kind: "capture-aborted", capture }); assert.equal(f.controller.getSnapshot().status, "Guest wasn't ready in time, so the round didn't start.");
  f.engines[0].options.onStatus({ kind: "capture-aborted", capture: { ...capture, acks: [] } }); assert.equal(f.controller.getSnapshot().status, "Someone wasn't ready in time, so the round didn't start."); await f.controller.close();
});

test("the saved round keeps this person's own name after the room", async () => {
  const f = fixture(true); await f.connect(); f.denied(true); await f.controller.refresh().catch(() => undefined); const { room } = f.controller.getSnapshot();
  assert.deepEqual(room.members.filter(member => member.id === room.selfId).map(member => [member.displayName, member.status]), [["Guest", "removed"]]); await f.controller.close();
});
