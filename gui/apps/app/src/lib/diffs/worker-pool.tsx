import { useEffect } from "react";
import { registerCustomTheme } from "@pierre/diffs";
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
} from "@pierre/diffs/worker";
import { POINTER_COARSE_QUERY } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import {
  registerResolvedCodeThemeFiles,
  useResolvedCodeTheme,
} from "@/lib/theme/code-theme";

interface CodeThemePair {
  dark: string;
  light: string;
}

/** One worker on phones and weak machines, else two. One core stays free. */
export function getDiffWorkerPoolSize(): number {
  const {
    deviceMemory = Infinity,
    hardwareConcurrency = 1,
  }: Navigator & { deviceMemory?: number } = navigator;
  const isPhone = window.matchMedia?.(POINTER_COARSE_QUERY).matches;
  const most = isPhone || deviceMemory <= 4 ? 1 : 2;
  return Math.max(1, Math.min(most, hardwareConcurrency - 1));
}

export function createDiffWorker(): Worker {
  return new Worker(
    new URL("@pierre/diffs/worker/worker-portable.js", import.meta.url),
    { name: "pierre-diffs-worker", type: "module" },
  );
}

export function acquirePierreWorkerPool(
  theme: CodeThemePair,
): WorkerPoolManager {
  registerResolvedCodeThemeFiles(registerCustomTheme);
  return getOrCreateWorkerPoolSingleton({
    poolOptions: {
      workerFactory: createDiffWorker,
      poolSize: getDiffWorkerPoolSize(),
    },
    highlighterOptions: { theme },
  });
}

export const releasePierreWorkerPool = () => terminateWorkerPoolSingleton();

const lastThemeByPool = new WeakMap<WorkerPoolManager, CodeThemePair>();

/** Every change makes the pool forget all highlights, so skip a theme it has. */
export function PierreWorkerPoolThemeSync({
  constructedTheme,
  pool,
}: {
  constructedTheme: CodeThemePair;
  pool: WorkerPoolManager;
}): null {
  const resolved = useResolvedCodeTheme();
  // During render too: diffs inside this commit already need the theme files.
  registerResolvedCodeThemeFiles(registerCustomTheme);
  useEffect(() => {
    registerResolvedCodeThemeFiles(registerCustomTheme);
    const { dark, light } = resolved;
    const last = lastThemeByPool.get(pool) ?? constructedTheme;
    if (last.dark === dark && last.light === light) return;
    const theme = { dark, light };
    lastThemeByPool.set(pool, theme);
    pool.setRenderOptions({ theme }).catch((error: unknown) => {
      console.error(
        "Failed to apply the code theme to the Pierre worker pool",
        error,
      );
    });
  }, [constructedTheme, pool, resolved]);
  return null;
}
