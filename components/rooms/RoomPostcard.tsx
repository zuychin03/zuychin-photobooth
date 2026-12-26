"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/lib/auth";
import { EventPostcardComposer } from "@/components/events/EventPostcardComposer";
import { renderRoomPostcard, roomPostcardPlan } from "@/lib/rtc/postcard-render";
import type { RoomWorkspaceController } from "@/lib/rtc/workspace-controller";
import type { TemplateDesign } from "@/lib/templates/model";

export function RoomPostcard({ controller, disabled, databaseName, onBusyChange }: { controller: RoomWorkspaceController; disabled: boolean; databaseName?: string; onBusyChange(busy: boolean): void }) {
  const { user } = useAuth(), life = useRef<AbortController | null>(null);
  let plan: ReturnType<typeof roomPostcardPlan> | null = null, problem: string | null = null;
  try { plan = roomPostcardPlan(controller.getSnapshot()); } catch (error) { problem = error instanceof Error ? error.message : "The full set of photos isn't available yet."; }
  const fingerprint = plan?.fingerprint, [startedWith, setStartedWith] = useState<string | null>(null);
  const report = useCallback((busy: boolean) => { if (busy && fingerprint) setStartedWith(fingerprint); onBusyChange(busy); }, [fingerprint, onBusyChange]);
  useEffect(() => {
    life.current = new AbortController();
    const hide = () => { life.current?.abort(); if (!document.hidden) life.current = new AbortController(); };
    document.addEventListener("visibilitychange", hide);
    return () => { life.current?.abort(); document.removeEventListener("visibilitychange", hide); onBusyChange(false); };
  }, [controller, fingerprint, user?.id, onBusyChange]);
  const assertActive = useCallback((signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!life.current || life.current.signal.aborted || document.hidden || controller.scope.kind === "account" && controller.scope.ownerId !== user?.id || roomPostcardPlan(controller.getSnapshot()).fingerprint !== fingerprint) throw new Error("The room or account changed. Open the postcard again from the latest round.");
  }, [controller, fingerprint, user?.id]);
  if (!plan) return <p className="text-sm text-muted-foreground">{problem}</p>;
  const render = async (signal: AbortSignal, design: TemplateDesign) => {
    assertActive(signal);
    return renderRoomPostcard({ initial: plan, current: controller.getSnapshot, design, signal: AbortSignal.any([signal, life.current!.signal]), assertActive, databaseName });
  };
  return <div>
    {plan.design.look.sceneId && <p className="notice">This postcard uses everyone&apos;s original photos side by side, without the Together scene.</p>}
    {startedWith && startedWith !== fingerprint && <p role="status" className="notice mt-4">The photos or design changed. Open the postcard again to use the latest ones.</p>}
    <EventPostcardComposer key={fingerprint} source={plan.source} design={plan.design} render={render} assertSourceActive={assertActive} disabled={disabled} onBusyChange={report} />
  </div>;
}
