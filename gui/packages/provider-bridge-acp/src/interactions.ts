import {
  isApprovalPendingInteractionPayload,
  isApprovalPendingInteractionResolution,
} from "@cloudroom/domain";
import type {
  PendingInteractionApprovalDecision,
  PendingInteractionApprovalSubject,
  PendingInteractionPayload,
  PendingInteractionResolution,
} from "@cloudroom/domain";
import type { AcpDialect } from "./dialect.js";
import { toolKindPresentation } from "./presentation.js";
import {
  classifyAcpToolCall as classifyOperation,
  extractAcpCommand,
  extractAcpToolCallPaths,
  resolveAcpFileChangeWriteScope,
  type AcpToolCallOperation,
  type AcpToolCallOperationInput,
  type AcpToolCallOperationOptions,
  type AcpToolCallPathOptions,
} from "./tool-call-operation.js";
import {
  classifyAcpToolCall,
  extractAcpToolCallOutputText,
  type AcpInjectedTool,
} from "./tool-classification.js";
import {
  extractAcpContentText,
  type AcpPermissionOptionKind,
  type AcpToolCallUpdateEvent,
  type AcpToolKind,
} from "./wire.js";

type DialectClassifier = NonNullable<AcpDialect["classifyToolCall"]>;
type ToolUseSubject = Extract<
  PendingInteractionApprovalSubject,
  { kind: "tool_use" }
>;

interface PermissionDecisionPayload {
  decision: "allow_once" | "allow_for_session" | "deny";
}

interface PermissionToolCallContext extends AcpToolCallOperationInput {
  toolCallId: string;
  kind?: AcpToolKind | undefined;
  rawKind?: string | undefined;
  startedToolCall?: AcpToolCallUpdateEvent | undefined;
  injectedTool?: AcpInjectedTool | undefined;
}

function parseStreamedCommandArgs(
  started: AcpToolCallUpdateEvent,
): string | undefined {
  if (
    started.rawOutput !== undefined ||
    started.status === "completed" ||
    started.status === "failed" ||
    started.content?.length !== 1
  ) {
    return undefined;
  }
  const block = started.content[0];
  if (block?.type !== "content") {
    return undefined;
  }
  const rawText = extractAcpContentText(block.content);
  if (rawText === undefined) {
    return undefined;
  }
  try {
    return extractAcpCommand({ rawInput: JSON.parse(rawText) });
  } catch {
    return undefined;
  }
}

function resolvePermissionOperation(
  toolCall: PermissionToolCallContext,
  options: AcpToolCallOperationOptions,
  streamedArgsTitle: string | undefined,
): AcpToolCallOperation {
  const direct = classifyOperation(toolCall, options);
  const started = toolCall.startedToolCall;
  const chosen =
    direct.kind === "generic" && started
      ? classifyOperation(started, options)
      : direct;

  if (
    !started ||
    chosen.kind !== "command" ||
    chosen.command !== streamedArgsTitle
  ) {
    return chosen;
  }

  const origin = chosen === direct ? toolCall : started;
  if (extractAcpCommand({ rawInput: origin.rawInput }) !== undefined) {
    return chosen;
  }

  const recoveredCommand =
    extractAcpCommand({ rawInput: toolCall.rawInput }) ??
    extractAcpCommand({ rawInput: started.rawInput }) ??
    parseStreamedCommandArgs(started);
  return recoveredCommand !== undefined
    ? { kind: "command", command: recoveredCommand }
    : chosen;
}

function toSyntheticToolEvent(
  toolCall: PermissionToolCallContext,
): AcpToolCallUpdateEvent {
  const event: AcpToolCallUpdateEvent = {
    sessionUpdate: "tool_call",
    toolCallId: toolCall.toolCallId,
  };
  if (toolCall.title !== undefined) {
    event.title = toolCall.title;
  }
  if (toolCall.kind !== undefined) {
    event.kind = toolCall.kind;
  }
  if (toolCall.rawKind !== undefined) {
    event.rawKind = toolCall.rawKind;
  }
  if (toolCall.content !== undefined) {
    event.content = [...toolCall.content];
  }
  if (toolCall.locations !== undefined) {
    event.locations = [...toolCall.locations];
  }
  if (toolCall.rawInput !== undefined) {
    event.rawInput = toolCall.rawInput;
  }
  return event;
}

function describeToolUseSubject(
  toolCall: PermissionToolCallContext | undefined,
  pathOptions: AcpToolCallPathOptions,
  dialectClassifier: DialectClassifier | undefined,
): ToolUseSubject {
  if (!toolCall) {
    return {
      kind: "tool_use",
      itemId: "acp-permission",
      tool: "tool",
      presentation: toolKindPresentation({
        kind: undefined,
        title: "ACP permission request",
      }),
    };
  }
  const classifyOne = (event: AcpToolCallUpdateEvent) => {
    const dialectHit =
      toolCall.injectedTool === undefined
        ? dialectClassifier?.(event)
        : undefined;
    return (
      dialectHit ??
      classifyAcpToolCall(event, toolCall.injectedTool, pathOptions)
    );
  };
  const primary = classifyOne(toSyntheticToolEvent(toolCall));
  const resolved =
    primary.presentation.title === undefined && toolCall.startedToolCall
      ? classifyOne(toolCall.startedToolCall)
      : primary;
  const toolName =
    resolved.item.type === "tool"
      ? resolved.item.tool
      : (toolCall.kind ?? toolCall.startedToolCall?.kind ?? resolved.item.type);
  return {
    kind: "tool_use",
    itemId: toolCall.toolCallId,
    tool: toolName,
    presentation: resolved.presentation,
  };
}

function extractPermissionReason(
  toolCall: PermissionToolCallContext | undefined,
): string | null {
  if (!toolCall?.content) {
    return null;
  }
  return (
    extractAcpToolCallOutputText({
      sessionUpdate: "tool_call",
      toolCallId: toolCall.toolCallId,
      content: [...toolCall.content],
    }) ?? null
  );
}

export function buildAcpApprovalDecisions(
  options: readonly { kind: AcpPermissionOptionKind }[],
): PendingInteractionApprovalDecision[] {
  let hasAllowOnce = false;
  let hasAllowAlways = false;
  let hasReject = false;
  for (const option of options) {
    if (option.kind === "allow_once") {
      hasAllowOnce = true;
    } else if (option.kind === "allow_always") {
      hasAllowAlways = true;
    } else if (
      option.kind === "reject_once" ||
      option.kind === "reject_always"
    ) {
      hasReject = true;
    }
  }
  const out: PendingInteractionApprovalDecision[] = [];
  if (hasAllowOnce) {
    out.push("allow_once");
  }
  if (hasAllowAlways) {
    out.push("allow_for_session");
  }
  if (hasReject) {
    out.push("deny");
  }
  return out.length > 0 ? out : ["deny"];
}

export function buildAcpPermissionInteractionPayload(args: {
  toolCall: PermissionToolCallContext | undefined;
  options: readonly { kind: AcpPermissionOptionKind }[];
  cwd?: string | undefined;
  classifyToolCall?: DialectClassifier | undefined;
  streamedArgsTitle?: string | undefined;
  commandTitleInCodeTicks?: boolean | undefined;
}): PendingInteractionPayload {
  const { toolCall } = args;
  const pathOptions: AcpToolCallPathOptions = { cwd: args.cwd };
  const availableDecisions = buildAcpApprovalDecisions(args.options);
  const reason = extractPermissionReason(toolCall);

  const operation = toolCall
    ? resolvePermissionOperation(
        toolCall,
        {
          cwd: args.cwd,
          commandTitleInCodeTicks: args.commandTitleInCodeTicks,
        },
        args.streamedArgsTitle,
      )
    : undefined;

  if (toolCall && operation?.kind === "file_change") {
    const directPaths = extractAcpToolCallPaths(toolCall, pathOptions);
    const scopePaths = directPaths.length > 0 ? directPaths : operation.paths;
    return {
      kind: "approval",
      subject: {
        kind: "file_change",
        itemId: toolCall.toolCallId,
        writeScope: resolveAcpFileChangeWriteScope(scopePaths),
        sessionGrant: null,
      },
      reason,
      availableDecisions,
    };
  }

  if (toolCall && operation?.kind === "command") {
    return {
      kind: "approval",
      subject: {
        kind: "command",
        itemId: toolCall.toolCallId,
        command: operation.command,
        cwd: null,
        actions: [{ type: "unknown", command: operation.command }],
        sessionGrant: null,
      },
      reason,
      availableDecisions,
    };
  }

  return {
    kind: "approval",
    subject: describeToolUseSubject(
      toolCall,
      pathOptions,
      args.classifyToolCall,
    ),
    reason,
    availableDecisions,
  };
}

export function resolveAcpPermissionDecision(args: {
  payload: PendingInteractionPayload;
  resolution: PendingInteractionResolution;
}): PermissionDecisionPayload | null {
  if (
    !isApprovalPendingInteractionPayload(args.payload) ||
    !isApprovalPendingInteractionResolution(args.resolution)
  ) {
    return null;
  }
  return { decision: args.resolution.decision };
}
