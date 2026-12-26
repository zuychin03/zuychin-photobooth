import type { RoomCapture } from "../server/room-contract";
import type { TransferJournal } from "./transfer-store";

export type CaptureProgress =
  | { kind: "capture-started"; captureId: string }
  | { kind: "shot-saved"; captureId: string; shotId: string; index: number }
  | { kind: "local-original-saved"; captureId: string; shotId: string; index: number }
  | { kind: "photos-taken"; captureId: string; missed: boolean }
  | { kind: "capture-complete"; captureId: string }
  | { kind: "capture-incomplete"; captureId: string; shotId?: string; reason: string };
// The access check before a shot is a server request, which can take over a second. The claim still has to be stored after it.
const CHECK_LEAD_MS = 2000;
const DECIDE_LEAD_MS = 300;
// A slow phone can freeze for 400 ms while it handles a photo. That shouldn't cost it the next one.
const LATE_MS = 1000;
export class CaptureRunner {
  private controller: AbortController | null = null;
  private seen = new Set<string>();
  constructor(private readonly options: {
    journal: TransferJournal; expiresAt: number; now(): number;
    // Decides at answerBy, not before.
    authorised(capture: RoomCapture, answerBy: number, signal: AbortSignal): Promise<boolean>;
    // Resolves as soon as the camera gives the picture, or null if it had none. The next shot waits for neither saving nor sharing it.
    capture(capture: RoomCapture, index: number): Promise<{ saved: Promise<unknown>; share(): Promise<void> } | void | null>;
    onProgress(event: CaptureProgress): void;
    wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  }) {}
  cancel(reason = "capture_cancelled") { this.controller?.abort(reason); }
  async run(capture: RoomCapture): Promise<void> {
    if (capture.state !== "committed" || this.seen.has(capture.captureId)) return;
    if (this.controller && !this.controller.signal.aborted) throw new Error("capture_already_running");
    this.seen.add(capture.captureId);
    const controller = new AbortController(); this.controller = controller;
    const wait = this.options.wait ?? ((milliseconds, signal) => new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new Error("capture_cancelled")); return; }
      const abort = () => { clearTimeout(timer); reject(new Error("capture_cancelled")); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, milliseconds);
      signal.addEventListener("abort", abort, { once: true });
    }));
    let shotId: string | undefined;
    // The next round can start while the last photos of this one are still being offered.
    const release = () => { if (this.controller === controller) this.controller = null; };
    const saving: Promise<unknown>[] = [], sharing: Promise<unknown>[] = []; let missed = false, unsaved: unknown;
    try {
      this.options.onProgress({ kind: "capture-started", captureId: capture.captureId });
      for (let index = 0; index < capture.shotIds.length; index++) {
        shotId = capture.shotIds[index];
        const fireAt = capture.fireAt + index * capture.intervalMs, late = () => this.options.now() > fireAt + LATE_MS;
        while (fireAt - this.options.now() > CHECK_LEAD_MS) await wait(Math.min(200, fireAt - this.options.now() - CHECK_LEAD_MS), controller.signal);
        // Nobody takes a photo while somebody is away, and everyone takes the next one once they're back. A page that froze, was reloaded or heard of the start late takes the ones that are left.
        if (late()) { missed = true; continue; }
        // The claim starts with the wait, because it queues behind the photos that are coming in.
        const [claimed, together] = await Promise.all([this.options.journal.claimShot(capture.captureId, shotId, this.options.expiresAt), this.options.authorised(capture, fireAt - DECIDE_LEAD_MS, controller.signal)]);
        if (controller.signal.aborted) throw new Error("capture_cancelled");
        // Where one photo couldn't be saved, the next one couldn't either.
        if (unsaved) throw unsaved;
        if (!claimed || !together) { missed = true; continue; }
        while (this.options.now() < fireAt) await wait(Math.min(40, fireAt - this.options.now()), controller.signal);
        if (controller.signal.aborted) throw new Error("capture_cancelled");
        if (late()) { missed = true; continue; }
        const photo = await this.options.capture(capture, index), saved = { captureId: capture.captureId, shotId, index };
        if (photo === null) { missed = true; continue; }
        // On a busy phone, saving waits behind the photos that are coming in, and sharing asks the server first. A photo that can't be shared is reported once the round is over.
        saving.push(Promise.resolve(photo?.saved).catch(error => { unsaved = error; }));
        sharing.push((async () => {
          await photo?.saved; await photo?.share();
          await this.options.journal.finishShot(saved.captureId, saved.shotId);
          this.options.onProgress({ kind: "shot-saved", ...saved });
        })().catch(error => error));
      }
      await Promise.all(saving); if (unsaved) throw unsaved;
      release(); this.options.onProgress({ kind: "photos-taken", captureId: capture.captureId, missed });
      const failed = (await Promise.all(sharing)).find(Boolean); if (failed) throw failed;
      if (controller.signal.aborted) throw new Error("capture_cancelled");
      if (missed) throw new Error("capture_deadline_missed");
      this.options.onProgress({ kind: "capture-complete", captureId: capture.captureId });
    } catch (error) {
      release(); await Promise.all(sharing);
      this.options.onProgress({ kind: "capture-incomplete", captureId: capture.captureId, ...(shotId ? { shotId } : {}), reason: error instanceof Error ? error.message : "capture_failed" });
    }
  }
}
