import type { ProjectScope } from "../projects/model";
import { inspectProjectImage } from "../projects/images";
import { ROOM_LIMITS, type RoomCapture, type RoomCaptureProposal, type RoomSignal, type RoomState } from "../server/room-contract";
import { CaptureRunner, type CaptureProgress } from "./capture-v2";
import { createRoomApi, lostRequest, refusedRequest, RoomApiError, roomGroup, sameGroup, validateRoomState, type RoomApi } from "./signaling-v2";
import { CONTROL_BYTES, encodeEnvelope, PeerEnvelopeGuard, RoomProtocolError, TRANSFER_CHUNK_BYTES, type ControlPayloads, type ControlType, type Envelope, type TransferManifest } from "./protocol";
import { openTransferJournal, transferHash, type TransferJournal } from "./transfer-store";
import { PeerTransfers, retainOutgoing } from "./transfer";
import { validateRecipeCommit, validateRecipeProposal, type RecipeCommit, type RecipeProposal } from "./recipe-v2";

// Network addresses found this soon go inside the offer or answer. A device can find 20, and the server holds 16 waiting messages per person.
const GATHER_MS = 1500;
// A device works out the room's time from its fastest request. Past this, its photos could be more than a second off.
const MAX_ROUND_TRIP_MS = 2000;
// A device that hasn't heard from the room for this long may have been removed, so it stops sharing.
const OUT_OF_TOUCH_MS = 15000;
// A check that hangs is asked again after this, or one lost request would use up most of that time.
const CHECK_HANGS_MS = 4000, CHECK_AGAIN_MS = 2000;
// The browser can take a while to notice that a connection died while the page was asleep.
const START_OVER_MS = 30000;
// The others look for messages for a minute, so an offer or answer has to get out well within that.
const DELIVER_MS = 30000;
// Somebody's messages wait while a slow request for one of them is answered. Each is 16 KB at most.
const MAX_QUEUED = 128;
// A connection that drops often comes back by itself, so nothing gives up on it sooner.
const BLIP_MS = 6000;
// The preview draws nobody bigger than this. Browsers work their way up to sending each person the whole camera picture, which can take all of a device's processor.
const SENT_VIDEO_EDGE = 640, SENT_VIDEO_BITRATE = 1_000_000;
// Everyone still has to answer once a round is set up, so there's no point in asking for one later than this.
const SETUP_MS = 8000;

// Reconnect was pressed in the meantime. It asks the room again itself.
const overtaken = (error: unknown) => error instanceof Error && error.message === "room_generation_changed";
// The other device asks for the same pieces again.
const slowLink = (error: unknown) => error instanceof Error && error.message === "transfer_backpressure_timeout";
const roomFull = (error: unknown) => error instanceof RoomApiError && error.code === "room_full";

export type RoomV2Status = CaptureProgress
  | { kind: "connecting" | "connected" | "waiting-admission" | "host-absent" | "closed" }
  | { kind: "capture-ready" | "capture-committed" | "capture-aborted"; capture: RoomCapture }
  | { kind: "transfer-progress"; transferId: string; memberId: string; received: number; total: number }
  | { kind: "photos-waiting"; count: number }
  | { kind: "recovery-required"; reason: string; transferId?: string };
export interface RoomEngineV2Options {
  initial: RoomState; scope: ProjectScope; iceServers: RTCIceServer[];
  readiness(capture: RoomCapture): Promise<boolean>;
  /** Resolves once the picture is taken, or null if the camera had none. saveShot stores it. */
  captureShot(capture: RoomCapture, index: number): Promise<Blob | null>;
  saveShot(capture: RoomCapture, index: number, blob: Blob): Promise<void>;
  commitRemoteFrame(frame: { manifest: TransferManifest; blob: Blob; capture: RoomCapture }): Promise<void>;
  onState(state: RoomState): void;
  onStatus(status: RoomV2Status): void;
  onPeerDisconnected?(member: RoomState["members"][number]): void;
  onRemoteStream(member: RoomState["members"][number], stream: MediaStream): void;
  onError(code: string): void;
  onRecipeProposal?(proposal: RecipeProposal, sender: RoomState["members"][number]): Promise<void>;
  onRecipeCommit?(commit: RecipeCommit, sender: RoomState["members"][number]): Promise<void>;
  onCaptureRequest?(sender: RoomState["members"][number]): void | Promise<void>;
  api?: RoomApi; journal?: TransferJournal; openJournal?: (now: () => number) => Promise<TransferJournal>;
  createPeer?: (configuration: RTCConfiguration) => RTCPeerConnection;
}
interface Peer {
  member: RoomState["members"][number]; pc: RTCPeerConnection; dc: RTCDataChannel | null;
  guard: PeerEnvelopeGuard; seq: number; hello: boolean; transfers: PeerTransfers | null;
  pending: Promise<void>; queued: number; candidates: RTCIceCandidateInit[]; lastCaptureRequestAt: number; remoteSdp: string | null;
  offerId: string; rosterRevision: number;
  gathered: Promise<void>; endGathering: () => void; dropped: Promise<void>; drop: () => void; described: boolean; relayed: boolean; sent: boolean; blip?: ReturnType<typeof setTimeout>;
}

export class RoomEngineV2 {
  private snapshot: RoomState;
  private api: RoomApi;
  private journal: TransferJournal | null = null;
  private runner: CaptureRunner | null = null;
  private peers = new Map<string, Peer>();
  private stream: MediaStream | null = null;
  private controller = new AbortController();
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private signalTimer: ReturnType<typeof setTimeout> | null = null;
  private signalCursor = 0;
  private signalRewinds = 0;
  private expectedSignalReset = false;
  private signalUntil = 0;
  private signalsHeardAt = Infinity;
  private statePending: Promise<RoomState> | null = null;
  private serverOffset = 0;
  private bestRtt = Infinity;
  private signalBusy = false;
  private lastStateAt = 0;
  private startOverUntil = 0;
  // Messages can be read again, and one that was used must never reach a newer connection.
  private handled = new Set<string>();
  private generation = 0;
  private closed = false;
  private lastCaptureRequestAt = -Infinity;
  private acknowledged = new Set<string>();
  private startedCaptures = new Set<string>();
  private captures = new Map<string, RoomCapture>();
  private checks = new Map<string, { until: number; capture: Promise<RoomCapture> }>();
  // This device's photos, with everyone who still has to get them.
  private unsent = new Map<string, Set<string>>();
  private waiting = 0;
  constructor(private readonly options: RoomEngineV2Options) {
    this.snapshot = validateRoomState(options.initial);
    // Until the first answer. Old photos are cleared by the room's time before that, and this device's clock can be hours out.
    this.serverOffset = this.snapshot.serverNow - Date.now();
    this.api = options.api ?? createRoomApi(options.initial.roomId, { signal: this.controller.signal });
  }
  get state(): RoomState { return structuredClone(this.snapshot); }
  get peerReadiness(): { member: RoomState["members"][number]; connected: boolean }[] {
    return this.snapshot.members.filter(member => member.status === "admitted" && member.id !== this.snapshot.selfId)
      .map(member => ({ member: structuredClone(member), connected: this.authorised() && this.peers.get(member.id)?.hello === true }));
  }
  private status(value: RoomV2Status) { if (!this.closed) this.options.onStatus(value); }
  private error(error: unknown) { if (!this.closed) this.options.onError(error instanceof Error ? error.message : "room_unavailable"); }
  // One request without an answer isn't news, because it's asked again. 15 seconds without one is, and refresh() reports that.
  // Being refused can be about somebody who has just left, or a connection this device has just replaced, so only the room says whether it has lost access.
  private background(error: unknown) {
    if (lostRequest(error) || overtaken(error) || slowLink(error)) return;
    if (refusedRequest(error) || error instanceof RoomApiError && error.status === 400) void this.refresh().catch(() => {});
    else this.error(error);
  }
  private async again<T>(request: () => Promise<T>, wanted: () => boolean, { mustFit = false, forever = false } = {}): Promise<T> {
    for (let wait = 1000; ;) {
      try { return await request(); }
      catch (error) {
        // The server holds 16 messages per person, each for a minute.
        const full = mustFit && roomFull(error);
        if (!full && (!lostRequest(error) || wait > 8000) || !wanted()) throw error;
        await new Promise(resolve => setTimeout(resolve, full ? 3000 : Math.max(wait, (error as RoomApiError).retryAfterMs)));
        if (!wanted()) throw error;
        if (!full) wait = forever ? Math.min(8000, wait * 2) : wait * 2;
      }
    }
  }
  private currentPeer(peer: Peer) { return !this.closed && this.peers.get(peer.member.id) === peer; }
  private now() { return Date.now() + this.serverOffset; }
  // Null until the first answer. The countdown reads it too, so it ends as the photo is taken.
  get serverNow(): number | null { return Number.isFinite(this.bestRtt) ? Math.round(this.now()) : null; }
  private authorised() { return !this.closed && this.snapshot.status === "open" && this.snapshot.members.some(member => member.id === this.snapshot.selfId && member.status === "admitted" && member.role === this.snapshot.selfRole) && this.now() < this.snapshot.expiresAt && Date.now() - this.lastStateAt < OUT_OF_TOUCH_MS; }
  // A page can freeze in the middle of anything. Once the room has been asked again, it goes on where it was.
  private async inTouch() { if (!this.closed && !this.authorised()) await this.refresh(); return this.authorised(); }
  // The others can't tell that this device needs a new connection, so its next check of the room gets one.
  private startOver() { this.startOverUntil = Math.max(this.startOverUntil, Date.now() + START_OVER_MS); }
  private someoneMissing() { return this.snapshot.members.some(member => member.status === "admitted" && member.id !== this.snapshot.selfId && !this.peers.get(member.id)?.hello); }

  async start(stream: MediaStream): Promise<void> {
    if (this.closed || this.stream) throw new Error("room_already_started");
    this.stream = stream; this.options.onState(this.state); this.status({ kind: "connecting" });
    // Expiry times are the room's, and a device's own clock can be minutes out.
    const now = () => this.now();
    this.journal = this.options.journal ?? await (this.options.openJournal?.(now) ?? openTransferJournal({ scope: this.options.scope, roomId: this.snapshot.roomId, sessionId: this.snapshot.sessionId, selfId: this.snapshot.selfId }, { now }));
    if (this.closed) { this.journal.close(); return; }
    this.runner = new CaptureRunner({ journal: this.journal, expiresAt: this.snapshot.expiresAt, now: () => this.now(),
      authorised: async (capture, answerBy, signal) => {
        // A slow answer mustn't cost the photo. The last one stands for 15 seconds, and sharing the photo asks again.
        void this.refresh().catch(() => {});
        // Somebody on their way back has until the last moment, and nobody is photographed without somebody who has just left.
        while (!signal.aborted && this.now() < answerBy) await new Promise(resolve => setTimeout(resolve, Math.min(100, answerBy - this.now())));
        // Someone else's notice can bring the start before this device's own check does, so an older answer about an older round doesn't count.
        const newest = this.snapshot.capture, replaced = newest !== null && newest.captureId !== capture.captureId && newest.fireAt >= capture.fireAt;
        return this.authorised() && !replaced && this.captures.get(capture.captureId)?.state === "committed" && capture.memberIds.every(id => this.snapshot.members.some(member => member.id === id && member.status === "admitted") && (id === this.snapshot.selfId || this.peers.get(id)?.hello === true));
      },
      capture: (capture, index) => this.captureLocal(capture, index), onProgress: value => this.status(value),
    });
    let next: number | undefined;
    try { await this.refresh(Boolean(this.snapshot.selfRole)); }
    catch (error) {
      if (lostRequest(error)) { this.startOverUntil = Infinity; next = CHECK_AGAIN_MS; }
      else if (this.closed || !overtaken(error)) throw error;
    }
    this.scheduleState(next); this.startSignals();
  }
  private scheduleState(after: number = ROOM_LIMITS.statePollMs) {
    if (this.closed) return;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => {
      let next: number | undefined;
      void this.refresh().catch(error => {
        if (overtaken(error)) return;
        if (lostRequest(error)) next = error.status === 429 ? undefined : CHECK_AGAIN_MS;
        else if (!refusedRequest(error)) this.error(error);
      }).finally(() => this.scheduleState(next));
    }, after);
  }
  private askState(renewConnection: boolean): Promise<RoomState> {
    if (renewConnection) return this.api.state(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const second = new Promise<RoomState>((resolve, reject) => { timer = setTimeout(() => { this.api.state().then(resolve, reject); }, CHECK_HANGS_MS); });
    return Promise.race([this.api.state(false), second]).finally(() => clearTimeout(timer));
  }
  async refresh(renewConnection = false): Promise<RoomState> {
    if (this.closed) throw new Error("room_closed");
    if (this.statePending) {
      try { await this.statePending; }
      catch (error) { if (!renewConnection || !overtaken(error)) throw error; }
      if (!renewConnection) return this.state;
      if (this.closed) throw new Error("room_closed");
    }
    const started = Date.now(), generation = this.generation;
    // The others gave up on this device long ago. Only a new connection makes them try again.
    if (this.lastStateAt && started - this.lastStateAt >= OUT_OF_TOUCH_MS) this.startOver();
    const renew = renewConnection || this.snapshot.selfRole !== null && started < this.startOverUntil && this.someoneMissing();
    const pending = this.askState(renew).then(async state => {
      if (this.closed || generation !== this.generation) throw new Error("room_generation_changed");
      if (state.roomId !== this.snapshot.roomId || state.sessionId !== this.snapshot.sessionId || state.selfId !== this.snapshot.selfId) throw new Error("room_identity_changed");
      const rtt = Date.now() - started, offset = state.serverNow - (started + Date.now()) / 2;
      // Two answers can't differ by more than half of both round trips, unless this device's clock was corrected in between.
      if (rtt < this.bestRtt || Math.abs(offset - this.serverOffset) > (rtt + this.bestRtt) / 2 + 50) { this.bestRtt = rtt; this.serverOffset = offset; }
      this.lastStateAt = Date.now();
      if (renew || this.startOverUntil === Infinity) this.startOverUntil = 0;
      // The page slept while this answer was on its way, and the others gave up on it.
      if (rtt >= OUT_OF_TOUCH_MS) this.startOver();
      const regrouped = roomGroup(state) !== roomGroup(this.snapshot), changed = regrouped || state.connectionEpoch !== this.snapshot.connectionEpoch, revised = state.rosterRevision !== this.snapshot.rosterRevision;
      const peerEpochChanged = state.members.some(member => member.status === "admitted" && this.snapshot.members.some(previous => previous.id === member.id && previous.connectionEpoch !== member.connectionEpoch));
      this.snapshot = state;
      const self = state.members.find(member => member.id === state.selfId);
      if (state.status !== "open" || self?.status !== "admitted" || !self.role || self.role !== state.selfRole) {
        this.runner?.cancel("access_denied"); this.closePeers(); this.options.onState(this.state);
        this.status(state.status === "open" && self?.status === "pending" ? { kind: "waiting-admission" } : { kind: "recovery-required", reason: "access_denied" });
        return this.state;
      }
      if (regrouped) this.runner?.cancel("membership_changed");
      if (changed) { this.checks.clear(); this.closePeers(); this.rewindSignals(); }
      else if (revised || peerEpochChanged) {
        // Offers and answers carry the revision, so connections that are still being made start again.
        if (revised) for (const [id, peer] of this.peers) if (!peer.hello) this.dropPeer(id);
        this.rewindSignals();
      }
      for (const [id, peer] of this.peers) if (!state.members.some(member => member.id === id && member.status === "admitted" && member.connectionEpoch === peer.member.connectionEpoch)) this.dropPeer(id);
      this.options.onState(this.state);
      if (!state.selfRole) { this.status({ kind: "waiting-admission" }); return this.state; }
      this.connectPeers();
      if (state.capture) await this.observeCapture(state.capture);
      return this.state;
    }).catch(error => {
      if (this.closed || generation !== this.generation) throw new Error("room_generation_changed");
      if (refusedRequest(error)) { this.runner?.cancel("access_denied"); this.closePeers(); this.status({ kind: "recovery-required", reason: "access_denied" }); }
      else if (Date.now() - this.lastStateAt >= OUT_OF_TOUCH_MS) { this.closePeers(); this.status({ kind: "recovery-required", reason: "authorisation_unavailable" }); }
      throw error;
    });
    this.statePending = pending;
    try { return await pending; } finally { if (this.statePending === pending) this.statePending = null; }
  }
  private connectPeers() {
    if (!this.stream || !this.snapshot.selfRole) return;
    const members = this.snapshot.members.filter(member => member.status === "admitted" && member.id !== this.snapshot.selfId);
    for (const member of members) {
      if (this.peers.has(member.id)) continue;
      const peer = this.makePeer(member);
      this.startSignals();
      if (this.snapshot.selfRole < member.role!) {
        this.attach(peer, peer.pc.createDataChannel("photobooth-v2", { ordered: true }));
        void this.describe(peer, "createOffer", peer.offerId);
      }
    }
  }
  // Never awaited: a refresh or the next signal can't wait while addresses are found.
  // An answer goes out under its offer's id, so one that comes too late can be told from the one that's wanted.
  private async describe(peer: Peer, create: "createOffer" | "createAnswer", messageId: string) {
    const { connectionEpoch } = this.snapshot, giveUp = Date.now() + DELIVER_MS;
    try {
      const description = await peer.pc[create](); if (!this.currentPeer(peer)) return;
      await peer.pc.setLocalDescription(description);
      const timer = setTimeout(peer.endGathering, GATHER_MS);
      await peer.gathered; clearTimeout(timer);
      if (!this.currentPeer(peer)) return;
      peer.described = true;
      const { type, sdp } = peer.pc.localDescription ?? description, payload = JSON.stringify({ type, sdp, rosterRevision: peer.rosterRevision, toConnectionEpoch: peer.member.connectionEpoch });
      await this.again(() => this.api.signal({ messageId, toMemberId: peer.member.id, connectionEpoch, kind: "sdp", payload }), () => this.currentPeer(peer) && Date.now() < giveUp, { mustFit: true });
      peer.sent = true;
      // Getting it out can take a while, and the reply has a minute from here.
      if (this.currentPeer(peer)) this.startSignals();
    } catch (error) {
      if (!this.currentPeer(peer)) return;
      if (lostRequest(error) || roomFull(error)) this.startOver(); else this.background(error);
    }
  }
  private makePeer(member: RoomState["members"][number]): Peer {
    const pc = (this.options.createPeer ?? (config => new RTCPeerConnection(config)))({ iceServers: this.options.iceServers, bundlePolicy: "max-bundle" });
    let endGathering = () => {}, drop = () => {};
    const dropped = new Promise<void>(resolve => { drop = resolve; });
    const gathered = new Promise<void>(resolve => { endGathering = resolve; });
    const peer: Peer = { member, pc, dc: null, seq: 0, hello: false, transfers: null, pending: Promise.resolve(), queued: 0, candidates: [], lastCaptureRequestAt: -Infinity, remoteSdp: null, offerId: crypto.randomUUID(), rosterRevision: this.snapshot.rosterRevision, gathered, endGathering, dropped, drop, described: false, relayed: false, sent: false,
      guard: new PeerEnvelopeGuard({ roomId: this.snapshot.roomId, sessionId: this.snapshot.sessionId, memberId: member.id, connectionEpoch: member.connectionEpoch, rosterRevision: this.snapshot.rosterRevision }),
    };
    this.peers.set(member.id, peer);
    this.stream?.getVideoTracks().forEach(track => {
      const sender = pc.addTrack(track, this.stream!), { width = 0, height = 0 } = track.getSettings(), parameters = sender.getParameters();
      // Firefox only follows the standard here from version 110.
      for (const encoding of parameters.encodings ?? []) Object.assign(encoding, { scaleResolutionDownBy: Math.max(1, Math.max(width, height) / SENT_VIDEO_EDGE), maxBitrate: SENT_VIDEO_BITRATE });
      sender.setParameters(parameters).catch(() => {});
    });
    pc.onicecandidate = event => {
      if (!this.currentPeer(peer)) return;
      const { relayed } = peer;
      // A relay address takes longest to get, so the others are normally in by then.
      if (event.candidate?.candidate.includes(" typ relay")) peer.relayed = true;
      if (!event.candidate || peer.relayed) peer.endGathering();
      // One relay address is enough to reach everybody, and the server only has room for 16 messages from each person.
      if (!event.candidate || !peer.described || relayed) return;
      const address = { messageId: crypto.randomUUID(), toMemberId: member.id, connectionEpoch: this.snapshot.connectionEpoch, kind: "ice" as const, payload: JSON.stringify({ ...event.candidate.toJSON(), rosterRevision: peer.rosterRevision, toConnectionEpoch: peer.member.connectionEpoch }) };
      void this.again(() => this.api.signal(address), () => this.currentPeer(peer)).catch(error => {
        // The others may still connect, so one that doesn't fit isn't a failure.
        if (this.currentPeer(peer) && !roomFull(error)) this.background(error);
      });
    };
    pc.ondatachannel = event => { if (this.currentPeer(peer)) this.attach(peer, event.channel); else event.channel.close(); };
    pc.ontrack = event => { if (this.currentPeer(peer) && event.streams[0]) this.options.onRemoteStream(member, event.streams[0]); };
    pc.onconnectionstatechange = () => {
      clearTimeout(peer.blip);
      if (["failed", "closed"].includes(pc.connectionState)) this.lost(peer);
      else if (pc.connectionState === "disconnected") peer.blip = setTimeout(() => this.lost(peer), BLIP_MS);
    };
    return peer;
  }
  // A round goes on without this connection, because every device checks who's here before each photo.
  private lost(peer: Peer) {
    if (!this.currentPeer(peer)) return;
    this.dropPeer(peer.member.id);
    const group = roomGroup(this.snapshot), tell = () => {
      if (this.closed || roomGroup(this.snapshot) !== group || this.peers.get(peer.member.id)?.hello) return;
      // They're still waiting for this device's answer, and won't make another offer by themselves.
      if (!peer.hello && !peer.sent) this.startOver();
      this.status(peer.member.id === this.snapshot.hostId ? { kind: "host-absent" } : { kind: "recovery-required", reason: "peer_disconnected" });
    };
    // Connections also close when the host lets somebody in, and the host hears about that first.
    void Promise.resolve(this.statePending).catch(() => {}).then(() => this.refresh()).then(tell, tell);
  }
  private send<T extends ControlType>(peer: Peer, type: T, payload: ControlPayloads[T]) {
    if (!this.currentPeer(peer) || !this.authorised() || peer.dc?.readyState !== "open") throw new Error("peer_unavailable");
    peer.dc.send(encodeEnvelope({ roomId: this.snapshot.roomId, sessionId: this.snapshot.sessionId, memberId: this.snapshot.selfId, connectionEpoch: this.snapshot.connectionEpoch, rosterRevision: peer.rosterRevision, seq: ++peer.seq }, type, payload));
  }
  private attach(peer: Peer, dc: RTCDataChannel) {
    if (peer.dc || dc.label !== "photobooth-v2" || !dc.ordered) { dc.close(); return; }
    peer.dc = dc; dc.binaryType = "arraybuffer"; dc.bufferedAmountLowThreshold = 32768;
    peer.transfers = new PeerTransfers({ peerId: peer.member.id, journal: this.journal!,
      wire: { control: async (type, payload) => { await this.inTouch(); this.send(peer, type, payload); }, binary: async bytes => { await this.inTouch(); if (!this.currentPeer(peer) || !this.authorised() || dc.readyState !== "open") throw new Error("peer_unavailable"); dc.send(bytes); }, writable: signal => this.writable(peer, signal) },
      authorise: (manifest, phase) => this.authoriseTransfer(peer, manifest, phase === "offer" || phase === "commit"),
      commit: async (manifest, blob) => { const capture = await this.getCapture(manifest.captureId, peer); await this.options.commitRemoteFrame({ manifest, blob, capture }); },
      behind: () => peer.queued > 0,
      onProgress: (transferId, received, total) => this.status({ kind: "transfer-progress", transferId, memberId: peer.member.id, received, total }),
      // Refusing somebody's photo means they have just been removed, not this device.
      onIncomplete: (transferId, reason) => { if (reason === "access_denied") void this.refresh().catch(() => {}); else this.status({ kind: "recovery-required", transferId, reason }); },
      onAcknowledged: async (manifest, memberIds) => {
        this.unsent.get(manifest.id)?.delete(peer.member.id); this.countWaiting();
        const capture = await this.getCapture(manifest.captureId, peer);
        if (!capture.memberIds.every(id => id === this.snapshot.selfId || memberIds.includes(id))) return;
        await this.journal!.markCommitted(manifest.id);
        this.status({ kind: "shot-saved", captureId: capture.captureId, shotId: manifest.shotId, index: capture.shotIds.indexOf(manifest.shotId) });
      },
    });
    dc.onopen = () => { if (this.currentPeer(peer)) { try { this.send(peer, "hello", { peerEpoch: peer.member.connectionEpoch }); } catch { this.lost(peer); } } };
    dc.onclose = () => this.lost(peer);
    dc.onmessage = event => {
      if (!this.currentPeer(peer)) return;
      if (peer.queued >= MAX_QUEUED || (typeof event.data === "string" ? event.data.length > CONTROL_BYTES : !(event.data instanceof ArrayBuffer) || event.data.byteLength > 28 + TRANSFER_CHUNK_BYTES)) { this.dropPeer(peer.member.id); this.error(new Error("peer_queue_full")); return; }
      peer.queued++;
      peer.pending = peer.pending.then(async () => {
        if (!this.currentPeer(peer) || !await this.inTouch() || !this.currentPeer(peer)) return;
        if (typeof event.data === "string") {
          const message = peer.guard.accept(event.data); if (message) await this.control(peer, message);
        } else if (event.data instanceof ArrayBuffer && peer.hello) await peer.transfers!.receiveChunk(event.data);
        else throw new Error("invalid_peer_message");
      }).catch(error => {
        // Whatever a dropped connection was in the middle of starts again with the next one.
        if (!this.currentPeer(peer)) return;
        if (error instanceof RoomProtocolError) this.dropPeer(peer.member.id);
        this.background(error);
      }).finally(() => { peer.queued--; });
    };
  }
  private async writable(peer: Peer, signal: AbortSignal) {
    const dc = peer.dc;
    if (!dc || !this.currentPeer(peer) || signal.aborted || dc.readyState !== "open") throw new Error("peer_unavailable");
    if (dc.bufferedAmount <= 65536) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); dc.removeEventListener("bufferedamountlow", ready); dc.removeEventListener("close", closed); signal.removeEventListener("abort", closed); if (error) reject(error); else resolve(); };
      const ready = () => finish(), closed = () => finish(new Error("peer_unavailable"));
      const timer = setTimeout(() => finish(new Error("transfer_backpressure_timeout")), BLIP_MS + 2000);
      dc.addEventListener("bufferedamountlow", ready, { once: true }); dc.addEventListener("close", closed, { once: true }); signal.addEventListener("abort", closed, { once: true });
      if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) ready();
    });
  }
  private async control(peer: Peer, message: Envelope) {
    if (message.type === "hello") {
      if ((message.payload as ControlPayloads["hello"]).peerEpoch !== this.snapshot.connectionEpoch) throw new Error("peer_epoch_changed");
      peer.hello = true;
      this.status({ kind: this.someoneMissing() ? "connecting" : "connected" });
      await peer.transfers!.offerStored(async manifest => {
        const { memberIds } = await this.getCapture(manifest.captureId, peer);
        // The server refuses to share a round with someone who wasn't in it.
        if (!memberIds.includes(peer.member.id)) return false;
        this.waitFor(manifest.id, [peer.member.id]); return true;
      });
      return;
    }
    if (!peer.hello) throw new Error("peer_handshake_required");
    switch (message.type) {
      case "ping": this.send(peer, "pong", { sentAt: (message.payload as ControlPayloads["ping"]).sentAt, repliedAt: Math.round(this.now()) }); return;
      case "pong": return;
      case "capture-notice": {
        const capture = await this.api.capture((message.payload as ControlPayloads["capture-notice"]).captureId).catch(() => null);
        if (capture) await this.observeCapture(capture); else await this.refresh();
        return;
      }
      case "capture-request":
        if (this.snapshot.selfId !== this.snapshot.hostId) throw new RoomProtocolError("host_required");
        if (performance.now() - peer.lastCaptureRequestAt < 3000) return;
        peer.lastCaptureRequestAt = performance.now();
        return this.options.onCaptureRequest?.(structuredClone(peer.member));
      case "recipe-proposal":
        if (this.snapshot.selfId !== this.snapshot.hostId) throw new RoomProtocolError("host_required");
        return this.options.onRecipeProposal?.(validateRecipeProposal(message.payload), structuredClone(peer.member));
      case "recipe-commit":
        if (peer.member.id !== this.snapshot.hostId) throw new RoomProtocolError("host_required");
        return this.options.onRecipeCommit?.(validateRecipeCommit(message.payload), structuredClone(peer.member));
      case "transfer-offer": return peer.transfers!.receiveOffer(message.payload as TransferManifest);
      case "transfer-missing": return peer.transfers!.receiveMissing(message.payload as ControlPayloads["transfer-missing"]);
      case "transfer-ack": return peer.transfers!.receiveAck(message.payload as ControlPayloads["transfer-ack"]);
    }
  }
  private startSignals() {
    if (this.closed) return;
    this.signalUntil = Date.now() + ROOM_LIMITS.negotiationSeconds * 1000; this.signalsHeardAt = Math.min(this.signalsHeardAt, Date.now());
    this.scheduleSignals(0);
  }
  private scheduleSignals(after: number) {
    if (this.signalTimer) clearTimeout(this.signalTimer);
    this.signalTimer = setTimeout(() => void this.pollSignals(), after);
  }
  // Somebody has a new connection, so messages that were skipped as unknown may count after all.
  private rewindSignals() { this.signalCursor = 0; this.signalRewinds++; this.expectedSignalReset = true; this.startSignals(); }
  private async pollSignals() {
    if (this.closed || !this.snapshot.selfRole || this.signalBusy) return;
    this.signalBusy = true;
    const epoch = this.snapshot.connectionEpoch, revision = this.snapshot.rosterRevision, rewinds = this.signalRewinds;
    // A page asked for before a rewind would move the cursor past the messages that have to be read again.
    const stale = () => this.closed || epoch !== this.snapshot.connectionEpoch || revision !== this.snapshot.rosterRevision || rewinds !== this.signalRewinds;
    try {
      const page = await this.api.poll(this.signalCursor), silentFor = Date.now() - this.signalsHeardAt; this.signalsHeardAt = Date.now();
      if (stale()) return;
      // Messages last a minute, so an offer or answer may have come and gone.
      if (silentFor >= ROOM_LIMITS.negotiationSeconds * 1000) this.startOver();
      if (!this.signalUntil && page.signals.length) this.startSignals();
      if (page.resetRequired) {
        await this.refresh();
        if (stale()) return;
        if (!this.expectedSignalReset && [...this.peers.values()].some(peer => !peer.hello)) this.status({ kind: "recovery-required", reason: "signalling_expired" });
      }
      for (const signal of page.signals) {
        if (stale()) return;
        const peer = this.peers.get(signal.fromMemberId);
        if (!peer && this.snapshot.members.some(member => member.id === signal.fromMemberId && member.status === "admitted")) return;
        try { if (peer) await this.applySignal(peer, signal, epoch, revision); }
        catch (error) { this.error(error); this.status({ kind: "recovery-required", reason: "invalid_signal" }); }
        if (stale()) return;
        this.signalCursor = Math.max(this.signalCursor, signal.id);
      }
      this.signalCursor = Math.max(this.signalCursor, page.cursor);
      if (!page.resetRequired) this.expectedSignalReset = false;
    } catch (error) { this.background(error); }
    finally {
      this.signalBusy = false;
      const missing = this.closed ? [] : [...this.peers.values()].filter(peer => !peer.hello), over = Date.now() >= this.signalUntil;
      if (!missing.length) this.signalsHeardAt = Infinity;
      // After a minute there's no hurry, but an offer can still come.
      else this.scheduleSignals(stale() ? 0 : over ? ROOM_LIMITS.statePollMs : ROOM_LIMITS.signalPollMs);
      if (missing.length && over && this.signalUntil) {
        this.signalUntil = 0;
        // Someone who never sent anything hasn't turned their camera on.
        const cameraOff = missing.every(peer => !peer.remoteSdp);
        if (!cameraOff) this.startOver();
        this.status({ kind: "recovery-required", reason: cameraOff ? "camera_off" : "connection_timeout" });
      }
    }
  }
  private async applySignal(peer: Peer, signal: RoomSignal, epoch: string, revision: number) {
    if (!this.currentPeer(peer) || signal.toMemberId !== this.snapshot.selfId || signal.connectionEpoch !== peer.member.connectionEpoch || this.handled.has(signal.messageId)) return;
    let parsed: unknown; try { parsed = JSON.parse(signal.payload); } catch { throw new Error("invalid_signal"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_signal");
    const { rosterRevision, toConnectionEpoch, ...payload } = parsed as Record<string, unknown>;
    if (!Number.isSafeInteger(rosterRevision) || typeof toConnectionEpoch !== "string") throw new Error("invalid_signal");
    if (rosterRevision !== revision || toConnectionEpoch !== epoch) return;
    this.markHandled(signal.messageId);
    const active = () => this.currentPeer(peer) && epoch === this.snapshot.connectionEpoch && revision === this.snapshot.rosterRevision;
    if (signal.kind === "sdp") {
      const description = payload as unknown as RTCSessionDescriptionInit;
      if (!["offer", "answer"].includes(description.type) || typeof description.sdp !== "string" || Object.keys(payload).some(key => !["type", "sdp"].includes(key))) throw new Error("invalid_signal");
      const fingerprint = JSON.stringify({ type: description.type, sdp: description.sdp }), offered = description.type === "offer";
      if (peer.remoteSdp === fingerprint) return;
      if (offered ? this.snapshot.selfRole! < peer.member.role! : this.snapshot.selfRole! > peer.member.role!) throw new Error("unexpected_sdp");
      if (peer.remoteSdp) {
        if (!offered) throw new Error("unexpected_renegotiation");
        // They have started over, so this end is dead even if the browser hasn't noticed yet.
        this.lost(peer); this.connectPeers();
        const fresh = this.peers.get(signal.fromMemberId); if (!fresh) return; peer = fresh;
      }
      // The browser never answers for a connection that was closed in the meantime, and the next message waits for this one.
      await Promise.race([peer.pc.setRemoteDescription(description), peer.dropped]); if (!active()) return;
      peer.remoteSdp = fingerprint;
      for (const candidate of peer.candidates.splice(0)) { await this.addAddress(peer, candidate); if (!active()) return; }
      if (offered) void this.describe(peer, "createAnswer", signal.messageId);
    } else {
      const candidate = payload as RTCIceCandidateInit;
      if (typeof candidate.candidate !== "string" || candidate.candidate.length > ROOM_LIMITS.iceBytes || Object.keys(payload).some(key => !["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(key))) throw new Error("invalid_signal");
      if (peer.pc.remoteDescription) await this.addAddress(peer, candidate);
      else if (peer.candidates.length < 16) peer.candidates.push(candidate);
    }
  }
  // The browser refuses an address from an earlier connection, and one bad address doesn't stop the others.
  private async addAddress(peer: Peer, candidate: RTCIceCandidateInit) { try { await Promise.race([peer.pc.addIceCandidate(candidate), peer.dropped]); } catch {} }
  private markHandled(messageId: string) { this.handled.add(messageId); if (this.handled.size > 256) this.handled.delete(this.handled.values().next().value!); }
  // Nobody asks for a photo twice, so a check that gave up would leave it missing until somebody reconnects.
  private askCapture(id: string, stillHere?: () => boolean, peerId?: string): Promise<RoomCapture> { return this.again(async () => { await this.inTouch(); return this.api.capture(id, peerId); }, stillHere ?? (() => !this.closed), { forever: Boolean(stillHere) }); }
  // Four people handing over a round would ask hundreds of times a minute. An answer about one person stands until the room itself is asked again.
  private askPerson(id: string, peerId: string): Promise<RoomCapture> {
    const key = `${id}/${peerId}`, known = this.checks.get(key);
    if (known && Date.now() < known.until) return known.capture;
    const check = { until: Infinity, capture: this.askCapture(id, () => this.peers.has(peerId), peerId) };
    this.checks.set(key, check);
    check.capture.then(() => { check.until = Date.now() + ROOM_LIMITS.statePollMs; }, () => { if (this.checks.get(key) === check) this.checks.delete(key); });
    return check.capture;
  }
  private async getCapture(id: string, peer?: Peer): Promise<RoomCapture> {
    const existing = this.captures.get(id);
    if (existing?.state === "committed") return existing;
    const capture = await this.askCapture(id, peer && (() => this.currentPeer(peer))); this.captures.set(id, capture); return capture;
  }
  private async authoriseTransfer(peer: Peer, manifest: TransferManifest, fresh = false) {
    if (!this.currentPeer(peer) || !peer.hello || !await this.inTouch() || manifest.roomId !== this.snapshot.roomId || manifest.sessionId !== this.snapshot.sessionId || manifest.expiresAt > this.snapshot.expiresAt) throw new Error("transfer_identity");
    const capture = fresh ? await this.askPerson(manifest.captureId, peer.member.id) : await this.getCapture(manifest.captureId, peer);
    if (!await this.inTouch() || !this.currentPeer(peer)) throw new Error("transfer_identity");
    const owner = this.snapshot.members.find(member => member.id === manifest.memberId && member.status === "admitted");
    if (capture.state !== "committed" || !capture.memberIds.includes(this.snapshot.selfId) || !capture.memberIds.includes(peer.member.id)
      || !capture.memberIds.includes(manifest.memberId) || !capture.shotIds.includes(manifest.shotId) || owner?.role !== manifest.role
      || ![this.snapshot.selfId, peer.member.id].includes(manifest.memberId) || manifest.bytes > capture.profile.maxPhotoBytes || manifest.width * manifest.height > capture.profile.maxPhotoPixels) throw new Error("transfer_not_authorised");
  }
  private async observeCapture(capture: RoomCapture): Promise<void> {
    if (this.closed) return;
    const before = this.captures.get(capture.captureId)?.state;
    // Nothing brings an aborted round back or stops one that has started, so this is an old answer or one already handled.
    if (before === "aborted" || before === "committed" && capture.state === "prepared") return;
    this.captures.set(capture.captureId, capture);
    if (!capture.memberIds.includes(this.snapshot.selfId)) return;
    // Declining somebody raises the revision, which stops a round that's being set up but not one that has started.
    if (capture.state === "prepared" ? capture.rosterRevision !== this.snapshot.rosterRevision : capture.state === "committed" && !sameGroup(this.snapshot, capture.memberIds)) return;
    if (capture.state === "prepared" && !this.acknowledged.has(capture.captureId)) {
      const peersReady = capture.memberIds.every(id => id === this.snapshot.selfId || this.peers.get(id)?.hello);
      if (this.bestRtt > MAX_ROUND_TRIP_MS) { this.status({ kind: "recovery-required", reason: "clock_sync_unreliable" }); return; }
      if (!peersReady || !await this.options.readiness(capture) || !this.authorised()) return;
      try { await this.api.ack(capture); }
      catch (error) {
        // The host can cancel, or have everyone's answers already, while this one is on its way.
        const latest = error instanceof Error && error.message === "state_conflict" ? await this.api.capture(capture.captureId) : null;
        if (!latest || latest.state === "prepared") throw error;
        return this.observeCapture(latest);
      }
      this.acknowledged.add(capture.captureId);
      if (this.captures.get(capture.captureId)?.state === "prepared") this.status({ kind: "capture-ready", capture });
    } else if (capture.state === "committed" && !this.startedCaptures.has(capture.captureId)) {
      this.startedCaptures.add(capture.captureId);
      // It finished while this page was away.
      if (this.now() > capture.fireAt + (capture.shotIds.length - 1) * capture.intervalMs + 1000) return;
      this.status({ kind: "capture-committed", capture });
      void this.runner?.run(capture).catch(error => this.error(error));
    } else if (capture.state === "aborted") {
      if (this.startedCaptures.has(capture.captureId)) this.runner?.cancel("capture_aborted");
      if (before === "prepared") this.status({ kind: "capture-aborted", capture });
    }
  }
  private async captureLocal(capture: RoomCapture, index: number) {
    const blob = await this.options.captureShot(capture, index);
    if (!blob) return null;
    const saved = this.options.saveShot(capture, index, blob).then(() => this.status({ kind: "local-original-saved", captureId: capture.captureId, shotId: capture.shotIds[index], index }));
    return { saved, share: () => this.publishLocalFrame(capture, index, blob) };
  }
  private async publishLocalFrame(capture: RoomCapture, index: number, blob: Blob) {
    if (this.closed) throw new Error("room_closed");
    const info = await inspectProjectImage(blob);
    if (this.closed || blob.size > capture.profile.maxPhotoBytes || info.width * info.height > capture.profile.maxPhotoPixels || blob.type !== info.mime) throw new Error("capture_profile_exceeded");
    const manifest: TransferManifest = { id: crypto.randomUUID(), roomId: this.snapshot.roomId, sessionId: this.snapshot.sessionId, captureId: capture.captureId, shotId: capture.shotIds[index], memberId: this.snapshot.selfId, role: this.snapshot.selfRole!, mime: info.mime, width: info.width, height: info.height, bytes: blob.size, sha256: await transferHash(new Uint8Array(await blob.arrayBuffer())), chunkSize: TRANSFER_CHUNK_BYTES, chunks: Math.ceil(blob.size / TRANSFER_CHUNK_BYTES), expiresAt: this.snapshot.expiresAt };
    const retained = await retainOutgoing(this.journal!, manifest, blob);
    if (retained.committed) return;
    this.waitFor(retained.manifest.id, capture.memberIds.filter(id => id !== this.snapshot.selfId && !retained.acknowledgedBy.includes(id)));
    const waiting = [...this.peers.values()].filter(peer => peer.hello && capture.memberIds.includes(peer.member.id) && !retained.acknowledgedBy.includes(peer.member.id));
    await Promise.all(waiting.map(async peer => {
      try { await this.authoriseTransfer(peer, retained.manifest, true); this.send(peer, "transfer-offer", retained.manifest); }
      // They're offered it again when they're back. Somebody who has just been removed doesn't get it.
      catch (error) { if (refusedRequest(error)) void this.refresh().catch(() => {}); else if (this.currentPeer(peer)) throw error; }
    }));
  }
  private waitFor(transferId: string, memberIds: string[]) {
    const people = this.unsent.get(transferId) ?? new Set<string>();
    for (const id of memberIds) people.add(id);
    this.unsent.set(transferId, people); this.countWaiting();
  }
  // Only people who are here count, because staying longer doesn't help anyone else.
  private countWaiting() {
    const count = [...this.unsent.values()].filter(people => [...people].some(id => this.peers.get(id)?.hello)).length;
    if (count !== this.waiting) { this.waiting = count; this.status({ kind: "photos-waiting", count }); }
  }
  async unqueued(captureId: string, indices: number[]): Promise<number[]> {
    const { shotIds } = await this.getCapture(captureId), items = await this.journal!.list();
    return indices.filter(index => !items.some(({ direction, manifest, chunks }) => direction === "send" && manifest.captureId === captureId && manifest.shotId === shotIds[index] && chunks.every(Boolean)));
  }
  async sendSavedFrame(captureId: string, index: number, blob: Blob): Promise<void> {
    const capture = await this.getCapture(captureId);
    if (!await this.inTouch() || !this.journal || !this.snapshot.selfRole || capture.state !== "committed" || !capture.memberIds.includes(this.snapshot.selfId) || !Number.isInteger(index) || index < 0 || index >= capture.shotIds.length) throw new Error("capture_not_authorised");
    await this.publishLocalFrame(capture, index, blob);
    await this.journal.finishShot(capture.captureId, capture.shotIds[index]);
  }
  async prepareCapture(proposal: RoomCaptureProposal, wanted: () => boolean = () => true): Promise<RoomCapture> {
    if (this.snapshot.selfId !== this.snapshot.hostId) throw new Error("host_required");
    // Even if every answer gets lost, the server may have it, so any later news is about a round this device asked for.
    this.captures.set(proposal.captureId, { ...proposal, memberIds: [], acks: [], state: "prepared" });
    const capture = await this.again(() => this.api.prepare(proposal), () => !this.closed && wanted() && this.now() < proposal.fireAt - SETUP_MS); this.notice(capture);
    try { await this.observeCapture(capture); } catch (error) { if (!lostRequest(error)) throw error; } // The next check of the room answers again.
    return capture;
  }
  sendRecipeProposal(proposal: RecipeProposal): void {
    if (this.snapshot.selfId === this.snapshot.hostId) throw new Error("host_uses_local_coordinator");
    const peer = this.peers.get(this.snapshot.hostId);
    if (!peer?.hello) throw new Error("host_unavailable");
    this.send(peer, "recipe-proposal", validateRecipeProposal(proposal));
  }
  requestCapture(): void {
    if (this.snapshot.selfId === this.snapshot.hostId) throw new Error("host_prepares_capture");
    const peer = this.peers.get(this.snapshot.hostId);
    if (!peer?.hello) throw new Error("host_unavailable");
    if (performance.now() - this.lastCaptureRequestAt < 3000) throw new Error("capture_request_rate_limited");
    this.send(peer, "capture-request", {});
    this.lastCaptureRequestAt = performance.now();
  }
  sendRecipeCommit(commit: RecipeCommit, toMemberId?: string): void {
    if (this.snapshot.selfId !== this.snapshot.hostId) throw new Error("host_required");
    const checked = validateRecipeCommit(commit);
    const targets = toMemberId ? [this.peers.get(toMemberId)] : this.peerReadiness.map(item => this.peers.get(item.member.id));
    if (targets.some(peer => !peer?.hello)) throw new Error("peer_unavailable");
    for (const peer of targets) this.send(peer!, "recipe-commit", checked);
  }
  async commitCapture(captureId: string): Promise<RoomCapture> { const capture = await this.api.commit(captureId); await this.observeCapture(capture); this.notice(capture); return capture; }
  // The server drops it by itself once it's too late to start.
  async abortCapture(captureId: string): Promise<RoomCapture> { const capture = await this.again(() => this.api.abort(captureId), () => !this.closed && this.now() < (this.captures.get(captureId)?.fireAt ?? 0)); await this.observeCapture(capture); this.notice(capture); return capture; }
  // Only a head start: everyone's next check of the room brings the same news.
  private notice(capture: RoomCapture) { for (const peer of this.peers.values()) if (peer.hello) try { this.send(peer, "capture-notice", { captureId: capture.captureId }); } catch {} }
  async admit(memberId: string) { await this.api.control("admit", { memberId }); return this.refresh(); }
  async remove(memberId: string) { await this.api.control("remove", { memberId }); return this.refresh(); }
  async lock(locked: boolean) { await this.api.control("lock", { locked }); return this.refresh(); }
  async end() { await this.api.control("end", {}); this.close(); }
  async reconnect() { this.generation++; this.closePeers(); this.signalCursor = 0; this.expectedSignalReset = true; this.startOverUntil = Infinity; await this.refresh(true); this.startSignals(); }
  private dropPeer(id: string) { const peer = this.peers.get(id); if (!peer) return; this.peers.delete(id); this.markHandled(peer.offerId); clearTimeout(peer.blip); peer.endGathering(); peer.drop(); peer.transfers?.close(); peer.dc?.close(); peer.pc.close(); this.options.onPeerDisconnected?.(structuredClone(peer.member)); this.countWaiting(); }
  private closePeers() { for (const id of [...this.peers.keys()]) this.dropPeer(id); }
  close() {
    if (this.closed) return;
    this.closed = true; this.generation++; this.controller.abort(); this.runner?.cancel("room_closed");
    if (this.stateTimer) clearTimeout(this.stateTimer); if (this.signalTimer) clearTimeout(this.signalTimer);
    this.closePeers(); this.journal?.close(); this.options.onStatus({ kind: "closed" });
  }
}
