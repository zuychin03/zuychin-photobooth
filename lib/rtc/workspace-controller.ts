import type { PhotoProject, ProjectScope } from "../projects/model";
import { openProjectRepository, type ProjectRepository } from "../projects/storage";
import { LAYOUTS, type Role } from "../layouts";
import { ROOM_LIMITS, type RoomCapture, type RoomState } from "../server/room-contract";
import { RoomEngineV2, type RoomEngineV2Options, type RoomV2Status } from "./engine-v2";
import { registerRoomScopeCloser } from "./scope-lifecycle";
import { createRoomApi, refusedRequest, roomGroup, sameGroup, validateRoomState, type RoomApi } from "./signaling-v2";
import { acceptRecipeCommit, chooseRecipeReconnect, initialRecipeCommit, RecipeCoordinator, recipeSchemaFor, type RecipeCommit, type RecipeContext, type RecipeEdit, type RecipeProposal } from "./recipe-v2";
import { captureRoomOriginal, roomCaptureProfile, roomIceServers } from "./workspace-capture";
import { openRoomWorkspaceStore, type RoomRound, type RoomWorkspaceBinding, type RoomWorkspaceStore } from "./workspace-store";

type WorkspaceEngine = Pick<RoomEngineV2, "start" | "close" | "refresh" | "reconnect" | "commitCapture" | "prepareCapture" | "abortCapture" | "sendRecipeCommit" | "sendRecipeProposal" | "requestCapture" | "sendSavedFrame" | "unqueued" | "peerReadiness" | "serverNow">;
export interface RoomWorkspaceDependencies {
  api?: RoomApi;
  openStore?: (binding: RoomWorkspaceBinding) => Promise<RoomWorkspaceStore>;
  createEngine?: (options: RoomEngineV2Options) => WorkspaceEngine;
  openRepository?: (scope: ProjectScope) => Promise<Pick<ProjectRepository, "duplicate" | "close">>;
  captureOriginal?: typeof captureRoomOriginal;
  iceServers?: () => RTCIceServer[];
  onError?: (error: unknown) => void;
}
export interface LocalFrameRecovery { id: string; captureId: string; shotIndex: number; bytes: number; persisted: boolean; downloaded: boolean }
interface PendingLocalFrame extends LocalFrameRecovery { capture: RoomCapture; role: Role; blob: Blob }

export interface WorkspaceSnapshot {
  room: RoomState; draft: PhotoProject | null; recipe: RecipeCommit | null; round: PhotoProject | null;
  peers: { id: string; connected: boolean }[]; status: string; error: string | null;
  // starting: the host's next round is being set up, while room.capture is still the last one. sending: every photo of this round is taken, but not sent yet.
  busy: boolean; cameraConnected: boolean; capturing: boolean; starting: boolean; sending: boolean; canCancel: boolean; pendingProposal: boolean;
  captureRequest: string | null; savedShots: number;
  pendingLocalFrames: readonly LocalFrameRecovery[]; remoteStreamRevision: number;
  // photosWaiting: this device's photos that someone here hasn't got yet. roundOn: somebody may still be taking photos, even if this device has stopped.
  // quiet: no photo has come in for a while, so one that's missing may never come.
  photosWaiting: number; roundOn: boolean; quiet: boolean;
  /** The project with this device's last photos, when they were taken with other people than who's here now. */
  earlierRound: string | null;
}
const CAMERA_PROMPT = "Turn on your camera when you're ready.";
const ENDED = "This room has ended. Your projects are linked below.";
const LEFT = "You're no longer in this room, or it has ended. Your projects are linked below.";
const TURNED_AWAY = "The host didn't let you in, or took too long to answer. You can ask again.";
const CONNECTED = "Connected. Everyone gets their own copy to edit.";
const BACK_SOON = " to reconnect.";
const ALONE = "You're the only one here now.";
const ALL_SAVED = "All the photos are saved on this device. Finish your design together.";
const MINE_SAVED = "Your photos are saved. Getting everyone else's…";
const READY = "You're ready. Waiting for everyone else.";
const GET_READY = "Everyone's ready. Get into position!";
const INTERRUPTED = "The round got interrupted. Your saved photos are safe, and anything missing is shown below.";
const MINE_ONLY = "Your photos are saved. Some photos are missing from this round.";
// Long enough for a phone to connect again and a big photo to go on.
const QUIET_MS = 30000;
// The host didn't cancel it, but the server drops a round that's being set up when somebody reconnects.
const NOT_STARTED = "so the round didn't start.";
const DROPPED = `Something changed in the room, ${NOT_STARTED} Start it again once everyone's connected.`;
const HOST_AWAY = "Waiting for the host to reconnect. You still have your own copy.";
const HOST_BACK = "The host is back. Waiting for everyone else.";
const lastPhotoAt = (round: RoomCapture | null) => round?.state === "committed" ? round.fireAt + (round.shotIds.length - 1) * round.intervalMs : -Infinity;
// When the server takes a new round again: five seconds after the last photo. The half second covers the clocks.
const freeAgain = (last: RoomCapture | null) => lastPhotoAt(last) + 5500;
const COUNTDOWN_MS = 20000;
// The photos still have to reach everyone, which can take a while on a slow connection, and nobody gets any once the room is over.
const HANDOVER_MS = 60000;
// The page moves to a round when it starts. One being set up, or cancelled, leaves the last one in place.
const withStartedRound = (room: RoomState, last: RoomCapture | null): Pick<WorkspaceSnapshot, "room"> & Partial<WorkspaceSnapshot> =>
  room.capture?.state !== "committed" ? { room: { ...room, capture: last } } : room.capture.captureId === last?.captureId ? { room } : { room, round: null, savedShots: 0 };
const CONNECTION_ERRORS = new Set(["signalling_expired", "peer_disconnected", "peer_unavailable", "host_unavailable", "connection_timeout", "authorisation_unavailable", "not_ready"]);
// The app tries these again by itself: a request without a proper answer, or a photo caught in a dropped connection.
const REQUEST_ERRORS = new Set(["room_unreachable", "unavailable", "invalid_response", "rate_limited", "transfer_closed", "transfer_identity"]);
// The server couldn't be reached, so any answer from it ends these.
const SERVER_ERRORS = new Set(["authorisation_unavailable", "room_unreachable", "unavailable", "invalid_response", "rate_limited"]);
// Only a refresh gets a newer version of the app, or the storage back once the browser has closed it.
const STORAGE_CLOSED = ["transfer_storage_closed", "room_workspace_closed", "Project storage closed. Reload the page before saving."];
const UPDATE_ERRORS = new Set(["update_required", "protocol_update_required", ...STORAGE_CLOSED]);
// From the weakest up. A weaker error never replaces a stronger one.
const PROVENANCE = ["request", "connection", "operation", "update"] as const;
type Provenance = typeof PROVENANCE[number];
const provenanceOf = (error: unknown): Provenance => { const code = error instanceof Error ? error.message : String(error); return UPDATE_ERRORS.has(code) ? "update" : CONNECTION_ERRORS.has(code) ? "connection" : REQUEST_ERRORS.has(code) ? "request" : "operation"; };
// Whatever went wrong while the page took in the room's news is tried again with the next.
const newsProvenance = (error: unknown): Provenance => provenanceOf(error) === "update" ? "update" : "request";
const listed = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
// away: the people this device has no connection to.
const backSoon = (away: string[]) => `Waiting for ${listed(away)}${BACK_SOON}`;
// Reconnect and Remove are switched off in all three moments, so these don't name them.
const MOMENTS = {
  setup: { them: "The round can't start until they're back.", you: "The round can't start until you're back online." },
  photos: { them: "The photos go ahead if they're back in time.", you: "The photos go ahead if you're back online in time." },
  sending: { them: "Photos they haven't got yet go out once they're back.", you: "Photos that aren't sent yet go out once you're back online." },
};
const errorMessage = (code: string, away: string[], host: boolean, moment: keyof typeof MOMENTS | null) => {
  if (moment && code === "authorisation_unavailable") return `Couldn't reach the room. ${MOMENTS[moment].you}`;
  if (away.length && moment && ["peer_disconnected", "peer_unavailable", "host_unavailable", "signalling_expired", "connection_timeout"].includes(code)) return `${listed(away)} ${away.length > 1 ? "aren't" : "isn't"} connected. ${MOMENTS[moment].them}`;
  if (away.length && code === "connection_timeout") return `Couldn't connect to ${listed(away)}. ${host ? "Ask them to check their camera and internet, or remove them under Who's here." : "Check your internet, then reconnect."}`;
  if (away.length && ["peer_disconnected", "peer_unavailable", "host_unavailable", "signalling_expired", "not_ready"].includes(code)) return `${listed(away)} ${away.length > 1 ? "aren't" : "isn't"} connected, so photos are paused. ${host ? "Wait for them, or remove them under Who's here." : "They can start again once everyone's back."}`;
  const messages: Record<string, string> = {
    room_unreachable: "Couldn't reach the room. Check your internet, then try again.",
    unavailable: "The room isn't answering. Wait a moment, then try again.",
    authorisation_unavailable: "Couldn't check your room access, so photos are paused. Reconnect once you're back online.",
    connection_timeout: "Couldn't connect everyone's devices. Check your internet, then reconnect.",
    clock_sync_unreliable: "Couldn't start the photos because the connection is too slow. Try again, or try another network.",
    peer_disconnected: "Someone disconnected. Photos are paused until everyone reconnects.",
    recovery_required: "The room or shared design changed. Reconnect and check it before the next round.",
    protocol_update_required: "This room needs a newer version of the app. Refresh the page, then rejoin.",
    update_required: "This shared design needs a newer version of the app. Refresh the page, then rejoin.",
    ownership_denied: "You can only change your own photos, position and stickers.",
    not_ready: "Everyone needs to be connected with the same design before you start.",
    state_conflict: "Something changed in the room. Reconnect, then try again.",
    rate_limited: "The room is busy. Wait a moment, then try again.",
    camera_needed: "Turn on your camera first, then try again.",
    copy_failed: "Couldn't copy the invite. Share the room code instead.",
    request_expired: "Their request ran out. They can ask to join again.",
    room_closing: "This room closes soon, so there's no time for another round. Start a new room to keep going.",
    no_rounds_left: "This room can't take any more rounds. End it and start a new room to keep going.",
    edit_refused: "Your last edit didn't go through. Check the design, then try it again.",
    edit_unanswered: "The host hasn't confirmed your edit. Reconnect to check the design, then try again.",
    unsaved_local_photos: "A photo still needs saving. Try again or download it before you leave.",
    capture_request_rate_limited: "Request sent. Wait a few seconds before asking again.",
    ...Object.fromEntries(STORAGE_CLOSED.map(closed => [closed, "Your browser closed this page's storage. Download any photo that hasn't saved, then refresh the page."])),
  };
  return messages[code] ?? "That didn't work. Try again, or leave with a copy to edit.";
};

export class RoomWorkspaceController {
  private snapshot: WorkspaceSnapshot;
  private listeners = new Set<() => void>();
  private abort = new AbortController();
  private api;
  private store: RoomWorkspaceStore | null = null;
  private engine: WorkspaceEngine | null = null;
  private coordinator: RecipeCoordinator | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pollPending = false;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private closed = false;
  private errorProvenance: Provenance | null = null;
  private errorCode = "";
  private starting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private connectionGeneration = 0;
  private unregisterScope: () => void;
  private rosterKey = "";
  private commitPending = new Set<string>();
  private pendingWrite: RecipeCommit | null = null;
  private pendingWriteMode: "normal" | "accept-host" = "normal";
  private pendingAcceptanceCaptureId: string | undefined;
  private recoveringOriginals = false;
  private localFrames = new Map<string, PendingLocalFrame>();
  private video: HTMLVideoElement | null = null;
  private offeredConnection: { video: HTMLVideoElement; stream: MediaStream } | null = null;
  private streams = new Map<string, MediaStream>();
  private proposalTimer?: ReturnType<typeof setTimeout>;
  private proposalId: string | null = null;
  // What each person was last sent. A new connection starts from nothing.
  private designSent = new Map<string, string>();
  // The host's newest design, until it's saved here.
  private incoming: RecipeCommit | null = null;
  private newestCapture: RoomCapture | null = null;
  private clockOffset: number;
  private startTimer?: ReturnType<typeof setTimeout>;
  private roundTimer?: ReturnType<typeof setTimeout>;
  private quietTimer?: ReturnType<typeof setTimeout>;
  private listeningFor: string | null = null;
  private setup: { captureId: string; prepared: Promise<unknown> } | null = null;
  private cancelledId: string | null = null;
  private readyFor: string | null = null;
  private sendingFor: WorkspaceEngine | null = null;
  private cancelling: Promise<unknown> | null = null;
  constructor(readonly initial: RoomState, readonly scope: ProjectScope, private readonly dependencies: RoomWorkspaceDependencies = {}) {
    this.snapshot = { room: withStartedRound(validateRoomState(initial), null).room, draft: null, recipe: null, round: null, peers: [], status: initial.selfRole ? CAMERA_PROMPT : "Waiting for the host to let you in.", error: null, busy: false, cameraConnected: false, capturing: false, starting: false, sending: false, canCancel: false, pendingProposal: false, captureRequest: null, savedShots: 0, pendingLocalFrames: [], remoteStreamRevision: 0, photosWaiting: 0, roundOn: false, quiet: false, earlierRound: null };
    this.api = dependencies.api ?? createRoomApi(initial.roomId, { signal: this.abort.signal });
    this.clockOffset = initial.serverNow - Date.now();
    this.unregisterScope = registerRoomScopeCloser(scope, () => this.close());
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get remoteStreams() { return new Map(this.streams); }
  get designWaiting() { return Boolean(this.pendingWrite || this.incoming); }
  get serverNow() { return this.engine?.serverNow ?? Date.now() + this.clockOffset; }
  private patch(value: Partial<WorkspaceSnapshot>) {
    if (this.closed) return;
    if (value.error !== undefined) this.errorProvenance = null;
    this.snapshot = { ...this.snapshot, ...value }; for (const listener of this.listeners) listener();
  }
  private check() { if (this.closed) throw new Error("room_closed"); }
  private get gone() { const { room } = this.snapshot; return room.status === "ended" || !room.members.some(member => member.id === room.selfId && member.status !== "removed"); }
  private get away() {
    const { room, peers } = this.snapshot;
    return room.members.filter(member => member.status === "admitted" && member.id !== room.selfId && !peers.some(peer => peer.id === member.id && peer.connected)).map(member => member.displayName);
  }
  // From the start of a round until this device's last photo. Sending them can take longer.
  private get photographing() { const { capturing, starting, sending } = this.snapshot; return capturing && !starting && !sending; }
  private describe(code: string) {
    const { room, capturing, starting, sending } = this.snapshot;
    return errorMessage(code, this.away, room.selfId === room.hostId, !capturing ? null : starting ? "setup" : sending ? "sending" : "photos");
  }
  private describeAgain() {
    if (this.errorProvenance !== "connection") return;
    const error = this.describe(this.errorCode); if (error !== this.snapshot.error) { this.patch({ error }); this.errorProvenance = "connection"; }
  }
  // What a press left behind stays until the next one, except that somebody isn't connected, which is over once they are.
  private fail(error: unknown, provenance: Provenance = provenanceOf(error) === "request" ? "operation" : provenanceOf(error)) {
    if (this.closed || this.gone && refusedRequest(error)) return;
    this.dependencies.onError?.(error);
    if (this.snapshot.error && this.errorProvenance && PROVENANCE.indexOf(provenance) < PROVENANCE.indexOf(this.errorProvenance)) return;
    this.errorCode = error instanceof Error ? error.message : "";
    this.patch({ error: this.describe(this.errorCode) }); this.errorProvenance = provenance;
  }
  // Whatever the last press left on screen is over. A design or a photo that still has to be saved isn't.
  private clearFailure() { if ((this.errorProvenance === "operation" || this.errorCode === "not_ready") && !this.pendingWrite && !this.unsavedPhotos) this.patch({ error: null }); }
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.closed || this.pending >= 16) return Promise.reject(new Error("room_busy"));
    this.pending++;
    const task = this.tail.then(() => { this.check(); return action(); });
    this.tail = task.catch(() => undefined).finally(() => { this.pending--; });
    return task;
  }
  private context(): RecipeContext {
    const { room, draft } = this.snapshot;
    if (!draft) throw new Error("not_ready");
    return { project: draft, hostId: room.hostId, members: room.members.filter(member => member.status === "admitted" && member.role).map(member => ({ id: member.id, role: member.role! })), availableMediaIds: new Set(draft.media.map(media => media.id)) };
  }
  start(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.starting ??= this.startStore().finally(() => { if (!this.store) this.starting = null; });
  }
  private async startStore() {
    try {
      const store = await (this.dependencies.openStore ?? openRoomWorkspaceStore)({ scope: this.scope, roomId: this.initial.roomId, sessionId: this.initial.sessionId, selfId: this.initial.selfId });
      if (this.closed) { await store.close(); return; }
      this.store = store;
      await this.acceptState(this.initial).finally(() => this.schedulePoll());
    } catch (error) { this.fail(error, this.store ? newsProvenance(error) : undefined); }
  }
  private schedulePoll() {
    if (this.timer) clearTimeout(this.timer);
    if (this.closed || this.engine || this.gone) return;
    this.timer = setTimeout(() => {
      // With the camera on by now, the connection asks for itself.
      void this.refresh().catch(error => { if (!this.engine) this.fail(error, newsProvenance(error)); }).finally(() => this.schedulePoll());
    }, ROOM_LIMITS.statePollMs);
  }
  async refresh() {
    const { engine } = this;
    if (!engine && this.pollPending) return;
    if (!engine) this.pollPending = true;
    try {
      const state = await (engine ? engine.refresh() : this.api.state());
      if (!engine || this.engine === engine) await this.acceptState(state, () => !engine || this.engine === engine);
    } catch (error) { if (!refusedRequest(error)) throw error; this.left(); }
    finally { if (!engine) this.pollPending = false; }
  }
  // The server answers the same way when the room is over, when the host removes someone, and when a request to join isn't taken. Nobody can remove the host.
  private left() {
    if (this.closed || this.gone) return;
    const { room } = this.snapshot, over = room.selfId === room.hostId || this.serverNow >= room.expiresAt;
    this.patch({ room: { ...room, status: over ? "ended" : room.status, members: room.members.map(member => member.id === room.selfId ? { ...member, status: "removed" as const } : member) }, status: over ? ENDED : room.selfRole ? LEFT : TURNED_AWAY, ...(this.pendingWrite ? {} : { error: null }) });
    this.disconnect();
  }
  private acceptState(value: RoomState, current: () => boolean = () => true): Promise<void> {
    const room = validateRoomState(value);
    const stillCurrent = () => current() && (!this.gone || room.status === "ended");
    return this.enqueue(async () => {
    this.check();
    if (!stillCurrent()) return;
    if (room.roomId !== this.initial.roomId || room.sessionId !== this.initial.sessionId || room.selfId !== this.initial.selfId) throw new Error("room_identity_changed");
    if (room.rosterRevision < this.snapshot.room.rosterRevision || room.serverNow < this.snapshot.room.serverNow) return;
    this.clockOffset = room.serverNow - Date.now(); this.newestCapture = room.capture;
    let streamsChanged = false;
    for (const id of this.streams.keys()) if (!room.members.some(member => member.id === id && member.status === "admitted")) streamsChanged = this.streams.delete(id) || streamsChanged;
    this.patch({ ...withStartedRound(room, this.snapshot.room.capture), remoteStreamRevision: this.snapshot.remoteStreamRevision + Number(streamsChanged), ...(room.selfRole && !this.snapshot.room.selfRole ? { status: CAMERA_PROMPT } : {}) });
    if (this.gone) { this.disconnect(); this.patch({ status: room.status === "ended" ? ENDED : LEFT }); return; }
    this.watchRound(room.capture);
    const key = roomGroup(room);
    if (room.selfRole && key !== this.rosterKey && this.store) {
      const previous = this.rosterKey, together = room.members.filter(member => member.status === "admitted").length > 1;
      if (this.pendingWrite) await this.persistRecipe(this.pendingWrite);
      const draft = await this.store.loadDraft(room); this.check();
      if (!stillCurrent()) return;
      this.coordinator?.close(); this.coordinator = null; this.designSent.clear(); this.settleEdit();
      if (this.incoming && !sameGroup(room, Object.values(this.incoming.recipe.owners) as string[])) this.incoming = null;
      this.patch({ draft: draft.project, recipe: draft.recipe, captureRequest: null, capturing: false, ...(previous ? { round: null, earlierRound: null, savedShots: 0 } : {}),
        ...(previous.includes(",") ? { status: !together ? ALONE : draft.recipe ? "The group changed, so the design you had with these people is back." : "The group changed, so there's a fresh design." } : this.snapshot.status === ALONE ? { status: CAMERA_PROMPT } : {}) });
      if (together) {
        // Up to c891cac a group's design was stored under another key. Its last round has it too.
        const last = draft.recipe ? null : await this.store.lastRound().catch(error => { this.dependencies.onError?.(error); return null; }), before = last && sameGroup(room, last.capture.memberIds) ? last.recipe : null;
        const recipe = draft.recipe ?? before ?? await initialRecipeCommit(this.context());
        if (!stillCurrent()) return;
        const saved = before ? (await this.store.acceptHostSnapshot(before)).draft : await this.store.saveRecipe(recipe); this.check();
        if (!stillCurrent()) return;
        this.patch({ draft: saved.project, recipe });
        if (room.selfId === room.hostId) this.coordinator = new RecipeCoordinator(recipe, () => this.context());
      }
      // Not before this, so the next news tries again what failed above.
      this.rosterKey = key;
      // The host's design can come in while this device can't save one yet.
      if (this.incoming) await this.takeDesign(room.hostId);
      // The server only names the newest round, and that one can be cancelled, or taken with other people.
      if (room.capture && !this.snapshot.round && (room.capture.state !== "committed" || !sameGroup(room, room.capture.memberIds))) {
        const cancelled = room.capture.state !== "committed", ours = (last: RoomRound) => cancelled && sameGroup(room, last.capture.memberIds);
        const last = await this.store.lastRound().then(found => found && ours(found) ? this.caughtUp(found) : found).catch(error => { this.dependencies.onError?.(error); return null; }); this.check();
        if (!stillCurrent()) return;
        if (last) this.patch(ours(last) ? { room: { ...this.snapshot.room, capture: { ...last.capture, acks: last.capture.memberIds, state: "committed" } }, round: last.project, savedShots: last.project.media.filter(media => media.kind === "photo").length } : { earlierRound: last.project.id });
      }
    }
    if (this.store && room.capture?.state === "committed" && sameGroup(room, room.capture.memberIds) && this.snapshot.round?.id !== room.capture.captureId) {
      // It can be deleted in My projects, and the room goes on without it.
      await this.loadRound(room.capture, stillCurrent).catch(error => this.dependencies.onError?.(error));
      if (!stillCurrent()) return;
    }
    this.updatePeers(); this.clearHealedError(true);
    if (this.engine && room.capture?.state === "prepared" && room.selfId === room.hostId && room.capture.acks.length === room.capture.memberIds.length && room.capture.captureId !== this.cancelledId && !this.commitPending.has(room.capture.captureId)) {
      const capture = room.capture; this.commitPending.add(capture.captureId); this.patch({ canCancel: false });
      // The next check of the room tries again, or brings the news that the server dropped the round.
      void this.engine.commitCapture(capture.captureId).catch(() => undefined).finally(() => this.commitPending.delete(capture.captureId));
    }
    });
  }
  async connect(video: HTMLVideoElement, stream: MediaStream) {
    if (this.closed) return;
    this.offeredConnection = { video, stream };
    const generation = this.connectionGeneration;
    await this.start();
    if (generation !== this.connectionGeneration) return;
    if (this.engine || this.closed || !this.store || !this.snapshot.room.selfRole) return;
    this.video = video; this.patch({ photosWaiting: 0, ...(this.errorCode === "camera_needed" ? { error: null } : {}) });
    if (this.timer) clearTimeout(this.timer);
    const active = () => this.engine === engine && !this.closed;
    const engine = (this.dependencies.createEngine ?? (options => new RoomEngineV2(options)))({ initial: this.snapshot.room, scope: this.scope, iceServers: (this.dependencies.iceServers ?? roomIceServers)(),
      readiness: capture => active() ? this.readiness(capture, active) : Promise.resolve(false),
      captureShot: async (capture, index) => {
        if (!active() || !this.video || !this.store || !this.snapshot.room.selfRole) throw new Error("not_ready");
        const role = this.snapshot.room.selfRole, id = `${capture.captureId}:${index}`;
        for (const frame of this.localFrames.values()) if (frame.downloaded && frame.captureId !== capture.captureId) this.localFrames.delete(frame.id);
        if (!Number.isInteger(index) || index < 0 || index >= capture.shotIds.length || this.localFrames.has(id) || this.localFrames.size >= 4 || this.localFrames.size && [...this.localFrames.values()].some(frame => frame.captureId !== capture.captureId)) throw new Error("unsaved_local_photos");
        let blob: Blob;
        // The camera can stand still for a moment, which costs this photo and not the rest of the round.
        try { blob = await (this.dependencies.captureOriginal ?? captureRoomOriginal)(this.video, capture.profile, this.abort.signal); }
        catch (error) { this.check(); this.dependencies.onError?.(error); return null; }
        this.check();
        if (!blob.size || blob.size > capture.profile.maxPhotoBytes || [...this.localFrames.values()].reduce((sum, frame) => sum + frame.bytes, 0) + blob.size > capture.profile.maxPhotoBytes * capture.shotIds.length) throw new Error("capture_profile_exceeded");
        const frame: PendingLocalFrame = { id, captureId: capture.captureId, shotIndex: index, bytes: blob.size, persisted: false, downloaded: false, blob, capture, role };
        this.localFrames.set(id, frame); this.publishLocalFrames();
        return blob;
      },
      saveShot: async (capture, index, blob) => {
        const { store } = this, frame = this.localFrames.get(`${capture.captureId}:${index}`); if (!store || !frame) throw new Error("not_ready");
        await store.saveFrame({ capture, role: frame.role, shotIndex: index, blob }); this.check();
        frame.persisted = true; this.publishLocalFrames();
        await this.updateRound(capture.captureId);
        // The camera went off meanwhile. The photo goes out once it's back on, which it can be already.
        if (!active()) { void this.sendLeftovers(); throw new Error("room_generation_changed"); }
      },
      commitRemoteFrame: async ({ capture, manifest, blob }) => {
        if (!active() || !this.store) throw new Error("not_ready");
        await this.store.saveFrame({ capture, role: manifest.role, shotIndex: capture.shotIds.indexOf(manifest.shotId), blob }); this.check();
        await this.updateRound(capture.captureId);
      },
      onState: state => { if (active()) void this.acceptState(state, active).catch(error => { if (active()) this.fail(error, newsProvenance(error)); }); },
      onStatus: value => { if (active()) this.onStatus(value); },
      onPeerDisconnected: member => { if (!active()) return; this.designSent.delete(member.id); if (member.id === this.snapshot.room.hostId) this.settleEdit(); if (this.streams.delete(member.id)) this.patch({ remoteStreamRevision: this.snapshot.remoteStreamRevision + 1 }); this.updatePeers(); },
      onRemoteStream: (member, remote) => { if (active() && this.streams.get(member.id) !== remote) { this.streams.set(member.id, remote); this.patch({ remoteStreamRevision: this.snapshot.remoteStreamRevision + 1 }); } },
      onError: code => { if (active()) this.fail(new Error(code), provenanceOf(code)); },
      onRecipeProposal: async (proposal, sender) => {
        const unsaved = this.pendingWrite;
        try { await this.commitProposal(proposal, sender.id, active); }
        catch (error) {
          if (!active()) return;
          if (this.pendingWrite !== unsaved) { this.fail(error); return; }
          // It's the guest's edit, so nothing went wrong here. Getting the same design again tells them it wasn't taken.
          this.dependencies.onError?.(error); this.designSent.delete(sender.id); this.updatePeers();
        }
      },
      onRecipeCommit: (commit, sender) => active() ? this.receiveRecipe(commit, sender.id, active) : Promise.reject(new Error("room_generation_changed")),
      onCaptureRequest: member => { if (active()) this.patch({ captureRequest: member.displayName }); },
    });
    this.engine = engine;
    try {
      await engine.start(stream); if (!active()) { engine.close(); return; } this.patch({ cameraConnected: true }); this.updatePeers();
      void this.sendLeftovers();
    }
    catch (error) { engine.close(); if (active()) { this.engine = null; this.patch({ cameraConnected: false }); this.fail(error, "connection"); this.schedulePoll(); } }
  }
  // The page can close, the camera go off or the group change between saving a photo and queueing it for the others.
  private async sendLeftovers() {
    const { engine, store, snapshot: { round, room, capturing } } = this, role = room.selfRole;
    if (!engine || !store || !role || capturing || this.sendingFor === engine) return;
    const active = () => this.engine === engine && !this.closed;
    this.sendingFor = engine;
    try {
      const last = round && round.id === room.capture?.captureId ? round : (await store.lastRound())?.project, saved = last?.sourceOrder[role].flatMap((id, index) => id ? [index] : []) ?? [];
      for (const index of last && saved.length ? await engine.unqueued(last.id, saved) : []) {
        const { id } = last!, blob = await this.enqueue(() => store.loadSavedFrame(id, role, index)); if (!blob || !active()) continue;
        await engine.sendSavedFrame(id, index, blob); this.localFrames.delete(`${id}:${index}`); this.publishLocalFrames();
      }
      // One that was still being saved can be ready once the one before it is out.
      for (let frame; active() && (frame = [...this.localFrames.values()].find(one => one.persisted));) {
        await engine.sendSavedFrame(frame.captureId, frame.shotIndex, frame.blob); this.localFrames.delete(frame.id); this.publishLocalFrames();
      }
    } catch { /* The next time everyone is connected tries again. */ }
    finally { if (this.sendingFor === engine) this.sendingFor = null; }
  }
  disconnect() {
    this.connectionGeneration++; this.stopWaiting();
    this.engine?.close(); this.engine = null; this.video = null; this.offeredConnection = null; this.streams.clear(); this.designSent.clear(); this.settleEdit();
    // The count stays, because those photos only go out once the camera is back on. Nobody can get them from a room that's over.
    this.patch({ ...(this.gone ? { photosWaiting: 0 } : this.snapshot.room.selfRole && this.snapshot.status !== ALL_SAVED ? { status: CAMERA_PROMPT } : {}), cameraConnected: false, peers: [], capturing: false, remoteStreamRevision: this.snapshot.remoteStreamRevision + 1, ...(this.errorProvenance === "connection" || this.errorProvenance === "request" ? { error: null } : {}) }); this.schedulePoll();
  }
  private updatePeers() {
    const peers = this.engine?.peerReadiness.map(item => ({ id: item.member.id, connected: item.connected })) ?? [];
    const back = peers.some(peer => peer.connected && !this.snapshot.peers.some(before => before.id === peer.id && before.connected));
    this.patch({ peers }); this.clearHealedError(); if (back) this.listen();
    const { away } = this; if (away.length && ([CONNECTED, GET_READY].includes(this.snapshot.status) || this.snapshot.status.endsWith(BACK_SOON))) this.patch({ status: backSoon(away) });
    if (this.snapshot.status === HOST_AWAY && peers.some(peer => peer.id === this.snapshot.room.hostId && peer.connected)) this.patch({ status: HOST_BACK });
    if (!away.length && peers.length && (this.snapshot.status === HOST_BACK || this.snapshot.status.endsWith(BACK_SOON))) this.patch({ status: this.photographing ? GET_READY : CONNECTED });
    this.describeAgain();
    const { room, recipe } = this.snapshot, owners = Object.values(recipe?.recipe.owners ?? {});
    // The page and its connections can hear about a new group at different times.
    if (room.selfId !== room.hostId || !recipe || this.pendingWrite || owners.length !== peers.length + 1 || !peers.every(peer => owners.includes(peer.id))) return;
    for (const peer of peers) {
      const design = `${recipe.revision}:${recipe.recipeHash}`;
      if (!peer.connected) { this.designSent.delete(peer.id); continue; }
      if (this.designSent.get(peer.id) !== design) try { this.engine!.sendRecipeCommit(recipe, peer.id); this.designSent.set(peer.id, design); } catch {}
    }
  }
  // With the camera off, any answer from the server will do. Somebody who's alone in the room has nobody to wait for.
  private clearHealedError(answered = false) {
    const { room, peers } = this.snapshot;
    const connected = this.engine !== null && peers.length === room.members.filter(member => member.status === "admitted" && member.id !== room.selfId).length && peers.every(peer => peer.connected);
    const healed = connected && this.errorProvenance === "connection" || (connected || !this.engine) && this.errorProvenance === "request" || answered && this.engine !== null && this.errorProvenance !== "operation" && SERVER_ERRORS.has(this.errorCode);
    if (healed && room.status === "open" && !this.pendingWrite) this.patch({ error: null });
  }
  private onStatus(value: RoomV2Status) {
    if (this.closed) return;
    if (value.kind === "recovery-required" && value.reason === "access_denied") { this.left(); return; }
    this.updatePeers();
    if (value.kind === "recovery-required" && value.reason === "camera_off") {
      const { away } = this; if (away.length) this.patch({ status: `Waiting for ${listed(away)} to turn on their camera${away.length > 1 ? "s" : ""}.` });
      return;
    }
    if (value.kind === "photos-waiting") this.patch({ photosWaiting: value.count, ...(!value.count && this.snapshot.status.startsWith("Sending ") ? { status: this.waitingStatus(MINE_SAVED) } : {}) });
    if (value.kind === "capture-ready" || value.kind === "capture-committed") this.clearFailure();
    const { capturing, starting, status, room: { capture: current } } = this.snapshot;
    if (value.kind === "connected") { this.patch({ status: this.photographing ? GET_READY : capturing && (!starting || status === READY) || status === INTERRUPTED || status.includes(NOT_STARTED) ? status : CONNECTED }); void this.sendLeftovers(); }
    // Somebody who drops out can be back in time, so only the round's own news ends it here. A page that can't reach the room can't start one.
    if (value.kind === "host-absent") this.patch({ status: HOST_AWAY });
    if (value.kind === "recovery-required") { if (starting && value.reason === "authorisation_unavailable") this.patch({ capturing: false }); this.fail(new Error(value.reason), provenanceOf(value.reason)); }
    if (value.kind === "capture-ready" && value.capture.captureId !== this.cancelledId) {
      this.readyFor = value.capture.captureId;
      this.patch({ status: READY, ...(this.readyFor === this.setup?.captureId ? { capturing: true, starting: true, canCancel: true } : {}) });
    }
    if (value.kind === "capture-committed") {
      const { capture } = value; this.patch({ ...withStartedRound({ ...this.snapshot.room, capture }, this.snapshot.room.capture), capturing: true, starting: false, sending: false, canCancel: false, captureRequest: null, status: this.away.length ? backSoon(this.away) : GET_READY });
      this.watchRound(capture);
      // If this fails, the next answer from the server loads it.
      void this.enqueue(() => this.loadRound(capture, () => this.snapshot.room.capture?.captureId === capture.captureId && sameGroup(this.snapshot.room, capture.memberIds))).catch(() => undefined);
    }
    // The server drops a round that isn't ready a second before its first photo, and one where somebody reconnects.
    if (value.kind === "capture-aborted" && value.capture.captureId !== this.cancelledId && (!this.setup || value.capture.captureId === this.setup.captureId)) this.patch({ capturing: false, status: this.serverNow < value.capture.fireAt - 1000 ? this.setup ? DROPPED : "The round was cancelled." : `${this.late(value.capture)} ready in time, ${NOT_STARTED}` });
    if (value.kind === "transfer-progress") this.listen();
    if (value.kind === "photos-taken" && capturing && !starting && value.captureId === current?.captureId) this.patch({ sending: true, status: this.waitingStatus(value.missed ? INTERRUPTED : MINE_SAVED) });
    // The last round can still be offering its photos when the next one starts.
    if ((value.kind === "capture-complete" || value.kind === "capture-incomplete") && (!capturing || value.captureId === (starting ? this.setup?.captureId : current?.captureId))) {
      this.patch({ capturing: false, status: this.waitingStatus(value.kind === "capture-complete" ? MINE_SAVED : INTERRUPTED) }); void this.sendLeftovers();
    }
    if (value.kind === "shot-saved") { this.localFrames.delete(`${value.captureId}:${value.index}`); this.publishLocalFrames(); }
    this.describeAgain();
  }
  private waitingStatus(status: string) {
    const { room: { capture }, round, savedShots } = this.snapshot;
    return round && round.id === capture?.captureId && savedShots === capture.shotIds.length * capture.memberIds.length ? ALL_SAVED : status === MINE_SAVED && this.snapshot.quiet ? MINE_ONLY : status;
  }
  private late(capture: RoomCapture) {
    const names = this.snapshot.room.members.filter(member => capture.memberIds.includes(member.id) && !capture.acks.includes(member.id)).map(member => member.id === this.snapshot.room.selfId ? "You" : member.displayName);
    return !names.length || names.length === capture.memberIds.length ? "Someone wasn't" : `${listed(names)} ${names.length > 1 || names[0] === "You" ? "weren't" : "wasn't"}`;
  }
  // Letting someone in reconnects everybody, which would cut short a round that another device is still taking.
  private watchRound(capture: RoomCapture | null) {
    clearTimeout(this.roundTimer);
    const left = lastPhotoAt(capture) + 1000 - this.serverNow, roundOn = left > 0;
    if (roundOn) this.roundTimer = setTimeout(() => this.patch({ roundOn: false }), left);
    if (roundOn !== this.snapshot.roundOn) this.patch({ roundOn });
    // This page stood still until a round it was waiting for was over.
    if (!roundOn && capture?.state === "committed" && (capture.captureId === this.setup?.captureId && this.snapshot.capturing && this.snapshot.starting || capture.captureId === this.readyFor && this.snapshot.status === READY)) this.patch({ capturing: false, starting: false, status: INTERRUPTED });
    if (capture?.state === "committed" && capture.captureId !== this.listeningFor) { this.listeningFor = capture.captureId; this.listen(); }
  }
  // A phone that missed a photo doesn't tell the others.
  private listen() {
    clearTimeout(this.quietTimer);
    if (this.snapshot.quiet) this.patch({ quiet: false, ...(this.snapshot.status === MINE_ONLY ? { status: MINE_SAVED } : {}) });
    const left = Math.max(0, lastPhotoAt(this.snapshot.room.capture) + 1000 - this.serverNow);
    this.quietTimer = setTimeout(() => this.patch({ quiet: true, ...(this.snapshot.status === MINE_SAVED ? { status: MINE_ONLY } : {}) }), left + QUIET_MS);
  }
  private async readiness(capture: RoomCapture, current: () => boolean = () => true): Promise<boolean> {
    const { recipe } = this.snapshot;
    if (!this.store || !this.video || this.video.readyState < 2 || this.video.paused || !recipe || recipe.recipeHash !== capture.recipeHash || this.pendingWrite || this.holdsPhotos || this.recoveringOriginals) return false;
    await this.store.prepareRound(capture, recipe); this.check();
    return current();
  }
  // The page can close once a design is saved for the group, before the round has it too.
  private async caughtUp(round: RoomRound): Promise<RoomRound | null> {
    const { recipe } = this.snapshot;
    return recipe && recipe.recipeHash !== round.recipe.recipeHash ? this.store!.updateRoundRecipe(round.capture.captureId, recipe) : round;
  }
  private async loadRound(capture: RoomCapture, current: () => boolean) {
    const found = await this.store?.loadRound(capture.captureId); this.check();
    const round = found && await this.caughtUp(found); this.check();
    if (round && current()) this.patch({ round: round.project, savedShots: round.project.media.filter(media => media.kind === "photo").length });
  }
  private async updateRound(captureId: string) {
    const round = await this.store?.loadRound(captureId); this.check();
    // It was deleted in My projects.
    if (!round && this.snapshot.round?.id === captureId) this.patch({ round: null, savedShots: 0 });
    if (round && this.snapshot.round?.id === captureId) {
      const savedShots = round.project.media.filter(media => media.kind === "photo").length;
      this.patch({ round: round.project, savedShots, ...(savedShots === round.capture.shotIds.length * round.capture.memberIds.length ? { status: ALL_SAVED } : {}) });
    }
  }
  capture(): Promise<void> { return this.beginCapture(false); }
  async keepIncompleteRoundAndCapture(): Promise<void> {
    await this.enqueue(async () => {
      if (!this.store || this.snapshot.room.selfId !== this.snapshot.room.hostId || this.snapshot.capturing || this.holdsPhotos) throw new Error("not_ready");
      if (this.pendingWrite) await this.persistRecipe(this.pendingWrite);
      const { round, room } = this.snapshot;
      if (!round || !room.capture || round.id !== room.capture.captureId || this.snapshot.savedShots >= room.capture.memberIds.length * room.capture.shotIds.length) throw new Error("not_ready");
      const preserved = await this.store.loadRound(round.id); this.check();
      // Another photo can come in meanwhile, so what's stored may be newer than what's on screen.
      if (!preserved || preserved.project.id !== round.id || preserved.project.revision < round.revision) throw new Error("state_conflict");
    });
    // Outside the queue, because a round the server refuses has this page ask for news, and that waits for the queue too.
    await this.beginCapture(true);
  }
  private async beginCapture(allowIncomplete: boolean, again = false): Promise<void> {
    if (this.recoveringOriginals) throw new Error("not_ready");
    if (this.holdsPhotos) throw new Error("unsaved_local_photos");
    const { engine } = this; if (!engine) throw new Error("camera_needed");
    const { room, recipe, peers, round } = this.snapshot;
    if (room.selfId !== room.hostId) { engine.requestCapture(); this.patch({ status: "Request sent. The host will start once everyone's ready." }); return; }
    if (!recipe || this.snapshot.capturing || this.snapshot.pendingProposal || this.pendingWrite || peers.length < 1 || !peers.every(peer => peer.connected)) throw new Error("not_ready");
    if (!allowIncomplete && round && room.capture && this.snapshot.savedShots < room.capture.memberIds.length * room.capture.shotIds.length) throw new Error("not_ready");
    const shots = recipe.recipe.editor.template ? Math.max(...Object.values(recipe.recipe.editor.template.requiredSources)) : LAYOUTS.find(layout => layout.id === recipe.recipe.editor.layoutId)!.shots;
    const intervalMs = recipe.recipe.editor.story ? 15000 : 2500;
    if (this.serverNow + COUNTDOWN_MS + (shots - 1) * intervalMs + HANDOVER_MS > room.expiresAt) throw new Error("room_closing");
    this.setup = null; this.patch({ capturing: true, starting: true, canCancel: true, captureRequest: null, error: null });
    const early = freeAgain(room.capture) - this.serverNow;
    this.stopWaiting();
    if (early > 0) {
      this.startTimer = setTimeout(() => {
        this.startTimer = undefined;
        if (!this.snapshot.capturing) return;
        this.patch({ capturing: false }); void this.action(() => this.beginCapture(allowIncomplete));
      }, early);
      return;
    }
    const captureId = crypto.randomUUID(); let fireAt = Infinity;
    try {
      await this.cancelling;
      if (!this.snapshot.capturing) return;
      fireAt = this.serverNow + COUNTDOWN_MS;
      const prepared = engine.prepareCapture({ captureId, rosterRevision: room.rosterRevision, recipeHash: recipe.recipeHash, shotIds: Array.from({ length: shots }, () => crypto.randomUUID()), fireAt, intervalMs, profile: roomCaptureProfile(peers.length + 1, shots) }, () => captureId !== this.cancelledId);
      this.setup = { captureId, prepared };
      await prepared;
    } catch (error) {
      // A round this page had lost touch with can have started meanwhile.
      if (captureId === this.cancelledId || this.snapshot.capturing && !this.snapshot.starting) return;
      this.patch({ capturing: false });
      if (!(error instanceof Error) || error.message !== "state_conflict") throw error;
      const late = this.serverNow > fireAt - 3000;
      await this.refresh(); const newest = this.newestCapture;
      if (newest?.state === "prepared" || freeAgain(newest) > this.serverNow) throw error;
      // No other round is in the way. Something changed in the same moment, the request took too long, or the room has had its 32 rounds.
      if (!again) return this.beginCapture(allowIncomplete, true);
      throw new Error(late ? "room_unreachable" : "no_rounds_left");
    }
    // Only a head start on everyone's answers.
    await engine.refresh().catch(() => undefined);
  }
  private async persistRecipe(commit: RecipeCommit) {
    if (!this.store) throw new Error("not_ready");
    this.pendingWrite = commit;
    const draft = this.pendingWriteMode === "accept-host" ? (await this.store.acceptHostSnapshot(commit, this.pendingAcceptanceCaptureId)).draft : await this.store.saveRecipe(commit); this.check();
    if (this.snapshot.round) {
      if (this.pendingWriteMode !== "accept-host") await this.store.updateRoundRecipe(this.snapshot.round.id, commit);
      this.check(); await this.updateRound(this.snapshot.round.id);
    }
    this.pendingWrite = null;
    this.pendingWriteMode = "normal"; this.pendingAcceptanceCaptureId = undefined;
    this.patch({ recipe: commit, draft: draft.project }); this.clearFailure();
  }
  private settleEdit() { clearTimeout(this.proposalTimer); this.proposalId = null; if (this.snapshot.pendingProposal) this.patch({ pendingProposal: false }); }
  private commitProposal(proposal: RecipeProposal, sender: string, current: () => boolean = () => true): Promise<void> {
    return this.enqueue(async () => {
      if (!current()) throw new Error("room_generation_changed");
      if (!this.coordinator || this.snapshot.capturing || this.pendingWrite) throw new Error("not_ready");
      // Somebody else's edit can land first. Nobody can change another person's part, so this one still fits on top.
      const commit = await this.coordinator.commit(sender, { ...proposal, baseRevision: this.coordinator.snapshot.revision }); this.check();
      await this.persistRecipe(commit); this.updatePeers();
    });
  }
  async edit(edit: RecipeEdit) {
    const { recipe, room } = this.snapshot;
    if (!recipe || this.snapshot.capturing || this.snapshot.pendingProposal || this.pendingWrite) throw new Error("not_ready");
    const proposal: RecipeProposal = { schemaVersion: edit.kind === "shared" ? recipeSchemaFor(edit.patch) : 1, id: crypto.randomUUID(), baseRevision: recipe.revision, edit };
    if (room.selfId === room.hostId) await this.commitProposal(proposal, room.selfId);
    else {
      if (!this.engine) throw new Error("camera_needed");
      this.engine.sendRecipeProposal(proposal); this.proposalId = proposal.id; this.patch({ pendingProposal: true });
      this.proposalTimer = setTimeout(() => { this.settleEdit(); this.fail(new Error("edit_unanswered")); }, 10000);
    }
  }
  private receiveRecipe(incoming: RecipeCommit, sender: string, live: () => boolean = () => true): Promise<void> {
    return this.enqueue(async () => {
      if (!live()) throw new Error("room_generation_changed");
      // Made for another group. The right one comes once this device and the host agree on who's here.
      const owners = Object.values(incoming.recipe.owners); if (!sameGroup(this.snapshot.room, owners as string[])) return;
      const known = this.snapshot.recipe?.revision; this.incoming = incoming;
      if (this.pendingWrite) await this.persistRecipe(this.pendingWrite);
      await this.takeDesign(sender);
      if (!this.proposalId || incoming.proposalId !== this.proposalId && incoming.revision !== known) return;
      const refused = incoming.proposalId !== this.proposalId; this.settleEdit(); if (refused) this.fail(new Error("edit_refused"));
    });
  }
  private async takeDesign(sender: string) {
    const { incoming } = this, current = this.snapshot.recipe;
    if (!incoming) return;
    if (!current) throw new Error("not_ready");
    try {
      const accepted = await acceptRecipeCommit(current, incoming, sender, this.context()); this.check();
      if (accepted !== current) await this.persistRecipe(accepted);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "recovery_required") throw error;
      // This guest missed some changes. Every design comes from the host, so its copy is only an older one and nothing is lost.
      await chooseRecipeReconnect(current.recipe, incoming, sender, this.context(), "accept-host"); this.check();
      this.pendingWriteMode = "accept-host"; this.pendingAcceptanceCaptureId = this.snapshot.round?.id;
      await this.persistRecipe(incoming);
    }
    this.incoming = null;
  }
  async retrySave() {
    await this.enqueue(async () => { if (this.pendingWrite) await this.persistRecipe(this.pendingWrite); await this.takeDesign(this.snapshot.room.hostId); this.updatePeers(); });
  }
  private publishLocalFrames() {
    this.patch({ pendingLocalFrames: [...this.localFrames.values()].map(({ id, captureId, shotIndex, bytes, persisted, downloaded }) => ({ id, captureId, shotIndex, bytes, persisted, downloaded })) });
  }
  getLocalRecoveryBlob(id: string): Blob | null { return this.localFrames.get(id)?.blob ?? null; }
  // Somebody who has downloaded a photo can leave, or go on, without this device saving or sending it.
  photoDownloaded(id: string) { const frame = this.localFrames.get(id); if (frame) { frame.downloaded = true; this.publishLocalFrames(); } }
  private get unsavedPhotos() { return [...this.localFrames.values()].some(frame => !frame.persisted && !frame.downloaded); }
  private get holdsPhotos() { return [...this.localFrames.values()].some(frame => !frame.downloaded); }
  async retryLocalFrames(): Promise<void> {
    await this.enqueue(async () => {
      if (!this.store || this.snapshot.capturing) throw new Error("not_ready");
      for (const frame of [...this.localFrames.values()]) {
        if (!frame.persisted) {
          await this.store.saveFrame({ capture: frame.capture, role: frame.role, shotIndex: frame.shotIndex, blob: frame.blob }); this.check();
          frame.persisted = true; this.publishLocalFrames(); await this.updateRound(frame.captureId);
        }
        // Nobody can get it from a room that's over.
        if (!this.gone) {
          if (!this.engine) throw new Error("camera_needed");
          await this.engine.sendSavedFrame(frame.captureId, frame.shotIndex, frame.blob); this.check();
        }
        this.localFrames.delete(frame.id); this.publishLocalFrames();
      }
      this.patch({ error: null, ...(this.gone ? {} : { status: this.waitingStatus("Your photos are saved and waiting to send.") }) });
    });
  }
  async resumeSavedOriginals(): Promise<void> {
    await this.enqueue(async () => {
      const { room, round } = this.snapshot, engine = this.engine, store = this.store;
      if (!engine || !store || !room.selfRole || !round || this.snapshot.capturing || this.pendingWrite || this.holdsPhotos || this.snapshot.pendingProposal) throw new Error("not_ready");
      const role = room.selfRole, order = round.sourceOrder[role];
      if (order.length > 4 || !round.participants.some(person => person.id === room.selfId && person.role === role)) throw new Error("state_conflict");
      const current = () => { this.check(); if (this.engine !== engine || this.snapshot.round?.id !== round.id) throw new Error("room_generation_changed"); };
      this.recoveringOriginals = true;
      try {
        let queued = 0;
        for (let index = 0; index < order.length; index++) {
          if (!order[index]) continue;
          const blob = await store.loadSavedFrame(round.id, role, index); current();
          if (!blob) throw new Error("saved_original_missing");
          await engine.sendSavedFrame(round.id, index, blob); current(); queued++;
        }
        this.patch({ error: null, status: !queued ? "You don't have any saved photos from this round." : this.snapshot.photosWaiting ? `Sending ${queued} saved photo${queued === 1 ? "" : "s"}. Missing photos will stay blank.` : this.waitingStatus(MINE_SAVED) });
      } catch (error) {
        // The next round has started, or the camera went off. Both have their own text.
        if (!(error instanceof Error) || error.message !== "room_generation_changed") throw error;
      } finally { this.recoveringOriginals = false; }
    });
  }
  async openEditableCopy(): Promise<string> {
    return this.enqueue(async () => {
      if (this.snapshot.capturing || this.snapshot.pendingProposal) throw new Error("not_ready");
      if (this.unsavedPhotos) throw new Error("unsaved_local_photos");
      if (this.pendingWrite) await this.persistRecipe(this.pendingWrite);
      const { round, earlierRound, draft } = this.snapshot, id = round?.id ?? earlierRound ?? draft?.id;
      if (!id) throw new Error("not_ready");
      const repository = await (this.dependencies.openRepository ?? openProjectRepository)(this.scope);
      try { const copy = await repository.duplicate(id, { name: "My room copy" }); this.check(); return copy.id; }
      finally { repository.close(); }
    });
  }
  async control(action: "admit" | "remove" | "lock" | "end", value?: string | boolean) {
    try {
      const result = await this.api.control(action, action === "end" ? {} : action === "lock" ? { locked: value } : { memberId: value });
      if (action === "end") { this.patch({ room: { ...this.snapshot.room, status: "ended" }, status: ENDED }); this.disconnect(); return; }
      if ("roomId" in result) await this.acceptState(result);
    } catch (error) {
      if (!refusedRequest(error)) throw error;
      // The room knows whether it's this device that's out, or only the person asking.
      await this.refresh(); if (this.gone) return;
      throw action === "admit" ? new Error("request_expired") : error;
    }
    await this.engine?.refresh().catch(() => undefined);
  }
  async reconnect() {
    this.designSent.clear(); if (this.errorProvenance === "request") this.patch({ error: null });
    const { engine } = this;
    try {
      if (engine) await engine.reconnect();
      else if (this.offeredConnection) await this.connect(this.offeredConnection.video, this.offeredConnection.stream);
      else { await this.start(); await this.refresh(); }
    // Otherwise the camera was turned off or on meanwhile, and there's nothing left to reconnect.
    } catch (error) { if (this.engine === engine) this.fail(error, engine ? "connection" : provenanceOf(error)); }
  }
  private stopWaiting() { clearTimeout(this.startTimer); this.startTimer = undefined; }
  // Not an action, because action() ignores a press while another one runs, and setting a round up is one.
  cancelCapture() {
    if (!this.snapshot.capturing || !this.snapshot.canCancel) return;
    this.stopWaiting(); this.patch({ capturing: false, status: "Round cancelled." }); this.describeAgain();
    const { engine, setup } = this;
    if (!engine || !setup) return;
    this.cancelledId = setup.captureId;
    // Only this device can start the round, so it's off even if the server never hears. The next round waits for the answer.
    const abort = () => engine.abortCapture(setup.captureId);
    this.cancelling = setup.prepared.then(abort, abort).catch(() => undefined);
  }
  /** Tells the page whether there's a new error to look at. */
  async action(action: () => Promise<unknown>): Promise<boolean> {
    if (this.snapshot.busy || this.closed) return true;
    this.clearFailure(); this.patch({ busy: true });
    try { await action(); return true; } catch (error) { this.fail(error); return false; } finally { this.patch({ busy: false }); }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.connectionGeneration++; this.unregisterScope(); this.abort.abort(); this.engine?.close(); this.coordinator?.close(); this.streams.clear();
    if (this.timer) clearTimeout(this.timer); clearTimeout(this.proposalTimer); clearTimeout(this.roundTimer); clearTimeout(this.quietTimer); this.stopWaiting();
    this.localFrames.clear(); this.offeredConnection = null; this.video = null; this.listeners.clear();
    this.closing = (async () => { await this.starting; await this.tail; await this.store?.close(); })();
    return this.closing;
  }
}
