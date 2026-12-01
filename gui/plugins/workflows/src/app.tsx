import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import {
  WorkflowProgress,
  WorkflowStatusPill,
  type WorkflowProgressAgent,
  type WorkflowProgressAgentState,
  type WorkflowProgressSnapshot,
  type WorkflowStatusPillState,
} from "@cloudroom/shared-ui/workflow-progress";
import {
  definePluginApp,
  useRoomNavigate,
  useComposer,
  useRealtime,
  useRpc,
  type PluginMessageDirectiveProps,
  type PluginThreadPanelProps,
} from "@cloudroom/plugin-sdk/app";
import {
  WORKFLOW_PANEL_ID,
  WORKFLOW_REALTIME_CHANNEL,
  type WorkflowCallView,
  type WorkflowRunView,
  type workflowUiRpcContract,
} from "./contract.js";

const isActive = (run: WorkflowRunView) => run.status === "queued" || run.status === "running";

const toAgentState = (s: WorkflowCallView["status"]): WorkflowProgressAgentState =>
  s === "succeeded" ? "done" : s;

function StatusBadge({ status }: { status: WorkflowRunView["status"] }) {
  if (status === "running") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-info/10 px-2 py-0.5 text-2xs font-medium text-info">
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-info" aria-hidden="true" />
        Running
      </span>
    );
  }
  const pillState: WorkflowStatusPillState = status === "succeeded" ? "completed" : status;
  return <WorkflowStatusPill state={pillState} />;
}

function toProgressSnapshot(run: WorkflowRunView): {
  snapshot: WorkflowProgressSnapshot;
  callsById: Map<string, WorkflowCallView>;
  activePhaseIdx: number;
} {
  const callsById = new Map<string, WorkflowCallView>();
  const phases = run.phases.map((p, index) => ({ index, title: p.title }));
  const agents: WorkflowProgressAgent[] = [];

  const pushCall = (c: WorkflowCallView, phaseIndex?: number) => {
    callsById.set(c.id, c);
    agents.push({
      id: c.id,
      actionable: c.childThreadId !== null,
      index: c.index,
      label: c.label,
      state: toAgentState(c.status),
      model: c.model || c.provider,
      attempt: c.providerRetryAttempts + c.repairAttempts + 1,
      cached: c.cached,
      lastProgressAt: c.finishedAt ?? c.startedAt ?? c.createdAt,
      ...(phaseIndex !== undefined ? { phaseIndex } : {}),
      ...(c.error ? { error: c.error } : {}),
    });
  };

  run.phases.forEach((p, idx) => p.calls.forEach((c) => pushCall(c, idx)));
  run.unphasedCalls.forEach((c) => pushCall(c));
  agents.sort((a, b) => a.index - b.index);

  const activePhaseIdx = run.currentPhase ? phases.findIndex((p) => p.title === run.currentPhase) : -1;
  return { snapshot: { phases, agents }, callsById, activePhaseIdx };
}

function useLiveRun(threadId: string, runId: string | null) {
  const rpc = useRpc<typeof workflowUiRpcContract>();
  const [run, setRun] = useState<WorkflowRunView | null>(null);
  const [stopping, setStopping] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await rpc.call("workflowRunView", { threadId, runId });
      setRun(res.run);
    } catch {}
  }, [rpc, runId, threadId]);

  useEffect(() => {
    void load();
  }, [load]);

  useRealtime(WORKFLOW_REALTIME_CHANNEL, (payload) => {
    const rec = payload as { threadId?: string } | null;
    if (!rec?.threadId || rec.threadId === threadId) void load();
  });

  useEffect(() => {
    if (!run || !isActive(run)) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 1000);
    return () => clearInterval(id);
  }, [load, run]);

  const stop = useCallback(async () => {
    if (!run) return;
    setStopping(true);
    try {
      const res = await rpc.call("workflowStopRun", { threadId, runId: run.id });
      setRun(res.run);
    } finally {
      setStopping(false);
    }
  }, [rpc, run, threadId]);

  return { run, stop, stopping };
}

function ActiveRunsBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof workflowUiRpcContract>();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [runs, setRuns] = useState<WorkflowRunView[]>([]);

  const load = useCallback(async () => {
    if (!threadId) return;
    try {
      const res = await rpc.call("workflowActiveRuns", { threadId });
      setRuns(res.runs);
    } catch {}
  }, [rpc, threadId]);

  useEffect(() => {
    void load();
  }, [load]);

  useRealtime(WORKFLOW_REALTIME_CHANNEL, (payload) => {
    const rec = payload as { threadId?: string } | null;
    if (!rec?.threadId || rec.threadId === threadId) void load();
  });

  useEffect(() => {
    if (runs.length === 0) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 1000);
    return () => clearInterval(id);
  }, [load, runs.length]);

  if (!threadId || runs.length === 0) return null;

  return (
    <div className="space-y-1.5 px-3 pb-2">
      {runs.map((r) => (
        <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-border-hairline bg-card px-3 py-1.5 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <StatusBadge status={r.status} />
            <span className="truncate font-medium text-foreground">{r.name}</span>
            {r.currentPhase ? <span className="truncate text-muted-foreground">· {r.currentPhase}</span> : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void rpc.call("workflowStopRun", { threadId, runId: r.id }).then(() => load())}
          >
            Stop
          </Button>
        </div>
      ))}
    </div>
  );
}

function WorkflowPreviewCard({ attributes, message }: PluginMessageDirectiveProps) {
  const runId = typeof attributes.run === "string" && attributes.run.trim() ? attributes.run.trim() : null;
  const nav = useRoomNavigate();
  const { run } = useLiveRun(message.threadId, runId);
  const view = useMemo(() => (run ? toProgressSnapshot(run) : null), [run]);

  if (!run || !view) return null;

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border-hairline bg-card p-3 text-xs">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusBadge status={run.status} />
          <span className="truncate font-medium text-foreground">{run.name}</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => nav.openThreadPanel({ actionId: WORKFLOW_PANEL_ID, params: { runId: run.id } })}
        >
          Inspect
        </Button>
      </div>
      <WorkflowProgress
        progress={view.snapshot}
        settled={!isActive(run)}
        error={run.error}
        currentPhaseIndex={view.activePhaseIdx >= 0 ? view.activePhaseIdx : undefined}
        onAgentActivate={(agent) => {
          const cid = agent.id ? view.callsById.get(agent.id)?.childThreadId : null;
          if (cid) nav.toThread(cid);
        }}
      />
    </div>
  );
}

function WorkflowInspectorPanel({ threadId, params }: PluginThreadPanelProps) {
  const rawRunId = params && typeof params === "object" && !Array.isArray(params) ? params.runId : null;
  const requestedId = typeof rawRunId === "string" && rawRunId.trim() ? rawRunId.trim() : null;
  const nav = useRoomNavigate();
  const { run, stop, stopping } = useLiveRun(threadId, requestedId);
  const view = useMemo(() => (run ? toProgressSnapshot(run) : null), [run]);

  if (!run || !view) {
    return <p className="p-4 text-xs text-muted-foreground">No workflow run found for this thread.</p>;
  }

  const allCalls = view.snapshot.agents;
  const completed = allCalls.filter((a) => a.state === "done").length;
  const cached = allCalls.filter((a) => a.cached).length;

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto p-4 text-xs">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{run.name}</h2>
            {run.description ? <p className="text-muted-foreground">{run.description}</p> : null}
          </div>
          <StatusBadge status={run.status} />
        </div>

        <WorkflowProgress
          progress={view.snapshot}
          settled={!isActive(run)}
          error={run.error}
          collapsiblePhases
          currentPhaseIndex={view.activePhaseIdx >= 0 ? view.activePhaseIdx : undefined}
          onAgentActivate={(agent) => {
            const cid = agent.id ? view.callsById.get(agent.id)?.childThreadId : null;
            if (cid) nav.toThread(cid);
          }}
        />

        <div className="my-4 h-px bg-border-seam" />
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <dt className="text-subtle-foreground">Agent calls</dt>
          <dd className="text-right text-muted-foreground">{completed} of {allCalls.length}</dd>
          <dt className="text-subtle-foreground">Cache hits</dt>
          <dd className="text-right text-muted-foreground">{cached}</dd>
          <dt className="text-subtle-foreground">Started</dt>
          <dd className="text-right text-muted-foreground">
            {run.startedAt ? new Date(run.startedAt).toLocaleTimeString() : "—"}
          </dd>
          <dt className="text-subtle-foreground">Result</dt>
          <dd className="text-right text-muted-foreground">{run.resultAvailable ? "Available" : "—"}</dd>
        </dl>
      </div>
      {isActive(run) ? (
        <div className="border-t border-border-seam p-3">
          <Button variant="outline" size="sm" className="w-full" disabled={stopping} onClick={() => void stop()}>
            {stopping ? "Stopping…" : "Stop workflow"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "workflow-status",
    scopes: ["thread"],
    banners: [{ id: "active-runs", chrome: "bare", component: ActiveRunsBanner }],
  });
  app.slots.messageDirective({
    id: "workflow-preview",
    component: WorkflowPreviewCard,
  });
  app.slots.threadPanelAction({
    id: WORKFLOW_PANEL_ID,
    title: "Workflow run",
    icon: "Workflow",
    component: WorkflowInspectorPanel,
    layout: "flush",
  });
});
