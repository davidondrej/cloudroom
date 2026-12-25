import type {
  WorkflowAgentSnapshot,
  WorkflowAgentState,
  WorkflowPhaseSnapshot,
  WorkflowProgressSnapshot,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  claudeWorkflowAgentRecordSchema,
  claudeWorkflowPhaseRecordSchema,
  type ClaudeWorkflowAgentRecord,
} from "./schemas.js";

// Keep exact property order for byte-identical fixture projections.
const OPTIONAL_AGENT_KEYS = [
  "phaseTitle",
  "agentType",
  "isolation",
  "queuedAt",
  "startedAt",
  "lastToolName",
  "lastToolSummary",
  "promptPreview",
  "resultPreview",
  "error",
  "tokens",
  "toolCalls",
  "durationMs",
] as const;

type OptionalAgentKey = (typeof OPTIONAL_AGENT_KEYS)[number];

function isPositiveInt(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 1;
}

function classifyAgentState(
  record: ClaudeWorkflowAgentRecord,
): WorkflowAgentState {
  switch (record.state) {
    case "done":
      return "done";
    case "error":
      return record.skipped ? "skipped" : "failed";
    default:
      if (record.startedAt !== undefined) return "running";
      return record.queuedAt !== undefined ? "queued" : "running";
  }
}

function copyDefinedAgentFields(
  target: WorkflowAgentSnapshot,
  source: ClaudeWorkflowAgentRecord,
): void {
  const mutable = target as unknown as Record<OptionalAgentKey, unknown>;
  for (const key of OPTIONAL_AGENT_KEYS) {
    const val = source[key];
    if (val !== undefined) mutable[key] = val;
  }
}

function buildAgentSnapshot(
  raw: ClaudeWorkflowAgentRecord,
): WorkflowAgentSnapshot {
  const snapshot: WorkflowAgentSnapshot = {
    index: raw.index,
    label: raw.label,
    state: classifyAgentState(raw),
    model: raw.model ?? "unknown",
    attempt: isPositiveInt(raw.attempt) ? raw.attempt : 1,
    cached: raw.cached ?? false,
    lastProgressAt: raw.lastProgressAt ?? raw.startedAt ?? raw.queuedAt ?? 0,
  };
  if (isPositiveInt(raw.phaseIndex)) snapshot.phaseIndex = raw.phaseIndex;
  copyDefinedAgentFields(snapshot, raw);
  return snapshot;
}

function compareByIndex(a: { index: number }, b: { index: number }): number {
  return a.index - b.index;
}

/** Collects workflow phase and agent snapshots indexed by 1-based position. */
export class WorkflowProgressLedger {
  private readonly agents = new Map<number, WorkflowAgentSnapshot>();
  private readonly phases = new Map<number, WorkflowPhaseSnapshot>();

  ingest(records: readonly unknown[]): void {
    for (const raw of records) {
      const parsedAgent = claudeWorkflowAgentRecordSchema.safeParse(raw);
      if (parsedAgent.success) {
        if (isPositiveInt(parsedAgent.data.index)) {
          this.agents.set(
            parsedAgent.data.index,
            buildAgentSnapshot(parsedAgent.data),
          );
        }
        continue;
      }
      const parsedPhase = claudeWorkflowPhaseRecordSchema.safeParse(raw);
      if (parsedPhase.success && isPositiveInt(parsedPhase.data.index)) {
        const { index, kind, title } = parsedPhase.data;
        this.phases.set(index, {
          index,
          title,
          ...(kind !== undefined ? { kind } : {}),
        });
      }
    }
  }

  toSnapshot(): WorkflowProgressSnapshot | undefined {
    if (this.phases.size === 0 && this.agents.size === 0) return undefined;
    return {
      phases: [...this.phases.values()].sort(compareByIndex),
      agents: [...this.agents.values()].sort(compareByIndex),
    };
  }
}
