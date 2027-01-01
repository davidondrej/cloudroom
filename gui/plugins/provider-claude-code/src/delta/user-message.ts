import {
  extractResultText,
  toOptionalRecord,
  type DeltaItemShape,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { foldClaudeTaskToolResult } from "../plan-fold.js";
import { closeForegroundBashTask } from "../task-translation.js";
import { claudeUserMessageSchema } from "../schemas.js";
import {
  extractClaudeCommandExecutionOutput,
  extractToolResults,
} from "../sdk-extraction.js";
import {
  classifyClaudeToolResultFallback,
  stripClaudeAgentOutputMetadata,
} from "../tool-classification.js";
import {
  planStepsSnapshotDelta,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeThreadDialectState,
  type ClaudeTranslatorConfig,
} from "./state.js";

// Windows hook scripts with paths >= 260 chars fail with Python exit 2 (#3859).
function appendWindowsLongPathHint(
  text: string | undefined,
): string | undefined {
  if (
    !text ||
    !/\bhook error: /.test(text) ||
    !/No such file or directory|cannot find the (?:path|file)/i.test(text)
  ) {
    return text;
  }
  let maxLen = 0;
  for (const match of text.matchAll(/(['"])([A-Za-z]:[\\/][^'"\r\n]*)\1/g)) {
    const len = match[2]!.replaceAll("\\\\", "\\").length;
    if (len > maxLen) maxLen = len;
  }
  if (maxLen < 260) return text;
  return `${text}\n\nThis hook's file path is ${maxLen} characters. Windows can't open paths that long unless long paths are on: set LongPathsEnabled to 1 and restart Windows, or remove the plugin.`;
}

function finalizeItemShape(
  shape: DeltaItemShape,
  output: string | undefined,
): DeltaItemShape {
  if (shape.type !== "delegation" || output === undefined) return shape;
  const cleaned = stripClaudeAgentOutputMetadata(output);
  return cleaned.length > 0 ? { ...shape, summary: cleaned } : shape;
}

function closeOutputFields(
  shape: DeltaItemShape,
  output: string | undefined,
  isError: boolean,
): Pick<
  Extract<ThreadDelta, { kind: "item.close" }>,
  "exitCode" | "aggregatedOutput" | "resultText"
> {
  if (shape.type === "command") {
    return {
      exitCode: isError ? 1 : 0,
      ...(output !== undefined ? { aggregatedOutput: output } : {}),
    };
  }
  if (
    shape.type === "fileRead" ||
    shape.type === "search" ||
    shape.type === "delegation"
  ) {
    return {};
  }
  return output !== undefined ? { resultText: output } : {};
}

export function translateUserMessage(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
  config: ClaudeTranslatorConfig,
): ThreadDelta[] {
  const parsed = claudeUserMessageSchema.safeParse(event);
  if (!parsed.success) return unexpectedSdkEventDeltas(event, context);

  const toolResults = extractToolResults(parsed.data);
  if (toolResults.length === 0) return [];
  if (!state.mirror.turnOpen || state.awaitingProviderOutput) {
    return unexpectedSdkEventDeltas(event, context);
  }

  const parentRef = context?.parentToolCallId;
  const parentField = parentRef ? { parentRef } : {};
  const envelopeResult =
    toolResults.length === 1
      ? (toOptionalRecord(parsed.data)?.tool_use_result ?? undefined)
      : undefined;

  const deltas: ThreadDelta[] = [];
  for (const res of toolResults) {
    const tracked = state.startedTools.get(res.toolUseId);
    state.startedTools.delete(res.toolUseId);
    const base =
      tracked ??
      classifyClaudeToolResultFallback(res.toolName, config.sessionCwd);
    const isCommand =
      res.toolName === "Bash" || tracked?.shape.type === "command";
    const rawOutput = isCommand
      ? extractClaudeCommandExecutionOutput({
          content: res.content,
          toolUseResult: res.toolUseResult,
        })
      : extractResultText(res.content);
    const output = res.isError
      ? appendWindowsLongPathHint(rawOutput)
      : rawOutput;

    deltas.push({
      kind: "item.close",
      key: { providerItemId: res.toolUseId, ...parentField },
      status: res.isError ? "failed" : "completed",
      ...closeOutputFields(base.shape, output, res.isError),
      item: finalizeItemShape(base.shape, output),
      presentation: base.presentation,
    });
    deltas.push(
      ...closeForegroundBashTask(state.tasksById, res.toolUseId, res.isError),
    );

    const toolName =
      tracked?.shape.type === "tool" ? tracked.shape.tool : res.toolName;
    if (toolName !== undefined) {
      const steps = foldClaudeTaskToolResult({
        state: state.taskPlan,
        toolName,
        input: tracked?.shape.type === "tool" ? tracked.shape.args : undefined,
        output: envelopeResult ?? res.toolUseResult ?? output,
        failed: res.isError,
      });
      if (steps !== null) {
        deltas.push(planStepsSnapshotDelta(steps, parentRef));
      }
    }
  }
  return deltas;
}
