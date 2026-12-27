import type {
  ThreadEventItem,
  ThreadEventItemPresentation,
  ThreadEventItemStatus,
} from "@cloudroom/domain";
import {
  buildEditDiff,
  toOptionalRecord,
  withParentToolCallId,
} from "../bridge-kit/adapter-utils.js";
import type {
  DeltaFileChange,
  DeltaItemShape,
  DeltaTextChannel,
} from "../thread-delta.js";
import type { OpenItemState } from "./state.js";

export interface CloseFields {
  aggregatedOutput?: string;
  exitCode?: number;
  resultText?: string;
  approvalStatus?: "denied" | null;
  status: ThreadEventItemStatus;
  delegationSummary?: string;
}

export interface MaterializeItemArgs {
  roomItemId: string;
  shape: DeltaItemShape;
  status: ThreadEventItemStatus;
  close?: CloseFields;
  parentToolCallId: string | undefined;
  presentation: ThreadEventItemPresentation | undefined;
}

const SHAPE_TO_ITEM_TYPE: Record<
  DeltaItemShape["type"],
  ThreadEventItem["type"]
> = {
  command: "commandExecution",
  fileChange: "fileChange",
  tool: "toolCall",
  compaction: "contextCompaction",
  agentMessage: "agentMessage",
  reasoning: "reasoning",
  plan: "plan",
  webSearch: "webSearch",
  webFetch: "webFetch",
  imageView: "imageView",
  imageGeneration: "imageGeneration",
  backgroundTask: "backgroundTask",
  fileRead: "fileRead",
  search: "search",
  delegation: "delegation",
  planSteps: "planSteps",
  extension: "extension",
};

export function shapeMatchesItem(
  shape: DeltaItemShape,
  item: ThreadEventItem,
): boolean {
  if (shape.type === "extension") {
    return item.type === "extension" && item.kind === shape.kind;
  }
  return item.type === SHAPE_TO_ITEM_TYPE[shape.type];
}

export function isThreadAttachedShape(shape: DeltaItemShape): boolean {
  return (
    shape.type === "backgroundTask" ||
    (shape.type === "delegation" && shape.background)
  );
}

export function withPresentation<TItem extends ThreadEventItem>(
  item: TItem,
  presentation: ThreadEventItemPresentation | undefined,
): TItem {
  if (presentation === undefined || item.type === "userMessage") {
    return item;
  }
  return { ...item, presentation };
}

export function presentationOf(
  item: ThreadEventItem | undefined,
): ThreadEventItemPresentation | undefined {
  return item !== undefined && "presentation" in item
    ? item.presentation
    : undefined;
}

function buildFileChangeEntries(
  changes: readonly DeltaFileChange[],
): Extract<ThreadEventItem, { type: "fileChange" }>["changes"] {
  return changes.map((entry) => {
    const diff =
      entry.diff ??
      (entry.newText === undefined
        ? undefined
        : buildEditDiff(entry.path, entry.oldText, entry.newText));
    return {
      path: entry.path,
      kind: entry.kind,
      ...(entry.movePath === undefined ? {} : { movePath: entry.movePath }),
      ...(diff ? { diff } : {}),
    };
  });
}

type ItemApprovalStatus = Extract<
  ThreadEventItem,
  { type: "commandExecution" }
>["approvalStatus"];

function buildCommandItem(
  id: string,
  command: string,
  cwd: string,
  status: ThreadEventItemStatus,
  approvalStatus: ItemApprovalStatus,
  extras: {
    aggregatedOutput?: string;
    exitCode?: number;
    durationMs?: number;
  },
): Extract<ThreadEventItem, { type: "commandExecution" }> {
  return {
    type: "commandExecution",
    id,
    command,
    cwd,
    ...(extras.aggregatedOutput === undefined
      ? {}
      : { aggregatedOutput: extras.aggregatedOutput }),
    ...(extras.exitCode === undefined ? {} : { exitCode: extras.exitCode }),
    ...(extras.durationMs === undefined
      ? {}
      : { durationMs: extras.durationMs }),
    status,
    approvalStatus,
  };
}

function buildFileChangeItem(
  id: string,
  changes: Extract<ThreadEventItem, { type: "fileChange" }>["changes"],
  status: ThreadEventItemStatus,
  approvalStatus: ItemApprovalStatus,
): Extract<ThreadEventItem, { type: "fileChange" }> {
  return {
    type: "fileChange",
    id,
    changes,
    status,
    approvalStatus,
  };
}

function buildBackgroundTaskItem(
  id: string,
  shape: Extract<DeltaItemShape, { type: "backgroundTask" }>,
): Extract<ThreadEventItem, { type: "backgroundTask" }> {
  return {
    type: "backgroundTask",
    id,
    familyId: shape.familyId,
    taskType: shape.taskType,
    description: shape.description,
    status: shape.status,
    taskStatus: shape.taskStatus,
    skipTranscript: shape.skipTranscript,
    ...(shape.workflowName === undefined
      ? {}
      : { workflowName: shape.workflowName }),
    ...(shape.workflow === undefined ? {} : { workflow: shape.workflow }),
    ...(shape.usage === undefined ? {} : { usage: shape.usage }),
    ...(shape.summary === undefined ? {} : { summary: shape.summary }),
    ...(shape.error === undefined ? {} : { error: shape.error }),
    ...(shape.outputFile === undefined ? {} : { outputFile: shape.outputFile }),
  };
}

function buildToolCallItem(
  id: string,
  tool: string,
  status: ThreadEventItemStatus,
  extras: {
    server?: string;
    arguments?: Record<string, unknown>;
    result?: unknown;
    error?: string;
    durationMs?: number;
  },
): Extract<ThreadEventItem, { type: "toolCall" }> {
  return {
    type: "toolCall",
    id,
    ...(extras.server === undefined ? {} : { server: extras.server }),
    tool,
    ...(extras.arguments ? { arguments: extras.arguments } : {}),
    status,
    ...(extras.result === undefined ? {} : { result: extras.result }),
    ...(extras.error === undefined ? {} : { error: extras.error }),
    ...(extras.durationMs === undefined
      ? {}
      : { durationMs: extras.durationMs }),
  };
}

function buildCoreShapeItem(args: MaterializeItemArgs): ThreadEventItem {
  const { roomItemId, shape, status, close, presentation } = args;
  switch (shape.type) {
    case "command":
      return buildCommandItem(
        roomItemId,
        shape.command,
        shape.cwd,
        status,
        close?.approvalStatus ?? null,
        {
          aggregatedOutput: close?.aggregatedOutput ?? shape.aggregatedOutput,
          exitCode: close?.exitCode ?? shape.exitCode,
          durationMs: shape.durationMs,
        },
      );
    case "fileChange":
      return buildFileChangeItem(
        roomItemId,
        buildFileChangeEntries(shape.changes),
        status,
        close?.approvalStatus ?? null,
      );
    case "tool":
      return buildToolCallItem(roomItemId, shape.tool, status, {
        server: shape.server,
        arguments: toOptionalRecord(shape.args),
        result:
          close !== undefined
            ? (shape.result ?? close.resultText)
            : shape.result,
        error: shape.error,
        durationMs: shape.durationMs,
      });
    case "compaction":
      return { type: "contextCompaction", id: roomItemId };
    case "agentMessage":
      return { type: "agentMessage", id: roomItemId, text: shape.text };
    case "reasoning":
      return {
        type: "reasoning",
        id: roomItemId,
        summary: shape.summary,
        content: shape.content,
      };
    case "plan":
      return { type: "plan", id: roomItemId, text: shape.text };
    case "webSearch":
      return {
        type: "webSearch",
        id: roomItemId,
        queries: shape.queries,
        resultText: close?.resultText ?? null,
      };
    case "webFetch":
      return {
        type: "webFetch",
        id: roomItemId,
        url: shape.url,
        prompt: shape.prompt ?? null,
        pattern: shape.pattern,
        resultText: close?.resultText ?? null,
      };
    case "imageView":
      return { type: "imageView", id: roomItemId, path: shape.path };
    case "imageGeneration":
      return {
        type: "imageGeneration",
        id: roomItemId,
        status,
        prompt: shape.prompt,
        path: shape.path,
        ...(shape.result === undefined ? {} : { result: shape.result }),
        error: shape.error,
        transparentBackground: shape.transparentBackground,
      };
    case "backgroundTask":
      return buildBackgroundTaskItem(roomItemId, shape);
    case "fileRead":
      return {
        type: "fileRead",
        id: roomItemId,
        path: shape.path,
        ...(shape.cmd === undefined ? {} : { cmd: shape.cmd }),
        status,
      };
    case "search":
      return {
        type: "search",
        id: roomItemId,
        mode: shape.mode,
        query: shape.query,
        ...(shape.path === undefined ? {} : { path: shape.path }),
        ...(shape.cmd === undefined ? {} : { cmd: shape.cmd }),
        status,
      };
    case "delegation": {
      const summary = shape.summary ?? close?.delegationSummary;
      return {
        type: "delegation",
        id: roomItemId,
        childRef: shape.childRef,
        label: shape.label,
        status,
        background: shape.background,
        ...(summary === undefined ? {} : { summary }),
      };
    }
    case "planSteps":
      return {
        type: "planSteps",
        id: roomItemId,
        steps: shape.steps,
        ...(shape.explanation === undefined
          ? {}
          : { explanation: shape.explanation }),
        status,
      };
    case "extension":
      if (presentation === undefined) {
        throw new Error(
          `extension item "${shape.kind}" reached the assembler without a presentation`,
        );
      }
      return {
        type: "extension",
        id: roomItemId,
        kind: shape.kind,
        payload: shape.payload,
        status,
        presentation,
      };
  }
}

/** Single entry point translating any DeltaItemShape into a ThreadEventItem for open, progress, or close. */
export function materializeItemFromShape(
  args: MaterializeItemArgs,
): ThreadEventItem {
  const core = buildCoreShapeItem(args);
  return withPresentation(
    withParentToolCallId(core, args.parentToolCallId),
    args.presentation,
  );
}

/** Settles an already-started item without a fresh DeltaItemShape (turn close or shape-mismatch close). */
export function completeStartedItem(
  started: ThreadEventItem,
  close: CloseFields,
  parentToolCallId: string | undefined,
): ThreadEventItem {
  const parent = parentToolCallId ?? started.parentToolCallId;
  switch (started.type) {
    case "commandExecution":
      return withParentToolCallId(
        buildCommandItem(
          started.id,
          started.command,
          started.cwd,
          close.status,
          started.approvalStatus,
          {
            aggregatedOutput: close.aggregatedOutput,
            exitCode: close.exitCode,
          },
        ),
        parent,
      );
    case "fileChange":
      return withParentToolCallId(
        buildFileChangeItem(
          started.id,
          started.changes,
          close.status,
          started.approvalStatus,
        ),
        parent,
      );
    case "toolCall":
      return withParentToolCallId(
        buildToolCallItem(started.id, started.tool, close.status, {
          arguments: started.arguments,
          result: close.resultText,
        }),
        parent,
      );
    case "contextCompaction":
      return materializeItemFromShape({
        roomItemId: started.id,
        shape: { type: "compaction" },
        status: close.status,
        parentToolCallId: parent,
        presentation: undefined,
      });
    case "imageGeneration":
      return withParentToolCallId({ ...started, status: close.status }, parent);
    case "fileRead":
    case "search":
    case "delegation":
    case "planSteps":
      return materializeItemFromShape({
        roomItemId: started.id,
        shape: started,
        status: close.status,
        parentToolCallId: parent,
        presentation: undefined,
      });
    case "extension":
      return materializeItemFromShape({
        roomItemId: started.id,
        shape: started,
        status: close.status,
        parentToolCallId: parent,
        presentation: started.presentation,
      });
    default:
      return started;
  }
}

export function materializeTextChannelItem(args: {
  roomItemId: string;
  channel: DeltaTextChannel;
  text: string;
  parentToolCallId: string | undefined;
}): ThreadEventItem {
  let shape: DeltaItemShape;
  switch (args.channel) {
    case "agentMessage":
      shape = { type: "agentMessage", text: args.text };
      break;
    case "plan":
      shape = { type: "plan", text: args.text };
      break;
    case "reasoningText":
      shape = { type: "reasoning", summary: [], content: [args.text] };
      break;
    case "reasoningSummary":
      shape = { type: "reasoning", summary: [args.text], content: [] };
      break;
  }
  return materializeItemFromShape({
    roomItemId: args.roomItemId,
    shape,
    status: "completed",
    parentToolCallId: args.parentToolCallId,
    presentation: undefined,
  });
}

export function settleTextItem(
  open: OpenItemState,
  finalText: string | undefined,
  channel: DeltaTextChannel | undefined,
): ThreadEventItem | undefined {
  const text =
    channel === "reasoningSummary" ? open.text : (finalText ?? open.text);
  const summaryText =
    channel === "reasoningSummary"
      ? (finalText ?? open.summaryText)
      : open.summaryText;

  let shape: DeltaItemShape;
  switch (open.item.type) {
    case "agentMessage":
      shape = { type: "agentMessage", text };
      break;
    case "plan":
      shape = { type: "plan", text };
      break;
    case "reasoning":
      shape = {
        type: "reasoning",
        summary: summaryText.length === 0 ? [] : [summaryText],
        content: text.length === 0 ? [] : [text],
      };
      break;
    default:
      return undefined;
  }

  return materializeItemFromShape({
    roomItemId: open.bbItemId,
    shape,
    status: "completed",
    parentToolCallId: open.item.parentToolCallId,
    presentation: open.item.presentation,
  });
}

export function buildUserMessageItem(
  roomItemId: string,
  text: string,
  parentToolCallId: string | undefined,
): ThreadEventItem {
  return withParentToolCallId(
    {
      type: "userMessage",
      id: roomItemId,
      content: [{ type: "text", text }],
    },
    parentToolCallId,
  );
}
