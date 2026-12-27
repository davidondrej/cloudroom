import type { ThreadEventItemStatus } from "@cloudroom/domain";
import type {
  DeltaItemShape,
  DeltaNoTurnFallback,
  ThreadDelta,
} from "@cloudroom/provider-bridge-protocol";
import { presentationTitle } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { AcpDelegationReport, AcpDialect } from "./dialect.js";
import {
  STATUS_LESS_ITEM_TYPES,
  buildBackgroundCommandDelta,
  isTerminalToolStatus,
  mergeToolCallPatch,
  summarizeBackgroundCommand,
  toThreadItemStatus,
  type AcpDeltaTranslationContext,
} from "./delta-helpers.js";
import { delegationPresentation } from "./presentation.js";
import {
  resolveAcpToolCallPath,
  type AcpToolCallPathOptions,
} from "./tool-call-operation.js";
import {
  classifyAcpToolCall,
  extractAcpCommandResult,
  extractAcpStreamedCommandOutput,
  extractAcpToolCallOutputText,
  genericToolItem,
  isInjectedToolCandidate,
  type AcpClassifiedToolCall,
  type AcpInjectedTool,
} from "./tool-classification.js";
import type { AcpToolCallContent, AcpToolCallUpdateEvent } from "./wire.js";

export interface AcpPermissionToolCallInput {
  toolCallId: string;
  title?: string | undefined;
  kind?: AcpToolCallUpdateEvent["kind"];
  rawKind?: string | undefined;
  content?: AcpToolCallUpdateEvent["content"];
  locations?: AcpToolCallUpdateEvent["locations"];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpBoundPermissionToolCall {
  toolCallId: string;
  event: AcpToolCallUpdateEvent | undefined;
}

export interface ClientFsWriteRecord {
  path: string;
  oldText?: string;
  content: string;
}

type DiffBlock = Extract<AcpToolCallContent, { type: "diff" }>;

interface TrackedToolCall {
  event: AcpToolCallUpdateEvent;
  openedType: DeltaItemShape["type"];
  clientWrites?: DiffBlock[];
  permissionTitle?: string;
  delegation?: AcpDelegationReport;
}

interface TrackedBackgroundCommand {
  toolCallId: string;
  description: string;
}

function attachClientWrites(
  event: AcpToolCallUpdateEvent,
  writes: readonly DiffBlock[],
  pathOptions: AcpToolCallPathOptions,
): AcpToolCallUpdateEvent {
  if (writes.length === 0) {
    return event;
  }
  const writtenPaths = new Set(
    writes.map((w) => resolveAcpToolCallPath(w.path, pathOptions)),
  );
  const keptContent = (event.content ?? []).filter(
    (entry) =>
      entry.type !== "diff" ||
      !writtenPaths.has(resolveAcpToolCallPath(entry.path, pathOptions)),
  );
  return {
    ...event,
    content: [...keptContent, ...writes],
  };
}

function decorateClassification(
  base: AcpClassifiedToolCall,
  delegation: AcpDelegationReport | undefined,
  permissionTitle: string | undefined,
): AcpClassifiedToolCall {
  let current = base;
  if (delegation !== undefined && current.item.type === "delegation") {
    current = {
      item: {
        ...current.item,
        childRef: delegation.childRef,
        label: delegation.label,
      },
      presentation: delegationPresentation({
        label: delegation.label,
        ...(delegation.detail !== undefined
          ? { detail: delegation.detail }
          : {}),
      }),
    };
  }
  const title =
    permissionTitle !== undefined
      ? presentationTitle(permissionTitle)
      : undefined;
  if (title !== undefined) {
    current = {
      item: current.item,
      presentation: { ...current.presentation, title },
    };
  }
  return current;
}

export function createAcpToolCallTracker(args: {
  dialect: AcpDialect;
  pathOptions: AcpToolCallPathOptions;
}) {
  const { dialect, pathOptions } = args;
  const openCalls = new Map<string, TrackedToolCall>();
  const backgroundByKey = new Map<string, TrackedBackgroundCommand>();
  const boundInjected = new Map<string, AcpInjectedTool>();
  const queuedInjected = new Map<string, AcpInjectedTool[]>();
  let configuredInjected = new Map<string, AcpInjectedTool>();

  function keyFor(
    context: AcpDeltaTranslationContext | undefined,
    toolCallId: string,
  ): string {
    return `${context?.threadId ?? ""} ${toolCallId}`;
  }

  function entriesForThread(
    context: AcpDeltaTranslationContext | undefined,
  ): [string, TrackedToolCall][] {
    const prefix = `${context?.threadId ?? ""} `;
    const list: [string, TrackedToolCall][] = [];
    for (const pair of openCalls.entries()) {
      if (pair[0].startsWith(prefix)) {
        list.push(pair);
      }
    }
    return list;
  }

  function classify(
    context: AcpDeltaTranslationContext | undefined,
    event: AcpToolCallUpdateEvent,
  ): AcpClassifiedToolCall {
    const injected = boundInjected.get(keyFor(context, event.toolCallId));
    if (injected === undefined) {
      const fromDialect = dialect.classifyToolCall?.(event);
      if (fromDialect !== undefined) {
        return fromDialect;
      }
    }
    return classifyAcpToolCall(event, injected, pathOptions);
  }

  function matchInjectedByTitle(
    event: AcpToolCallUpdateEvent,
  ): AcpInjectedTool | undefined {
    const title = event.title;
    if (title === undefined || configuredInjected.size === 0) {
      return undefined;
    }
    for (const tool of configuredInjected.values()) {
      if (title.includes(tool.name)) {
        return tool;
      }
    }
    return undefined;
  }

  function buildCloseDelta(closeArgs: {
    context: AcpDeltaTranslationContext | undefined;
    event: AcpToolCallUpdateEvent;
    status: ThreadEventItemStatus;
    permissionTitle?: string | undefined;
    delegation?: AcpDelegationReport | undefined;
    noTurnFallback?: DeltaNoTurnFallback;
    providerFailed?: boolean;
  }): ThreadDelta {
    const classified = decorateClassification(
      classify(closeArgs.context, closeArgs.event),
      closeArgs.delegation,
      closeArgs.permissionTitle,
    );
    boundInjected.delete(keyFor(closeArgs.context, closeArgs.event.toolCallId));

    const extraFields: Partial<
      Pick<
        Extract<ThreadDelta, { kind: "item.close" }>,
        "aggregatedOutput" | "exitCode" | "resultText"
      >
    > = {};

    if (classified.item.type === "command") {
      if (!closeArgs.providerFailed) {
        const norm =
          dialect.normalizeCommandEvent?.(closeArgs.event) ?? closeArgs.event;
        const cmdRes =
          dialect.commandResult?.(norm) ?? extractAcpCommandResult(norm);
        if (cmdRes.output !== undefined) {
          extraFields.aggregatedOutput = cmdRes.output;
          extraFields.resultText = cmdRes.output;
        }
        const exitCode =
          cmdRes.exitCode ?? (closeArgs.status === "failed" ? 1 : undefined);
        if (exitCode !== undefined) {
          extraFields.exitCode = exitCode;
        }
      }
    } else {
      const text = extractAcpToolCallOutputText(closeArgs.event);
      if (text !== undefined) {
        extraFields.resultText = text;
      }
    }

    return {
      kind: "item.close",
      key: { providerItemId: closeArgs.event.toolCallId },
      status: closeArgs.status,
      ...extraFields,
      item: classified.item,
      presentation: classified.presentation,
      ...(closeArgs.noTurnFallback
        ? { noTurnFallback: closeArgs.noTurnFallback }
        : {}),
    };
  }

  function clearThread(context: AcpDeltaTranslationContext | undefined): void {
    for (const [k] of entriesForThread(context)) {
      openCalls.delete(k);
      boundInjected.delete(k);
    }
    queuedInjected.delete(context?.threadId ?? "");
  }

  function configureInjectedTools(tools: readonly AcpInjectedTool[]): void {
    configuredInjected = new Map(tools.map((t) => [t.name, t]));
  }

  function noteInjectedToolCall(threadId: string, toolName: string): void {
    const tool = configuredInjected.get(toolName) ?? { name: toolName };
    const unbound = entriesForThread({ threadId }).filter(
      ([k, tracked]) =>
        !boundInjected.has(k) && isInjectedToolCandidate(tracked.event),
    );
    const match =
      unbound.find(([, t]) => t.event.title?.includes(tool.name)) ??
      unbound.find(([, t]) => /\bmcp\b/i.test(t.event.title ?? "")) ??
      unbound[0];
    if (match) {
      boundInjected.set(match[0], tool);
      return;
    }
    const queue = queuedInjected.get(threadId) ?? [];
    queue.push(tool);
    queuedInjected.set(threadId, queue);
  }

  function getInjectedToolBinding(
    threadId: string,
    toolCallId: string,
  ): AcpInjectedTool | undefined {
    return boundInjected.get(keyFor({ threadId }, toolCallId));
  }

  function handleToolCallStart(
    context: AcpDeltaTranslationContext | undefined,
    event: AcpToolCallUpdateEvent,
    noTurnFallback: DeltaNoTurnFallback,
  ): ThreadDelta {
    const k = keyFor(context, event.toolCallId);
    if (isInjectedToolCandidate(event)) {
      const bound =
        matchInjectedByTitle(event) ??
        queuedInjected.get(context?.threadId ?? "")?.shift();
      if (bound !== undefined) {
        boundInjected.set(k, bound);
      }
    }
    if (isTerminalToolStatus(event.status)) {
      return buildCloseDelta({
        context,
        event,
        status: toThreadItemStatus(event.status),
        noTurnFallback,
      });
    }
    const classified = classify(context, event);
    openCalls.set(k, {
      event,
      openedType: classified.item.type,
    });
    return {
      kind: "item.open",
      key: { providerItemId: event.toolCallId },
      item: classified.item,
      presentation: classified.presentation,
      noTurnFallback,
    };
  }

  function handleToolCallUpdate(
    context: AcpDeltaTranslationContext | undefined,
    event: AcpToolCallUpdateEvent,
    noTurnFallback: DeltaNoTurnFallback,
    suppressedFallback: () => ThreadDelta[],
  ): ThreadDelta[] {
    const k = keyFor(context, event.toolCallId);
    const bg = backgroundByKey.get(k);
    if (bg) {
      if (!isTerminalToolStatus(event.status)) {
        return [];
      }
      backgroundByKey.delete(k);
      const taskStatus =
        event.status === "completed"
          ? "completed"
          : event.status === "cancelled"
            ? "stopped"
            : "failed";
      return [
        buildBackgroundCommandDelta(
          bg.toolCallId,
          bg.description,
          taskStatus,
          false,
        ),
      ];
    }

    const prev = openCalls.get(k);
    const merged = attachClientWrites(
      mergeToolCallPatch(prev?.event, event),
      prev?.clientWrites ?? [],
      pathOptions,
    );

    if (isTerminalToolStatus(merged.status)) {
      openCalls.delete(k);
      return [
        buildCloseDelta({
          context,
          event: merged,
          status: toThreadItemStatus(merged.status),
          permissionTitle: prev?.permissionTitle,
          delegation: prev?.delegation,
          noTurnFallback,
        }),
      ];
    }

    const mergedType = classify(context, merged).item.type;
    const nextTracked: TrackedToolCall = {
      event: merged,
      openedType: prev?.openedType ?? mergedType,
    };
    if (prev?.permissionTitle !== undefined) {
      nextTracked.permissionTitle = prev.permissionTitle;
    }
    if (prev?.delegation !== undefined) {
      nextTracked.delegation = prev.delegation;
    }
    if (prev?.clientWrites !== undefined) {
      nextTracked.clientWrites = prev.clientWrites;
    }
    openCalls.set(k, nextTracked);

    if (
      event.status === "in_progress" &&
      mergedType === "command" &&
      prev?.openedType === "command"
    ) {
      const normalized = dialect.normalizeCommandEvent?.(event) ?? event;
      const streamed = extractAcpStreamedCommandOutput(normalized);
      if (streamed === undefined) {
        return suppressedFallback();
      }
      return [
        {
          kind: "command.outputSnapshot",
          key: { providerItemId: event.toolCallId },
          text: streamed,
        },
      ];
    }

    const progress = extractAcpToolCallOutputText(event);
    if (progress === undefined) {
      return suppressedFallback();
    }
    if (mergedType !== "command" && mergedType !== "fileChange") {
      return [
        {
          kind: "item.progress",
          key: { providerItemId: event.toolCallId },
          message: progress,
          noTurnFallback,
        },
      ];
    }
    return suppressedFallback();
  }

  function mergeFsWrite(
    context: AcpDeltaTranslationContext | undefined,
    write: ClientFsWriteRecord,
  ): boolean {
    const resolvedTarget = resolveAcpToolCallPath(write.path, pathOptions);
    const activeFileChanges: {
      key: string;
      tracked: TrackedToolCall;
      paths: string[];
    }[] = [];

    for (const [k, tracked] of entriesForThread(context)) {
      if (tracked.openedType !== "fileChange") {
        continue;
      }
      const classified = classify(context, tracked.event);
      if (classified.item.type === "fileChange") {
        activeFileChanges.push({
          key: k,
          tracked,
          paths: classified.item.changes.map((c) => c.path),
        });
      }
    }

    const exact = activeFileChanges.filter((c) =>
      c.paths.includes(resolvedTarget),
    );
    const pending = activeFileChanges.filter((c) => c.paths.length === 0);
    const winner =
      exact.length === 1
        ? exact[0]
        : exact.length === 0 && pending.length === 1
          ? pending[0]
          : undefined;
    if (!winner) {
      return false;
    }

    const prior = winner.tracked.clientWrites?.find(
      (entry) =>
        resolveAcpToolCallPath(entry.path, pathOptions) === resolvedTarget,
    );
    const oldText = prior === undefined ? write.oldText : prior.oldText;
    const diff: DiffBlock = {
      type: "diff",
      path: write.path,
      ...(oldText !== undefined ? { oldText } : {}),
      newText: write.content,
    };
    const nextWrites = [
      ...(winner.tracked.clientWrites ?? []).filter(
        (entry) =>
          resolveAcpToolCallPath(entry.path, pathOptions) !== resolvedTarget,
      ),
      diff,
    ];
    openCalls.set(winner.key, {
      ...winner.tracked,
      clientWrites: nextWrites,
      event: attachClientWrites(winner.tracked.event, nextWrites, pathOptions),
    });
    return true;
  }

  function drainOpenCalls(
    context: AcpDeltaTranslationContext | undefined,
    status: ThreadEventItemStatus,
    providerFailed = false,
  ): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    const endedAbnormally = status === "failed" || status === "interrupted";
    for (const [k, tracked] of entriesForThread(context)) {
      openCalls.delete(k);
      const closeDelta = buildCloseDelta({
        context,
        event: tracked.event,
        status,
        permissionTitle: tracked.permissionTitle,
        delegation: tracked.delegation,
        providerFailed,
      });
      if (endedAbnormally && closeDelta.kind === "item.close") {
        const isStatusLess = STATUS_LESS_ITEM_TYPES.has(closeDelta.item.type);
        if (tracked.openedType === "tool" && isStatusLess) {
          const fallbackTool = genericToolItem(
            tracked.event,
            tracked.event.title,
          );
          out.push({ ...closeDelta, ...fallbackTool });
          continue;
        }
        if (
          isStatusLess ||
          (status === "failed" && closeDelta.item.type === "reasoning")
        ) {
          if (closeDelta.item.type === "reasoning") {
            const thoughtText = closeDelta.item.content.join("");
            if (thoughtText !== "") {
              out.push({
                kind: "item.textDelta",
                key: closeDelta.key,
                channel: "reasoningText",
                text: thoughtText,
              });
            }
          }
          continue;
        }
      }
      out.push(closeDelta);
    }
    return out;
  }

  function promoteAntigravityBackgroundCommands(
    context: AcpDeltaTranslationContext | undefined,
  ): ThreadDelta[] {
    const deltas: ThreadDelta[] = [];
    for (const [k, tracked] of entriesForThread(context)) {
      const raw =
        tracked.event.rawInput && typeof tracked.event.rawInput === "object"
          ? (tracked.event.rawInput as Record<string, unknown>)
          : null;
      const isCmd =
        tracked.openedType === "command" ||
        tracked.event.kind === "execute" ||
        typeof raw?.["CommandLine"] === "string";
      if (!isCmd || raw?.["IsDaemon"] === true || backgroundByKey.has(k)) {
        continue;
      }
      const description = summarizeBackgroundCommand(tracked.event);
      backgroundByKey.set(k, {
        toolCallId: tracked.event.toolCallId,
        description,
      });
      deltas.push(
        buildBackgroundCommandDelta(
          tracked.event.toolCallId,
          description,
          "running",
          true,
        ),
      );
    }
    return deltas;
  }

  function closeBackgroundCommands(
    threadId: string | undefined,
    taskStatus: "failed" | "stopped",
  ): ThreadDelta[] {
    const prefix = `${threadId ?? ""} `;
    const out: ThreadDelta[] = [];
    for (const [k, bg] of Array.from(backgroundByKey.entries())) {
      if (!k.startsWith(prefix)) {
        continue;
      }
      backgroundByKey.delete(k);
      out.push(
        buildBackgroundCommandDelta(
          bg.toolCallId,
          bg.description,
          taskStatus,
          false,
        ),
      );
    }
    return out;
  }

  function notePermissionToolCall(
    threadId: string,
    toolCall: AcpPermissionToolCallInput,
  ): AcpBoundPermissionToolCall {
    const context = { threadId };
    const directKey = keyFor(context, toolCall.toolCallId);
    let targetKey: string | undefined = openCalls.has(directKey)
      ? directKey
      : undefined;
    if (targetKey === undefined && toolCall.kind !== undefined) {
      const matches = entriesForThread(context).filter(
        ([, t]) => t.event.kind === toolCall.kind,
      );
      if (matches.length === 1) {
        targetKey = matches[0]![0];
      }
    }
    const existing =
      targetKey !== undefined ? openCalls.get(targetKey) : undefined;
    if (targetKey === undefined || existing === undefined) {
      return { toolCallId: toolCall.toolCallId, event: undefined };
    }
    if (classify(context, existing.event).item.type !== "tool") {
      return { toolCallId: existing.event.toolCallId, event: existing.event };
    }
    const resolvedKind =
      toolCall.kind !== undefined &&
      (toolCall.kind !== "other" || existing.event.kind === undefined)
        ? toolCall.kind
        : undefined;
    const patch: AcpToolCallUpdateEvent = {
      sessionUpdate: "tool_call_update",
      toolCallId: existing.event.toolCallId,
    };
    if (toolCall.title !== undefined) {
      patch.title = toolCall.title;
    }
    if (resolvedKind !== undefined) {
      patch.kind = resolvedKind;
      if (resolvedKind === "other" && toolCall.rawKind !== undefined) {
        patch.rawKind = toolCall.rawKind;
      }
    }
    if (toolCall.locations !== undefined) {
      patch.locations = toolCall.locations;
    }
    if (toolCall.rawInput !== undefined) {
      patch.rawInput = toolCall.rawInput;
    }
    if (toolCall.rawOutput !== undefined) {
      patch.rawOutput = toolCall.rawOutput;
    }
    const merged = mergeToolCallPatch(existing.event, patch);
    if (classify(context, merged).item.type === existing.openedType) {
      openCalls.set(targetKey, { ...existing, event: merged });
      return { toolCallId: merged.toolCallId, event: merged };
    }
    openCalls.set(targetKey, {
      ...existing,
      ...(toolCall.title !== undefined
        ? { permissionTitle: toolCall.title }
        : {}),
    });
    return { toolCallId: existing.event.toolCallId, event: merged };
  }

  function noteDelegationReport(
    threadId: string,
    report: AcpDelegationReport,
  ): ThreadDelta[] {
    const context = { threadId };
    const k = keyFor(context, report.toolCallId);
    const existing = openCalls.get(k);
    if (!existing) {
      return [];
    }
    const classified = classify(context, existing.event);
    if (classified.item.type !== "delegation") {
      return [];
    }
    openCalls.set(k, { ...existing, delegation: report });
    return [
      {
        kind: "item.open",
        key: { providerItemId: report.toolCallId },
        item: {
          ...classified.item,
          childRef: report.childRef,
          label: report.label,
        },
        presentation: delegationPresentation({
          label: report.label,
          ...(report.detail !== undefined ? { detail: report.detail } : {}),
        }),
      },
    ];
  }

  return {
    clearThread,
    closeBackgroundCommands,
    configureInjectedTools,
    drainOpenCalls,
    getInjectedToolBinding,
    handleToolCallStart,
    handleToolCallUpdate,
    mergeFsWrite,
    noteDelegationReport,
    noteInjectedToolCall,
    notePermissionToolCall,
    promoteAntigravityBackgroundCommands,
  };
}
