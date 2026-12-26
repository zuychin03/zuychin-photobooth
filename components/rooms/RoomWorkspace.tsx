"use client";

import { useAppNavigationGuard } from "@/components/AppNavigation";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Camera, Check, Copy, LoaderCircle, LockKeyhole, Palette, RefreshCw, Users, X } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { useStickyTop } from "@/components/ui/useStickyTop";
import { useAuth } from "@/lib/auth";
import { useBoothSession } from "@/lib/session";
import { useCamera } from "@/hooks/useCamera";
import { useCuratedAssets } from "@/hooks/useCuratedAssets";
import type { RoomState } from "@/lib/server/room-contract";
import { claimRoomTab, roomScope, roomV2Url } from "@/lib/rtc/entry-v2";
import { RoomWorkspaceController, type WorkspaceSnapshot } from "@/lib/rtc/workspace-controller";
import { SharedPreviewPainter, type SharedPreviewStatus } from "@/lib/shared-preview";
import { LAYOUTS, cellShotIndex, layoutCells, layoutRoles, type Role } from "@/lib/layouts";
import { FRAMES, STICKER_PACKS, stickerAssetUrl } from "@/lib/decor";
import { FILTERS } from "@/lib/filters";
import { SCENES } from "@/lib/scenes";
import { defaultCellEdit } from "@/lib/projects/transforms";
import type { RecipeEdit } from "@/lib/rtc/recipe-v2";
import { StoryGuide } from "@/components/StoryGuide";
import { storyCaptureProgress, storyStep } from "@/lib/stories/model";
import { Dropdown } from "@/components/Dropdown";
import { LayoutPicker } from "@/components/LayoutPicker";
import { StripStyleControls } from "@/components/StripStyleControls";
import { resolveStrip } from "@/lib/strip-style";
import { RoomPostcard } from "./RoomPostcard";
import { RoomRoundPreview } from "./RoomRoundPreview";
import { downloadProjectBlob } from "@/lib/projects/download";
import { keepScreenOn } from "@/lib/wake-lock";

// A browser can stop a video that's out of sight or in the background, and a stopped one can't be shown or photographed.
function keepPlaying(video: HTMLVideoElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const play = () => { if (!document.hidden && video.srcObject) void video.play().catch(() => {}); };
  const paused = () => { clearTimeout(timer); timer = setTimeout(play, 250); };
  video.addEventListener("pause", paused); document.addEventListener("visibilitychange", play);
  return () => { clearTimeout(timer); video.removeEventListener("pause", paused); document.removeEventListener("visibilitychange", play); };
}
const behavior = (): ScrollBehavior => matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
const showElement = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest", behavior: behavior() });
const showCamera = (element: HTMLElement | null) => {
  if (!element || !matchMedia("(max-height: 540px)").matches) { showElement(element); return; }
  // On a phone held sideways it's as tall as the screen, and the room the page keeps for its menus would cut it off.
  const { top, height } = element.getBoundingClientRect();
  scrollBy({ top: top + (height - innerHeight) / 2, behavior: behavior() });
};

export default function RoomWorkspace({ initial }: { initial: RoomState }) {
  const { user } = useAuth();
  const ownerId = user?.id ?? null;
  const [controller, setController] = useState<RoomWorkspaceController | null>(null), [elsewhere, setElsewhere] = useState(false);
  useEffect(() => {
    if (elsewhere) return;
    const current = new RoomWorkspaceController(initial, roomScope(ownerId, initial));
    let active = true;
    queueMicrotask(() => { if (active) { setController(current); void current.start(); } });
    // A photo that couldn't be saved is only in this tab.
    const release = claimRoomTab(initial.roomId, () => setElsewhere(true), { busy: () => current.getSnapshot().pendingLocalFrames.some(frame => !frame.persisted && !frame.downloaded), subscribe: current.subscribe });
    return () => { active = false; release(); current.close(); };
  }, [initial, ownerId, elsewhere]);
  if (elsewhere) return <main className="mx-auto flex w-full max-w-xl flex-1 flex-col px-4 pt-4 pb-10 sm:px-6 sm:pt-10"><section role="alert" className="panel page-body my-auto p-5 sm:p-8"><h1 className="font-display text-[2rem] leading-[1.12] sm:text-4xl">You opened this room in another tab</h1><p className="mt-3 text-muted-foreground">Only one tab can be in the room at a time, so this one has stopped.</p><div className="mt-6 flex flex-wrap gap-2"><button className="btn btn-primary" onClick={() => location.reload()}>Use this tab instead</button><Link className="btn btn-quiet" href="/projects">My projects</Link></div></section></main>;
  return controller ? <Workspace controller={controller} /> : <main className="booth-mode flex w-full flex-1 items-center justify-center px-6 py-20"><p role="status" className="flex items-center gap-2 text-sm font-bold text-muted-foreground"><LoaderCircle size={18} className="animate-spin motion-reduce:animate-none" aria-hidden />Opening your room…</p></main>;
}

export function Workspace({ controller, fixtureCamera, fixtureProjectDatabaseName, onOpenCopy, previewActive = true }: { controller: RoomWorkspaceController; fixtureCamera?: ReturnType<typeof useCamera>; fixtureProjectDatabaseName?: string; onOpenCopy?(id: string): Promise<void>; previewActive?: boolean }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { room, recipe, round } = snapshot;
  const router = useRouter(), session = useBoothSession();
  const [consent, setConsent] = useState(Boolean(fixtureCamera)), [copied, setCopied] = useState(false), [endConfirm, setEndConfirm] = useState(false), endButton = useRef<HTMLButtonElement>(null);
  const [progress, setProgress] = useState<{ id: string; step: number; countdown: number } | null>(null), [selectedCell, setSelectedCell] = useState("0");
  const [leaveWarning, setLeaveWarning] = useState<"wait" | "unsent" | null>(null);
  const [postcardBusy, setPostcardBusy] = useState(false), [leaving, setLeaving] = useState(false);
  const [livePaused, setLivePaused] = useState(false);
  const livePainter = useRef<SharedPreviewPainter | null>(null);
  const registerPainter = useCallback((painter: SharedPreviewPainter | null) => { livePainter.current = painter; }, []);
  const suspendLive = useCallback(async () => { setLivePaused(true); await livePainter.current?.dispose(); }, []);
  const resumeLive = useCallback(() => setLivePaused(false), []);
  const sidebar = useStickyTop();
  const view = useRef<HTMLDivElement>(null), problem = useRef<HTMLDivElement>(null);
  // On a phone the error is far above the buttons of the other panels.
  const showProblem = useCallback(() => showElement(problem.current), []);
  const actionFocus = useRef<{ control: HTMLElement; controller: RoomWorkspaceController } | null>(null);
  const alive = room.status === "open" && room.members.some(member => member.id === room.selfId && member.status !== "removed");
  const realCamera = useCamera(!fixtureCamera && consent && Boolean(room.selfRole) && alive);
  const { videoRef, stream: cameraStream, ready, attachVideo, error: cameraError, retry: retryCamera } = fixtureCamera ?? realCamera;
  const cameraReady = ready && consent && alive && Boolean(room.selfRole);
  const getVideo = useCallback(() => videoRef.current, [videoRef]);
  const host = room.selfId === room.hostId;
  const members = useMemo(() => room.members.filter(member => member.status === "admitted" && member.role), [room.members]), asking = room.members.filter(member => member.status === "pending");
  const edit = recipe?.recipe.editor;
  const roomBusy = snapshot.busy || snapshot.capturing || snapshot.pendingProposal || !alive;
  const busy = roomBusy || postcardBusy;
  // Not roomBusy: a copy is made on this device, so people can still leave with one after the room closes.
  const working = snapshot.busy || snapshot.capturing || snapshot.pendingProposal || postcardBusy, unsaved = snapshot.pendingLocalFrames.some(frame => !frame.persisted && !frame.downloaded), cannotLeave = working || unsaved;
  const expected = room.capture && round?.id === room.capture.captureId ? room.capture.shotIds.length * room.capture.memberIds.length : 0;
  const complete = Boolean(round && expected > 0 && snapshot.savedShots === expected);
  const unsent = alive ? Math.max(snapshot.photosWaiting, snapshot.pendingLocalFrames.length) : 0, arriving = alive && cameraReady && expected > 0 && !complete && !snapshot.quiet && snapshot.peers.some(peer => peer.connected);
  const unfinished = cannotLeave || unsent > 0 || arriving;
  // Somebody who was told to wait hasn't heard yet that their photos are still on the way.
  if (leaveWarning && (leaveWarning === "wait" ? !cannotLeave : !unfinished)) setLeaveWarning(null);
  // Photos that only have to be sent, or still come in, hold people back once, and the second press leaves.
  const mayLeave = useCallback(() => {
    if (!unfinished || leaveWarning === "unsent" && !cannotLeave) return true;
    setLeaveWarning(cannotLeave ? "wait" : "unsent"); return false;
  }, [unfinished, cannotLeave, leaveWarning]);
  useAppNavigationGuard(mayLeave, !fixtureCamera && !fixtureProjectDatabaseName);
  const act = (action: () => Promise<unknown>) => {
    const control = document.activeElement;
    actionFocus.current = control instanceof HTMLElement && control !== document.body ? { control, controller } : null;
    void controller.action(action).then(worked => { if (!worked) showProblem(); });
  };
  // The host answers a guest's edit later, once the press is over.
  useEffect(() => {
    if (!snapshot.pendingProposal) return;
    const before = controller.getSnapshot().error;
    return () => { const { error } = controller.getSnapshot(); if (error && error !== before) showProblem(); };
  }, [controller, showProblem, snapshot.pendingProposal]);
  const change = (value: RecipeEdit) => act(() => controller.edit(value.kind === "shared" && value.patch.layoutId && LAYOUTS.find(item => item.id === value.patch.layoutId)?.shots !== 4 ? { ...value, patch: { ...value.patch, story: null } } : value));
  const layout = LAYOUTS.find(item => item.id === edit?.layoutId);
  const fourCut = edit?.template ? Object.values(edit.template.requiredSources).every(count => count === 4) : layout?.shots === 4;
  const roomLayouts = LAYOUTS.filter(item => item.mode === snapshot.draft?.mode && item.mode !== "solo" && members.every(member => member.role && layoutRoles(item).has(member.role)));
  const hasEmptyRoles = layout && layout.mode !== "solo" && [...layoutRoles(layout)].some(role => !members.some(member => member.role === role));
  const ownRole = room.selfRole ?? "A";
  const ownCells = layout ? layoutCells(layout).filter(cell => layout.mode === "solo" || cell.owners.includes(ownRole)).map(cell => cell.index) : [0];
  const cellIndex = ownCells.includes(Number(selectedCell)) ? Number(selectedCell) : ownCells[0] ?? 0;
  const cellEdit = edit?.cellEdits[`${cellIndex}:${ownRole}`] ?? defaultCellEdit(layout ? cellShotIndex(layout, cellIndex) : 0);
  const full = Boolean(edit && edit.stickers.length + (edit.template?.layers.filter(layer => layer.kind === "sticker").length ?? 0) >= 32);
  const place = edit?.places[ownRole] ?? { dx: 0, dy: 0, scale: 1 };
  useLayoutEffect(() => {
    if (busy) return;
    const target = actionFocus.current;
    actionFocus.current = null;
    if (target?.controller === controller && target.control.isConnected && target.control.getClientRects().length
      && document.activeElement === document.body && !target.control.matches(":disabled") && !target.control.closest("[inert]")) target.control.focus({ preventScroll: true });
  }, [busy, controller]);
  useEffect(() => {
    if (!cameraReady || !videoRef.current || !cameraStream.current) return;
    void controller.connect(videoRef.current, cameraStream.current);
    return () => controller.disconnect();
  }, [cameraReady, cameraStream, videoRef, controller]);
  useEffect(() => { if (cameraReady && !fixtureCamera) return keepScreenOn(); }, [cameraReady, fixtureCamera]);
  useEffect(() => { if (cameraReady && !fixtureCamera && videoRef.current) return keepPlaying(videoRef.current); }, [cameraReady, fixtureCamera, videoRef]);
  const taking = snapshot.capturing && !snapshot.starting && room.capture?.state === "committed" ? room.capture : null;
  const takingId = taking?.captureId, fireAt = taking?.fireAt ?? 0, intervalMs = taking?.intervalMs ?? 0, shots = taking?.shotIds.length ?? 0;
  useEffect(() => {
    if (!takingId) return;
    // Only new numbers redraw the page, about once a second. Ten times a second kept slow phones too busy to take the next photo.
    const timer = setInterval(() => {
      const next = storyCaptureProgress(fireAt, intervalMs, controller.serverNow, shots);
      setProgress(last => last?.id === takingId && last.step === next.step && last.countdown === next.countdown ? last : { id: takingId, ...next });
    }, 100);
    return () => clearInterval(timer);
  }, [controller, takingId, fireAt, intervalMs, shots]);
  const countdown = progress?.id === takingId ? progress : null;
  // The page scrolls to the camera for a round, away from the story below it.
  const pose = countdown && edit?.story ? storyStep(edit.story, countdown.step, members.map(member => member.id)) : null;
  // The host can start while somebody else is further down the page.
  useEffect(() => { if (takingId) showCamera(view.current); }, [takingId]);
  useEffect(() => {
    if (fixtureCamera || fixtureProjectDatabaseName || !unfinished) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    // A download link doesn't leave the page.
    const click = (event: MouseEvent) => { if (event.target instanceof Element && event.target.closest("a[href]:not([download])") && !mayLeave()) { event.preventDefault(); event.stopPropagation(); } };
    // Not every browser lets a page hold back its Back button.
    const { navigation } = window as { navigation?: EventTarget };
    const back = (event: Event) => { if (event.cancelable && (event as Event & { navigationType?: string }).navigationType === "traverse" && !mayLeave()) event.preventDefault(); };
    window.addEventListener("beforeunload", warn); document.addEventListener("click", click, true); navigation?.addEventListener("navigate", back);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", click, true); navigation?.removeEventListener("navigate", back); };
  }, [unfinished, mayLeave, fixtureCamera, fixtureProjectDatabaseName]);
  const openCopy = async () => {
    const copyId = await controller.openEditableCopy();
    if (onOpenCopy) { await onOpenCopy(copyId); return; }
    await session.openProject(copyId, controller.scope);
    // The next page can take a while to load, and another press would make another copy.
    setLeaving(true); controller.disconnect(); setConsent(false); router.push("/customize");
  };
  const copyInvite = async () => {
    try { await navigator.clipboard.writeText(`${location.origin}${roomV2Url(room.code)}`); } catch { throw new Error("copy_failed"); }
    setCopied(true); setTimeout(() => setCopied(false), 1600);
  };
  // The button already says that photos are missing.
  const leaveWithCopy = () => { if (!cannotLeave && !unsent || mayLeave()) { setLeaveWarning(null); act(openCopy); } };
  const answer = (action: "admit" | "remove", id: string) => act(() => controller.control(action, id));
  const everyoneHere = cameraReady && snapshot.peers.length > 0 && snapshot.peers.every(peer => peer.connected);
  const lost = snapshot.pendingLocalFrames.some(frame => !frame.persisted);
  const inTouch = host ? everyoneHere : cameraReady && snapshot.peers.some(peer => peer.id === room.hostId && peer.connected);
  const unsentText = !unsent ? "Some photos from the others are still on their way." : unsent === 1 ? "1 of your photos hasn't reached everyone yet." : `${unsent} of your photos haven't reached everyone yet.`;
  return <main className="booth-mode mx-auto w-full max-w-7xl px-4 pt-4 pb-10 sm:px-8 sm:pt-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="glass flex min-h-12 items-center gap-3 rounded-full py-1.5 pr-4 pl-5"><span className="text-xs font-bold text-muted-foreground">Room</span><h1 className="text-xl font-black tracking-[0.24em] uppercase sm:text-2xl">{room.code}</h1>{room.locked && <LockKeyhole size={17} aria-label="Room locked" />}</div>
      <div className="flex flex-wrap items-center gap-3">{members.length > 0 && <span className="text-sm font-bold text-muted-foreground tabular-nums">{members.length}/4 people</span>}<button className="btn btn-glass" onClick={() => act(copyInvite)} disabled={!alive || snapshot.busy}>{copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}{copied ? "Invite copied" : "Copy invite"}</button></div>
    </header>
    <p role="status" className="sr-only">{host && alive && asking.length > 0 ? `Asking to join: ${asking.map(member => member.displayName).join(", ")}.` : ""}</p>
    <JoinRequests snapshot={snapshot} busy={busy} onAnswer={answer} className={`panel z-30 mt-4 max-h-[45dvh] overflow-y-auto p-4 ${snapshot.capturing ? "" : "sticky top-[calc(var(--app-nav-height,0px)+0.5rem)]"}`} />
    <div className="grid gap-5 pt-5 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-6">
      <section className="flex min-w-0 flex-col gap-4" aria-label="Live room">
        <h2 className="sr-only">Take photos together</h2>
        {!room.selfRole && alive ? <div className="panel grid min-h-72 place-content-center justify-items-center p-8 text-center"><span className="glyph mb-4 size-12 rounded-2xl bg-[#8b5cf6]"><Users size={24} strokeWidth={2.25} aria-hidden /></span><h3 className="font-display text-2xl">Waiting for the host</h3><p className="mt-2 max-w-sm text-sm text-muted-foreground">Your camera stays off until they let you in.</p></div> : <>
          <div ref={view} className="room-camera relative overflow-hidden rounded-[1.75rem] bg-card">
            <video ref={attachVideo} autoPlay playsInline muted aria-label="Your camera" className="pointer-events-none fixed top-0 left-0 h-px w-px opacity-0" />
            {cameraReady ? <SharedView counting={Boolean(countdown && countdown.countdown > 0)} controller={controller} getVideo={getVideo} paused={livePaused || !previewActive} registerPainter={registerPainter} /> : <div className="grid aspect-[3/2] min-h-60 place-content-center justify-items-center px-8 text-center"><Camera size={32} className="mb-4 text-muted-foreground" aria-hidden /><p className="font-display text-2xl">{alive ? "Your camera is off." : room.status !== "open" ? "This room has closed." : room.selfRole ? "You're no longer in this room." : "You're not in this room."}</p>{!alive && (room.status === "open" && !room.selfRole ? <Link className="btn btn-primary mt-4" href={roomV2Url(room.code)} replace>Ask to join again</Link> : <p className="mt-2 max-w-sm text-sm text-muted-foreground">Any photos you already saved are still on this device.</p>)}</div>}
            {countdown && countdown.countdown > 0 && <div className={`pointer-events-none absolute inset-0 grid place-content-center justify-items-center text-center text-white ${countdown.step ? "" : "bg-black/30"}`}><span className={`font-display tabular-nums drop-shadow-[0_2px_24px_rgba(0,0,0,0.55)] ${pose ? "text-7xl sm:text-8xl" : "text-8xl"}`}>{countdown.countdown}</span><span className="glass mx-4 mt-3 rounded-3xl px-4 py-1.5 text-sm font-bold">{pose ? <>{pose.prompt}<span className="block text-xs">{members.find(member => member.id === pose.directorId)?.displayName} directs this one.</span></> : shots > 1 ? `Photo ${countdown.step + 1} of ${shots}` : "Get into position"}</span></div>}
          </div>
          {alive && <label className="panel flex cursor-pointer items-start gap-3 p-4 sm:p-5"><input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-accent" checked={consent} disabled={!room.selfRole} onChange={event => setConsent(event.target.checked)} /><span className="text-sm"><strong className="block font-bold">Turn on my camera and take photos together</strong><span className="mt-0.5 block text-muted-foreground">Everyone in the room will see your video and get copies of your photos.</span></span></label>}
          {cameraError && <div role="alert" className="notice border border-destructive/25 bg-destructive/8"><p>Couldn&apos;t start your camera. Check that it&apos;s allowed and that no other app is using it.</p><div className="mt-3 flex flex-wrap gap-2"><button className="btn btn-quiet min-h-10 text-sm" onClick={retryCamera}>Try again</button><Link className="btn btn-quiet min-h-10 text-sm" href="/booth">Use the solo booth</Link></div></div>}
        </>}
        {room.selfRole && alive && <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn-primary min-h-12 px-6" disabled={busy || !cameraReady || !recipe || (host && (!everyoneHere || Boolean(round && !complete)))} onClick={() => act(() => controller.capture())}><Camera size={18} aria-hidden />{taking ? snapshot.sending ? "Sending photos…" : "Taking photos…" : snapshot.capturing ? "Getting everyone ready…" : host ? round ? "Take another round" : "Get everyone ready" : "Ask for a photo round"}</button>
          {snapshot.capturing && snapshot.canCancel && host && <button className="btn btn-quiet" onClick={() => controller.cancelCapture()}>Cancel round</button>}
          {!snapshot.capturing && cameraReady && <button className="btn btn-quiet" disabled={busy} onClick={() => act(() => controller.reconnect())}><RefreshCw size={15} aria-hidden /> Reconnect</button>}
        </div>}
        {snapshot.captureRequest && host && alive && !snapshot.capturing && <p role="status" className="text-sm font-bold text-accent">{snapshot.captureRequest} wants to take some photos.</p>}
        {edit && alive && fourCut && (host || edit.story) && <div><StoryGuide plan={edit.story ?? null} members={members.map(member => ({ id: member.id, name: member.displayName }))} editable={host} disabled={busy} activeStep={edit.story ? countdown?.step : undefined} onChange={story => change({ kind: "shared", patch: { story, ...(story && !edit.template && layout?.shots !== 4 ? { layoutId: "quad-story" } : {}) } })} />{edit.story && <p className="mt-2 text-xs text-muted-foreground">There are 15 seconds between story photos.</p>}</div>}
        <p role="status" className="text-sm text-muted-foreground">{cameraReady && snapshot.status === "Turn on your camera when you're ready." ? host && members.length < 2 ? "Camera ready. Let people in when they ask to join." : "Camera ready. Waiting for everyone else." : snapshot.status}</p>
        {snapshot.pendingLocalFrames.length > 0 && !snapshot.capturing && <section role="alert" className="panel p-5"><h3 className="font-bold text-accent">{unsaved ? "Keep this tab open. A photo hasn't saved yet." : lost ? "This device couldn't save a photo." : "Your photo saved, but it didn't reach everyone."}</h3><p className="mt-2 text-sm text-muted-foreground">{unsaved ? "This device couldn't save every photo. Try again or download a copy now, because closing the tab could lose it." : lost ? "You've downloaded it, so you can leave or go on without it. Try again to save it here too." : alive ? "Try again to send it to the room." : "It can't be sent any more. It's still saved on this device."}</p><div className="mt-4 flex flex-wrap gap-2">{(alive || lost) && <button className="btn btn-primary min-h-10 text-sm" disabled={working} onClick={() => act(() => controller.retryLocalFrames())}>Try again</button>}{snapshot.pendingLocalFrames.map(frame => <button key={frame.id} className="btn btn-quiet min-h-10 text-sm" onClick={() => { const blob = controller.getLocalRecoveryBlob(frame.id); if (blob) { downloadProjectBlob(blob, `room-${room.code}-photo-${frame.shotIndex + 1}-recovery.jpg`); controller.photoDownloaded(frame.id); } }}>Download photo {frame.shotIndex + 1}</button>)}</div>{leaveWarning && unsaved && <p ref={showElement} className="mt-3 scroll-mt-48 text-sm font-bold">Save your photo before you leave.</p>}</section>}
        {leaveWarning && !unsaved && <p ref={showElement} role="alert" className="notice scroll-mt-48 font-bold">{!cannotLeave ? `${unsentText} ${cameraReady ? "Keep this page open a little longer" : "Turn your camera back on to send them"}, or press again to leave anyway.` : snapshot.capturing && !snapshot.canCancel ? "Wait for the photos to finish before you leave." : "Finish or cancel what's in progress before you leave."}</p>}
        {snapshot.photosWaiting > 0 && alive && !cameraReady && !leaveWarning && <p className="notice">{unsentText} Turn your camera back on to send them.</p>}
        {snapshot.error && <div ref={problem} role="alert" className="notice scroll-mt-48 border border-destructive/25 bg-destructive/8"><p>{snapshot.error}</p>{alive && <div className="mt-3 flex flex-wrap gap-2"><button className="btn btn-quiet min-h-10 text-sm" disabled={busy} onClick={() => act(() => controller.reconnect())}><RefreshCw size={15} aria-hidden /> Reconnect</button>{controller.designWaiting && <button className="btn btn-quiet min-h-10 text-sm" disabled={busy} onClick={() => act(() => controller.retrySave())}>Try saving the design again</button>}</div>}</div>}
        {!round && alive && snapshot.draft && recipe && <section className="panel p-4 sm:p-6" aria-label="Shared print preview"><h3 className="font-display text-xl">Your strip</h3><p className="mt-1 text-sm text-muted-foreground">{host ? "Pick a frame" : "The host picks the frame"} {snapshot.earlierRound ? "for the next round" : "before the first round"}.</p><RoomRoundPreview project={snapshot.draft} fixtureDatabaseName={fixtureProjectDatabaseName} suspendLive={suspendLive} resumeLive={resumeLive} /></section>}
        {!round && snapshot.earlierRound && <section className="panel p-4 sm:p-6" aria-label="Your last round"><h3 className="font-display text-xl">Your last round</h3><p className="mt-1 text-sm text-muted-foreground">It&apos;s in My projects.{alive && " Photos that are still on their way are added there too."}</p><button className="btn btn-quiet mt-4" disabled={cannotLeave || leaving} onClick={leaveWithCopy}>Leave with a copy to edit</button></section>}
        {round && <section className="panel p-4 sm:p-6" aria-label="Saved round"><h3 className="font-display text-xl">{complete ? "All the photos are in." : alive && !snapshot.quiet ? "Photos are still coming in." : "Some photos didn't arrive."}</h3><p className="mt-1 text-sm text-muted-foreground tabular-nums">{snapshot.savedShots} {expected ? `of ${expected} ` : ""}photos saved on this device.</p><ul className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">{round.participants.map(person => { const count = round.sourceOrder[person.role].filter(Boolean).length; return <li key={person.id} className="panel-muted min-w-0 p-3"><span className="block truncate font-bold">{room.members.find(member => member.id === person.id)?.displayName ?? `Person ${person.role}`}</span><p className="mt-1 text-xs text-muted-foreground tabular-nums">{count} saved{room.capture ? ` / ${room.capture.shotIds.length}` : ""}</p></li>; })}</ul><RoomRoundPreview project={round} fixtureDatabaseName={fixtureProjectDatabaseName} suspendLive={suspendLive} resumeLive={resumeLive} /><div className="mt-4 flex flex-wrap gap-2">{alive && <button className="btn btn-quiet" disabled={busy || snapshot.capturing || !snapshot.cameraConnected} onClick={() => act(() => controller.resumeSavedOriginals())}>Send my photos again</button>}<button className={`btn ${complete ? "btn-primary" : "btn-quiet"}`} disabled={cannotLeave || leaving} onClick={leaveWithCopy}>{complete ? "Leave with a copy to edit" : "Leave with what we have"}</button>{!complete && host && alive && <button className="btn btn-quiet" disabled={busy || !everyoneHere || snapshot.pendingLocalFrames.some(frame => !frame.downloaded)} onClick={() => act(() => controller.keepIncompleteRoundAndCapture())}>Keep this round as it is and go again</button>}</div>{!complete && !snapshot.capturing && !(alive && everyoneHere) && <p className="mt-3 text-xs text-muted-foreground">Missing photos will be left blank.{alive && (cameraReady ? " Reconnect to keep sharing." : " Turn on your camera to keep sharing.")}</p>}</section>}
        {complete && alive && <RoomPostcard key={`${room.sessionId}:${room.selfId}:${round!.id}:${JSON.stringify(controller.scope)}`} controller={controller} disabled={roomBusy} databaseName={fixtureProjectDatabaseName} onBusyChange={setPostcardBusy} />}
      </section>
      <aside ref={sidebar} className="flex min-w-0 flex-col gap-5 lg:sticky lg:top-[var(--sticky-top,5.5rem)] lg:self-start" aria-label="People and shared design">
        {(members.length > 0 || room.status === "open") && <Section id="room-people-title" title="Who's here" icon={Users} tone="violet" bodyClassName="mt-2" action={host && alive && <button className="btn btn-quiet min-h-10 text-sm" disabled={busy} onClick={() => act(() => controller.control("lock", !room.locked))}><LockKeyhole size={15} aria-hidden />{room.locked ? "Unlock room" : "Lock room"}</button>}>
          {members.length > 0 ? <ul className="divide-y divide-border">{members.map(member => <li key={member.id} className="flex items-center gap-3 py-3"><span className="grid h-9 w-9 shrink-0 place-content-center rounded-full bg-muted text-sm font-black">{member.role}</span><div className="min-w-0 flex-1"><p className="truncate text-sm font-bold">{member.displayName}{member.id === room.selfId ? " (you)" : ""}</p><p className="text-xs text-muted-foreground">{member.id === room.hostId ? "Host · " : ""}{member.id === room.selfId ? cameraReady ? "Camera ready" : "Camera off" : snapshot.peers.some(peer => peer.id === member.id && peer.connected) ? "Connected" : cameraReady && alive ? "Connecting" : "Not connected"}</p></div>{host && member.id !== room.selfId && alive && <button className="btn btn-plain min-h-11 min-w-11 px-0" aria-label={`Remove ${member.displayName}`} disabled={busy} onClick={() => act(() => controller.control("remove", member.id))}><X size={16} aria-hidden /></button>}</li>)}</ul> : <p className="text-sm text-muted-foreground">You&apos;ll see who&apos;s here once the host lets you in.</p>}
        </Section>}
        {edit && alive && <section className="panel flex flex-col gap-4 p-4 sm:p-6" aria-label="Shared design"><div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"><div className="flex min-w-0 items-center gap-3"><span className="glyph bg-[#f43f5e]"><Palette size={18} strokeWidth={2.25} aria-hidden /></span><h2 className="font-display text-xl leading-tight">Design it together</h2></div><p role="status" className="text-xs font-bold text-muted-foreground">{snapshot.pendingProposal ? "Waiting for the host to confirm your edit…" : inTouch ? "Up to date" : host ? "Shared once everyone's connected" : "Updates once you're connected"}</p></div>
          {!host && <p className="text-sm text-muted-foreground">The host picks the frame. You can edit your own photos and stickers.</p>}
          {host && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1"><div className="sm:col-span-2 lg:col-span-1"><p className="mb-1.5 text-sm font-bold">Layout</p><LayoutPicker columns={2} label="Layout" layouts={roomLayouts} value={edit.layoutId} disabled={busy} onChange={layoutId => change({ kind: "shared", patch: { layoutId } })} /></div><Dropdown showLabel label="Frame" value={edit.frameId} disabled={busy} options={FRAMES.map(item => ({ value: item.id, label: item.name }))} onChange={frameId => change({ kind: "shared", patch: { frameId } })} /><Dropdown showLabel label="Filter" value={edit.filterId} disabled={busy} options={FILTERS.map(item => ({ value: item.id, label: item.name }))} onChange={filterId => change({ kind: "shared", patch: { filterId } })} /><div className="sm:col-span-2 lg:col-span-1"><StripStyleControls value={resolveStrip(edit.strip)} disabled={busy} fields={["finish", "sprockets", "date"]} onChange={strip => change({ kind: "shared", patch: { strip } })} /></div><Dropdown showLabel label="Together scene" value={edit.sceneId ?? "none"} disabled={busy} options={[{ value: "none", label: "Original backgrounds" }, ...SCENES.map(item => ({ value: item.id, label: item.name }))]} onChange={sceneId => change({ kind: "shared", patch: { sceneId: sceneId === "none" ? null : sceneId } })} /><CaptionForm key={snapshot.draft?.id} value={edit.caption} busy={busy} onApply={caption => change({ kind: "shared", patch: { caption } })} /></div>}
          {hasEmptyRoles && <p className="text-xs text-muted-foreground">Spots without a person stay empty. Everyone keeps their place.</p>}
          <div className="panel-muted p-4"><fieldset disabled={busy} className="space-y-4"><legend className="mb-1 text-sm font-bold">Your photos</legend>
            {edit.sceneId && <><Range busy={busy} label="Your position" value={place.dx} min={-.5} max={.5} step={.05} onCommit={dx => change({ kind: "placement", role: ownRole, value: { ...place, dx } })} /><Range busy={busy} label="Your size" value={place.scale} min={.5} max={1.6} step={.05} onCommit={scale => change({ kind: "placement", role: ownRole, value: { ...place, scale } })} /></>}
            {!edit.template && <><Dropdown label="Your photo slot" showLabel value={String(cellIndex)} disabled={busy} options={ownCells.map(index => ({ value: String(index), label: `Slot ${index + 1}` }))} onChange={setSelectedCell} /><Range busy={busy} label="Photo zoom" value={cellEdit.zoom} min={1} max={4} step={.1} onCommit={zoom => change({ kind: "cell", role: ownRole, cellIndex, value: { ...cellEdit, zoom } })} /><Range busy={busy} label="Horizontal crop" value={cellEdit.offsetX} min={-1} max={1} step={.1} onCommit={offsetX => change({ kind: "cell", role: ownRole, cellIndex, value: { ...cellEdit, offsetX } })} /><Range busy={busy} label="Vertical crop" value={cellEdit.offsetY} min={-1} max={1} step={.1} onCommit={offsetY => change({ kind: "cell", role: ownRole, cellIndex, value: { ...cellEdit, offsetY } })} /></>}
            <div><p className="text-xs font-bold">Add a sticker</p><div className="mt-2 flex flex-wrap gap-2">{STICKER_PACKS[0].stickers.slice(0, 6).map(sticker => <button key={sticker.slug} type="button" className="grid min-h-11 min-w-11 place-items-center rounded-full bg-card" aria-label={`Add ${sticker.slug.replaceAll("_", " ")}`} disabled={full} onClick={() => { const key = Date.now() * 100 + Math.floor(Math.random() * 100); change({ kind: "sticker", role: ownRole, key, value: { key, emoji: sticker.emoji, slug: sticker.slug, x: .2 + members.findIndex(member => member.id === room.selfId) * .2, y: .94, scale: 1, rotation: 0 } }); }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={stickerAssetUrl("flat", sticker.slug)} alt="" className="h-7 w-7" />
            </button>)}</div>{full && <p className="mt-2 text-xs text-muted-foreground">You&apos;ve hit the 32-sticker limit. Remove one to add another.</p>}</div>
            {edit.stickers.filter(sticker => recipe!.recipe.stickerOwners[String(sticker.key)] === room.selfId).map(sticker => <div key={sticker.key} className="space-y-2 border-t border-border pt-3"><p className="text-sm font-bold">Your {sticker.slug.replaceAll("_", " ")} sticker</p><Range busy={busy} label={`${sticker.slug.replaceAll("_", " ")} horizontal position`} value={sticker.x} min={0} max={1} step={.05} onCommit={x => change({ kind: "sticker", role: ownRole, key: sticker.key, value: { ...sticker, x } })} /><Range busy={busy} label={`${sticker.slug.replaceAll("_", " ")} vertical position`} value={sticker.y} min={0} max={1} step={.05} onCommit={y => change({ kind: "sticker", role: ownRole, key: sticker.key, value: { ...sticker, y } })} /><button className="btn btn-danger min-h-10 text-sm" onClick={() => change({ kind: "sticker", role: ownRole, key: sticker.key, value: null })}>Remove sticker</button></div>)}
          </fieldset></div>
        </section>}
        <div className="flex flex-wrap gap-2"><Link className="btn btn-quiet" href="/projects">My projects</Link>{host && alive && <button ref={endButton} className="btn btn-danger min-h-10 text-sm" onClick={() => setEndConfirm(true)}>End room</button>}</div>
        {endConfirm && alive && <section ref={showElement} role="alert" className="notice" aria-label="Confirm end room"><p>End this room for everyone? Photos people already saved stay on their devices.</p>{(snapshot.photosWaiting > 0 || round && expected > 0 && !complete && !snapshot.quiet) && <p className="mt-2 font-bold">Some photos haven&apos;t reached everyone yet. They won&apos;t arrive if you end the room now.</p>}<div className="mt-3 flex flex-wrap gap-2"><button className="btn btn-danger min-h-10 text-sm" disabled={busy} onClick={() => act(async () => { await controller.control("end"); setConsent(false); setEndConfirm(false); })}>End for everyone</button><button className="btn btn-plain min-h-10 text-sm" onClick={() => { setEndConfirm(false); endButton.current?.focus(); }}>Keep it open</button></div></section>}
      </aside>
    </div>
  </main>;
}

function JoinRequests({ snapshot: { room, peers, capturing, roundOn }, busy, onAnswer, className }: { snapshot: WorkspaceSnapshot; busy: boolean; onAnswer(action: "admit" | "remove", id: string): void; className: string }) {
  const asking = room.members.filter(member => member.status === "pending"), here = room.members.filter(member => member.status === "admitted");
  if (room.selfId !== room.hostId || room.status !== "open" || !asking.length) return null;
  // Letting someone in reconnects everybody, which would end a round.
  const blocked = room.locked ? "Unlock the room to let people in." : here.length >= 4 ? "The room is full. Remove someone to make space." : capturing || roundOn ? "You can let people in once the photos are done." : null;
  const away = here.filter(member => member.id !== room.selfId && !peers.some(peer => peer.id === member.id && peer.connected));
  const sameName = (name: string) => away.find(member => member.displayName.toLowerCase() === name.toLowerCase());
  return <div className={className}><h3 className="text-sm font-bold">Asking to join</h3>
    {asking.map(member => { const old = sameName(member.displayName); return <div key={member.id} className="mt-3 flex flex-wrap items-center gap-2"><span className="min-w-0 flex-1 break-words text-sm font-bold">{member.displayName}</span><button className="btn btn-partner min-h-10 text-sm" aria-label={`Let in ${member.displayName}`} disabled={busy || blocked !== null} onClick={() => onAnswer("admit", member.id)}>Let in</button><button className="btn btn-quiet min-h-10 text-sm" aria-label={`Decline ${member.displayName}`} disabled={busy} onClick={() => onAnswer("remove", member.id)}>Decline</button>{old && <p className="w-full text-xs text-muted-foreground">{old.displayName} is already here but isn&apos;t connected. If it&apos;s the same person, remove the old one under Who&apos;s here first.</p>}</div>; })}
    {blocked && <p className="mt-3 text-xs text-muted-foreground">{blocked}</p>}
  </div>;
}

// Another group has another design, so the key above starts the box again.
function CaptionForm({ value, busy, onApply }: { value: string; busy: boolean; onApply(value: string): void }) {
  const [caption, setCaption] = useState(value);
  return <form className="sm:col-span-2 lg:col-span-1" onSubmit={event => { event.preventDefault(); onApply(caption); }}><label className="text-xs font-bold" htmlFor="room-caption">Caption</label><div className="mt-2 flex gap-2"><input id="room-caption" maxLength={30} placeholder="Add a caption…" value={caption} onChange={event => setCaption(event.target.value)} disabled={busy} className="field min-h-11 min-w-0 flex-1 text-sm" /><button className="btn btn-quiet shrink-0" disabled={busy}>Apply caption</button></div></form>;
}

function Range({ label, value, min, max, step, busy, onCommit }: { label: string; value: number; min: number; max: number; step: number; busy: boolean; onCommit(value: number): void }) {
  const [draft, setDraft] = useState<{ source: number; value: number; sent?: boolean }>({ source: value, value });
  const input = useRef<HTMLInputElement>(null), keyHeld = useRef(false), moved = useRef(false);
  // An edit that wasn't taken leaves the value as it was.
  if (draft.sent && !busy) setDraft({ source: value, value });
  const shown = draft.source === value ? draft.value : value;
  // A value between two steps shows as the nearest one, which isn't an edit.
  const commit = () => { const next = Number(input.current!.value); if (moved.current && next !== value) { setDraft({ source: value, value: next, sent: true }); onCommit(next); } moved.current = false; };
  // "change" comes once the slider is let go, or a screen reader moves it. A held key sends one for every step.
  useEffect(() => { const element = input.current!, change = () => { if (!keyHeld.current) commit(); }; element.addEventListener("change", change); return () => element.removeEventListener("change", change); });
  return <label className="block text-xs"><span className="flex justify-between gap-4 font-bold"><span>{label}</span><span className="tabular-nums text-muted-foreground">{shown.toFixed(2)}</span></span><input ref={input} type="range" min={min} max={max} step={step} value={shown} className="mt-2 min-h-11 w-full accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onChange={event => { moved.current = true; setDraft({ source: value, value: Number(event.target.value) }); }} onKeyDown={() => { keyHeld.current = true; }} onKeyUp={() => { keyHeld.current = false; commit(); }} onBlur={() => { if (keyHeld.current) { keyHeld.current = false; commit(); } }} /></label>;
}

function SharedView({ controller, getVideo, paused, counting, registerPainter }: { controller: RoomWorkspaceController; getVideo(): HTMLVideoElement | null; paused: boolean; counting: boolean; registerPainter(value: SharedPreviewPainter | null): void }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const canvas = useRef<HTMLCanvasElement>(null), others = useRef<HTMLDivElement>(null);
  const painterRef = useRef<SharedPreviewPainter | null>(null);
  const [status, setStatus] = useState<SharedPreviewStatus | null>(null);
  const scene = SCENES.find(item => item.id === snapshot.recipe?.recipe.editor.sceneId) ?? null;
  const assets = useCuratedAssets(scene?.assetId ?? null, null);
  const members = snapshot.room.members.filter(member => member.status === "admitted" && member.role);
  const roles = members.map(member => member.role!) as Role[];
  const inputKey = `${snapshot.remoteStreamRevision}:${snapshot.room.connectionEpoch}:${members.map(member => `${member.id}:${member.connectionEpoch}:${snapshot.peers.find(peer => peer.id === member.id)?.connected}`).join(":")}`;
  useEffect(() => {
    const video = getVideo();
    if (!canvas.current || !video || !snapshot.room.selfRole || paused) return;
    const painter = new SharedPreviewPainter(canvas.current, { onStatus: setStatus });
    painterRef.current = painter;
    registerPainter(painter);
    const stop: (() => void)[] = [];
    const inputs = [{ role: snapshot.room.selfRole, video, mirror: true }];
    for (const [id, stream] of controller.remoteStreams) {
      const member = members.find(item => item.id === id);
      if (!member?.role) continue;
      const remote = document.createElement("video"); remote.muted = true; remote.playsInline = true; remote.srcObject = stream;
      // Some browsers only play a video that's on the page.
      others.current?.append(remote); void remote.play().catch(() => {}); inputs.push({ role: member.role, video: remote, mirror: true });
      const release = keepPlaying(remote); stop.push(() => { release(); remote.pause(); remote.srcObject = null; remote.remove(); });
    }
    painter.start({ inputs, intendedRoles: roles, localRole: snapshot.room.selfRole, scene, sceneAsset: scene?.assetId ? assets.resources.get(scene.assetId) : null, places: { ...snapshot.recipe?.recipe.editor.places } });
    return () => { painterRef.current = null; registerPainter(null); void painter.dispose(); for (const end of stop) end(); };
    // Media references are reconciled by connection epochs; recipe changes rebuild the bounded painter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, getVideo, inputKey, scene, assets.resources, snapshot.recipe?.recipe.editor.places, paused, registerPainter]);
  const label = paused ? "Live preview paused" : status?.mode === "together" ? "Together preview" : status?.mode === "warming" ? "Preparing Together preview…" : status?.mode === "local-only" ? "Your camera only · waiting for the others" : status?.mode === "waiting" ? "Waiting for cameras to start" : "Camera previews";
  return <><div ref={others} aria-hidden className="pointer-events-none fixed top-0 left-0 h-px w-px overflow-hidden opacity-0" /><canvas ref={canvas} className="aspect-[3/2] w-full" aria-label={label} /><div className={`absolute right-3 bottom-3 left-3 flex-wrap items-center justify-between gap-2 text-xs ${counting ? "hidden" : "flex"}`}><span className="glass rounded-full px-3 py-1.5 font-bold">{label}</span>{status?.reason === "slow-segmentation" || status?.reason === "segmentation-unavailable" ? <button className="btn btn-glass min-h-11 text-xs" disabled={paused} onClick={() => painterRef.current?.retryTogether()}>Try Together again</button> : null}</div></>;
}
