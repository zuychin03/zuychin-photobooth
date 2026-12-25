"use client";

import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle, Pause, Play, Share2 } from "lucide-react";
import { ExportJob } from "@/lib/exports/still";
import type { MotionArtifact, MotionVideoCapability } from "@/lib/exports/motion";
import { downloadProjectBlob, projectDownloadName } from "@/lib/projects/download";

const control = "btn text-sm";
const byteLabel = (bytes: number) => bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function MotionExportPanel({ getFrames, name, delayMs = 500, warnings = [], disabled = false, onBusyChange }: {
  getFrames(signal: AbortSignal): Promise<readonly Blob[]>; name: string; delayMs?: number; warnings?: readonly string[]; disabled?: boolean; onBusyChange?(busy: boolean): void;
}) {
  const controller = useRef<AbortController | null>(null), alive = useRef(false);
  const busyCallback = useRef(onBusyChange);
  const [format, setFormat] = useState<"gif" | "mp4" | "webm">("gif");
  const [boomerang, setBoomerang] = useState(false), [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState<"encoding" | "checking" | null>(null), [progress, setProgress] = useState(0);
  const [capabilities, setCapabilities] = useState<MotionVideoCapability[] | null>(null);
  const [prepared, setPrepared] = useState<{ artifact: MotionArtifact; source: typeof getFrames; poster: Blob; delayMs: number; format: string; boomerang: boolean } | null>(null);
  const [urls, setUrls] = useState<{ artifact: MotionArtifact; animation: string; poster: string } | null>(null);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const result = prepared?.source === getFrames && prepared.delayMs === delayMs && prepared.format === format && prepared.boomerang === boomerang ? prepared : null;
  const artifact = result?.artifact;
  const blocked = disabled || Boolean(busy);

  useEffect(() => { busyCallback.current = onBusyChange; }, [onBusyChange]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); busyCallback.current?.(false); }; }, []);
  useEffect(() => {
    if (!result) return;
    const animation = URL.createObjectURL(result.artifact.blob), poster = URL.createObjectURL(result.poster);
    queueMicrotask(() => { if (alive.current) setUrls({ artifact: result.artifact, animation, poster }); });
    return () => { URL.revokeObjectURL(animation); URL.revokeObjectURL(poster); };
  }, [result]);

  const reset = () => { setPrepared(null); setPlaying(false); setError(null); setNotice(null); };
  const run = async (checking = false) => {
    if (controller.current || disabled) return;
    const abort = new AbortController(); controller.current = abort;
    busyCallback.current?.(true);
    setBusy(checking ? "checking" : "encoding"); setError(null); setNotice(null); setProgress(0);
    if (!checking) reset();
    try {
      const motion = await import("@/lib/exports/motion");
      const job = new ExportJob({ signal: abort.signal, timeoutMs: 90_000 });
      job.check();
      if (checking) {
        const checked = await job.wait(motion.probeMotionVideoFormats(abort.signal));
        if (alive.current && !abort.signal.aborted) setCapabilities(checked);
      } else {
        const frames = await job.wait(getFrames(abort.signal));
        job.check();
        const settings = { signal: abort.signal, delayMs, boomerang, onProgress: (done: number, total: number) => { if (alive.current && !abort.signal.aborted) setProgress(Math.round(done / total * 100)); } };
        const output = format === "gif" ? await motion.encodeMotionGif(frames, settings) : await motion.encodeMotionVideo(frames, { ...settings, format });
        if (alive.current && !abort.signal.aborted) setPrepared({ artifact: output, source: getFrames, poster: frames[0], delayMs, format, boomerang });
      }
    } catch (failure) {
      if (alive.current) {
        if (abort.signal.aborted) setNotice("Cancelled.");
        else setError(failure instanceof Error ? failure.message : "Couldn't finish the loop. Your photos aren't affected.");
      }
    } finally { if (controller.current === abort) controller.current = null; if (alive.current) { setBusy(null); busyCallback.current?.(false); } }
  };
  const download = () => {
    if (!artifact || blocked) return;
    downloadProjectBlob(artifact.blob, projectDownloadName(`${name}-loop`, artifact.extension));
    setNotice("Downloading now. Check your downloads folder.");
  };
  const share = async () => {
    if (!artifact || blocked) return;
    const file = new File([artifact.blob], projectDownloadName(`${name}-loop`, artifact.extension), { type: artifact.mime });
    if (!navigator.canShare?.({ files: [file] })) { download(); return; }
    try { await navigator.share({ files: [file], title: name }); }
    catch (failure) { if (alive.current && !(failure instanceof DOMException && failure.name === "AbortError")) setError("Couldn't share it. Try downloading it instead."); }
  };
  const media = artifact && urls?.artifact === artifact ? urls : null;
  return <section aria-label="Motion export" className="space-y-4">
    <div>
      <span className="mb-1.5 block text-sm font-bold">Format</span>
      <div role="group" aria-label="Format" className="segmented w-full">
        {(["gif", "mp4", "webm"] as const).map(value => <button key={value} type="button" aria-pressed={format === value} disabled={blocked || (value !== "gif" && !capabilities?.find(item => item.format === value)?.available)} onClick={() => { if (format !== value) { reset(); setFormat(value); } }} className="flex-1 disabled:opacity-40">{value === "webm" ? "WebM" : value.toUpperCase()}</button>)}
      </div>
    </div>
    <button type="button" disabled={blocked} onClick={() => void run(true)} className={`${control} btn-quiet`}>{busy === "checking" && <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" aria-hidden />}{capabilities ? "Check video formats again" : "Check video support"}</button>
    {capabilities && <p role="status" className="text-sm text-muted-foreground">{capabilities.map(item => `${item.format === "webm" ? "WebM" : item.format.toUpperCase()}: ${item.available ? "works here" : "not supported in this browser"}`).join(". ")}.</p>}
    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-bold"><input type="checkbox" checked={boomerang} disabled={blocked} onChange={event => { reset(); setBoomerang(event.target.checked); }} className="size-5 accent-accent" /> Play forwards, then backwards</label>
    {warnings.map(warning => <p key={warning} className="text-sm text-muted-foreground">{warning}</p>)}
    {error && <p role="alert" className="text-sm font-bold text-destructive">{error}</p>}{notice && <p role="status" className="text-sm">{notice}</p>}
    {busy && <div role="status" className="notice space-y-3"><p className="font-bold tabular-nums">{busy === "checking" ? "Testing a short sample video. Keep this tab open…" : `Making your loop · ${progress}%`}</p>{busy === "encoding" && <progress value={progress} max={100} aria-label="Loop progress" className="h-2 w-full accent-accent" />}<button type="button" onClick={() => controller.current?.abort()} className={`${control} btn-quiet min-h-10`}>Cancel</button></div>}
    {artifact && !busy ? <div className="space-y-3 border-t border-border pt-3">
      <p role="status" className="text-sm font-bold tabular-nums">{artifact.extension.toUpperCase()} ready · {byteLabel(artifact.bytes)} · {artifact.width} × {artifact.height} · {(artifact.durationMs / 1000).toFixed(1)} seconds</p>
      {artifact.warnings.map(warning => <p key={warning} className="text-sm text-muted-foreground">{warning}</p>)}
      {media && (artifact.extension === "gif" ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img src={playing ? media.animation : media.poster} alt={playing ? "Your animated photo loop" : "First frame of your photo loop"} className="mx-auto max-h-[26dvh] max-w-full rounded-2xl" />
      ) : <video src={media.animation} poster={media.poster} controls playsInline preload="metadata" aria-label="Loop preview" className="mx-auto max-h-[26dvh] max-w-full rounded-2xl" />)}
      <div className="flex flex-wrap gap-2">
        {media && artifact.extension === "gif" && <button type="button" disabled={disabled && !playing} onClick={() => setPlaying(value => !value)} className={`${control} btn-quiet`}>{playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}{playing ? "Stop preview" : "Play preview"}</button>}
        <button type="button" disabled={blocked} onClick={download} className={`${control} btn-primary flex-1`}><Download size={17} aria-hidden />Download {artifact.extension.toUpperCase()}</button>
        <button type="button" disabled={blocked} onClick={() => void share()} className={`${control} btn-quiet`}><Share2 size={17} aria-hidden />Share</button>
      </div>
    </div> : !busy && <button type="button" disabled={blocked} onClick={() => void run()} className={`${control} btn-primary w-full`}>Make {format.toUpperCase()}</button>}
  </section>;
}
