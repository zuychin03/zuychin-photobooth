import assert from "node:assert/strict";
import { createStoryPlan } from "../lib/stories/model";
import test from "node:test";
import { createProject, type PhotoProject } from "../lib/projects/model";
import { RoomWorkspaceController, type RoomWorkspaceDependencies } from "../lib/rtc/workspace-controller";
import type { RoomWorkspaceStore, RoomRound } from "../lib/rtc/workspace-store";
import type { RoomEngineV2Options } from "../lib/rtc/engine-v2";
import type { RoomApi } from "../lib/rtc/signaling-v2";
import type { RoomState, RoomCaptureProposal } from "../lib/server/room-contract";
import { RecipeCoordinator } from "../lib/rtc/recipe-v2";
import { EPOCH, MEMBER_A, MEMBER_B, ROOM_ID, SESSION_ID, captureFixture } from "./helpers/room-fixture";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(ready: () => boolean) { for (let i = 0; i < 100 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 2)); assert(ready()); }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
function fixture(guest = false) {
  const members: RoomState["members"] = [{ id: MEMBER_A, role: "A", displayName: "Host", status: "admitted", connectionEpoch: EPOCH }, { id: MEMBER_B, role: "B", displayName: "Guest", status: "admitted", connectionEpoch: EPOCH }];
  let state: RoomState = { roomId: ROOM_ID, sessionId: SESSION_ID, code: "ABC234", hostId: MEMBER_A, selfId: guest ? MEMBER_B : MEMBER_A, selfRole: guest ? "B" : "A", connectionEpoch: EPOCH, status: "open", locked: false, rosterRevision: 1, expiresAt: Date.now() + 60000, serverNow: Date.now(), members, capture: null };
  let project = createProject({ id: "fixture-room-draft", mode: "duo", role: guest ? "B" : "A", participants: members.map(member => ({ id: member.id, role: member.role! })) });
  let peerConnected = true, failStart = false, engineNow: number | null = null;
  let failSave = false, failFrame = false, failShare = false, failAcceptance = false, captures = 0, commitCalls = 0, closedStore = false;
  let savedRound: RoomRound | null = null, failLoad = false;
  let roundOrder: PhotoProject["sourceOrder"] | undefined;
  const savedOriginals = new Map<number, Blob>(), savedFrameReads: { role: string; index: number }[] = [];
  const proposals: RoomCaptureProposal[] = [];
  const saved: Blob[] = [], shared: Blob[] = [], duplicates: string[] = [], accepted: number[] = [], recipeWrites: number[] = [];
  let saveGate: Promise<void> | undefined, startGate: Promise<void> | undefined, openGate: Promise<void> | undefined, prepareGate: Promise<void> | undefined, commitGate: Promise<void> | undefined, abortGate: Promise<void> | undefined;
  const aborts: string[] = [];
  const engines: { options: RoomEngineV2Options; closed: boolean }[] = [];
  const unused = async (): Promise<never> => { throw new Error("unexpected operation"); };
  const store: RoomWorkspaceStore = {
    loadDraft: async () => ({ project, recipe: null }),
    saveRecipe: async commit => { recipeWrites.push(commit.revision); await saveGate; if (failSave) throw new Error("quota"); project = { ...project, editor: commit.recipe.editor }; return { project, recipe: commit }; },
    saveFrame: async ({ blob }) => { saved.push(blob); if (failFrame) throw new Error("quota"); return "photo"; },
    loadSavedFrame: async (_id, role, index) => { savedFrameReads.push({ role, index }); return savedOriginals.get(index) ?? null; },
    loadRound: async () => { if (failLoad) throw new Error("storage_unavailable"); return savedRound; },
    prepareRound: async (capture, recipe) => { savedRound = { project: { ...project, id: capture.captureId, sourceOrder: roundOrder ?? project.sourceOrder }, capture, recipe, participants: project.participants, initialRecipeHash: recipe.recipeHash }; return savedRound; }, updateRoundRecipe: unused,
    acceptHostSnapshot: async commit => { accepted.push(commit.revision); if (failAcceptance) throw new Error("quota"); project = { ...project, editor: commit.recipe.editor }; return { draft: { project, recipe: commit }, round: null }; },
    close: async () => { closedStore = true; },
  };
  const api: RoomApi = { state: async () => state, signal: unused, poll: unused, prepare: unused, capture: unused, ack: unused, commit: unused, abort: unused, control: async action => { if (action !== "end") return unused(); state = { ...state, status: "ended" }; return { ended: true }; } };
  const blob = new Blob(["retained original bytes"], { type: "image/jpeg" });
  const deps: RoomWorkspaceDependencies = {
    api, openStore: async () => { await openGate; return store; }, iceServers: () => [], captureOriginal: async () => { captures++; return blob; },
    openRepository: async () => ({ duplicate: async id => { duplicates.push(id); return { ...project, id: "editable-copy" }; }, close() {} }),
    createEngine: options => { const engine = { options, closed: false }; engines.push(engine); return {
      start: async () => { await startGate; if (failStart) throw new Error("temporary_start_failure"); }, close: () => { engine.closed = true; }, refresh: async () => state, reconnect: async () => {},
      commitCapture: async () => { commitCalls++; await commitGate; if (commitCalls === 1) throw new Error("offline"); return state.capture!; }, prepareCapture: async proposal => { proposals.push(proposal); await prepareGate; return { ...captureFixture(), ...proposal, state: "prepared" }; }, abortCapture: async captureId => { aborts.push(captureId); await abortGate; return { ...captureFixture(), captureId, state: "aborted" }; },
      sendRecipeCommit() {}, sendRecipeProposal() {}, requestCapture() {},
      sendSavedFrame: async (_capture, _index, value) => { shared.push(value); if (failShare) throw new Error("journal_quota"); },
      get peerReadiness() { return [{ member: members[guest ? 0 : 1], connected: peerConnected }]; }, get serverNow() { return engineNow; },
    }; },
  };
  const controller = new RoomWorkspaceController(state, { kind: "device" }, deps);
  const connect = () => controller.connect({ readyState: 2, paused: false } as HTMLVideoElement, {} as MediaStream);
  return { controller, connect, engines, blob, saved, shared, duplicates, accepted, recipeWrites, store, proposals, aborts, savedOriginals, savedFrameReads,
    roundOrder(value: PhotoProject["sourceOrder"]) { roundOrder = value; },
    failLoad(value: boolean) { failLoad = value; },
    setState(value: RoomState) { state = value; }, get state() { return state; }, get captures() { return captures; }, get commitCalls() { return commitCalls; }, get closedStore() { return closedStore; },
    failStart(value: boolean) { failStart = value; },
    peerConnected(value: boolean) { peerConnected = value; }, engineNow(value: number | null) { engineNow = value; },
    failSave(value: boolean) { failSave = value; }, failFrame(value: boolean) { failFrame = value; }, failShare(value: boolean) { failShare = value; }, failAcceptance(value: boolean) { failAcceptance = value; },
    saveGate(value?: Promise<void>) { saveGate = value; }, startGate(value?: Promise<void>) { startGate = value; }, openGate(value?: Promise<void>) { openGate = value; },
    prepareGate(value?: Promise<void>) { prepareGate = value; }, commitGate(value?: Promise<void>) { commitGate = value; }, abortGate(value?: Promise<void>) { abortGate = value; },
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
  f.failFrame(true); await assert.rejects(options.captureShot(capture, 0), /quota/);
  const recovery = f.controller.getSnapshot().pendingLocalFrames[0]; assert.equal(recovery.persisted, false); assert.equal(f.controller.getLocalRecoveryBlob(recovery.id), f.blob);
  await assert.rejects(f.controller.openEditableCopy(), /unsaved_local/);
  await assert.rejects(f.controller.retryLocalFrames(), /quota/); assert.equal(f.captures, 1);
  f.failFrame(false); f.failShare(true); await assert.rejects(f.controller.retryLocalFrames(), /journal_quota/);
  assert.equal(f.controller.getSnapshot().pendingLocalFrames[0].persisted, true);
  const saves = f.saved.length; f.failShare(false); await f.controller.retryLocalFrames();
  assert.equal(f.saved.length, saves); assert(f.shared.every(blob => blob === f.blob)); assert.equal(f.captures, 1); assert.equal(f.controller.getSnapshot().pendingLocalFrames.length, 0);
  assert.equal(await f.controller.openEditableCopy(), "editable-copy"); assert.deepEqual(f.duplicates, ["fixture-room-draft"]); await f.controller.close();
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
test("explicit host gap recovery preserves fork once and retries the explicit snapshot path", async () => {
  const f = fixture(true); await f.connect(); const initial = f.controller.getSnapshot().recipe!, project = f.controller.getSnapshot().draft!;
  const coordinator = new RecipeCoordinator(initial, () => ({ project, hostId: MEMBER_A, members: f.state.members.map(member => ({ id: member.id, role: member.role! })), availableMediaIds: new Set() }));
  let incoming = initial;
  for (let i = 0; i < 3; i++) incoming = await coordinator.commit(MEMBER_A, { schemaVersion: 1, id: crypto.randomUUID(), baseRevision: i, edit: { kind: "shared", patch: { caption: `Host ${i}` } } });
  await f.engines[0].options.onRecipeCommit!(incoming, f.state.members[0]); assert.equal(f.controller.getSnapshot().recoveryRecipe?.revision, 3);
  f.failAcceptance(true); await assert.rejects(f.controller.acceptHost(), /quota/); assert.equal(f.duplicates.length, 1);
  f.failAcceptance(false); await f.controller.retrySave(); assert.deepEqual(f.accepted, [3, 3]); assert.deepEqual(f.recipeWrites, [0]); assert.equal(f.duplicates.length, 1); assert.equal(f.controller.getSnapshot().recoveryRecipe, null); await f.controller.close();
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
  f.peerConnected(true); callbacks.onStatus({ kind: "connected" }); await f.controller.action(() => f.controller.reconnect());
  assert.equal(f.controller.getSnapshot().error, storageError);
  callbacks.onError("transfer_integrity"); const integrityError = f.controller.getSnapshot().error;
  callbacks.onStatus({ kind: "connected" }); assert.equal(f.controller.getSnapshot().error, integrityError);
  callbacks.onStatus({ kind: "recovery-required", reason: "recovery_required" });
  callbacks.onStatus({ kind: "connected" }); assert.match(f.controller.getSnapshot().error!, /design changed/);
  await f.controller.close();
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
  for (const guest of [true, false]) for (const [left, status] of [[15000, "The round was cancelled."], [900, "Someone wasn't ready in time, so the round didn't start."]] as const) {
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
  } finally { await f.controller.close(); }
});

test("terminal room transitions preserve unsaved originals and their recovery error", async () => {
  for (const removed of [false, true]) {
    const f = fixture();
    try {
      await f.connect(); f.failFrame(true);
      await assert.rejects(f.engines[0].options.captureShot(captureFixture(), 0), /quota/);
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
    await f.connect(); await f.engines[0].options.captureShot(captureFixture(), 0);
    f.controller.disconnect();
    const before = f.controller.getSnapshot(), loadDraft = f.store.loadDraft;
    let loading = false;
    f.store.loadDraft = async room => { loading = true; await gate.promise; return loadDraft(room); };
    f.setState({ ...f.state, rosterRevision: 2, serverNow: f.state.serverNow + 100 });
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
