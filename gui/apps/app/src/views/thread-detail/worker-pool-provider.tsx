import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { PierreWorkerPoolGateContext, type PierreWorkerPoolGate } from "@/lib/diffs/worker-gate";
import { createRetryingModuleLoader } from "@/lib/plugins/boot";
import { useResolvedCodeThemePair } from "@/lib/theme/code-theme";

type WorkerPoolModule = typeof import("@/lib/diffs/worker-pool");
const IDLE_TEARDOWN_MS = 30_000;
const loadWorkerPool = createRetryingModuleLoader<WorkerPoolModule>(() => import("@/lib/diffs/worker-pool"));

interface ActivePool {
  mod: WorkerPoolModule;
  pool: WorkerPoolManager;
  theme: { dark: string; light: string };
}

export function ThreadDetailWorkerPoolProvider({ children }: { children: ReactNode }) {
  const workersSupported = typeof Worker !== "undefined";
  const theme = useResolvedCodeThemePair();
  const [needed, setNeeded] = useState(false);
  const [active, setActive] = useState<ActivePool | null>(null);
  const [failed, setFailed] = useState(false);
  const consumersRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  const cancelTeardown = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const request = useCallback(() => {
    cancelTeardown();
    consumersRef.current += 1;
    setNeeded(true);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      consumersRef.current = Math.max(0, consumersRef.current - 1);
      if (consumersRef.current === 0) {
        cancelTeardown();
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (consumersRef.current === 0) {
            setNeeded(false);
            setActive(null);
          }
        }, IDLE_TEARDOWN_MS);
      }
    };
  }, [cancelTeardown]);

  useEffect(() => cancelTeardown, [cancelTeardown]);

  useEffect(() => {
    if (!needed || !workersSupported) return;
    let stale = false;
    void loadWorkerPool().then(
      (mod) => {
        if (!stale) setActive((prev) => prev ?? { mod, pool: mod.acquirePierreWorkerPool(theme), theme });
      },
      (error: unknown) => {
        if (stale) return;
        console.warn(`diff worker pool load failed; diffs highlight on the main thread: ${error instanceof Error ? error.message : String(error)}`);
        setFailed(true);
      },
    );
    return () => {
      stale = true;
    };
  }, [needed, theme, workersSupported]);

  useEffect(() => {
    if (!active) return;
    return () => active.mod.releasePierreWorkerPool();
  }, [active]);

  const gate = useMemo<PierreWorkerPoolGate>(
    () => ({ ready: !workersSupported || active !== null || failed, pool: active?.pool, request }),
    [active, failed, request, workersSupported],
  );

  return (
    <PierreWorkerPoolGateContext.Provider value={gate}>
      {children}
      {active && <active.mod.PierreWorkerPoolThemeSync pool={active.pool} constructedTheme={active.theme} />}
    </PierreWorkerPoolGateContext.Provider>
  );
}
