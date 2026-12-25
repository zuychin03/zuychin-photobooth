import type { RoomCapture } from "../server/room-contract";
import type { TransferJournal } from "./transfer-store";

export type CaptureProgress =
  | { kind: "capture-started"; captureId: string }
  | { kind: "shot-saved"; captureId: string; shotId: string; index: number }
  | { kind: "local-original-saved"; captureId: string; shotId: string; index: number }
  | { kind: "capture-complete"; captureId: string }
  | { kind: "capture-incomplete"; captureId: string; shotId?: string; reason: string };
// The access check before a shot is a server request, which can take over a second. The claim still has to be stored after it.
const CHECK_LEAD_MS = 2000, CLAIM_LEAD_MS = 300;
// A slow phone can freeze for 400 ms while it handles a photo. That shouldn't cost it the rest of the round.
const LATE_MS = 1000;
export class CaptureRunner {
  private controller: AbortController | null = null;
  private seen = new Set<string>();
  constructor(private readonly options: {
    journal: TransferJournal; expiresAt: number; now(): number;
    authorised(capture: RoomCapture, answerBy: number): Promise<boolean>;
    // Resolves once the photo is saved here, with the step that shares it.
    capture(capture: RoomCapture, index: number): Promise<(() => Promise<void>) | void>;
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
    const sharing: Promise<unknown>[] = [];
    try {
      this.options.onProgress({ kind: "capture-started", captureId: capture.captureId });
      for (let index = 0; index < capture.shotIds.length; index++) {
        shotId = capture.shotIds[index];
        const fireAt = capture.fireAt + index * capture.intervalMs;
        while (fireAt - this.options.now() > CHECK_LEAD_MS) await wait(Math.min(200, fireAt - this.options.now() - CHECK_LEAD_MS), controller.signal);
        if (controller.signal.aborted || !await this.options.authorised(capture, fireAt - CLAIM_LEAD_MS)) throw new Error("capture_authority_lost");
        if (this.options.now() > fireAt + LATE_MS) throw new Error("capture_deadline_missed");
        if (!await this.options.journal.claimShot(capture.captureId, shotId, this.options.expiresAt)) throw new Error("capture_already_claimed");
        while (this.options.now() < fireAt) await wait(Math.min(40, fireAt - this.options.now()), controller.signal);
        if (controller.signal.aborted || this.options.now() > fireAt + LATE_MS) throw new Error("capture_deadline_missed");
        const share = await this.options.capture(capture, index), saved = { captureId: capture.captureId, shotId, index };
        // Sharing asks the server first, and the next shot can't wait for that. A failure is reported once the round is over.
        sharing.push((async () => {
          await share?.();
          await this.options.journal.finishShot(saved.captureId, saved.shotId);
          this.options.onProgress({ kind: "shot-saved", ...saved });
        })().catch(error => error));
      }
      const failed = (await Promise.all(sharing)).find(Boolean); if (failed) throw failed;
      if (controller.signal.aborted) throw new Error("capture_cancelled");
      this.options.onProgress({ kind: "capture-complete", captureId: capture.captureId });
    } catch (error) {
      await Promise.all(sharing);
      this.options.onProgress({ kind: "capture-incomplete", captureId: capture.captureId, ...(shotId ? { shotId } : {}), reason: error instanceof Error ? error.message : "capture_failed" });
    } finally { if (this.controller === controller) this.controller = null; }
  }
}
