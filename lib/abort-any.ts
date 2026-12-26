// Safari before 17.4 has no AbortSignal.any.
export function anySignal(signals: Iterable<AbortSignal>): AbortSignal {
  const controller = new AbortController(), all = [...signals], done = all.find(signal => signal.aborted);
  if (done) { controller.abort(done.reason); return controller.signal; }
  const stop = (event: Event) => {
    controller.abort((event.target as AbortSignal).reason);
    for (const signal of all) signal.removeEventListener("abort", stop);
  };
  for (const signal of all) signal.addEventListener("abort", stop);
  return controller.signal;
}
