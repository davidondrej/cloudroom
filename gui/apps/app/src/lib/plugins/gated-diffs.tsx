import { forwardRef, type ElementType, type ReactNode } from "react";
import * as pierre from "@pierre/diffs/react";
import { PierreWorkerPoolBoundary } from "@/lib/diffs/worker-boundary";
import {
  usePierreStrictModeRecoveryOptions,
  usePierreWorkerPool,
  useRequirePierreWorkerPool,
} from "@/lib/diffs/worker-gate";

const { CodeView, File, FileDiff, MultiFileDiff, PatchDiff, UnresolvedFile } =
  pierre;

/** Our worker pool starts on first use, so the component asks for it and waits. */
function gate([name, Component]: [string, ElementType]) {
  // Pierre's CodeView is a forwardRef object, so ours is one too.
  const takesRef = typeof Component === "object";
  const useOptions = takesRef
    ? (options: object | undefined) => options
    : usePierreStrictModeRecoveryOptions;
  function Gated(props: { options?: object; ref?: unknown }) {
    const options = useOptions(props.options);
    if (!useRequirePierreWorkerPool()) return null;
    return (
      <PierreWorkerPoolBoundary>
        <Component {...props} options={options} />
      </PierreWorkerPoolBoundary>
    );
  }
  Gated.displayName = `PierreWorkerPoolGated(${name})`;
  return [
    name,
    takesRef ? forwardRef((props, ref) => Gated({ ...props, ref })) : Gated,
  ];
}

/** `@pierre/diffs/react` for plugins. They all draw with the app's one worker pool, never with their own. */
export function createGatedPierreDiffsReact(): Record<string, unknown> {
  const drawing = Object.entries({
    CodeView,
    File,
    FileDiff,
    MultiFileDiff,
    PatchDiff,
    UnresolvedFile,
  });
  return {
    ...pierre,
    ...Object.fromEntries(drawing.map(gate)),
    WorkerPoolContextProvider: ({ children }: { children?: ReactNode }) => (
      <PierreWorkerPoolBoundary>{children}</PierreWorkerPoolBoundary>
    ),
    useWorkerPool: usePierreWorkerPool,
  };
}
