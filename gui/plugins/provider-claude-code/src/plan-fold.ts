import {
  toOptionalRecord,
  type ThreadEventPlanStep,
} from "@cloudroom/plugin-sdk/provider-bridge";

type ActiveTaskStatus = "pending" | "in_progress" | "completed";
type PatchTaskStatus = ActiveTaskStatus | "deleted";

export interface ClaudeTaskPlanItem {
  id: string;
  subject: string;
  activeForm: string | null;
  status: ActiveTaskStatus;
}

export type ClaudeTaskPlanState = Map<string, ClaudeTaskPlanItem>;

export const CLAUDE_TASK_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
]);

type TaskPlanOperation =
  | { kind: "delete"; taskId: string }
  | {
      kind: "patch";
      activeForm: string | null | undefined;
      status: ActiveTaskStatus | undefined;
      subject: string | null | undefined;
      taskId: string;
    }
  | { kind: "replace_all"; items: ClaudeTaskPlanItem[] }
  | {
      kind: "upsert";
      alwaysEmit: boolean;
      item: ClaudeTaskPlanItem;
      preserveActiveForm: boolean;
    };

const ACTIVE_STATUS_SET = new Set<string>([
  "pending",
  "in_progress",
  "completed",
]);

function isActiveStatus(value: unknown): value is ActiveTaskStatus {
  return typeof value === "string" && ACTIVE_STATUS_SET.has(value);
}

function isPatchStatus(value: unknown): value is PatchTaskStatus {
  return value === "deleted" || isActiveStatus(value);
}

function trimToNull(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function parseOutputEnvelope(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      return toOptionalRecord(JSON.parse(raw)) ?? null;
    } catch {
      return null;
    }
  }
  return toOptionalRecord(raw) ?? null;
}

function checkOptionalString(
  obj: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const val = obj[key];
  if (val === undefined) return { ok: true, value: undefined };
  return typeof val === "string" ? { ok: true, value: val } : { ok: false };
}

function decodeTaskCreateOp(
  input: Record<string, unknown> | null,
  output: Record<string, unknown>,
): TaskPlanOperation | null {
  if (!input || typeof input.subject !== "string") return null;
  const activeForm = checkOptionalString(input, "activeForm");
  const task = toOptionalRecord(output.task);
  if (
    !activeForm.ok ||
    !task ||
    typeof task.id !== "string" ||
    typeof task.subject !== "string"
  ) {
    return null;
  }
  return {
    alwaysEmit: true,
    item: {
      activeForm: trimToNull(activeForm.value),
      id: task.id,
      status: "pending",
      subject: trimToNull(input.subject) ?? trimToNull(task.subject) ?? "",
    },
    kind: "upsert",
    preserveActiveForm: false,
  };
}

function decodeTaskUpdateOp(
  input: Record<string, unknown> | null,
  output: Record<string, unknown>,
): TaskPlanOperation | null {
  if (
    !input ||
    typeof input.taskId !== "string" ||
    output.success !== true ||
    typeof output.taskId !== "string"
  ) {
    return null;
  }
  const activeForm = checkOptionalString(input, "activeForm");
  const subject = checkOptionalString(input, "subject");
  if (!activeForm.ok || !subject.ok) return null;
  if (input.status !== undefined && !isPatchStatus(input.status)) return null;
  if (input.status === "deleted") {
    return { kind: "delete", taskId: input.taskId };
  }
  return {
    activeForm:
      activeForm.value === undefined ? undefined : trimToNull(activeForm.value),
    kind: "patch",
    status: input.status,
    subject:
      subject.value === undefined ? undefined : trimToNull(subject.value),
    taskId: input.taskId,
  };
}

function decodeTaskListOp(
  output: Record<string, unknown>,
): TaskPlanOperation | null {
  if (!Array.isArray(output.tasks)) return null;
  const items: ClaudeTaskPlanItem[] = [];
  for (const raw of output.tasks) {
    const rec = toOptionalRecord(raw);
    if (
      !rec ||
      typeof rec.id !== "string" ||
      typeof rec.subject !== "string" ||
      !isActiveStatus(rec.status)
    ) {
      continue;
    }
    items.push({
      activeForm: null,
      id: rec.id,
      status: rec.status,
      subject: rec.subject.trim(),
    });
  }
  return { items, kind: "replace_all" };
}

function decodeTaskGetOp(
  input: Record<string, unknown> | null,
  output: Record<string, unknown>,
): TaskPlanOperation | null {
  if (!input || typeof input.taskId !== "string") return null;
  if (output.task === null) {
    return { kind: "delete", taskId: input.taskId };
  }
  const task = toOptionalRecord(output.task);
  if (
    !task ||
    typeof task.id !== "string" ||
    typeof task.subject !== "string" ||
    !isActiveStatus(task.status)
  ) {
    return null;
  }
  return {
    alwaysEmit: false,
    item: {
      activeForm: null,
      id: task.id,
      status: task.status,
      subject: task.subject.trim(),
    },
    kind: "upsert",
    preserveActiveForm: true,
  };
}

function itemsEqual(a: ClaudeTaskPlanItem, b: ClaudeTaskPlanItem): boolean {
  return (
    a.id === b.id &&
    a.subject === b.subject &&
    a.activeForm === b.activeForm &&
    a.status === b.status
  );
}

function reduceTaskPlanState(
  state: ClaudeTaskPlanState,
  op: TaskPlanOperation,
): boolean {
  switch (op.kind) {
    case "delete":
      return state.delete(op.taskId);
    case "replace_all":
      state.clear();
      for (const item of op.items) state.set(item.id, item);
      return true;
    case "upsert": {
      const prev = state.get(op.item.id);
      const next: ClaudeTaskPlanItem = op.preserveActiveForm
        ? { ...op.item, activeForm: prev?.activeForm ?? null }
        : op.item;
      if (!op.alwaysEmit && prev && itemsEqual(prev, next)) return false;
      state.set(next.id, next);
      return true;
    }
    case "patch": {
      const prev = state.get(op.taskId);
      if (!prev) return false;
      const next: ClaudeTaskPlanItem = {
        activeForm:
          op.activeForm === undefined ? prev.activeForm : op.activeForm,
        id: op.taskId,
        status: op.status ?? prev.status,
        subject: op.subject ?? prev.subject,
      };
      if (itemsEqual(prev, next)) return false;
      state.set(op.taskId, next);
      return true;
    }
  }
}

function renderPlanSteps(state: ClaudeTaskPlanState): ThreadEventPlanStep[] {
  const out: ThreadEventPlanStep[] = [];
  for (const entry of state.values()) {
    const step =
      entry.status === "in_progress" && entry.activeForm !== null
        ? entry.activeForm
        : entry.subject;
    if (step.length === 0) continue;
    out.push({
      step,
      status: entry.status === "in_progress" ? "active" : entry.status,
    });
  }
  return out;
}

const OP_DECODERS = new Map<
  string,
  (
    input: Record<string, unknown> | null,
    output: Record<string, unknown>,
  ) => TaskPlanOperation | null
>([
  ["TaskCreate", decodeTaskCreateOp],
  ["TaskUpdate", decodeTaskUpdateOp],
  ["TaskList", (_input, output) => decodeTaskListOp(output)],
  ["TaskGet", decodeTaskGetOp],
]);

export function foldClaudeTaskToolResult(args: {
  failed: boolean;
  input: unknown;
  output: unknown;
  state: ClaudeTaskPlanState;
  toolName: string;
}): ThreadEventPlanStep[] | null {
  if (args.failed) return null;
  const decode = OP_DECODERS.get(args.toolName);
  if (!decode) return null;
  const outputObj = parseOutputEnvelope(args.output);
  if (!outputObj) return null;
  const op = decode(toOptionalRecord(args.input) ?? null, outputObj);
  if (!op) return null;
  return reduceTaskPlanState(args.state, op)
    ? renderPlanSteps(args.state)
    : null;
}
