type Measure = (entry?: ResizeObserverEntry) => () => void;

const watchers = new Map<Element, Set<Measure>>();
let observer: ResizeObserver | null = null;

// All reads run before all writes, or each row would force a new layout.
function measureAll(entries: readonly ResizeObserverEntry[]): void {
  const writes =
    entries.length === 0
      ? [...watchers.values()].flatMap((group) =>
          [...group].map((measure) => measure()),
        )
      : entries.flatMap((entry) =>
          [...(watchers.get(entry.target) ?? [])].map((measure) =>
            measure(entry),
          ),
        );
  for (const write of writes) write();
}

/** Every target shares one ResizeObserver: one per timeline row is slow. */
export function observeSharedResize<T>(
  target: Element,
  phases: {
    read: (entry: ResizeObserverEntry | undefined) => T;
    write: (value: T) => void;
  },
): () => void {
  const measure: Measure = (entry) => {
    const value = phases.read(entry);
    return () => phases.write(value);
  };
  const group = watchers.get(target) ?? new Set();
  group.add(measure);
  if (!watchers.has(target)) {
    watchers.set(target, group);
    observer ??= new ResizeObserver(measureAll);
    observer.observe(target);
  }
  return () => {
    if (!group.delete(measure) || group.size > 0) return;
    watchers.delete(target);
    observer?.unobserve(target);
    if (watchers.size > 0) return;
    observer?.disconnect();
    observer = null;
  };
}

export function observedBorderBoxBlockSize(
  entry: ResizeObserverEntry,
): number | undefined {
  // Some old browsers and test doubles give neither, whatever the types say.
  const contentRect: DOMRectReadOnly | undefined = entry.contentRect;
  return entry.borderBoxSize?.[0]?.blockSize ?? contentRect?.height;
}
