/** Flushes once calls pause for `debounceMs`, and at least every `maxWaitMs`. */
export function createDebouncedCallbackScheduler({
  debounceMs,
  maxWaitMs,
  onFlush,
}: {
  onFlush: () => void;
  debounceMs: number;
  maxWaitMs: number;
}) {
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const dispose = () => {
    clearTimeout(quietTimer);
    clearTimeout(deadline);
    deadline = undefined;
  };
  const flush = () => {
    dispose();
    onFlush();
  };
  const schedule = () => {
    deadline ??= setTimeout(flush, maxWaitMs);
    clearTimeout(quietTimer);
    quietTimer = setTimeout(flush, debounceMs);
  };
  return { dispose, flush, schedule };
}
