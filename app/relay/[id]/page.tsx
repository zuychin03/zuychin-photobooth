"use client";

import { useAppNavigationGuard } from "@/components/AppNavigation";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, Check, Clock, LoaderCircle, Trash2 } from "lucide-react";
import { RelayOriginalRecovery } from "@/components/RelayOriginalRecovery";
import { loadRelayOriginals, saveRelayOriginals } from "@/lib/relay-recovery";
import { RoleCapture } from "@/components/RoleCapture";
import { useRelayPageScope } from "@/hooks/useRelayPageScope";
import { useAuth } from "@/lib/auth";
import { useBoothSession } from "@/lib/session";
import { getLayout } from "@/lib/layouts";
import {
  Relay,
  completeRelay,
  deleteRelay,
  getRelay,
  loadRelayShots,
  relayIsMyTurn,
} from "@/lib/relay";

export default function RelayPage() {
  const { user, loading, enabled } = useAuth();
  const params = useParams<{ id: string }>();
  return <RelayAccountPage key={`${user?.id ?? "signed-out"}:${loading}:${enabled}:${params.id}`} />;
}

function RelayAccountPage() {
  const scope = useRelayPageScope();
  const [originals, setOriginals] = useState<Blob[]>([]);
  const [captureUnsaved, setCaptureUnsaved] = useState(false);
  const [initialOriginals, setInitialOriginals] = useState<Blob[]>([]);
  const [originalsSaved, setOriginalsSaved] = useState(false);
  useEffect(() => { if (!originals.length || originalsSaved) return; const warn = (event: BeforeUnloadEvent) => event.preventDefault(); window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [originals.length, originalsSaved]);
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const { user, loading, enabled } = useAuth();
  const { update } = useBoothSession();

  const [relay, setRelay] = useState<Relay | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useAppNavigationGuard(() => {
    if ((originals.length > 0 && !originalsSaved) || busy) { setError("Wait for your photos to finish saving before you leave."); return false; }
    return true;
  });
  const [pendingFrames, setPendingFrames] = useState<HTMLCanvasElement[] | null>(null);
  const [cancelled, setCancelled] = useState(false);

  useEffect(() => {
    if (enabled && !loading && !user) {
      router.replace(`/login?next=/relay/${params.id}`);
    }
  }, [enabled, loading, user, router, params.id]);

  useEffect(() => {
    const current = scope.capture(); let cancelled = false;
    if (user && !loading) void getRelay(params.id).then(async r => {
      if (!current() || cancelled) return;
      if (r && relayIsMyTurn(r, user.id)) {
        const loaded = await loadRelayOriginals({ id: r.id, ownerId: user.id, role: "B", active: current });
        if (!current() || cancelled) return;
        if (loaded) {
          if (loaded.project.capture.requiredShots !== r.shots || loaded.project.editor.layoutId !== r.layout_id || loaded.project.editor.filterId !== r.filter_id) throw new Error("Your saved copy of this relay changed. Check it in My projects before you continue.");
          setOriginals(loaded.originals); setInitialOriginals(loaded.originals); setOriginalsSaved(true);
        }
      }
      setRelay(r);
    }).catch(() => { if (current() && !cancelled) setError("Couldn't load this relay. Refresh and try again."); }).finally(() => { if (current() && !cancelled) setChecked(true); });
    return () => { cancelled = true; };
  }, [user, loading, params.id, scope]);

  // Load both halves into the session, then hand off to the editor.
  const openInEditor = useCallback(
    async (r: Relay) => {
      const current = scope.capture(); if (!current()) return;
      setBusy(true);
      setError(null);
      try {
        const shots = await loadRelayShots(r);
        if (!current()) { for (const frames of Object.values(shots)) for (const canvas of frames ?? []) if (canvas) canvas.width = canvas.height = 0; return; }
        await update({
        mode: "duo",
        role: r.initiator === user?.id ? "A" : "B",
        layoutId: r.layout_id,
        filterId: r.filter_id,
        sceneId: r.scene_id,
        shots,
        members: ["A", "B"],
        promptSeed: null,
        roomCode: null,
        });
        if (current()) router.push("/customize");
      } catch (failure) {
        if (!current()) return;
        setError(failure instanceof Error ? failure.message : "Couldn't open your relay photos. Try again.");
      } finally {
        if (current()) setBusy(false);
      }
    },
    [update, user, router, scope],
  );

  const onShot = useCallback(
    async (frames: HTMLCanvasElement[], sourceOriginals: Blob[] = originals) => {
      const current = scope.capture();
      if (!current() || !user || !relay) { for (const frame of frames) frame.width = frame.height = 0; return; }
      setBusy(true);
      setPendingFrames(frames);
      setError(null);
      setOriginals(sourceOriginals);
      try {
        await saveRelayOriginals({ id: relay.id, ownerId: user.id, layoutId: relay.layout_id, filterId: relay.filter_id, role: "B", shots: relay.shots, originals: sourceOriginals, active: current });
        if (!current()) return;
        setOriginalsSaved(true);
        await completeRelay(user.id, relay, frames);
        if (!current()) return;
        const done = { ...relay, partner: user.id, b_done: true, status: "complete" as const };
        for (const frame of frames) frame.width = frame.height = 0;
        setPendingFrames(null); setRelay(done);
        await openInEditor(done);
      } catch (failure) {
        if (!current()) return;
        setError(failure instanceof Error ? failure.message : "Couldn't save your half. Your photos are still on this page.");
      } finally {
        if (current()) setBusy(false); else for (const frame of frames) frame.width = frame.height = 0;
      }
    },
    [user, relay, openInEditor, scope, originals],
  );

  if (!enabled) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-1 flex-col justify-center px-4 py-10">
        <section className="panel flex flex-col items-center gap-4 p-6 text-center sm:p-8">
          <h1 className="font-display text-2xl">Relays aren&apos;t available here</h1>
          <button onClick={() => router.push("/")} className="btn btn-primary">
            Back to booth
          </button>
        </section>
      </main>
    );
  }

  if (loading || !user || !checked) {
    return (
      <main className="flex min-h-dvh flex-1 items-center justify-center">
        <LoaderCircle className="animate-spin text-muted-foreground motion-reduce:animate-none" />
      </main>
    );
  }

  if (!relay) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-1 flex-col justify-center px-4 py-10">
        <section className="panel flex flex-col items-center gap-4 p-6 text-center sm:p-8">
          <p className="font-display text-2xl">{error ?? "Relay not found"}</p>
          <button onClick={() => router.push("/timeline")} className="btn btn-primary">
            Back to the Shared Vault
          </button>
        </section>
      </main>
    );
  }

  const myTurn = relayIsMyTurn(relay, user.id);
  const layout = getLayout(relay.layout_id);

  if (myTurn && !busy && !pendingFrames) {
    return (
      <main className="booth-mode relative flex min-h-dvh flex-1 flex-col">
        <div className="absolute top-0 z-40 p-4">
          <button disabled={captureUnsaved} onClick={() => router.push("/timeline")} aria-label="Back" className="btn btn-glass min-w-11 px-0">
            <ArrowLeft size={20} />
          </button>
        </div>
        <RoleCapture
          shots={relay.shots}
          filterId={relay.filter_id}
          onUnsavedChange={setCaptureUnsaved}
          initialOriginals={initialOriginals}
          onCheckpoint={async blobs => {
            const current = scope.capture(); if (!current()) throw new Error("This page changed. Reload and try again.");
            await saveRelayOriginals({ id: relay.id, ownerId: user.id, layoutId: relay.layout_id, filterId: relay.filter_id, role: "B", shots: relay.shots, originals: blobs, active: current });
          }}
          onDone={onShot}
          hint="Your partner already shot their half. Finish the strip!"
        />
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-1 flex-col justify-center px-4 py-10">
      <section className="panel page-body flex flex-col items-center gap-4 p-6 text-center sm:p-8">
      {error && <p role="alert" className="text-sm font-bold text-destructive">{error}</p>}
      {cancelled ? (
        <><p role="status">This relay was cancelled, and its photos will be cleaned up shortly.</p><button onClick={() => router.push("/timeline")} className="btn btn-quiet">Back to the Shared Vault</button></>
      ) : busy ? (
        <>
          <LoaderCircle className="animate-spin text-muted-foreground motion-reduce:animate-none" />
          <p className="text-sm font-bold text-muted-foreground">Putting your strip together…</p>
        </>
      ) : pendingFrames && relay.status !== "complete" ? (
        <>
          <RelayOriginalRecovery originals={originals} saved={originalsSaved} />
          <button onClick={() => void onShot(pendingFrames)} className="btn btn-primary">Retry saving</button>
        </>
      ) : relay.status === "complete" ? (
        <>
          <span className="glyph size-14 rounded-2xl bg-[#10b981]"><Check size={28} strokeWidth={2.5} aria-hidden /></span>
          <h1 className="font-display text-2xl sm:text-3xl">
            This relay is complete
          </h1>
          <div className="flex flex-wrap justify-center gap-2">
            <button onClick={() => openInEditor(relay)} className="btn btn-primary">
              Open in editor
            </button>
            <button onClick={() => router.push("/timeline")} className="btn btn-plain">
              Back to the Shared Vault
            </button>
          </div>
        </>
      ) : (
        <>
          <span className="glyph size-14 rounded-2xl bg-[#f59e0b]"><Clock size={26} strokeWidth={2.25} aria-hidden /></span>
          <h1 className="font-display text-2xl sm:text-3xl">
            Waiting for your partner
          </h1>
          <p className="max-w-sm text-sm text-muted-foreground">
            You shot your half of this {layout.name.toLowerCase()}. It finishes once
            your partner adds theirs.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              onClick={async () => {
                const current = scope.capture(); if (!current()) return;
                setBusy(true);
                setError(null);
                try { await deleteRelay(relay.id); if (current()) setCancelled(true); }
                catch (failure) { if (current()) setError(failure instanceof Error ? failure.message : "Couldn't cancel the relay. Try again."); }
                finally { if (current()) setBusy(false); }
              }}
              className="btn btn-danger"
            >
              <Trash2 size={15} /> Cancel relay
            </button>
            <button onClick={() => router.push("/timeline")} className="btn btn-primary">
              Back
            </button>
          </div>
        </>
      )}
      </section>
    </main>
  );
}
