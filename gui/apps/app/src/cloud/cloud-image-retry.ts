import { useCallback, useState, useSyncExternalStore } from "react";

interface ThreadAwakeState {
  awake: boolean;
  wakeCount: number;
}

const CLOUD_IMAGE_PATH = /^\/__cloud\/threads\/([^/?#]+)\/image(?:[?#]|$)/;
const DEFAULT_ASLEEP: ThreadAwakeState = Object.freeze({
  awake: false,
  wakeCount: 0,
});
const IDLE_AWAKE: ThreadAwakeState = Object.freeze({
  awake: true,
  wakeCount: 0,
});

const states = new Map<string, ThreadAwakeState>();
const updatedSeq = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
let awakeSeq = 0;

function cloudImageThreadId(src: string): string | null {
  const match = CLOUD_IMAGE_PATH.exec(src);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function appendRetry(src: string, retry: number): string {
  if (retry <= 0) return src;
  const hashIndex = src.indexOf("#");
  const base = hashIndex >= 0 ? src.slice(0, hashIndex) : src;
  const hash = hashIndex >= 0 ? src.slice(hashIndex) : "";
  return `${base}${base.includes("?") ? "&" : "?"}_r=${retry}${hash}`;
}

export function currentAwakeSeq(): number {
  return awakeSeq;
}

export function getCloudThreadAwake(threadId: string): boolean | undefined {
  return states.get(threadId)?.awake;
}

/** Tracks awake transitions for Mac-off cloud threads so failed images retry once the thread wakes. */
export function setCloudThreadAwake(
  threadId: string,
  awake: boolean,
  requestSeq?: number,
): void {
  if (requestSeq !== undefined && (updatedSeq.get(threadId) ?? 0) > requestSeq) {
    return;
  }
  updatedSeq.set(threadId, ++awakeSeq);
  const prev = states.get(threadId);
  if (prev?.awake === awake) return;
  const next: ThreadAwakeState = {
    awake,
    wakeCount: awake ? (prev?.wakeCount ?? 0) + 1 : (prev?.wakeCount ?? 0),
  };
  states.set(threadId, next);
  const subs = listeners.get(threadId);
  if (subs) {
    for (const listener of subs) listener();
  }
}

function subscribe(threadId: string | null, listener: () => void): () => void {
  if (!threadId) return () => {};
  let subs = listeners.get(threadId);
  if (!subs) {
    subs = new Set();
    listeners.set(threadId, subs);
  }
  subs.add(listener);
  return () => {
    subs.delete(listener);
    if (subs.size === 0) listeners.delete(threadId);
  };
}

function getSnapshot(threadId: string | null): ThreadAwakeState {
  if (!threadId) return IDLE_AWAKE;
  return states.get(threadId) ?? DEFAULT_ASLEEP;
}

export function useCloudImageRetry(src: string) {
  const threadId = src ? cloudImageThreadId(src) : null;
  const subscribeToThread = useCallback(
    (listener: () => void) => subscribe(threadId, listener),
    [threadId],
  );
  const getThreadSnapshot = useCallback(
    () => getSnapshot(threadId),
    [threadId],
  );
  const snapshot = useSyncExternalStore(
    subscribeToThread,
    getThreadSnapshot,
    () => IDLE_AWAKE,
  );
  const [attempt, setAttempt] = useState<{
    src: string;
    startedAt: number;
    retry: number;
    failed: boolean;
  }>(() => ({
    src,
    startedAt: getSnapshot(threadId).wakeCount,
    retry: 0,
    failed: false,
  }));

  const current =
    attempt.src === src
      ? attempt
      : { src, startedAt: snapshot.wakeCount, retry: 0, failed: false };
  const shouldRetry =
    threadId !== null &&
    current.failed &&
    snapshot.awake &&
    snapshot.wakeCount > current.startedAt;

  if (attempt.src !== src) {
    setAttempt({
      src,
      startedAt: snapshot.wakeCount,
      retry: 0,
      failed: false,
    });
  } else if (shouldRetry) {
    setAttempt({
      src,
      startedAt: snapshot.wakeCount,
      retry: snapshot.wakeCount,
      failed: false,
    });
  }

  const retry = shouldRetry ? snapshot.wakeCount : current.retry;
  const startedAt = shouldRetry ? snapshot.wakeCount : current.startedAt;
  const failed = current.failed && !shouldRetry;
  const waitingForWake = threadId !== null && failed && !snapshot.awake;

  return {
    src: threadId !== null ? appendRetry(src, retry) : src,
    failed,
    waitingForWake,
    onLoad: () => {
      if (current.failed) {
        setAttempt({ src, startedAt, retry, failed: false });
      }
    },
    onError: () => {
      if (threadId === null) return;
      const live = getSnapshot(threadId);
      if (live.awake && live.wakeCount > startedAt) {
        setAttempt({
          src,
          startedAt: live.wakeCount,
          retry: live.wakeCount,
          failed: false,
        });
        return;
      }
      setAttempt({ src, startedAt, retry, failed: true });
    },
  };
}
