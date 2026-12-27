import {
  markPluginFrontendBootStarted,
  markPluginFrontendsSettled,
} from "./boot-state";

export const PLUGIN_FRONTEND_BOOT_TIMEOUT_MS = 1_500;

/** Shares one load. A failed one is forgotten, so the next call tries again. */
export function createRetryingModuleLoader<T>(
  load: () => Promise<T>,
): () => Promise<T> {
  let shared: Promise<T> | null = null;
  return () => {
    shared ??= load().catch((error: unknown) => {
      shared = null;
      throw error;
    });
    return shared;
  };
}

// The runtime carries React, Radix and the diff renderer for plugins, so it stays out of the start bundle.
const loadRuntime = createRetryingModuleLoader(() => import("./loader"));
let wanted = false;

async function withRuntime(
  run: (runtime: typeof import("./loader")) => void | Promise<void>,
): Promise<void> {
  try {
    await run(await loadRuntime());
  } catch (error) {
    console.warn(
      `plugin runtime load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Counts as started before the slow import, and as complete also when that fails. */
export async function bootPluginFrontends(): Promise<void> {
  if (!wanted) markPluginFrontendBootStarted();
  wanted = true;
  await withRuntime((runtime) => runtime.startPluginFrontends());
  markPluginFrontendsSettled();
}

/** Before the boot there is nothing to refresh: it reads the newest plugin list itself. */
export function schedulePluginFrontendReconcile(): void {
  if (wanted) void withRuntime((runtime) => runtime.refreshPluginFrontends());
}

export function requestBrowserIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(() => callback());
    return () => window.cancelIdleCallback(id);
  }
  // Safari: two frames, so at least one paint comes first.
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => callback());
  });
  return () => cancelAnimationFrame(frame);
}

/** Boots once the route has painted and the browser is idle, or at the timeout. */
export function scheduleDeferredPluginFrontendBoot(
  boot: () => void,
  deps: {
    whenRoutePainted: () => Promise<void>;
    requestIdle: (callback: () => void) => () => void;
    setTimeout: (callback: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
    timeoutMs: number;
  },
): () => void {
  let waiting = true;
  let cancelIdle: (() => void) | null = null;
  const stop = () => {
    waiting = false;
    deps.clearTimeout(timer);
    cancelIdle?.();
  };
  const start = () => {
    if (!waiting) return;
    stop();
    boot();
  };
  const timer = deps.setTimeout(start, deps.timeoutMs);
  void deps.whenRoutePainted().then(() => {
    if (!waiting) return;
    cancelIdle = deps.requestIdle(() => {
      cancelIdle = null;
      start();
    });
  });
  return stop;
}
