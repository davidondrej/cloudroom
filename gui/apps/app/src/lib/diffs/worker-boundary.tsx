import { use, type PropsWithChildren } from "react";
import { WorkerPoolContext } from "@pierre/diffs/react";
import { PierreWorkerPoolGateContext } from "./worker-gate";

/** Hands our lazily loaded pool to the Pierre components inside. */
export function PierreWorkerPoolBoundary(props: PropsWithChildren) {
  const gate = use(PierreWorkerPoolGateContext);
  // An empty provider would hide the pool an outer page already gives.
  return gate ? (
    <WorkerPoolContext value={gate.pool}>{props.children}</WorkerPoolContext>
  ) : (
    props.children
  );
}
