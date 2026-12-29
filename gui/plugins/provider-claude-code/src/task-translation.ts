import {
  LOCAL_BASH_TASK_TYPE,
  LOCAL_WORKFLOW_TASK_TYPE,
  backgroundTaskItemStatus,
  isBackgroundAgentTaskType,
  isSettledBackgroundTaskStatus,
  type BackgroundTaskStatus,
  type BackgroundTaskUsage,
  type DeltaBackgroundTaskShape,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { backgroundTaskPresentation } from "./presentation.js";
import {
  claudeTaskNotificationMessageSchema,
  claudeTaskProgressMessageSchema,
  claudeTaskStartedMessageSchema,
  claudeTaskUpdatedMessageSchema,
  type ClaudeTaskUsage,
} from "./schemas.js";
import { WorkflowProgressLedger } from "./workflow-progress.js";

interface TrackedBackgroundTask {
  description: string;
  error: string | undefined;
  generation: number;
  itemKey: string;
  outputFile: string | undefined;
  progress: WorkflowProgressLedger;
  skipTranscript: boolean;
  summary: string | undefined;
  taskId: string;
  taskStatus: BackgroundTaskStatus;
  taskType: string;
  terminal: boolean;
  toolUseId: string | undefined;
  usage: BackgroundTaskUsage | undefined;
  workflowName: string | undefined;
}

export type ClaudeTaskMap = Map<string, TrackedBackgroundTask>;

export function hasCompletionBlockingClaudeTasks(
  tasks: ClaudeTaskMap,
): boolean {
  for (const entry of tasks.values()) {
    if (
      !entry.terminal &&
      !entry.skipTranscript &&
      isBackgroundAgentTaskType(entry.taskType)
    ) {
      return true;
    }
  }
  return false;
}

function convertTaskUsage(usage: ClaudeTaskUsage): BackgroundTaskUsage {
  return {
    totalTokens: usage.total_tokens,
    toolUses: usage.tool_uses,
    durationMs: usage.duration_ms,
  };
}

function materializeTaskShape(
  task: TrackedBackgroundTask,
): DeltaBackgroundTaskShape {
  const workflow = task.progress.toSnapshot();
  return {
    description: task.description,
    familyId: task.taskId,
    skipTranscript: task.skipTranscript,
    status: backgroundTaskItemStatus(task.taskStatus),
    taskStatus: task.taskStatus,
    taskType: task.taskType,
    type: "backgroundTask",
    ...(task.workflowName !== undefined
      ? { workflowName: task.workflowName }
      : {}),
    ...(workflow ? { workflow } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
    ...(task.summary !== undefined ? { summary: task.summary } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    ...(task.outputFile !== undefined ? { outputFile: task.outputFile } : {}),
  };
}

function deltaKeyOf(task: TrackedBackgroundTask) {
  return {
    providerItemId: task.itemKey,
    ...(task.toolUseId !== undefined ? { parentRef: task.toolUseId } : {}),
  };
}

function presentationOf(task: TrackedBackgroundTask) {
  return backgroundTaskPresentation({
    description: task.description,
    taskType: task.taskType,
    workflowName: task.workflowName,
  });
}

function closeDeltaFor(task: TrackedBackgroundTask): ThreadDelta {
  const shape = materializeTaskShape(task);
  return {
    item: shape,
    key: deltaKeyOf(task),
    kind: "item.close",
    presentation: presentationOf(task),
    status: shape.status,
  };
}

function progressDeltaFor(
  task: TrackedBackgroundTask,
  flush: boolean,
): ThreadDelta {
  return {
    key: deltaKeyOf(task),
    kind: "item.progress",
    snapshot: materializeTaskShape(task),
    ...(flush ? { flush: true } : {}),
  };
}

function shouldTrackTaskType(taskType: string): boolean {
  return (
    taskType === LOCAL_WORKFLOW_TASK_TYPE ||
    taskType === LOCAL_BASH_TASK_TYPE ||
    isBackgroundAgentTaskType(taskType)
  );
}

function handleTaskStarted(
  event: unknown,
  tasks: ClaudeTaskMap,
  turnStartSuppressed: boolean,
  hasForwardedToolUse: (toolUseId: string) => boolean,
): ThreadDelta[] | null {
  const parsed = claudeTaskStartedMessageSchema.safeParse(event);
  if (!parsed.success) return null;
  const msg = parsed.data;
  const taskType = msg.task_type ?? "unknown";
  if (!shouldTrackTaskType(taskType)) return [];
  const prior = tasks.get(msg.task_id);
  if (prior && !prior.terminal) return [];
  if (
    prior === undefined &&
    msg.tool_use_id !== undefined &&
    !hasForwardedToolUse(msg.tool_use_id)
  ) {
    return [];
  }
  if (turnStartSuppressed) return [];

  const generation = prior ? prior.generation + 1 : 1;
  const itemKey =
    generation > 1
      ? `task:${msg.task_id}#${generation}`
      : `task:${msg.task_id}`;
  // Hide foreground Bash calls promoted after 3s unless backgrounded.
  const skipTranscript =
    (msg.skip_transcript ?? false) ||
    (taskType === LOCAL_BASH_TASK_TYPE && msg.is_backgrounded === false);
  const tracked: TrackedBackgroundTask = {
    description: msg.description,
    error: undefined,
    generation,
    itemKey,
    outputFile: undefined,
    progress: new WorkflowProgressLedger(),
    skipTranscript,
    summary: undefined,
    taskId: msg.task_id,
    taskStatus: "running",
    taskType,
    terminal: false,
    toolUseId: msg.tool_use_id,
    usage: undefined,
    workflowName: msg.workflow_name,
  };
  tasks.set(msg.task_id, tracked);
  return [
    { kind: "turn.open" },
    {
      item: materializeTaskShape(tracked),
      key: deltaKeyOf(tracked),
      kind: "item.open",
      presentation: presentationOf(tracked),
    },
  ];
}

function handleTaskProgress(
  event: unknown,
  tasks: ClaudeTaskMap,
): ThreadDelta[] | null {
  const parsed = claudeTaskProgressMessageSchema.safeParse(event);
  if (!parsed.success) return null;
  const tracked = tasks.get(parsed.data.task_id);
  if (!tracked || tracked.terminal) return [];
  if (parsed.data.workflow_progress) {
    tracked.progress.ingest(parsed.data.workflow_progress);
  }
  tracked.usage = convertTaskUsage(parsed.data.usage);
  return [progressDeltaFor(tracked, false)];
}

function handleTaskUpdated(
  event: unknown,
  tasks: ClaudeTaskMap,
): ThreadDelta[] | null {
  const parsed = claudeTaskUpdatedMessageSchema.safeParse(event);
  if (!parsed.success) return null;
  const tracked = tasks.get(parsed.data.task_id);
  if (!tracked || tracked.terminal) return [];

  const patch = parsed.data.patch;
  let flush = false;
  if (patch.status !== undefined && patch.status !== tracked.taskStatus) {
    tracked.taskStatus = patch.status;
    flush = true;
  }
  if (patch.description !== undefined) tracked.description = patch.description;
  if (patch.error !== undefined) tracked.error = patch.error;
  if (
    patch.is_backgrounded === true &&
    tracked.taskType === LOCAL_BASH_TASK_TYPE &&
    tracked.skipTranscript
  ) {
    tracked.skipTranscript = false;
    flush = true;
  }
  return [progressDeltaFor(tracked, flush)];
}

function handleTaskNotification(
  event: unknown,
  tasks: ClaudeTaskMap,
): ThreadDelta[] | null {
  const parsed = claudeTaskNotificationMessageSchema.safeParse(event);
  if (!parsed.success) return null;
  const tracked = tasks.get(parsed.data.task_id);
  if (!tracked || tracked.terminal) return [];

  tracked.taskStatus = parsed.data.status;
  tracked.summary = parsed.data.summary;
  if (parsed.data.output_file.length > 0) {
    tracked.outputFile = parsed.data.output_file;
  }
  if (parsed.data.usage) tracked.usage = convertTaskUsage(parsed.data.usage);
  tracked.terminal = true;
  return [closeDeltaFor(tracked)];
}

export function translateClaudeTaskMessage(args: {
  event: unknown;
  hasForwardedToolUse: (toolUseId: string) => boolean;
  tasks: ClaudeTaskMap;
  turnStartSuppressed: boolean;
}): ThreadDelta[] | null {
  return (
    handleTaskStarted(
      args.event,
      args.tasks,
      args.turnStartSuppressed,
      args.hasForwardedToolUse,
    ) ??
    handleTaskProgress(args.event, args.tasks) ??
    handleTaskUpdated(args.event, args.tasks) ??
    handleTaskNotification(args.event, args.tasks)
  );
}

/** Ends a foreground Bash call's task with its result, since Claude may never report that end. */
export function closeForegroundBashTask(
  tasks: ClaudeTaskMap,
  toolUseId: string,
  failed: boolean,
): ThreadDelta[] {
  const task = [...tasks.values()].find(
    (entry) =>
      entry.toolUseId === toolUseId &&
      entry.taskType === LOCAL_BASH_TASK_TYPE &&
      entry.skipTranscript &&
      !entry.terminal,
  );
  if (!task) return [];
  task.taskStatus = failed ? "failed" : "completed";
  task.terminal = true;
  return [closeDeltaFor(task)];
}

export function buildInterruptedClaudeTaskDeltas(args: {
  tasks: ClaudeTaskMap;
}): ThreadDelta[] {
  const deltas: ThreadDelta[] = [];
  for (const task of args.tasks.values()) {
    if (task.terminal) continue;
    if (!isSettledBackgroundTaskStatus(task.taskStatus)) {
      task.taskStatus = "stopped";
    }
    task.terminal = true;
    deltas.push(closeDeltaFor(task));
  }
  return deltas;
}
