import type { CSSProperties } from "react";
import { joinSignatureParts, timelineRowRenderSignature } from "@cloudroom/client-core";
import type { ThreadChatMessageReference } from "@cloudroom/plugin-sdk";
import type { TimelineParentChange, TimelineRow, TimelineSystemOperationKind } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import {
  assertNever, buildTimelineActivityIntentTitles, buildTimelineRowTitle, createTimelineViewRowsCache,
  isComputerUseRow, workRowGlyph, workRowPresentation,
  type BuildTimelineViewRowsOptions, type ThreadTimelineViewRow, type TimelineActivityIntentTitle,
  type TimelineTitle, type TimelineViewWorkRow,
} from "@cloudroom/thread-view";
import { linkedPages } from "@/components/ui/markdown-local-file-link";
import { hostedPages, localPages } from "@/lib/links/addresses";
import { runPluginMessageAction } from "@/lib/plugins/message-actions";
import type { PluginMessageActionSlot } from "@/lib/plugins/slots";
import { presentationTintStyle } from "../model/display-helpers.js";
import {
  touchLruEntry,
  type ThreadTimelineConsumerMessageAction, type ThreadTimelineOpenPluginPanelHandler,
  type ThreadTimelinePluginMessageAction, type ThreadTimelineUnreadDividerPlacement,
} from "../model/timeline-contracts.js";
import type { TimelineRowHorizontalPadding } from "../work/row-chrome.js";

export type TimelineRowsListSpacing = "top-level" | "nested" | "bundle";
export type TimelineConversationViewRow = Extract<ThreadTimelineViewRow, { kind: "conversation" }>;
export type GetTimelineViewRows = (rows: readonly TimelineRow[], options?: BuildTimelineViewRowsOptions) => ThreadTimelineViewRow[];
export type TimelineRowTitleRenderState =
  | { kind: "compact-activity-intents"; titles: readonly TimelineActivityIntentTitle[] }
  | { kind: "row-title"; title: TimelineTitle };
export type TimelineRowsListItem =
  | { kind: "row"; row: ThreadTimelineViewRow }
  | { kind: "unread-divider"; id: "thread-unread-divider" }
  | { kind: "warning-group"; id: string; rows: readonly ThreadTimelineViewRow[] };

export const PAST_ROW_DIM_CLASS_NAME = "dark:opacity-40";
export const TOP_LEVEL_WINDOWING_MIN_ITEM_COUNT = 10;

const titleCache = new Map<string, TimelineRowTitleRenderState>();
const viewCacheByThread = new Map<string, ReturnType<typeof createTimelineViewRowsCache>>();
const measurementsByThread = new Map<string, Map<string, number>>();

export function getSharedTimelineViewRowsCache(threadId: string) {
  const hit = viewCacheByThread.get(threadId) ?? createTimelineViewRowsCache();
  touchLruEntry(viewCacheByThread, threadId, hit, 24);
  return hit;
}

export function getThreadWindowingMeasurements(threadId: string | undefined): Map<string, number> {
  if (!threadId) return new Map();
  const hit = measurementsByThread.get(threadId) ?? new Map<string, number>();
  touchLruEntry(measurementsByThread, threadId, hit, 32);
  return hit;
}

export function isActiveLatestBundleSummary(args: {
  activeLatestBundleId: string | null;
  row: ThreadTimelineViewRow;
  scopeActive: boolean;
}): boolean {
  return args.row.kind === "bundle-summary" && args.scopeActive && args.row.id === args.activeLatestBundleId;
}

export function getTimelineRowTitleRenderState(args: {
  activeLatestBundleId: string | null;
  compactActivityIntents: boolean;
  row: ThreadTimelineViewRow;
  scopeActive: boolean;
  waitsForComputer: boolean;
}): TimelineRowTitleRenderState {
  const key = joinSignatureParts([
    timelineRowRenderSignature(args.row),
    args.compactActivityIntents,
    args.scopeActive,
    args.activeLatestBundleId === args.row.id,
    args.waitsForComputer,
  ]);
  const cached = titleCache.get(key);
  if (cached) return cached;

  let next: TimelineRowTitleRenderState | null = null;
  if (args.compactActivityIntents && args.row.kind === "work" && args.row.workKind === "command" && args.row.approvalStatus === null) {
    const titles = buildTimelineActivityIntentTitles(args.row);
    if (titles.length > 0) next = { kind: "compact-activity-intents", titles };
  }
  next ??= {
    kind: "row-title",
    title: buildTimelineRowTitle(args.row, {
      summaryStyle: args.row.kind === "step-summary" ? "background" : "bundle",
      workStyle: args.row.kind === "work" && args.row.inClosedStep ? "summary" : "default",
      isActiveLatestBundle: isActiveLatestBundleSummary(args),
      waitsForComputer: args.waitsForComputer,
    }),
  };
  touchLruEntry(titleCache, key, next, 512);
  return next;
}

export function mergeTerminalExpansionIds(previous: ReadonlySet<string>, frontier: ReadonlySet<string>): ReadonlySet<string> {
  if (frontier.size === 0) return previous;
  const next = new Set(previous);
  for (const id of frontier) {
    next.delete(id);
    next.add(id);
  }
  while (next.size > 24) {
    const first = next.values().next();
    if (first.done) break;
    next.delete(first.value);
  }
  return next;
}

export function timelineHeightSnapRevision(rows: readonly TimelineRow[]): string {
  const headId = rows[0]?.id;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "turn") return joinSignatureParts([headId, row.id, row.sourceSeqStart, row.sourceSeqEnd]);
  }
  return joinSignatureParts([headId, "active"]);
}

export const timelineRowHorizontalPadding = (s: TimelineRowsListSpacing): TimelineRowHorizontalPadding => (s === "bundle" ? "flush" : "default");
export const timelineRowsListGapClassName = (s: TimelineRowsListSpacing): string => (s === "bundle" ? "gap-0" : "gap-2");
export const isWarningRow = (row: ThreadTimelineViewRow): boolean =>
  row.kind === "system" && row.systemKind === "operation" && (row.operationKind === "warning" || row.operationKind === "deprecation");

export function pastRowDimClassName(args: { activeLatestBundleId: string | null; row: ThreadTimelineViewRow; scopeActive: boolean }): string | undefined {
  if (isActiveLatestBundleSummary(args)) return undefined;
  const { row } = args;
  if (row.kind === "conversation") return undefined;
  if (row.kind === "system") return !isWarningRow(row) && row.status === "completed" ? PAST_ROW_DIM_CLASS_NAME : undefined;
  if (row.kind === "work") return row.status === "completed" || row.status === "error" ? PAST_ROW_DIM_CLASS_NAME : undefined;
  return row.status === "completed" ? PAST_ROW_DIM_CLASS_NAME : undefined;
}

export function systemOperationLeadingIcon(
  operationKind: TimelineSystemOperationKind,
  parentChangeAction: TimelineParentChange["action"] | null,
): IconName | undefined {
  switch (operationKind) {
    case "reasoning": return "AiBrain01";
    case "parent-change": return parentChangeAction === "release" ? "UserRound" : "UserRoundPlus";
    case "thread-provisioning": return "Terminal";
    case "thread-interrupted": return "AlertCircle";
    case "compaction": return "CircleArrowShrink";
    case "context-clear": return "Clean";
    case "generic": case "warning": case "deprecation": case "provider-unhandled": return undefined;
    default: return assertNever(operationKind);
  }
}

export function leadingIconForRow(row: ThreadTimelineViewRow): IconName | undefined {
  if (row.kind === "work") return workRowGlyph(row, (g): g is string => g.length > 0);
  if (row.kind === "system" && row.systemKind === "operation") {
    return systemOperationLeadingIcon(row.operationKind, row.operationKind === "parent-change" ? row.parentChange.action : null);
  }
  return undefined;
}

export const leadingIconStyleForRow = (row: ThreadTimelineViewRow): CSSProperties | undefined =>
  row.kind === "work" ? presentationTintStyle(workRowPresentation(row)) : undefined;

export const leadingIconClassNameForRow = (row: ThreadTimelineViewRow): string | undefined =>
  row.kind === "work" && row.status === "pending" && isComputerUseRow(row) ? "bb-sidebar-computer-use-laptop" : undefined;

export const fallbackWorkRowGlyph = (row: TimelineViewWorkRow): IconName | undefined =>
  workRowGlyph(row, (_g): _g is never => false);

/** The memory chip already says what went wrong, so the killed command shows only how long it ran. */
export function withoutErrorWord(title: TimelineTitle, row: ThreadTimelineViewRow): TimelineTitle {
  if (row.kind !== "work" || row.workKind !== "command") return title;
  const { startedAt, completedAt } = row;
  return {
    ...title,
    decorations: title.decorations.map((dec) =>
      dec.kind === "status" ? { kind: "duration", startedAt, completedAt, em: false } : dec,
    ),
  };
}

function scanLastConversationId(
  rows: readonly ThreadTimelineViewRow[],
  onlyPendingTurns: boolean,
  accept: (row: TimelineConversationViewRow) => boolean,
): string | null {
  let latest: string | null = null;
  const walk = (list: readonly ThreadTimelineViewRow[]) => {
    for (const row of list) {
      if (row.kind === "conversation") {
        if (accept(row)) latest = row.id;
      } else if (row.kind === "turn" && row.children !== null && (!onlyPendingTurns || row.status === "pending")) {
        walk(row.children);
      }
    }
  };
  walk(rows);
  return latest;
}

export const findLastConversationRowId = (rows: readonly ThreadTimelineViewRow[]) =>
  scanLastConversationId(rows, false, () => true);

export const findLastActionableAssistantMessageId = (rows: readonly ThreadTimelineViewRow[]) =>
  scanLastConversationId(rows, true, (r) => r.role === "assistant");

export const findLastActionableUserMessageId = (rows: readonly ThreadTimelineViewRow[], canAddAttachments: boolean) =>
  scanLastConversationId(rows, true, (r) => {
    if (r.role !== "user" || r.initiator !== "user") return false;
    const hasFiles = (r.attachments?.localFilePaths.length ?? 0) > 0 || (r.attachments?.localImagePaths.length ?? 0) > 0;
    return r.text.trim().length > 0 || (canAddAttachments && hasFiles);
  });

export function findStreamingAssistantMessageId(rows: readonly ThreadTimelineViewRow[]): string | null {
  let cur = rows;
  while (cur.length > 0) {
    const tail = cur[cur.length - 1]!;
    if (tail.kind === "conversation") return tail.role === "assistant" ? tail.id : null;
    if (tail.kind === "turn" && tail.status === "pending" && tail.children) cur = tail.children;
    else if (tail.kind === "work" && tail.workKind === "delegation" && tail.status === "pending") cur = tail.childRows;
    else return null;
  }
  return null;
}

function findNewestReplyLinks(
  rows: readonly ThreadTimelineViewRow[],
  extract: (text: string) => string[],
): { row: ThreadTimelineViewRow; links: string[] } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "turn" && row.children !== null) {
      const hit = findNewestReplyLinks(row.children, extract);
      if (hit) return hit;
    } else if (row.kind === "conversation" && row.role === "assistant") {
      const links = extract(row.text);
      if (links.length > 0) return { row, links };
    }
  }
  return null;
}

/** What the Deploy pill may go on, by reply: the localhost pages of the newest one that links to any (in a Cloud thread,
 *  its sandbox's preview links), and the HTML files of the newest one that links to those. Newest first. Then the hosted
 *  sites of the newest one that links to any, whose pill shares the chat's own. */
export function findPages(rows: readonly ThreadTimelineViewRow[], cloud: boolean | undefined) {
  const candidates = [findNewestReplyLinks(rows, (t) => localPages(t, cloud)), findNewestReplyLinks(rows, linkedPages)]
    .filter((e): e is NonNullable<typeof e> => e !== null)
    .sort((a, b) => b.row.sourceSeqStart - a.row.sourceSeqStart);
  const pages = candidates.flatMap((c) => c.links);
  const hosted = findNewestReplyLinks(rows, hostedPages);
  if (hosted) candidates.push(hosted);
  return new Map(
    candidates.map(({ row: { id, threadId } }) => [
      id,
      { threadId, pages, sites: hosted?.links ?? [], links: candidates.flatMap((c) => (c.row.id === id ? c.links : [])) },
    ]),
  );
}

/** Top-level assistant messages that end a response block (not followed by more tools, reasoning, or replies before the next prompt). */
export function collectFinalAssistantMessageIds(rows: readonly ThreadTimelineViewRow[]): ReadonlySet<string> {
  const ids = new Set<string>();
  let pending: string | null = null;
  for (const row of rows) {
    if (row.kind === "conversation" && row.role === "user") {
      if (pending !== null) { ids.add(pending); pending = null; }
    } else if (row.kind === "conversation" && row.role === "assistant") {
      pending = row.id;
    } else if (
      row.kind === "work" || row.kind === "turn" || row.kind === "bundle-summary" || row.kind === "step-summary" ||
      (row.kind === "system" && row.systemKind === "operation" && row.operationKind === "reasoning")
    ) {
      pending = null;
    }
  }
  if (pending !== null) ids.add(pending);
  return ids;
}

export function buildTimelineRowsListItems({
  rows, scopeActive, unreadDividerPlacement,
}: {
  rows: readonly ThreadTimelineViewRow[];
  scopeActive: boolean;
  unreadDividerPlacement: ThreadTimelineUnreadDividerPlacement | null;
}): TimelineRowsListItem[] {
  const dividerAt = !unreadDividerPlacement
    ? -1
    : unreadDividerPlacement.kind === "before-first"
      ? (rows.length > 0 ? 0 : -1)
      : rows.findIndex(
          (r) => r.createdAt > unreadDividerPlacement.cutoffAt && !(r.kind === "conversation" && r.role === "user" && r.initiator === "user"),
        );

  const out: TimelineRowsListItem[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i === dividerAt) out.push({ kind: "unread-divider", id: "thread-unread-divider" });
    const row = rows[i]!;
    if (!isWarningRow(row)) {
      out.push({ kind: "row", row });
      continue;
    }
    let end = i + 1;
    while (end < rows.length && end !== dividerAt && isWarningRow(rows[end]!)) end++;
    const group = rows.slice(i, end);
    const collapse = !scopeActive || rows.slice(end).some((r) => r.kind === "conversation" && r.role === "assistant");
    if (collapse) out.push({ kind: "warning-group", id: `warnings:${row.id}`, rows: group });
    else for (const item of group) out.push({ kind: "row", row: item });
    i = end - 1;
  }
  return out;
}

export const timelineRowsListItemKey = (item: TimelineRowsListItem): string =>
  item.kind === "row" ? item.row.id : item.kind === "unread-divider" ? `divider:${item.id}` : item.id;

export function estimateTimelineWindowedRowHeight(row: ThreadTimelineViewRow, spacing: TimelineRowsListSpacing): number {
  if (row.kind !== "conversation") {
    if (row.kind === "work" && (row.workKind === "image-view" || row.workKind === "image-generation")) return 260;
    return spacing === "bundle" ? 24 : 28;
  }
  if (row.role === "user" && row.sender?.pluginId == null && (row.initiator === "system" || (row.initiator === "agent" && row.senderThreadId !== null))) {
    return 56;
  }
  const cols = spacing === "top-level" ? (row.role === "user" ? 76 : 95) : 64;
  let lines = 0;
  for (const part of row.text.split("\n")) lines += Math.max(1, Math.ceil(part.length / cols));
  if (row.role === "user") {
    const hasImgs = Boolean(row.attachments) && (row.attachments!.imageUrls.length > 0 || row.attachments!.localImagePaths.length > 0);
    return 50 + Math.min(lines, 22) * 23 + (hasImgs ? 88 : 0);
  }
  return 20 + lines * 23 + (row.text.match(/!\[/g)?.length ?? 0) * 240;
}

export function buildRowPluginMessageActions({
  slots, timelineThreadId, message, selectedText, openThreadPanel, getMessageHost,
}: {
  getMessageHost: (() => PluginComposerHost | null) | undefined;
  slots: readonly PluginMessageActionSlot[];
  timelineThreadId: string | undefined;
  message: ThreadChatMessageReference;
  selectedText?: string;
  openThreadPanel: ThreadTimelineOpenPluginPanelHandler | undefined;
}): readonly ThreadTimelinePluginMessageAction[] | undefined {
  if (timelineThreadId === undefined || slots.length === 0) return undefined;
  return slots.map((slot) => ({
    key: `${slot.pluginId}/${slot.id}/${slot.generation}`,
    pluginId: slot.pluginId,
    icon: slot.icon ?? null,
    label: slot.title,
    onSelect: () => runPluginMessageAction({
      slot, threadId: timelineThreadId, message, selectedText, openThreadPanel, host: getMessageHost?.(),
    }),
  }));
}

export function buildRowConsumerMessageActions({
  actions, message,
}: {
  actions: readonly ThreadTimelineConsumerMessageAction[];
  message: ThreadChatMessageReference;
}): readonly ThreadTimelinePluginMessageAction[] {
  return actions
    .filter((a) => !a.roles || a.roles.includes(message.role))
    .map((action) => ({
      key: `consumer/${action.id}`,
      pluginId: action.pluginId,
      icon: action.icon,
      label: action.label,
      onSelect: () => {
        const warn = (e: unknown) => console.warn(`ThreadChat messageAction "${action.id}" failed: ${e instanceof Error ? e.message : String(e)}`);
        try {
          const out = action.run(message);
          if (out instanceof Promise) out.catch(warn);
        } catch (e) { warn(e); }
      },
    }));
}
