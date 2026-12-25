import { createContext, useContext, useEffect, useMemo } from "react";
import type { PostRenderPhase } from "@pierre/diffs";
import type { WorkerPoolManager } from "@pierre/diffs/worker";

// Part of the start path: only types may come from the heavy worker modules.

const NEXT_OVERFLOW_MODE = { scroll: "wrap", wrap: "scroll" } as const;
export type CodeOverflowMode = keyof typeof NEXT_OVERFLOW_MODE;
export type CodeOverflowModeChangeHandler = (mode: CodeOverflowMode) => void;
export const DEFAULT_CODE_OVERFLOW_MODE: CodeOverflowMode = "scroll";

export const getNextCodeOverflowMode = (
  mode: CodeOverflowMode,
): CodeOverflowMode => NEXT_OVERFLOW_MODE[mode];

export interface PierreWorkerPoolGate {
  pool: WorkerPoolManager | undefined;
  ready: boolean;
  /** Asks for the pool. Returns what to call once it is no longer needed. */
  request: () => (() => void) | void;
}

/** For pages without a gate: nothing to wait for, code renders without workers. */
const OPEN_GATE: PierreWorkerPoolGate = {
  pool: undefined,
  ready: true,
  request: () => {},
};

export const PierreWorkerPoolGateContext =
  createContext<PierreWorkerPoolGate | null>(null);

const useGate = () => useContext(PierreWorkerPoolGateContext) ?? OPEN_GATE;

export const usePierreWorkerPool = () => useGate().pool;

/** Asks for the pool while mounted. True once the caller may render code. */
export function useRequirePierreWorkerPool(): boolean {
  const { ready, request } = useGate();
  useEffect(request, [request]);
  return ready;
}

type PostRender<TInstance> = [
  node: HTMLElement,
  instance: TInstance,
  phase: PostRenderPhase,
];

interface PostRenderOptions<TInstance> {
  // A method, not a function property: Pierre's own instance types only fit this way.
  onPostRender?(...event: PostRender<TInstance>): unknown;
}

function redrawAfterMount<
  TInstance extends { rerender: () => void },
  TOptions extends PostRenderOptions<TInstance>,
>(options: TOptions | undefined) {
  const onPostRender = (...event: PostRender<TInstance>): void => {
    options?.onPostRender?.(...event);
    const [, instance, phase] = event;
    // Not yet: Strict Mode still has to attach the ref a second time.
    if (phase === "mount") queueMicrotask(() => instance.rerender());
  };
  return { ...options, onPostRender };
}

/** In development, Strict Mode mounts twice and leaves diffs blank: draw again. */
export function usePierreStrictModeRecoveryOptions<
  TInstance extends { rerender: () => void },
  TOptions extends PostRenderOptions<TInstance>,
>(options: TOptions | undefined) {
  // Pierre compares options by identity.
  return useMemo(
    () =>
      import.meta.env.DEV
        ? redrawAfterMount<TInstance, TOptions>(options)
        : options,
    [options],
  );
}
