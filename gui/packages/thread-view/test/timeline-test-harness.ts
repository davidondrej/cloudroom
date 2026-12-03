import {
  buildThreadEvent,
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@cloudroom/domain";
import type {
  ApprovalPendingInteractionResolution,
  ClientTurnRequestId,
  CompletedTurnDisplay,
  PromptInput,
  ProviderRawEvent,
  ProvisioningTranscriptEntry,
  ResolvedThreadExecutionOptions,
  SystemThreadProvisioningStatus,
  JsonValue,
  ThreadEventItem,
  ThreadEventItemPresentation,
  ThreadEventRow,
  ThreadEventRowOfType,
  SystemThreadInterruptedReason,
  ThreadEventWarningCategory,
  ThreadTimelinePendingTodos,
  ThreadTurnInitiator,
  TurnRequestTarget,
} from "@cloudroom/domain";
import type { TimelineRow } from "@cloudroom/server-contract";
import type { ActiveThinking, Thread, ThreadEventScope } from "@cloudroom/domain";
import type { TimelineWorkflowWorkRow } from "@cloudroom/server-contract";
import {
  buildThreadTimelineFromEvents,
  formatThreadTimelineText,
  type ThreadEventWithMeta,
} from "../src/index.js";
import {
  EMPTY_ACCEPTED_CLIENT_REQUEST_CONTEXT,
  orderEvents,
} from "../src/events.js";
import { foldEvents } from "../src/fold.js";

export interface HarnessProjectionOptions {
  includeDiagnosticOperations?: boolean;
  providerDisplayName?: string;
  threadName?: string;
  threadStatus?: Thread["status"];
  turnMessageDetail: "summary" | "full";
}

export interface ProjectedRowView {
  kind: string;
  id: string;
  threadId: string;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  createdAt: number;
  startedAt: number;
  scope: ThreadEventScope;
  detail?: string | null;
  [key: string]: unknown;
}

export interface RenderTimelineFixtureArgs {
  completedTurnDisplay?: CompletedTurnDisplay;
  events: ThreadEventRow[];
  includeNestedRows?: boolean;
  projectionOptions: HarnessProjectionOptions;
  verbose?: boolean;
}

export interface RenderedTimelineFixture {
  pendingTodos: ThreadTimelinePendingTodos | null;
  events: ThreadEventRow[];
  messages: ProjectedRowView[];
  projection: {
    state: {
      activeThinking: ActiveThinking | null;
      activeWorkflows: TimelineWorkflowWorkRow[];
      activeBackgroundCommands: TimelineWorkflowWorkRow[];
    };
  };
  rows: TimelineRow[];
  text: string;
  turnRows: Extract<TimelineRow, { kind: "turn" }>[];
}

export interface TimelineEventFactoryDefaults {
  providerThreadId?: string;
  threadId: string;
  turnId?: string;
}

export interface EventFactoryRowOptions {
  createdAt?: number;
  id?: string;
  seq?: number;
  threadId?: string;
}

interface ProviderTurnEventOptions extends EventFactoryRowOptions {
  parentToolCallId?: string;
  providerThreadId?: string;
  turnId?: string;
}

interface DefaultTurnEventOptions extends EventFactoryRowOptions {
  turnId?: string;
}

type ClientTurnRequestedArgs = EventFactoryRowOptions & {
  /** Dispatch-gate provenance; omitted means no gate amended the turn. */
  execution?: ResolvedThreadExecutionOptions;
  initiator?: ThreadTurnInitiator;
  input?: PromptInput[];
  inputGroups?: PromptInput[][];
  requestId?: ClientTurnRequestId;
  requestMethod?: "thread/start" | "turn/start";
  senderThreadId?: string | null;
  source?: "spawn" | "tell";
  target?: TurnRequestTarget;
  text: string;
};

interface InputAcceptedArgs extends ProviderTurnEventOptions {
  clientRequestId: ClientTurnRequestId;
}

interface AssistantDeltaArgs extends ProviderTurnEventOptions {
  delta: string;
  itemId?: string;
  parentToolCallId?: string;
}

interface AssistantCompletedArgs extends ProviderTurnEventOptions {
  itemId?: string;
  parentToolCallId?: string;
  text: string;
}

interface ProviderUserMessageArgs extends ProviderTurnEventOptions {
  itemId?: string;
  text: string;
}

interface ClientTurnRejectedArgs extends EventFactoryRowOptions {
  message?: string;
  reason?: string;
  requestId: ClientTurnRequestId;
}

interface ReasoningCompletedArgs extends ProviderTurnEventOptions {
  itemId?: string;
  summary?: string;
  text: string;
}

interface ReasoningDeltaArgs extends ProviderTurnEventOptions {
  delta: string;
  itemId?: string;
}

interface ReasoningStartedArgs extends ProviderTurnEventOptions {
  itemId?: string;
}

interface ToolCallEventArgs extends ProviderTurnEventOptions {
  arguments?: Record<string, JsonValue>;
  error?: string;
  itemId?: string;
  presentation?: ThreadEventItemPresentation;
  result?: JsonValue;
  server?: string;
  status?: "pending" | "completed" | "failed" | "interrupted";
  tool?: string;
}

interface FileReadEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  path: string;
  cmd?: string;
  presentation?: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface SearchEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  mode: "content" | "path" | "list";
  query: string;
  path?: string;
  cmd?: string;
  presentation?: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface DelegationEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  childRef: string;
  label: string;
  background?: boolean;
  summary?: string;
  presentation?: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface PlanStepsEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  steps: Array<{
    step: string;
    status?: "pending" | "active" | "completed" | "failed";
  }>;
  explanation?: string;
  presentation?: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface ExtensionEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  kind: `${string}/${string}`;
  payload: JsonValue;
  presentation: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface CommandEventArgs extends ProviderTurnEventOptions {
  aggregatedOutput?: string;
  approvalStatus?: "waiting_for_approval" | "denied" | null;
  command: string;
  cwd?: string;
  exitCode?: number;
  itemId?: string;
  presentation?: ThreadEventItemPresentation;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface CommandOutputDeltaArgs extends ProviderTurnEventOptions {
  delta: string;
  itemId: string;
  reset?: boolean;
}

interface WebSearchEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  queries: string[];
  resultText?: string | null;
}

interface WebFetchEventArgs extends ProviderTurnEventOptions {
  itemId?: string;
  pattern?: string | null;
  prompt?: string | null;
  resultText?: string | null;
  url: string;
}

interface FileChangeEventArgs extends ProviderTurnEventOptions {
  approvalStatus?: "waiting_for_approval" | "denied" | null;
  changes: Array<{
    diff?: string;
    kind: "add" | "delete" | "update";
    path: string;
  }>;
  itemId?: string;
  status?: "pending" | "completed" | "failed" | "interrupted";
}

interface ContextCompactionArgs extends ProviderTurnEventOptions {
  itemId?: string;
}

interface TurnPlanUpdatedArgs extends ProviderTurnEventOptions {
  plan: Array<{
    status: "pending" | "active" | "completed";
    step: string;
  }>;
}

interface ThreadProvisioningArgs extends EventFactoryRowOptions {
  entries: ProvisioningTranscriptEntry[];
  environmentId?: string;
  provisioningId?: string;
  status: SystemThreadProvisioningStatus;
}

interface SystemErrorArgs extends EventFactoryRowOptions {
  code?: string;
  detail?: string;
  message: string;
}

interface ProviderErrorArgs extends ProviderTurnEventOptions {
  detail?: string;
  message: string;
  willRetry?: boolean;
}

interface ProviderWarningArgs extends ProviderTurnEventOptions {
  category?: ThreadEventWarningCategory;
  details?: string;
  summary?: string;
}

interface SystemOperationArgs extends EventFactoryRowOptions {
  message: string;
  metadata?: Record<string, JsonValue>;
  operation?: string;
  operationId?: string;
  status?: string;
  turnId?: string;
}

interface SystemThreadInterruptedArgs extends EventFactoryRowOptions {
  cause?: "host-connection-lost";
  reason?: SystemThreadInterruptedReason;
}

interface PermissionGrantLifecycleArgs extends DefaultTurnEventOptions {
  interactionId?: string;
  itemId?: string;
  providerId?: string;
  providerRequestId?: string;
  resolution?: ApprovalPendingInteractionResolution | null;
  status?: "pending" | "resolving" | "resolved" | "interrupted";
  statusReason?: string | null;
  toolName?: string;
}

interface LegacyUserMessageArgs extends EventFactoryRowOptions {
  text: string;
  turnId?: string;
}

interface ProviderUnhandledArgs extends ProviderTurnEventOptions {
  providerId?: string;
  rawEvent?: ProviderRawEvent;
  rawType?: string;
}

interface WarningArgs extends EventFactoryRowOptions {
  category?: ThreadEventWarningCategory;
  details?: string;
  summary?: string;
}

export interface TimelineEventFactory {
  assistantDelta(
    args: AssistantDeltaArgs,
  ): ThreadEventRowOfType<"item/agentMessage/delta">;
  assistantCompleted(
    args: AssistantCompletedArgs,
  ): ThreadEventRowOfType<"item/completed">;
  clientTurnRequested(
    args: ClientTurnRequestedArgs,
  ): ThreadEventRowOfType<"client/turn/requested">;
  clientTurnRejected(
    args: ClientTurnRejectedArgs,
  ): ThreadEventRowOfType<"client/turn/rejected">;
  commandCompleted(
    args: CommandEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  commandOutputDelta(
    args: CommandOutputDeltaArgs,
  ): ThreadEventRowOfType<"item/commandExecution/outputDelta">;
  commandStarted(
    args: CommandEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  contextCompactionCompleted(
    args?: ContextCompactionArgs,
  ): ThreadEventRowOfType<"item/completed">;
  contextCompactionStarted(
    args?: ContextCompactionArgs,
  ): ThreadEventRowOfType<"item/started">;
  fileChangeCompleted(
    args: FileChangeEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  fileChangeStarted(
    args: FileChangeEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  inputAccepted(
    args: InputAcceptedArgs,
  ): ThreadEventRowOfType<"turn/input/accepted">;
  legacyUserMessage(
    args: LegacyUserMessageArgs,
  ): ThreadEventRowOfType<"system/manager/user_message">;
  permissionGrantLifecycle(
    args?: PermissionGrantLifecycleArgs,
  ): ThreadEventRowOfType<"system/interaction/lifecycle">;
  providerError(
    args: ProviderErrorArgs,
  ): ThreadEventRowOfType<"provider/error">;
  providerUnhandled(
    args?: ProviderUnhandledArgs,
  ): ThreadEventRowOfType<"provider/unhandled">;
  providerUserMessage(
    args: ProviderUserMessageArgs,
  ): ThreadEventRowOfType<"item/completed">;
  providerWarning(
    args?: ProviderWarningArgs,
  ): ThreadEventRowOfType<"provider/warning">;
  reasoningCompleted(
    args: ReasoningCompletedArgs,
  ): ThreadEventRowOfType<"item/completed">;
  reasoningDelta(
    args: ReasoningDeltaArgs,
  ): ThreadEventRowOfType<"item/reasoning/textDelta">;
  reasoningSummaryDelta(
    args: ReasoningDeltaArgs,
  ): ThreadEventRowOfType<"item/reasoning/summaryTextDelta">;
  reasoningStarted(
    args?: ReasoningStartedArgs,
  ): ThreadEventRowOfType<"item/started">;
  systemError(args: SystemErrorArgs): ThreadEventRowOfType<"system/error">;
  systemOperation(
    args: SystemOperationArgs,
  ): ThreadEventRowOfType<"system/operation">;
  systemThreadInterrupted(
    args?: SystemThreadInterruptedArgs,
  ): ThreadEventRowOfType<"system/thread/interrupted">;
  threadProvisioning(
    args: ThreadProvisioningArgs,
  ): ThreadEventRowOfType<"system/thread-provisioning">;
  toolCallCompleted(
    args: ToolCallEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  delegationStarted(
    args: DelegationEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  delegationCompleted(
    args: DelegationEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  toolCallStarted(
    args: ToolCallEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  fileReadStarted(
    args: FileReadEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  fileReadCompleted(
    args: FileReadEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  searchStarted(args: SearchEventArgs): ThreadEventRowOfType<"item/started">;
  searchCompleted(
    args: SearchEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  planStepsStarted(
    args: PlanStepsEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  planStepsCompleted(
    args: PlanStepsEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  extensionStarted(
    args: ExtensionEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  extensionCompleted(
    args: ExtensionEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  threadCompacted(
    args?: ProviderTurnEventOptions,
  ): ThreadEventRowOfType<"thread/compacted">;
  threadContextCleared(
    args?: ProviderTurnEventOptions,
  ): ThreadEventRowOfType<"thread/context/cleared">;
  turnCompleted(
    args?: ProviderTurnEventOptions & {
      status?: "completed" | "failed" | "interrupted";
    },
  ): ThreadEventRowOfType<"turn/completed">;
  turnPlanUpdated(
    args: TurnPlanUpdatedArgs,
  ): ThreadEventRowOfType<"turn/plan/updated">;
  turnStarted(
    args?: ProviderTurnEventOptions,
  ): ThreadEventRowOfType<"turn/started">;
  webSearchCompleted(
    args: WebSearchEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  webSearchStarted(
    args: WebSearchEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  webFetchCompleted(
    args: WebFetchEventArgs,
  ): ThreadEventRowOfType<"item/completed">;
  webFetchStarted(
    args: WebFetchEventArgs,
  ): ThreadEventRowOfType<"item/started">;
  warning(args?: WarningArgs): ThreadEventRowOfType<"provider/warning">;
}

export function decodeThreadEventRow(row: ThreadEventRow): ThreadEventWithMeta {
  return {
    event: buildThreadEvent(row),
    meta: {
      id: row.id,
      seq: row.seq,
      createdAt: row.createdAt,
    },
  };
}

function rowToProjectedView(
  row: TimelineRow,
  parentToolCallId?: string,
): ProjectedRowView | null {
  const scope = row.turnId ? turnScope(row.turnId) : threadScope();
  const parent = parentToolCallId ? { parentToolCallId } : {};
  if (row.kind === "turn") return null;
  if (row.kind === "conversation") {
    if (
      row.role === "user" &&
      row.turnRequest.kind === "steer" &&
      row.turnRequest.status === "pending"
    ) {
      return null;
    }
    return {
      ...row,
      ...parent,
      kind: row.role === "user" ? "user" : "assistant-text",
      scope,
    };
  }
  if (row.kind === "work") {
    const kind =
      row.workKind === "tool"
        ? "tool-call"
        : row.workKind === "file-change"
          ? "file-edit"
          : row.workKind === "approval"
            ? row.approvalKind === "file-edit"
              ? "file-edit"
              : "permission-grant-lifecycle"
            : row.workKind === "question"
              ? "user-question-lifecycle"
              : row.workKind;
    return { ...row, ...parent, kind, scope };
  }
  if (row.systemKind === "operation") {
    const opType =
      row.operationKind === "parent-change" || row.operationKind === "generic"
        ? "operation"
        : row.operationKind;
    return {
      kind: "operation",
      id: row.id,
      threadId: row.threadId,
      sourceSeqStart: row.sourceSeqStart,
      sourceSeqEnd: row.sourceSeqEnd,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      scope,
      opType,
      title: row.title,
      ...parent,
      ...(row.detail !== null ? { detail: row.detail } : {}),
      ...(row.status !== null ? { status: row.status } : {}),
    };
  }
  return { ...row, ...parent, kind: "error", scope };
}

export function fromRows(rows: ThreadEventRow[]): ThreadEventWithMeta[] {
  return rows.map((row) =>
    decodeThreadEventRow(withExplicitApprovalStatus(row)),
  );
}

function withExplicitApprovalStatus(row: ThreadEventRow): ThreadEventRow {
  if (row.type !== "item/started" && row.type !== "item/completed") {
    return row;
  }

  const item = row.data.item;
  if (item.type !== "commandExecution" && item.type !== "fileChange") {
    return row;
  }
  if (item.approvalStatus !== undefined) {
    return row;
  }

  return {
    ...row,
    data: {
      ...row.data,
      item: {
        ...item,
        approvalStatus: null,
      },
    },
  };
}

const defaultExecution: ResolvedThreadExecutionOptions = {
  model: "gpt-5",
  serviceTier: "default",
  reasoningLevel: "medium",
  permissionMode: "full",
  source: "client/turn/requested",
};

function clientRequestIdForSequence(sequence: number): ClientTurnRequestId {
  return encodeClientTurnRequestIdNumber({ value: sequence });
}

export function createTimelineEventFactory(
  defaults: TimelineEventFactoryDefaults,
): TimelineEventFactory {
  let nextSeq = 1;

  function nextRowBase(
    typePrefix: string,
    options: EventFactoryRowOptions | undefined,
  ) {
    const seq = options?.seq ?? nextSeq;
    nextSeq = Math.max(nextSeq, seq + 1);
    return {
      id: options?.id ?? `evt-${typePrefix}-${seq}`,
      threadId: options?.threadId ?? defaults.threadId,
      seq,
      createdAt: options?.createdAt ?? seq,
    };
  }

  function nextThreadScopedRowBase(
    typePrefix: string,
    options: EventFactoryRowOptions | undefined,
  ) {
    return {
      ...nextRowBase(typePrefix, options),
      scope: threadScope(),
    };
  }

  function defaultTurnId(): string {
    return defaults.turnId ?? "turn-1";
  }

  function providerTurnId(args: ProviderTurnEventOptions | undefined): string {
    return args?.turnId ?? defaultTurnId();
  }

  function nextProviderTurnScopedRowBase(
    typePrefix: string,
    options: ProviderTurnEventOptions | undefined,
  ) {
    return {
      ...nextRowBase(typePrefix, options),
      scope: turnScope(providerTurnId(options)),
    };
  }

  function nextDefaultTurnScopedRowBase(
    typePrefix: string,
    options: DefaultTurnEventOptions | undefined,
  ) {
    return {
      ...nextRowBase(typePrefix, options),
      scope: turnScope(options?.turnId ?? defaultTurnId()),
    };
  }

  function providerFields(args: ProviderTurnEventOptions | undefined) {
    return {
      providerThreadId:
        args?.providerThreadId ??
        defaults.providerThreadId ??
        "provider-thread-1",
      turnId: providerTurnId(args),
    };
  }

  function itemEvents<Args extends ProviderTurnEventOptions>(
    prefix: string,
    buildItem: (
      args: Args,
      seq: number,
      defaultStatus: "pending" | "completed",
    ) => ThreadEventItem,
  ) {
    function row<Phase extends "started" | "completed">(phase: Phase, args: Args) {
      const base = nextProviderTurnScopedRowBase(`${prefix}-${phase}`, args);
      const defaultStatus = phase === "started" ? "pending" : "completed";
      return {
        ...base,
        type: `item/${phase}` as const,
        data: {
          ...providerFields(args),
          item: buildItem(args, base.seq, defaultStatus),
        },
      };
    }

    return {
      started: (args: Args) => row("started", args),
      completed: (args: Args) => row("completed", args),
    };
  }

  const command = itemEvents<CommandEventArgs>(
    "command",
    (args, seq, defaultStatus) => ({
      type: "commandExecution",
      id: args.itemId ?? `command-${seq}`,
      command: args.command,
      cwd: args.cwd ?? "/repo",
      aggregatedOutput: args.aggregatedOutput,
      exitCode: args.exitCode,
      status: args.status ?? defaultStatus,
      approvalStatus: args.approvalStatus ?? null,
      ...(args.presentation ? { presentation: args.presentation } : {}),
    }),
  );

  const contextCompaction = itemEvents<ContextCompactionArgs>(
    "context-compaction",
    (args) => ({
      type: "contextCompaction",
      id: args.itemId ?? "compact-1",
      ...(args.parentToolCallId
        ? { parentToolCallId: args.parentToolCallId }
        : {}),
    }),
  );

  const fileChange = itemEvents<FileChangeEventArgs>(
    "file-change",
    (args, seq, defaultStatus) => ({
      type: "fileChange",
      id: args.itemId ?? `file-change-${seq}`,
      changes: args.changes,
      status: args.status ?? defaultStatus,
      approvalStatus: args.approvalStatus ?? null,
    }),
  );

  const toolCall = itemEvents<ToolCallEventArgs>(
    "tool-call",
    (args, seq, defaultStatus) => ({
      type: "toolCall",
      id: args.itemId ?? `tool-${seq}`,
      ...(args.server === undefined ? {} : { server: args.server }),
      tool: args.tool ?? "exec_command",
      arguments: args.arguments,
      result: args.result,
      error: args.error,
      status: args.status ?? defaultStatus,
      ...(args.presentation === undefined
        ? {}
        : { presentation: args.presentation }),
    }),
  );

  const delegation = itemEvents<DelegationEventArgs>(
    "delegation",
    (args, seq, defaultStatus) => ({
      type: "delegation",
      id: args.itemId ?? `delegation-${seq}`,
      childRef: args.childRef,
      label: args.label,
      status: args.status ?? defaultStatus,
      background: args.background ?? false,
      ...(args.summary === undefined ? {} : { summary: args.summary }),
      ...(args.presentation === undefined
        ? {}
        : { presentation: args.presentation }),
    }),
  );

  const fileRead = itemEvents<FileReadEventArgs>(
    "file-read",
    (args, seq, defaultStatus) => ({
      type: "fileRead",
      id: args.itemId ?? `file-read-${seq}`,
      path: args.path,
      ...(args.cmd === undefined ? {} : { cmd: args.cmd }),
      status: args.status ?? defaultStatus,
      ...(args.presentation === undefined
        ? {}
        : { presentation: args.presentation }),
    }),
  );

  const search = itemEvents<SearchEventArgs>(
    "search",
    (args, seq, defaultStatus) => ({
      type: "search",
      id: args.itemId ?? `search-${seq}`,
      mode: args.mode,
      query: args.query,
      ...(args.path === undefined ? {} : { path: args.path }),
      ...(args.cmd === undefined ? {} : { cmd: args.cmd }),
      status: args.status ?? defaultStatus,
      ...(args.presentation === undefined
        ? {}
        : { presentation: args.presentation }),
    }),
  );

  const planSteps = itemEvents<PlanStepsEventArgs>(
    "plan-steps",
    (args, seq, defaultStatus) => ({
      type: "planSteps",
      id: args.itemId ?? `plan-steps-${seq}`,
      steps: args.steps,
      ...(args.explanation === undefined
        ? {}
        : { explanation: args.explanation }),
      status: args.status ?? defaultStatus,
      ...(args.presentation === undefined
        ? {}
        : { presentation: args.presentation }),
    }),
  );

  const extension = itemEvents<ExtensionEventArgs>(
    "extension",
    (args, seq, defaultStatus) => ({
      type: "extension",
      id: args.itemId ?? `extension-${seq}`,
      kind: args.kind,
      payload: args.payload,
      status: args.status ?? defaultStatus,
      presentation: args.presentation,
    }),
  );

  const webSearch = itemEvents<WebSearchEventArgs>(
    "web-search",
    (args, seq) => ({
      type: "webSearch",
      id: args.itemId ?? `web-${seq}`,
      queries: args.queries,
      resultText: args.resultText ?? null,
    }),
  );

  const webFetch = itemEvents<WebFetchEventArgs>(
    "web-fetch",
    (args, seq) => ({
      type: "webFetch",
      id: args.itemId ?? `web-fetch-${seq}`,
      url: args.url,
      prompt: args.prompt ?? null,
      pattern: args.pattern ?? null,
      resultText: args.resultText ?? null,
    }),
  );

  return {
    assistantDelta(args) {
      const base = nextProviderTurnScopedRowBase("assistant-delta", args);
      return {
        ...base,
        type: "item/agentMessage/delta",
        data: {
          ...providerFields(args),
          itemId: args.itemId ?? `assistant-${base.seq}`,
          delta: args.delta,
          ...(args.parentToolCallId
            ? { parentToolCallId: args.parentToolCallId }
            : {}),
        },
      };
    },
    assistantCompleted(args) {
      const base = nextProviderTurnScopedRowBase("assistant-completed", args);
      return {
        ...base,
        type: "item/completed",
        data: {
          ...providerFields(args),
          item: {
            type: "agentMessage",
            id: args.itemId ?? `assistant-${base.seq}`,
            text: args.text,
            ...(args.parentToolCallId
              ? { parentToolCallId: args.parentToolCallId }
              : {}),
          },
        },
      };
    },
    providerUserMessage(args) {
      const base = nextProviderTurnScopedRowBase("provider-user-message", args);
      return {
        ...base,
        type: "item/completed",
        data: {
          ...providerFields(args),
          item: {
            type: "userMessage",
            id: args.itemId ?? `provider-input-${base.seq}`,
            content: [{ type: "text", text: args.text }],
            ...(args.parentToolCallId
              ? { parentToolCallId: args.parentToolCallId }
              : {}),
          },
        },
      };
    },
    clientTurnRequested(args) {
      const base = nextThreadScopedRowBase("client-turn-requested", args);
      const initiator = args.initiator ?? "user";
      const senderThreadId =
        args.senderThreadId !== undefined
          ? args.senderThreadId
          : initiator === "agent"
            ? "thr_sender"
            : null;
      return {
        ...base,
        type: "client/turn/requested",
        data: {
          direction: "outbound",
          requestId: args.requestId ?? clientRequestIdForSequence(base.seq),
          source: args.source ?? "tell",
          initiator,
          senderThreadId,
          input: args.input ?? [
            { type: "text", text: args.text, mentions: [] },
          ],
          ...(args.inputGroups !== undefined
            ? { inputGroups: args.inputGroups }
            : {}),
          target: args.target ?? { kind: "new-turn" },
          request: {
            method: args.requestMethod ?? "turn/start",
            params: {},
          },
          execution: args.execution ?? defaultExecution,
        },
      };
    },
    clientTurnRejected(args) {
      const base = nextThreadScopedRowBase("client-turn-rejected", args);
      return {
        ...base,
        type: "client/turn/rejected",
        data: {
          requestId: args.requestId,
          reason: args.reason ?? "command_failed",
          message: args.message ?? "The command failed",
        },
      };
    },
    commandCompleted: command.completed,
    commandOutputDelta(args) {
      const base = nextProviderTurnScopedRowBase("command-output-delta", args);
      return {
        ...base,
        type: "item/commandExecution/outputDelta",
        data: {
          ...providerFields(args),
          itemId: args.itemId,
          delta: args.delta,
          ...(args.reset ? { reset: true } : {}),
        },
      };
    },
    commandStarted: command.started,
    contextCompactionCompleted(args = {}) {
      return contextCompaction.completed(args);
    },
    contextCompactionStarted(args = {}) {
      return contextCompaction.started(args);
    },
    fileChangeCompleted: fileChange.completed,
    fileChangeStarted: fileChange.started,
    inputAccepted(args) {
      const base = nextProviderTurnScopedRowBase("input-accepted", args);
      return {
        ...base,
        type: "turn/input/accepted",
        data: {
          ...providerFields(args),
          clientRequestId: args.clientRequestId,
        },
      };
    },
    legacyUserMessage(args) {
      const base = {
        ...nextRowBase("legacy-user-message", args),
        scope: turnScope(args.turnId ?? defaultTurnId()),
      };
      return {
        ...base,
        type: "system/manager/user_message",
        data: {
          text: args.text,
          turnId: args.turnId ?? defaultTurnId(),
        },
      };
    },
    permissionGrantLifecycle(args = {}) {
      const base = nextDefaultTurnScopedRowBase(
        "permission-grant-lifecycle",
        args,
      );
      return {
        ...base,
        type: "system/interaction/lifecycle",
        data: {
          interaction: {
            id: args.interactionId ?? "pi_123",
            status: args.status ?? "pending",
            statusReason: args.statusReason ?? null,
            origin: {
              kind: "provider",
              providerId: args.providerId ?? "codex",
              providerRequestId: args.providerRequestId ?? "request-123",
            },
            payload: {
              kind: "approval",
              reason: null,
              subject: {
                kind: "permission_grant",
                itemId: args.itemId ?? "item_123",
                toolName: args.toolName ?? "Bash",
                permissions: {
                  network: null,
                  fileSystem: {
                    read: ["/tmp/project"],
                    write: [],
                  },
                },
              },
            },
            resolution: args.resolution ?? null,
          },
        },
      };
    },
    providerError(args) {
      const base = nextProviderTurnScopedRowBase("provider-error", args);
      return {
        ...base,
        type: "provider/error",
        data: {
          ...providerFields(args),
          message: args.message,
          detail: args.detail,
          willRetry: args.willRetry,
        },
      };
    },
    providerWarning(args = {}) {
      const base = nextProviderTurnScopedRowBase("provider-warning", args);
      return {
        ...base,
        type: "provider/warning",
        data: {
          ...providerFields(args),
          category: args.category ?? "general",
          summary: args.summary,
          details: args.details,
        },
      };
    },
    providerUnhandled(args = {}) {
      const base = nextProviderTurnScopedRowBase("provider-unhandled", args);
      return {
        ...base,
        type: "provider/unhandled",
        data: {
          ...providerFields(args),
          providerId: args.providerId ?? "codex",
          rawType: args.rawType ?? "session.updated",
          rawEvent: args.rawEvent ?? {
            jsonrpc: "2.0",
            method: "session.updated",
          },
        },
      };
    },
    systemError(args) {
      const base = nextThreadScopedRowBase("system-error", args);
      return {
        ...base,
        type: "system/error",
        data: {
          code: args.code,
          message: args.message,
          detail: args.detail,
        },
      };
    },
    systemOperation(args) {
      const base =
        args.turnId !== undefined
          ? {
              ...nextRowBase("system-operation", args),
              scope: turnScope(args.turnId),
            }
          : nextThreadScopedRowBase("system-operation", args);
      return {
        ...base,
        type: "system/operation",
        data: {
          operation: args.operation ?? "ownership_change",
          operationId: args.operationId ?? "op-test",
          status: args.status ?? "running",
          message: args.message,
          ...(args.metadata ? { metadata: args.metadata } : {}),
        },
      };
    },
    systemThreadInterrupted(args = {}) {
      const base = nextThreadScopedRowBase("system-thread-interrupted", args);
      return {
        ...base,
        type: "system/thread/interrupted",
        data: {
          reason: args.reason ?? "manual-stop",
          ...(args.cause ? { cause: args.cause } : {}),
        },
      };
    },
    threadProvisioning(args) {
      const base = nextThreadScopedRowBase("thread-provisioning", args);
      return {
        ...base,
        type: "system/thread-provisioning",
        data: {
          provisioningId: args.provisioningId ?? "tpv-test",
          status: args.status,
          environmentId: args.environmentId ?? "env-1",
          entries: args.entries,
        },
      };
    },
    toolCallCompleted: toolCall.completed,
    delegationStarted: delegation.started,
    delegationCompleted: delegation.completed,
    toolCallStarted: toolCall.started,
    fileReadStarted: fileRead.started,
    fileReadCompleted: fileRead.completed,
    searchStarted: search.started,
    searchCompleted: search.completed,
    planStepsStarted: planSteps.started,
    planStepsCompleted: planSteps.completed,
    extensionStarted: extension.started,
    extensionCompleted: extension.completed,
    threadCompacted(args = {}) {
      const base = nextProviderTurnScopedRowBase("thread-compacted", args);
      return {
        ...base,
        type: "thread/compacted",
        data: {
          ...providerFields(args),
          threadId: args.threadId ?? defaults.threadId,
        },
      };
    },
    threadContextCleared(args = {}) {
      const base = nextProviderTurnScopedRowBase(
        "thread-context-cleared",
        args,
      );
      return {
        ...base,
        type: "thread/context/cleared",
        data: {
          ...providerFields(args),
          threadId: args.threadId ?? defaults.threadId,
        },
      };
    },
    turnCompleted(args) {
      const base = nextProviderTurnScopedRowBase("turn-completed", args);
      return {
        ...base,
        type: "turn/completed",
        data: {
          ...providerFields(args),
          status: args?.status ?? "completed",
        },
      };
    },
    turnPlanUpdated(args) {
      const base = nextProviderTurnScopedRowBase("turn-plan-updated", args);
      return {
        ...base,
        type: "turn/plan/updated",
        data: {
          ...providerFields(args),
          plan: args.plan,
        },
      };
    },
    turnStarted(args) {
      const base = nextProviderTurnScopedRowBase("turn-started", args);
      return {
        ...base,
        type: "turn/started",
        data: {
          ...providerFields(args),
          ...(args?.parentToolCallId
            ? { parentToolCallId: args.parentToolCallId }
            : {}),
        },
      };
    },
    reasoningCompleted(args) {
      const base = nextProviderTurnScopedRowBase("reasoning-completed", args);
      return {
        ...base,
        type: "item/completed",
        data: {
          ...providerFields(args),
          item: {
            type: "reasoning",
            id: args.itemId ?? `reasoning-${base.seq}`,
            summary: args.summary ? [args.summary] : [],
            content: [args.text],
            ...(args.parentToolCallId
              ? { parentToolCallId: args.parentToolCallId }
              : {}),
          },
        },
      };
    },
    reasoningDelta(args) {
      const base = nextProviderTurnScopedRowBase("reasoning-delta", args);
      return {
        ...base,
        type: "item/reasoning/textDelta",
        data: {
          ...providerFields(args),
          itemId: args.itemId ?? `reasoning-${base.seq}`,
          delta: args.delta,
          ...(args.parentToolCallId
            ? { parentToolCallId: args.parentToolCallId }
            : {}),
        },
      };
    },
    reasoningSummaryDelta(args) {
      return {
        ...this.reasoningDelta(args),
        type: "item/reasoning/summaryTextDelta",
      };
    },
    reasoningStarted(args = {}) {
      const base = nextProviderTurnScopedRowBase("reasoning-started", args);
      return {
        ...base,
        type: "item/started",
        data: {
          ...providerFields(args),
          item: {
            type: "reasoning",
            id: args.itemId ?? `reasoning-${base.seq}`,
            summary: [],
            content: [],
            ...(args.parentToolCallId
              ? { parentToolCallId: args.parentToolCallId }
              : {}),
          },
        },
      };
    },
    webSearchStarted: webSearch.started,
    webSearchCompleted: webSearch.completed,
    webFetchStarted: webFetch.started,
    webFetchCompleted: webFetch.completed,
    warning(args = {}) {
      const base = nextThreadScopedRowBase("warning", args);
      return {
        ...base,
        type: "provider/warning",
        data: {
          providerThreadId: defaults.providerThreadId ?? "provider-thread-1",
          category: args.category ?? "general",
          summary: args.summary,
          details: args.details,
        },
      };
    },
  };
}

export function renderTimelineFixture(
  args: RenderTimelineFixtureArgs,
): RenderedTimelineFixture {
  const decodedEvents = args.events.map((row) => decodeThreadEventRow(row));
  const includeNestedRows = args.includeNestedRows ?? true;
  const commonProjectionOptions = {
    completedTurnDisplay: args.completedTurnDisplay ?? "collapse",
    includeDiagnosticOperations:
      args.projectionOptions.includeDiagnosticOperations ?? false,
    isLatestPage: true,
    providerDisplayName: args.projectionOptions.providerDisplayName,
    threadStatus: args.projectionOptions.threadStatus ?? "idle",
    threadName: args.projectionOptions.threadName ?? "",
    workspaceRoot: null,
  };
  const timeline = buildThreadTimelineFromEvents({
    acceptedClientRequestContext: EMPTY_ACCEPTED_CLIENT_REQUEST_CONTEXT,
    contextWindowEvents: [],
    events: decodedEvents,
    options: {
      ...commonProjectionOptions,
      includeNestedRows,
      turnMessageDetail: includeNestedRows
        ? "full"
        : args.projectionOptions.turnMessageDetail,
    },
  });
  const rows = timeline.rows;
  const orderedEvents = orderEvents(decodedEvents);
  const folded = foldEvents(orderedEvents, {
    acceptedClientRequestContext: EMPTY_ACCEPTED_CLIENT_REQUEST_CONTEXT,
    includeActiveThinking: true,
    includeDiagnosticOperations:
      commonProjectionOptions.includeDiagnosticOperations,
    providerDisplayName: commonProjectionOptions.providerDisplayName,
    threadName: commonProjectionOptions.threadName,
    threadStatus: commonProjectionOptions.threadStatus,
    workspaceRoot: commonProjectionOptions.workspaceRoot,
  });
  const turnStartSeq = new Map<string, number>();
  for (const { event, meta } of orderedEvents) {
    if (event.type === "turn/started" && event.scope.kind === "turn") {
      if (!turnStartSeq.has(event.scope.turnId)) {
        turnStartSeq.set(event.scope.turnId, meta.seq);
      }
    }
  }
  const orderedFoldedRows = folded.rows
    .map((row, idx) => ({
      row,
      idx,
      key:
        (row.turnId ? turnStartSeq.get(row.turnId) : undefined) ??
        row.sourceSeqStart,
    }))
    .sort((a, b) => a.key - b.key || a.idx - b.idx)
    .map((entry) => entry.row);
  const messages = orderedFoldedRows
    .map((row) => rowToProjectedView(row, folded.parentByRow.get(row)))
    .filter((v): v is ProjectedRowView => v !== null);
  const text = formatThreadTimelineText(rows, {
    color: false,
    verbose: args.verbose ?? true,
  });
  const turnRows = rows.filter(
    (row): row is Extract<TimelineRow, { kind: "turn" }> => row.kind === "turn",
  );

  return {
    events: args.events,
    messages,
    pendingTodos: timeline.pendingTodos,
    projection: {
      state: {
        activeThinking: timeline.activeThinking,
        activeWorkflows: timeline.activeWorkflows,
        activeBackgroundCommands: timeline.activeBackgroundCommands,
      },
    },
    rows,
    text,
    turnRows,
  };
}

export function messageKinds(
  messages: readonly ProjectedRowView[],
): string[] {
  return messages.map((message) => message.kind);
}
