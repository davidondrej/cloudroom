import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import {
  activityIconClass,
  activityMetaClass,
  activityRowClass,
  activityTextClass,
  type ActivityRowState,
} from "./activity-row-styles";
import { Icon, type IconName } from "./icon";

export type WorkflowProgressAgentState =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "skipped"
  | "cancelled";

export interface WorkflowProgressAgent {
  id?: string;
  actionable?: boolean;
  index: number;
  label: string;
  state: WorkflowProgressAgentState;
  model: string;
  attempt: number;
  cached: boolean;
  lastProgressAt: number;
  phaseIndex?: number;
  agentType?: string;
  error?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  metadata?: readonly string[];
}

export interface WorkflowProgressPhase {
  index: number;
  title: string;
}

export interface WorkflowProgressSnapshot {
  phases: readonly WorkflowProgressPhase[];
  agents: readonly WorkflowProgressAgent[];
}

export type WorkflowStatusPillState =
  | "queued"
  | "completed"
  | "failed"
  | "cancelled";

type TerminalState = "completed" | "failed" | "cancelled";
type AgentDisplayState = WorkflowProgressAgentState | "interrupted";
type StripSegmentState = "done" | "active" | "failed" | "upcoming";

interface PhaseGroup {
  phase: WorkflowProgressPhase | null;
  agents: WorkflowProgressAgent[];
}

interface WorkflowProgressProps {
  collapsiblePhases?: boolean;
  currentPhaseIndex?: number;
  error?: string | null;
  onAgentActivate?: (agent: WorkflowProgressAgent) => void;
  progress: WorkflowProgressSnapshot;
  settled: boolean;
  terminalState?: TerminalState;
}

const ACTIVE_PHASE_SCROLL_OFFSET_PX = 12;

// [icon, iconClass, activityState, statusTag?]
const AGENT_VISUALS: Record<
  AgentDisplayState,
  readonly [IconName, string, ActivityRowState, string?]
> = {
  done: ["Check", "text-muted-foreground/60", "completed"],
  failed: ["X", "text-destructive/80", "failed"],
  skipped: ["X", "text-muted-foreground/45", "completed"],
  cancelled: ["Pause", "text-muted-foreground/45", "muted", "cancelled"],
  running: ["Spinner", "animate-spin text-foreground", "active"],
  queued: ["Circle", "text-muted-foreground/45", "pending", "queued"],
  interrupted: ["Circle", "text-muted-foreground/45", "muted", "stopped"],
};

const PILL_SPECS: Record<
  WorkflowStatusPillState,
  readonly [label: string, className: string, icon: IconName | null]
> = {
  queued: ["Queued", "bg-surface-recessed text-muted-foreground", null],
  completed: ["Complete", "bg-success/10 text-success", "Check"],
  failed: ["Failed", "bg-destructive/10 text-destructive-text", "X"],
  cancelled: [
    "Cancelled",
    "bg-surface-recessed text-subtle-foreground",
    "Pause",
  ],
};

const STRIP_SEGMENT_CLASS: Record<StripSegmentState, string> = {
  done: "bg-success/60",
  active: "animate-pulse bg-foreground",
  failed: "bg-destructive/70",
  upcoming: "bg-muted-foreground/20",
};

const SETTLED_STATES = new Set<WorkflowProgressAgentState>([
  "done",
  "failed",
  "skipped",
  "cancelled",
]);

const isSettled = (state: WorkflowProgressAgentState) =>
  SETTLED_STATES.has(state);

const stackState = (state: ActivityRowState): ActivityRowState =>
  state === "active" ? "running" : state;

const stackRowClass = (state: ActivityRowState, className?: string) =>
  activityRowClass(
    stackState(state),
    cn(state === "active" && "shadow-none ring-0", className),
  );

const phaseKey = (group: PhaseGroup) =>
  group.phase ? `phase-${group.phase.index}` : "unphased";

function formatTokens(tokens: number): string {
  const unit =
    tokens >= 1_000_000
      ? ([1_000_000, "m"] as const)
      : tokens >= 1_000
        ? ([1_000, "k"] as const)
        : null;
  if (!unit) return `${tokens}`;
  return `${(tokens / unit[0]).toFixed(1).replace(/\.0$/, "")}${unit[1]}`;
}

function formatDuration(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1_000));
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s`;
}

function formatAgentMeta(
  agent: WorkflowProgressAgent,
  statusTag?: string,
): string {
  const shortModel = /^claude-([a-z]+)/.exec(agent.model)?.[1] ?? agent.model;
  const parts =
    agent.metadata !== undefined
      ? [...agent.metadata]
      : [agent.agentType, shortModel].filter(
          (item): item is string => item !== undefined,
        );
  if (agent.tokens !== undefined && agent.tokens > 0) {
    parts.push(`${formatTokens(agent.tokens)} tok`);
  }
  if (agent.toolCalls !== undefined && agent.toolCalls > 0) {
    parts.push(
      `${agent.toolCalls} ${agent.toolCalls === 1 ? "tool" : "tools"}`,
    );
  }
  if (agent.attempt > 1) parts.push(`attempt ${agent.attempt}`);
  if (agent.cached) parts.push("cached");
  if (statusTag) parts.push(statusTag);
  return parts.join(" · ");
}

function partitionAgentsByPhase(
  phases: readonly WorkflowProgressPhase[],
  agents: readonly WorkflowProgressAgent[],
): PhaseGroup[] {
  const byPhase = new Map<number, PhaseGroup>();
  const groups = phases.map((phase) => {
    const group: PhaseGroup = { phase, agents: [] };
    byPhase.set(phase.index, group);
    return group;
  });
  const unphased: WorkflowProgressAgent[] = [];
  for (const agent of agents) {
    const target =
      agent.phaseIndex !== undefined
        ? byPhase.get(agent.phaseIndex)
        : undefined;
    (target ? target.agents : unphased).push(agent);
  }
  if (unphased.length > 0) groups.push({ phase: null, agents: unphased });
  return groups;
}

function formatPhaseCount(agents: readonly WorkflowProgressAgent[]): string {
  if (agents.length === 0) return "not started";
  return `${agents.filter((a) => isSettled(a.state)).length}/${agents.length}`;
}

function resolveActivePhaseKey(
  groups: readonly PhaseGroup[],
  currentPhaseIndex?: number,
): string | null {
  const pick =
    (currentPhaseIndex !== undefined
      ? groups.find((g) => g.phase?.index === currentPhaseIndex)
      : undefined) ??
    groups.find((g) => g.agents.some((a) => a.state === "running")) ??
    groups.find(
      (g) => g.agents.length > 0 && !g.agents.every((a) => isSettled(a.state)),
    );
  if (pick) return phaseKey(pick);
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    if (group && group.agents.length > 0) return phaseKey(group);
  }
  return null;
}

function resolvePhaseActivityState(
  group: PhaseGroup,
  isActive: boolean,
  settled: boolean,
  terminalState?: TerminalState,
): ActivityRowState {
  if (isActive && !settled) return "active";
  if (group.agents.some((a) => a.state === "failed")) return "failed";
  if (isActive && settled && terminalState !== undefined) {
    return terminalState === "cancelled" ? "muted" : terminalState;
  }
  if (group.agents.some((a) => a.state === "cancelled")) return "muted";
  if (
    group.agents.length > 0 &&
    group.agents.every((a) => isSettled(a.state))
  ) {
    return "completed";
  }
  return group.agents.length === 0 ? "muted" : "pending";
}

function resolveStripSegmentState(
  group: PhaseGroup,
  isCurrent: boolean,
  settled: boolean,
): StripSegmentState {
  if (group.agents.some((a) => a.state === "failed")) return "failed";
  const total = group.agents.length;
  const settledCount = group.agents.filter((a) => isSettled(a.state)).length;
  if (total > 0 && settledCount === total && (settled || !isCurrent)) {
    return "done";
  }
  if (
    (isCurrent && !settled) ||
    group.agents.some((a) => a.state === "running") ||
    settledCount > 0
  ) {
    return "active";
  }
  return settled && total > 0 ? "done" : "upcoming";
}

function CompletedCheck({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <Icon
      name="CircleCheck"
      className="ml-auto size-3.5 shrink-0 text-success/70"
      aria-hidden="true"
    />
  );
}

function AgentRows({
  agents,
  onAgentActivate,
  promptStack,
  settled,
}: {
  agents: readonly WorkflowProgressAgent[];
  onAgentActivate?: (agent: WorkflowProgressAgent) => void;
  promptStack: boolean;
  settled: boolean;
}) {
  return agents.map((agent) => {
    const displayState: AgentDisplayState =
      settled && !isSettled(agent.state) ? "interrupted" : agent.state;
    const [icon, baseIconClass, activityState, tag] =
      AGENT_VISUALS[displayState];
    const rowState = stackState(activityState);
    const metaText = formatAgentMeta(agent, tag);
    const duration =
      agent.durationMs !== undefined ? formatDuration(agent.durationMs) : null;
    const onActivate =
      onAgentActivate && agent.actionable
        ? () => onAgentActivate(agent)
        : undefined;

    const className = promptStack
      ? stackRowClass(
          activityState,
          cn(
            "flex min-h-7 w-full min-w-0 items-center gap-2 text-left text-xs",
            onActivate && "cursor-pointer hover:bg-state-hover",
          ),
        )
      : cn(
          "flex min-w-0 items-center gap-2 px-2 py-0.5 text-left",
          onActivate && "w-full cursor-pointer rounded hover:bg-state-hover",
        );

    const content = (
      <>
        <Icon
          name={icon}
          className={cn(
            "size-3.5 shrink-0",
            baseIconClass,
            promptStack &&
              displayState !== "running" &&
              activityIconClass(rowState),
          )}
          aria-hidden="true"
        />
        <span
          className={
            promptStack
              ? activityTextClass(
                  rowState,
                  "min-w-0 truncate text-xs no-underline",
                )
              : cn(
                  "min-w-0 truncate text-xs",
                  displayState === "running"
                    ? "text-foreground"
                    : "text-muted-foreground",
                )
          }
          title={agent.label}
        >
          {agent.label}
        </span>
        {displayState === "failed" && agent.error ? (
          <span className="min-w-0 truncate text-xs text-destructive/80">
            — {agent.error}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-baseline gap-2">
          {metaText ? (
            <span
              className="whitespace-nowrap font-mono text-2xs text-subtle-foreground/80"
              title={metaText}
            >
              {metaText}
            </span>
          ) : null}
          {duration !== null ? (
            <span className="min-w-9 whitespace-nowrap text-right text-xs tabular-nums text-subtle-foreground">
              {duration}
            </span>
          ) : null}
        </span>
      </>
    );

    const key = agent.id ?? agent.index;
    return onActivate ? (
      <button
        key={key}
        type="button"
        className={className}
        onClick={onActivate}
      >
        {content}
      </button>
    ) : (
      <div key={key} className={className}>
        {content}
      </div>
    );
  });
}

function CollapsiblePhase({
  group,
  expanded,
  isActive,
  onAgentActivate,
  onToggle,
  settled,
  terminalState,
}: Pick<
  WorkflowProgressProps,
  "onAgentActivate" | "settled" | "terminalState"
> & {
  group: PhaseGroup;
  expanded: boolean;
  isActive: boolean;
  onToggle: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isActive) return;
    const el = containerRef.current;
    const scroller = el?.closest("[data-detail-scroll-area]");
    if (el && scroller instanceof HTMLElement) {
      scroller.scrollTop +=
        el.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top -
        ACTIVE_PHASE_SCROLL_OFFSET_PX;
    }
  }, [isActive]);

  if (!group.phase) {
    return (
      <div ref={containerRef} className="flex min-w-0 flex-col">
        <AgentRows
          agents={group.agents}
          onAgentActivate={onAgentActivate}
          promptStack
          settled={settled}
        />
      </div>
    );
  }

  const activityState = resolvePhaseActivityState(
    group,
    isActive,
    settled,
    terminalState,
  );
  const rowState = stackState(activityState);
  const hasAgents = group.agents.length > 0;
  const headerContent = (
    <>
      {hasAgents ? (
        <Icon
          name="ChevronDown"
          className={cn(
            "size-3 shrink-0 text-subtle-foreground transition-transform duration-200",
            !expanded && "-rotate-90",
            activityIconClass(rowState),
          )}
          aria-hidden="true"
        />
      ) : (
        <span className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span
        className={activityTextClass(
          rowState,
          "text-xs font-medium no-underline",
        )}
      >
        {group.phase.title}
      </span>
      <span
        className={cn("text-xs tabular-nums", activityMetaClass(activityState))}
      >
        {formatPhaseCount(group.agents)}
      </span>
      <CompletedCheck show={activityState === "completed"} />
    </>
  );

  if (!hasAgents) {
    return (
      <div
        ref={containerRef}
        className={cn(
          "flex items-center gap-1.5",
          stackRowClass(activityState),
        )}
      >
        {headerContent}
      </div>
    );
  }

  return (
    <div ref={containerRef}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className={cn(
          "flex w-full items-center gap-1.5 text-left transition-colors hover:bg-state-hover",
          stackRowClass(activityState),
        )}
      >
        {headerContent}
      </button>
      {expanded ? (
        <div className="mt-1 flex min-w-0 flex-col">
          <AgentRows
            agents={group.agents}
            onAgentActivate={onAgentActivate}
            promptStack
            settled={settled}
          />
        </div>
      ) : null}
    </div>
  );
}

function CollapsiblePhaseList({
  currentPhaseIndex,
  groups,
  onAgentActivate,
  settled,
  terminalState,
}: Pick<
  WorkflowProgressProps,
  "currentPhaseIndex" | "onAgentActivate" | "settled" | "terminalState"
> & { groups: readonly PhaseGroup[] }) {
  const activeKey = resolveActivePhaseKey(groups, currentPhaseIndex);
  const [manualOpen, setManualOpen] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );

  const isOpenByDefault = (group: PhaseGroup): boolean =>
    settled
      ? group.agents.some((a) => a.state !== "done" && a.state !== "skipped")
      : group.agents.some((a) => !isSettled(a.state) || a.state === "failed");

  return groups.map((group) => {
    const key = phaseKey(group);
    return (
      <CollapsiblePhase
        key={key}
        group={group}
        expanded={manualOpen.get(key) ?? isOpenByDefault(group)}
        isActive={key === activeKey}
        onAgentActivate={onAgentActivate}
        onToggle={() =>
          setManualOpen((prev) => {
            const next = new Map(prev);
            next.set(key, !(prev.get(key) ?? isOpenByDefault(group)));
            return next;
          })
        }
        settled={settled}
        terminalState={terminalState}
      />
    );
  });
}

export function WorkflowProgress({
  collapsiblePhases = false,
  currentPhaseIndex,
  error,
  onAgentActivate,
  progress,
  settled,
  terminalState,
}: WorkflowProgressProps) {
  const groups = partitionAgentsByPhase(progress.phases, progress.agents);

  return (
    <div
      className={cn(
        "flex flex-col",
        collapsiblePhases ? "gap-1.5" : "gap-1 py-1",
      )}
    >
      {collapsiblePhases ? (
        <CollapsiblePhaseList
          currentPhaseIndex={currentPhaseIndex}
          groups={groups}
          onAgentActivate={onAgentActivate}
          settled={settled}
          terminalState={terminalState}
        />
      ) : (
        groups.map((group) => {
          const rows = (
            <AgentRows
              agents={group.agents}
              onAgentActivate={onAgentActivate}
              promptStack={false}
              settled={settled}
            />
          );
          if (!group.phase) return <div key={phaseKey(group)}>{rows}</div>;
          const allDone =
            group.agents.length > 0 &&
            group.agents.every((a) => a.state === "done");
          return (
            <div key={phaseKey(group)}>
              <div className="flex items-center gap-2 px-2 py-0.5">
                <span
                  className={cn(
                    "text-xs font-medium",
                    allDone ? "text-subtle-foreground" : "text-foreground",
                  )}
                >
                  {group.phase.title}
                </span>
                <span className="text-xs tabular-nums text-subtle-foreground">
                  {formatPhaseCount(group.agents)}
                </span>
                <CompletedCheck show={allDone} />
              </div>
              {rows}
            </div>
          );
        })
      )}
      {error ? (
        <div className="px-2 py-0.5 text-xs text-destructive/80">{error}</div>
      ) : null}
    </div>
  );
}

export function WorkflowStatusPill({
  state,
  className,
}: {
  state: WorkflowStatusPillState;
  className?: string;
}) {
  const [label, toneClass, icon] = PILL_SPECS[state];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-2xs font-medium",
        toneClass,
        className,
      )}
    >
      {icon ? (
        <Icon name={icon} className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <span
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
          aria-hidden="true"
        />
      )}
      {label}
    </span>
  );
}

export function WorkflowPhaseStrip({
  progress,
  currentPhaseIndex,
  settled,
  className,
}: {
  progress: WorkflowProgressSnapshot;
  currentPhaseIndex?: number;
  settled: boolean;
  className?: string;
}) {
  const groups = partitionAgentsByPhase(
    progress.phases,
    progress.agents,
  ).filter(
    (g): g is PhaseGroup & { phase: WorkflowProgressPhase } => g.phase !== null,
  );
  if (groups.length === 0) return null;
  const activeKey = resolveActivePhaseKey(groups, currentPhaseIndex);

  return (
    <div
      className={cn("flex gap-1", className)}
      role="presentation"
      aria-hidden="true"
    >
      {groups.map((group) => (
        <span
          key={group.phase.index}
          className={cn(
            "h-[3px] min-w-1 flex-1 rounded-full",
            STRIP_SEGMENT_CLASS[
              resolveStripSegmentState(
                group,
                phaseKey(group) === activeKey,
                settled,
              )
            ],
          )}
        />
      ))}
    </div>
  );
}
