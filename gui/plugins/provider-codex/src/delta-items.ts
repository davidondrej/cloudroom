import {
  experimental_COMPACTION_PRESENTATION as COMPACTION_PRESENTATION,
  experimental_REASONING_PRESENTATION as REASONING_PRESENTATION,
  experimental_toolPresentation as toolPresentation,
  experimental_webFetchPresentation as webFetchPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  type DeltaItemShape,
  type DeltaPresentation,
  type ThreadEventItemStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  AGENT_MESSAGE_PRESENTATION,
  PLAN_PRESENTATION,
  collabAgentPresentation,
  commandPresentation,
  fileChangePresentation,
  imageGenerationPresentation,
  imageViewPresentation,
  mcpToolPresentation,
  sleepPresentation,
} from "./presentation.js";
import {
  codexHandledThreadItemSchema,
  type CodexDynamicToolCallContentItem,
  type CodexHandledThreadItem,
  type CodexItemStatus,
} from "./schemas.js";

export interface CodexInjectedTool {
  name: string;
  presentation?: DeltaPresentation;
}

export type TranslatedCodexItem =
  | {
      readonly kind: "translated";
      readonly shape: DeltaItemShape;
      readonly presentation: DeltaPresentation;
      readonly status: ThreadEventItemStatus;
      readonly approvalDenied: boolean;
    }
  | { readonly kind: "ignored" }
  | { readonly kind: "unhandled" };

const ROOM_INJECTED_SERVER = "room";

const ITEM_STATUS_MAP: Readonly<
  Record<CodexItemStatus, ThreadEventItemStatus>
> = {
  inProgress: "pending",
  completed: "completed",
  failed: "failed",
  declined: "interrupted",
};

const COLLAB_FALLBACK_LABELS: Readonly<Record<string, string>> = {
  spawnAgent: "Spawn agent",
  wait: "Wait for agent",
  resumeAgent: "Resume agent",
  sendInput: "Send input to agent",
  closeAgent: "Close agent",
};

function statusOutcome(status: CodexItemStatus) {
  return {
    status: ITEM_STATUS_MAP[status],
    approvalDenied: status === "declined",
  };
}

function completedResult(
  shape: DeltaItemShape,
  presentation: DeltaPresentation,
): TranslatedCodexItem {
  return {
    kind: "translated",
    shape,
    presentation,
    status: "completed",
    approvalDenied: false,
  };
}

function formatDynamicContent(
  items: CodexDynamicToolCallContentItem[] | null,
): string | undefined {
  if (!items || items.length === 0) return undefined;
  const segments: string[] = [];
  for (const part of items) {
    const rendered =
      part.type === "inputText" ? part.text : `[image: ${part.imageUrl}]`;
    if (rendered.trim().length > 0) segments.push(rendered);
  }
  return segments.length > 0 ? segments.join("\n") : undefined;
}

function formatAgentsStateSummary(
  states: Record<string, unknown>,
): string | undefined {
  const entries = Object.entries(states);
  if (entries.length === 0) return undefined;
  return entries
    .map(([agentId, rawState]) => {
      let body: string | undefined;
      try {
        body =
          typeof rawState === "string" ? rawState : JSON.stringify(rawState);
      } catch {
        body = "[state too deeply nested]";
      }
      return `${agentId}: ${body}`;
    })
    .join("\n");
}

function translateWebSearchItem(
  item: Extract<CodexHandledThreadItem, { type: "webSearch" }>,
): TranslatedCodexItem {
  const { action } = item;
  if (!action || action.type === "other") return { kind: "ignored" };

  if (action.type === "search") {
    const seen = new Set<string>();
    for (const candidate of [
      ...(action.queries ?? []),
      action.query,
      item.query,
    ]) {
      if (typeof candidate === "string" && candidate.length > 0) {
        seen.add(candidate);
      }
    }
    const queries = Array.from(seen);
    if (queries.length === 0) return { kind: "unhandled" };
    return completedResult(
      { type: "webSearch", queries },
      webSearchPresentation(queries[0]),
    );
  }

  const targetUrl =
    typeof action.url === "string" && action.url.length > 0 ? action.url : null;
  if (targetUrl === null) return { kind: "unhandled" };

  const pattern =
    action.type === "findInPage" ? (action.pattern ?? null) : null;
  return completedResult(
    { type: "webFetch", url: targetUrl, pattern },
    webFetchPresentation(targetUrl),
  );
}

function translateCollabItem(
  item: Extract<CodexHandledThreadItem, { type: "collabAgentToolCall" }>,
): TranslatedCodexItem {
  const presentation = collabAgentPresentation({
    tool: item.tool,
    prompt: item.prompt,
  });
  const firstReceiver = item.receiverThreadIds[0];

  if (firstReceiver && firstReceiver.length > 0) {
    const trimmedPrompt = item.prompt?.trim();
    const label =
      trimmedPrompt && trimmedPrompt.length > 0
        ? trimmedPrompt
        : (COLLAB_FALLBACK_LABELS[item.tool] ?? item.tool);
    return {
      kind: "translated",
      shape: {
        type: "delegation",
        childRef: firstReceiver,
        label,
        background: false,
        ...(item.status !== "inProgress"
          ? { summary: formatAgentsStateSummary(item.agentsStates) }
          : {}),
      },
      presentation,
      ...statusOutcome(item.status),
    };
  }

  return {
    kind: "translated",
    shape: {
      type: "tool",
      tool: item.tool,
      args: {
        senderThreadId: item.senderThreadId,
        receiverThreadIds: item.receiverThreadIds,
        ...(item.prompt ? { prompt: item.prompt } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(item.reasoningEffort
          ? { reasoningEffort: item.reasoningEffort }
          : {}),
      },
      result: item.agentsStates,
    },
    presentation,
    ...statusOutcome(item.status),
  };
}

function translateDynamicToolItem(
  item: Extract<CodexHandledThreadItem, { type: "dynamicToolCall" }>,
  injectedToolsByName: ReadonlyMap<string, CodexInjectedTool>,
): TranslatedCodexItem {
  const result = formatDynamicContent(item.contentItems);
  const error =
    item.success === false
      ? result && result.trim().length > 0
        ? result
        : "Dynamic tool call failed"
      : undefined;
  const injected = injectedToolsByName.get(item.tool);

  return {
    kind: "translated",
    shape: {
      type: "tool",
      ...(injected ? { server: ROOM_INJECTED_SERVER } : {}),
      tool: item.tool,
      ...(item.arguments !== undefined ? { args: item.arguments } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(item.durationMs != null ? { durationMs: item.durationMs } : {}),
    },
    presentation: injected?.presentation ?? toolPresentation(item.tool),
    ...statusOutcome(item.status),
  };
}

export function translateCodexItem(
  rawItem: unknown,
  injectedToolsByName: ReadonlyMap<string, CodexInjectedTool>,
): TranslatedCodexItem {
  const parsed = codexHandledThreadItemSchema.safeParse(rawItem);
  if (!parsed.success) return { kind: "unhandled" };

  const item = parsed.data;
  switch (item.type) {
    case "userMessage":
    case "subAgentActivity":
      return { kind: "ignored" };

    case "agentMessage":
      return completedResult(
        { type: "agentMessage", text: item.text },
        AGENT_MESSAGE_PRESENTATION,
      );

    case "commandExecution":
      return {
        kind: "translated",
        shape: {
          type: "command",
          command: item.command,
          cwd: item.cwd,
          ...(item.aggregatedOutput !== null
            ? { aggregatedOutput: item.aggregatedOutput }
            : {}),
          ...(item.exitCode !== null ? { exitCode: item.exitCode } : {}),
          ...(item.durationMs !== null ? { durationMs: item.durationMs } : {}),
        },
        presentation: commandPresentation(item.command),
        ...statusOutcome(item.status),
      };

    case "fileChange":
      return {
        kind: "translated",
        shape: {
          type: "fileChange",
          changes: item.changes.map((c) => ({
            path: c.path,
            kind: c.kind.type,
            ...(c.kind.type === "update" && c.kind.move_path
              ? { movePath: c.kind.move_path }
              : {}),
            ...(c.diff ? { diff: c.diff } : {}),
          })),
        },
        presentation: fileChangePresentation(item.changes.map((c) => c.path)),
        ...statusOutcome(item.status),
      };

    case "mcpToolCall":
      return {
        kind: "translated",
        shape: {
          type: "tool",
          server: item.server,
          tool: item.tool,
          ...(item.arguments !== undefined ? { args: item.arguments } : {}),
          ...(item.error?.message !== undefined
            ? { error: item.error.message }
            : {}),
          ...(item.durationMs != null ? { durationMs: item.durationMs } : {}),
        },
        presentation: mcpToolPresentation({
          server: item.server,
          tool: item.tool,
          args: item.arguments,
        }),
        ...statusOutcome(item.status),
      };

    case "dynamicToolCall":
      return translateDynamicToolItem(item, injectedToolsByName);

    case "collabAgentToolCall":
      return translateCollabItem(item);

    case "webSearch":
      return translateWebSearchItem(item);

    case "imageView":
      return completedResult(
        { type: "imageView", path: item.path },
        imageViewPresentation(item.path),
      );

    case "sleep": {
      const durationMs =
        typeof item.durationMs === "number" ? item.durationMs : undefined;
      return completedResult(
        {
          type: "tool",
          tool: "sleep",
          ...(durationMs !== undefined
            ? { args: { durationMs }, durationMs }
            : {}),
        },
        sleepPresentation(durationMs),
      );
    }

    case "imageGeneration": {
      const path = item.savedPath ?? null;
      const prompt = item.revisedPrompt;
      return {
        kind: "translated",
        shape: {
          type: "imageGeneration",
          prompt,
          path,
          ...(item.result.length > 0 ? { result: item.result } : {}),
          error:
            item.failure === null
              ? null
              : "Image generation usage limit exceeded",
          transparentBackground: item.transparentBackground ?? false,
        },
        presentation: imageGenerationPresentation({ path, prompt }),
        ...statusOutcome(item.status),
      };
    }

    case "reasoning":
      return completedResult(
        { type: "reasoning", summary: item.summary, content: item.content },
        REASONING_PRESENTATION,
      );

    case "plan":
      return completedResult(
        { type: "plan", text: item.text },
        PLAN_PRESENTATION,
      );

    case "contextCompaction":
      return completedResult({ type: "compaction" }, COMPACTION_PRESENTATION);
  }
}
