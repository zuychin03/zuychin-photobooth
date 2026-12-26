// A phone that locks its screen stops the camera. The browser drops the lock whenever the page is hidden, so it's asked for again.
export function keepScreenOn(): () => void {
  let lock: WakeLockSentinel | null = null, on = true;
  const hold = () => {
    if (document.hidden || lock && !lock.released) return;
    navigator.wakeLock?.request("screen").then(next => { if (on) lock = next; else void next.release(); }).catch(() => {});
  };
  hold(); document.addEventListener("visibilitychange", hold);
  return () => { on = false; document.removeEventListener("visibilitychange", hold); lock?.release().catch(() => {}); };
}
