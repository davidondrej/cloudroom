import {
  THREAD_ACCOUNT_SWITCH_OPERATION,
  THREAD_HARNESS_SWITCH_OPERATION,
  isBackgroundAgentTaskType,
  isLegacyDelegationToolCall,
  neverStopBridgeSchema,
  requireThreadEventScopeTurnId,
  type AgentSwitch,
  type CompletedTurnDisplay,
} from "@cloudroom/domain";
import type {
  TimelineDelegationWorkRow,
  TimelineNonOperationSystemRow,
  TimelineRow,
  TimelineRowStatus,
  TimelineSourceRow,
  TimelineTurnRow,
} from "@cloudroom/server-contract";
import type { EventMeta, ThreadEventWithMeta } from "./events.js";
import {
  ANTIGRAVITY_QUOTA_USED_UP,
  PROVIDER_AUTH_FAILED_TITLE,
  agentSwitchTitle,
  ERROR_CATEGORY_TITLES,
  fableCreditsTitle,
  googleVerifyLink,
  isPlanLimitReply,
  OUTAGE_TITLE,
  splitNoCapacityReply,
} from "./messages.js";
import { assertNever, getFirstStringField, messageId } from "./utils.js";

export interface AssembleTimelineArgs {
  rows: TimelineSourceRow[];
  events: readonly ThreadEventWithMeta[];
  parentByRow: ReadonlyMap<TimelineSourceRow, string>;
  referencedParents: ReadonlySet<string>;
  legacyAssistantIds: ReadonlySet<string>;
  completedTurnDisplay: CompletedTurnDisplay;
  includeNestedRows: boolean;
  turnMessageDetail: "summary" | "full";
  preserveTurns?: boolean;
}

interface TurnBucket {
  turnId: string;
  threadId: string;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
  completedAt: number | null;
  status: TimelineRowStatus;
  rows: TimelineSourceRow[];
  externalUserBoundarySeqs: number[];
}

// ── Row Classification Helpers ───────────────────────────────────────────────

function isRetryRow(row: TimelineRow): boolean {
  return row.kind === "system" && row.systemKind === "reconnect" && !isOfflineRow(row);
}

export function isOfflineRow(row: TimelineRow): boolean {
  return row.kind === "system" && row.systemKind !== "operation" && row.offline !== undefined;
}

function isErrorRow(row: TimelineRow): boolean {
  return row.kind === "system" && row.systemKind === "error";
}

function agentSwitchOf(row: TimelineRow | undefined): AgentSwitch | undefined {
  return row?.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind !== "parent-change"
    ? row.agentSwitch
    : undefined;
}

function isTerminalRow(row: TimelineSourceRow): boolean {
  return (
    (row.kind === "conversation" && row.role === "assistant") ||
    (row.kind === "system" && row.systemKind === "error") ||
    isOfflineRow(row)
  );
}

function isUngroupableRow(
  row: TimelineSourceRow,
  legacyAssistantIds: ReadonlySet<string>,
): boolean {
  if (row.kind === "conversation" && row.role === "user") {
    return !(
      row.turnRequest.kind === "steer" &&
      (row.initiator === "agent" || row.initiator === "system")
    );
  }
  if (row.kind === "conversation" && row.role === "assistant") {
    return legacyAssistantIds.has(row.id);
  }
  if (
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind !== "parent-change" &&
    row.creditRefund !== undefined
  ) {
    return true;
  }
  // Stays in the chat, so it says later why the answer took so long.
  if (isOfflineRow(row)) return true;
  return row.kind === "work" && row.workKind === "image-generation";
}

function isAssistantResponse(
  row: TimelineSourceRow | undefined,
  legacyAssistantIds: ReadonlySet<string>,
): boolean {
  return (
    row !== undefined &&
    row.kind === "conversation" &&
    row.role === "assistant" &&
    !legacyAssistantIds.has(row.id)
  );
}

function isSingletonContextMgmt(rows: readonly TimelineSourceRow[]): boolean {
  const only = rows.length === 1 ? rows[0] : undefined;
  return (
    only?.kind === "system" &&
    only.systemKind === "operation" &&
    (only.operationKind === "compaction" ||
      only.operationKind === "context-clear")
  );
}

function findLastTerminalRow(
  rows: readonly TimelineSourceRow[],
): TimelineSourceRow | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (isTerminalRow(rows[i]!)) return rows[i];
  }
  return undefined;
}

/**
 * The reply a finished turn keeps in view: the last one. But when that is one short line after a few more tools, like
 * "Archived.", the much longer reply before them is the real answer.
 */
function findAnswerRow(
  rows: readonly TimelineSourceRow[],
  legacyAssistantIds: ReadonlySet<string>,
): TimelineSourceRow | undefined {
  const last = findLastTerminalRow(rows);
  if (last?.kind !== "conversation") return last;
  const minLength = Math.max(200, last.text.trim().length * 3);
  let tools = 0;
  for (let i = rows.indexOf(last) - 1; i >= 0 && tools <= 5; i -= 1) {
    const row = rows[i]!;
    // After a person's message, the last reply answers that message.
    if (row.kind === "conversation" && row.role === "user" && row.initiator === "user") break;
    if (row.kind === "work") tools += 1;
    else if (
      row.kind === "conversation" &&
      isAssistantResponse(row, legacyAssistantIds) &&
      row.text.trim().length >= minLength
    ) {
      return row;
    }
  }
  return last;
}

function summaryCountOf(
  rows: readonly TimelineSourceRow[],
  legacyAssistantIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const row of rows) {
    if (!isUngroupableRow(row, legacyAssistantIds)) count += 1;
  }
  return count;
}

function isErrorOrQuotaReply(row: TimelineRow): boolean {
  return (
    isErrorRow(row) ||
    (row.kind === "conversation" &&
      row.role === "assistant" &&
      isPlanLimitReply(row.text))
  );
}

function appendRow(target: TimelineRow[], row: TimelineRow): void {
  const prev = target[target.length - 1];
  if (prev && isRetryRow(prev) && isRetryRow(row)) {
    target[target.length - 1] = row;
    return;
  }
  // Picks with no turn in between are one change, and picking the old model again is none.
  const earlier = agentSwitchOf(prev);
  const later = agentSwitchOf(row);
  if (earlier && later) {
    target.pop();
    const agentSwitch = { from: earlier.from, to: later.to };
    const { from, to } = agentSwitch;
    if (from.providerId !== to.providerId || from.model !== to.model) {
      target.push({
        ...row,
        title: agentSwitchTitle(agentSwitch),
        agentSwitch,
      } as TimelineRow);
    }
    return;
  }
  // The old model sums the chat up before the new one starts. Cloud reports that only once it is done.
  if (
    earlier &&
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind === "compaction"
  ) {
    target.splice(-1, 0, row);
    return;
  }
  if (
    prev &&
    isErrorOrQuotaReply(prev) &&
    row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind === "thread-interrupted" &&
    prev.threadId === row.threadId &&
    prev.createdAt === row.createdAt &&
    prev.startedAt === row.startedAt &&
    prev.sourceSeqEnd + 1 === row.sourceSeqStart
  ) {
    return;
  }
  target.push(row);
}

function appendAll(target: TimelineRow[], rows: readonly TimelineRow[]): void {
  for (const row of rows) appendRow(target, row);
}

// ── Step 1: Delegation Promotion & Nesting ───────────────────────────────────

function nestDelegations({
  rows,
  parentByRow,
  referencedParents,
}: AssembleTimelineArgs): TimelineSourceRow[] {
  const promoted: TimelineSourceRow[] = rows.map((row) => {
    if (
      row.kind === "work" &&
      row.workKind === "tool" &&
      (referencedParents.has(row.callId) ||
        isLegacyDelegationToolCall({
          tool: row.toolName,
          presentation: row.presentation,
        }))
    ) {
      const delegation: TimelineDelegationWorkRow = {
        id: messageId(row.threadId, "delegation", row.callId),
        threadId: row.threadId,
        turnId: row.turnId,
        sourceSeqStart: row.sourceSeqStart,
        sourceSeqEnd: row.sourceSeqEnd,
        startedAt: row.startedAt,
        createdAt: row.createdAt,
        kind: "work",
        workKind: "delegation",
        status: row.status,
        callId: row.callId,
        toolName: row.toolName,
        childRef: null,
        background: false,
        subagentType:
          getFirstStringField(row.toolArgs, ["subagent_type", "subagentType"]) ??
          null,
        description:
          getFirstStringField(row.toolArgs, ["description", "prompt"]) ?? null,
        output: row.output,
        completedAt: row.completedAt,
        childRows: [],
        ...(row.presentation ? { presentation: row.presentation } : {}),
      };
      return delegation;
    }
    return row;
  });

  // Preserve parent mappings for promoted tool rows
  const effectiveParent = new Map<TimelineSourceRow, string>();
  const delegationCallIds = new Set<string>();
  for (let i = 0; i < rows.length; i += 1) {
    const parent = parentByRow.get(rows[i]!);
    if (parent !== undefined) effectiveParent.set(promoted[i]!, parent);
    const p = promoted[i]!;
    if (p.kind === "work" && p.workKind === "delegation") {
      delegationCallIds.add(p.callId);
    }
  }

  const childrenByCallId = new Map<string, TimelineSourceRow[]>();
  const roots: TimelineSourceRow[] = [];

  for (const row of promoted) {
    const parent = effectiveParent.get(row);
    if (parent === undefined) {
      roots.push(row);
    } else if (delegationCallIds.has(parent)) {
      const list = childrenByCallId.get(parent) ?? [];
      list.push(row);
      childrenByCallId.set(parent, list);
    }
    // Rows with a parentToolCallId whose delegation isn't in window are suppressed
  }

  const resolve = (
    row: TimelineSourceRow,
    prefix: string,
    visited: Set<string>,
  ): TimelineSourceRow => {
    const nextId = prefix ? `${prefix}${row.id}` : row.id;
    if (row.kind !== "work" || row.workKind !== "delegation") {
      return prefix ? { ...row, id: nextId } : row;
    }
    if (visited.has(row.callId)) {
      return prefix ? { ...row, id: nextId } : row;
    }
    visited.add(row.callId);

    const rawChildren = childrenByCallId.get(row.callId) ?? [];
    const childPrefix = `${nextId}:child:`;
    const resolvedChildren: TimelineSourceRow[] = [];
    let sourceSeqStart = row.sourceSeqStart;
    let sourceSeqEnd = row.sourceSeqEnd;
    let startedAt = row.startedAt;
    let createdAt = row.createdAt;

    for (const child of rawChildren) {
      const resolved = resolve(child, childPrefix, visited);
      sourceSeqStart = Math.min(sourceSeqStart, resolved.sourceSeqStart);
      sourceSeqEnd = Math.max(sourceSeqEnd, resolved.sourceSeqEnd);
      startedAt = Math.min(startedAt, resolved.startedAt);
      createdAt = Math.max(createdAt, resolved.createdAt);
      resolvedChildren.push(resolved);
    }

    visited.delete(row.callId);

    const visibleChildren: TimelineRow[] = [];
    for (const child of resolvedChildren) {
      if (
        child.kind === "work" &&
        child.workKind === "workflow" &&
        isBackgroundAgentTaskType(child.taskType)
      ) {
        continue;
      }
      appendRow(visibleChildren, child);
    }

    return {
      ...row,
      id: nextId,
      sourceSeqStart,
      sourceSeqEnd,
      startedAt,
      createdAt,
      childRows: visibleChildren,
    };
  };

  const visited = new Set<string>();
  return roots.map((row) => resolve(row, "", visited));
}

// ── Step 2: Turn Grouping & Completed Turn Folding ───────────────────────────

function buildCompletedTurnRows(
  turn: TurnBucket,
  completedTurnDisplay: CompletedTurnDisplay,
  includeNestedRows: boolean,
  turnMessageDetail: "summary" | "full",
  legacyAssistantIds: ReadonlySet<string>,
): TimelineRow[] {
  const rows = turn.rows;
  const terminal = findAnswerRow(rows, legacyAssistantIds);
  const termIdx = terminal ? rows.indexOf(terminal) : -1;
  const preTerminalRows = terminal ? rows.slice(0, termIdx) : rows;
  const trailingAfterTerminal = terminal ? rows.slice(termIdx + 1) : [];
  const preTerminalSummaryCount = summaryCountOf(
    preTerminalRows,
    legacyAssistantIds,
  );
  const keepRows =
    turnMessageDetail === "full" ||
    turn.externalUserBoundarySeqs.length > 0 ||
    isSingletonContextMgmt(preTerminalRows) ||
    trailingAfterTerminal.length > 0 ||
    preTerminalRows.some(
      (r) =>
        (terminal !== undefined && isTerminalRow(r)) ||
        isUngroupableRow(r, legacyAssistantIds),
    );

  if (completedTurnDisplay === "flat") {
    const firstNonUser = rows.findIndex(
      (r) => !(r.kind === "conversation" && r.role === "user"),
    );
    if (firstNonUser === -1) return [...rows];
    const first = rows[firstNonUser]!;
    const marker: TimelineTurnRow = {
      id: `${turn.threadId}:${turn.turnId}:turn`,
      threadId: turn.threadId,
      turnId: turn.turnId,
      sourceSeqStart: first.sourceSeqStart,
      sourceSeqEnd: turn.sourceSeqEnd,
      startedAt: turn.startedAt,
      createdAt: first.createdAt,
      kind: "turn",
      status: turn.status,
      summaryCount: 0,
      completedAt: turn.completedAt,
      children: null,
    };
    return [...rows.slice(0, firstNonUser), marker, ...rows.slice(firstNonUser)];
  }

  // Collapse mode
  let summaryRows: TimelineSourceRow[];
  let terminalRows: TimelineSourceRow[];
  let trailingRows: TimelineSourceRow[];

  if (!keepRows) {
    summaryRows = [];
    terminalRows = terminal ? [terminal] : [];
    trailingRows = [];
  } else if (!terminal) {
    summaryRows = [...rows];
    terminalRows = [];
    trailingRows = [];
  } else {
    // A retry after the last reply folds into the work. One before a closing line stays in order.
    const hasCloser = trailingAfterTerminal.some(isTerminalRow);
    const foldsUp = (r: TimelineSourceRow) => !hasCloser && isRetryRow(r);
    summaryRows = [...preTerminalRows, ...trailingAfterTerminal.filter(foldsUp)];
    terminalRows = [terminal];
    trailingRows = trailingAfterTerminal.filter((r) => !foldsUp(r));
  }

  // Adjacent assistant responses stay visible (e.g. reply + hook reply).
  const visibleResponseIds = new Set<string>();
  for (let i = 0; i < summaryRows.length; i += 1) {
    const cur = summaryRows[i];
    const next = summaryRows[i + 1] ?? terminalRows[0];
    if (
      isAssistantResponse(cur, legacyAssistantIds) &&
      isAssistantResponse(next, legacyAssistantIds)
    ) {
      visibleResponseIds.add(cur!.id);
    }
  }

  type SummaryItem =
    | {
        kind: "summary";
        startedAt: number;
        completedAt: number | null;
        segmentIndex: number | null;
        rows: TimelineSourceRow[];
        summaryCount: number;
      }
    | { kind: "row"; row: TimelineSourceRow };

  let items: SummaryItem[];
  const boundaries = turn.externalUserBoundarySeqs;

  if (
    boundaries.length === 0 &&
    visibleResponseIds.size === 0 &&
    !summaryRows.some((r) => isUngroupableRow(r, legacyAssistantIds))
  ) {
    items = [
      {
        kind: "summary",
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        segmentIndex: null,
        rows: summaryRows,
        summaryCount: preTerminalSummaryCount,
      },
    ];
  } else {
    items = [];
    let grouped: TimelineSourceRow[] = [];
    let segIdx = 0;
    let boundaryIdx = 0;

    const pushSummary = (groupRows: TimelineSourceRow[]) => {
      if (groupRows.length === 0) return;
      let startedAt = groupRows[0]!.startedAt;
      for (let i = 1; i < groupRows.length; i += 1) {
        startedAt = Math.min(startedAt, groupRows[i]!.startedAt);
      }
      items.push({
        kind: "summary",
        startedAt,
        completedAt: null,
        segmentIndex: segIdx++,
        rows: groupRows,
        summaryCount: summaryCountOf(groupRows, legacyAssistantIds),
      });
    };

    const flush = (preserveLastTerminal = false) => {
      if (grouped.length === 0) return;
      const chunk = grouped;
      grouped = [];
      const lastTerm = preserveLastTerminal
        ? findLastTerminalRow(chunk)
        : undefined;
      if (!lastTerm) {
        pushSummary(chunk);
        return;
      }
      pushSummary(chunk.filter((r) => r.id !== lastTerm.id));
      items.push({ kind: "row", row: lastTerm });
    };

    for (const row of summaryRows) {
      while (
        boundaryIdx < boundaries.length &&
        boundaries[boundaryIdx]! < row.sourceSeqStart
      ) {
        flush(true);
        boundaryIdx += 1;
      }
      if (visibleResponseIds.has(row.id)) {
        flush(false);
        items.push({ kind: "row", row });
      } else if (isUngroupableRow(row, legacyAssistantIds)) {
        flush(
          row.kind === "conversation" &&
            row.role === "user" &&
            row.initiator === "user",
        );
        items.push({ kind: "row", row });
      } else {
        grouped.push(row);
      }
    }
    while (boundaryIdx < boundaries.length) {
      flush(true);
      boundaryIdx += 1;
    }
    flush(false);

    // If only one summary group remains, give it the whole turn's time bounds.
    const summaryGroups = items.filter((i) => i.kind === "summary");
    if (summaryGroups.length === 1) {
      summaryGroups[0]!.startedAt = turn.startedAt;
      summaryGroups[0]!.completedAt = turn.completedAt;
    }
  }

  // Unwrap singleton compaction / context-clear groups.
  const out: TimelineRow[] = [];
  for (const item of items) {
    if (item.kind === "row") {
      out.push(item.row);
      continue;
    }
    if (isSingletonContextMgmt(item.rows)) {
      out.push(item.rows[0]!);
      continue;
    }
    const nested = includeNestedRows ? item.rows : [];
    if (item.summaryCount === 0 && nested.length === 0) continue;

    let sourceSeqStart = turn.sourceSeqStart;
    let sourceSeqEnd = turn.sourceSeqEnd;
    let createdAt = turn.createdAt;
    let completedAt = item.completedAt;

    if (item.segmentIndex !== null && item.rows.length > 0) {
      sourceSeqStart = item.rows[0]!.sourceSeqStart;
      sourceSeqEnd = item.rows[0]!.sourceSeqEnd;
      createdAt = item.rows[0]!.createdAt;
      let maxCreated = item.rows[0]!.createdAt;
      for (let i = 1; i < item.rows.length; i += 1) {
        const r = item.rows[i]!;
        sourceSeqStart = Math.min(sourceSeqStart, r.sourceSeqStart);
        sourceSeqEnd = Math.max(sourceSeqEnd, r.sourceSeqEnd);
        createdAt = Math.min(createdAt, r.createdAt);
        maxCreated = Math.max(maxCreated, r.createdAt);
      }
      if (completedAt === null) completedAt = maxCreated;
    } else if (completedAt === null && item.rows.length > 0) {
      completedAt = Math.max(...item.rows.map((r) => r.createdAt));
    }

    out.push({
      id:
        item.segmentIndex === null
          ? `${turn.threadId}:${turn.turnId}:turn`
          : `${turn.threadId}:${turn.turnId}:turn:${item.segmentIndex}`,
      threadId: turn.threadId,
      turnId: turn.turnId,
      sourceSeqStart,
      sourceSeqEnd,
      startedAt: item.startedAt,
      createdAt,
      kind: "turn",
      status: turn.status,
      summaryCount: item.summaryCount,
      completedAt,
      children: includeNestedRows ? nested : null,
    });
  }

  return [...out, ...terminalRows, ...trailingRows];
}

// ── Step 3: Plan-Limit & Refusal Switch Marking ──────────────────────────────

const isPlanLimitRow = (row: TimelineRow | undefined): boolean =>
  row?.kind === "system" &&
  row.systemKind === "error" &&
  (row.planLimit === true || row.refusal === true || row.usageCreditsRequired === true);

const isAuthFailureRow = (row: TimelineRow | undefined): boolean =>
  row?.kind === "system" &&
  row.systemKind === "error" &&
  row.title === PROVIDER_AUTH_FAILED_TITLE;

const isGoogleVerifyRow = (row: TimelineRow | undefined): boolean =>
  row?.kind === "system" && row.systemKind === "error" && googleVerifyLink(row.title, row.detail) !== null;

const QUOTA_REPLY_TITLE = "Plan limit reached";

/** Antigravity's quota and "no capacity" replies become cards. A busy turn retries dozens of times: only its latest outage shows. */
function convertPlanLimitReplies(rows: TimelineRow[]): TimelineRow[] {
  let changed = false;
  const next = rows.flatMap((row): TimelineRow[] => {
    if (row.kind === "conversation" && row.role === "assistant") {
      const base = {
        id: row.id,
        threadId: row.threadId,
        turnId: row.turnId,
        sourceSeqStart: row.sourceSeqStart,
        sourceSeqEnd: row.sourceSeqEnd,
        startedAt: row.startedAt,
        createdAt: row.createdAt,
        kind: "system" as const,
        systemKind: "error" as const,
      };
      if (isPlanLimitReply(row.text)) {
        changed = true;
        return [
          {
            ...base,
            title: QUOTA_REPLY_TITLE,
            detail: row.text.replace(/^\s*⚠?\s*/u, "").trim(),
            status: "error",
            planLimit: true,
          },
        ];
      }
      // Google's account check, from a thread whose bridge or Core doesn't fail the turn on it.
      if (/^\s*⚠?\s*Verification Required\s*$/u.test(row.text)) {
        changed = true;
        return [{ ...base, title: "Verification Required", detail: null, status: "error" }];
      }
      const noCapacity = splitNoCapacityReply(row.text);
      if (noCapacity) {
        changed = true;
        const outage: TimelineRow = {
          ...base,
          id: noCapacity.rest ? `${row.id}:outage` : row.id,
          title: OUTAGE_TITLE,
          detail: `${noCapacity.model} is out of capacity.`,
          status: null,
          outage: true,
        };
        return noCapacity.rest ? [outage, { ...row, text: noCapacity.rest }] : [outage];
      }
    }
    if (row.kind === "turn" && row.children) {
      const children = convertPlanLimitReplies(row.children);
      if (children !== row.children) {
        changed = true;
        return [{ ...row, children }];
      }
    } else if (
      row.kind === "work" &&
      row.workKind === "delegation" &&
      row.childRows.length > 0
    ) {
      const childRows = convertPlanLimitReplies(row.childRows);
      if (childRows !== row.childRows) {
        changed = true;
        return [{ ...row, childRows }];
      }
    }
    return [row];
  });
  if (!changed) return rows;
  const latestOutage = new Map<string | null, string>();
  for (const row of next) if (isOutageRow(row)) latestOutage.set(row.turnId, row.id);
  return next.filter((row) => !isOutageRow(row) || latestOutage.get(row.turnId) === row.id);
}

const isOutageRow = (row: TimelineRow): boolean =>
  row.kind === "system" && row.systemKind === "error" && row.outage === true;

function collectEchoDropRowIds(rows: readonly TimelineRow[]): string[] {
  const ids: string[] = [];
  const walk = (list: readonly TimelineRow[]) => {
    for (const row of list) {
      if (isAuthFailureRow(row) || isPlanLimitRow(row) || isGoogleVerifyRow(row)) ids.push(row.id);
      if (row.kind === "turn" && row.children) walk(row.children);
    }
  };
  walk(rows);
  return ids;
}

const isConvertedQuotaReply = (row: TimelineRow): boolean =>
  isPlanLimitRow(row) && row.kind === "system" && row.title === QUOTA_REPLY_TITLE;

const isAntigravityQuotaError = (row: TimelineRow): boolean =>
  isPlanLimitRow(row) &&
  row.kind === "system" &&
  (row.detail ?? row.title).startsWith(ANTIGRAVITY_QUOTA_USED_UP);

function matchesErrorEcho(replyText: string, error: TimelineRow): boolean {
  if (error.kind !== "system") return false;
  const text = error.systemKind === "error" && error.usageCreditsRequired
    ? replyText.trim().replace(/^API Error:\s*/u, "")
    : replyText.trim();
  if (text === "") return false;
  const title = error.title.trim();
  const detail = error.detail?.trim() ?? "";
  if (text === title || text === detail) return true;
  const saidIdx = detail.indexOf(" said: ");
  return (
    saidIdx !== -1 &&
    detail.slice(saidIdx + " said: ".length).trim() === text
  );
}

function collectCompletedTurnIds(
  events: readonly ThreadEventWithMeta[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const { event } of events) {
    if (event.type === "turn/completed" && event.status === "completed") {
      ids.add(
        requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        }),
      );
    }
  }
  return ids;
}

function dropErrorEchoes(
  rows: TimelineRow[],
  targetIds: ReadonlySet<string>,
  completedTurnIds: ReadonlySet<string>,
  preserveTurns = false,
): TimelineRow[] {
  const gone = new Set<string>();
  const isEcho = (candidate: TimelineRow | undefined, error: TimelineRow) =>
    candidate !== undefined &&
    (candidate.turnId === null || !completedTurnIds.has(candidate.turnId)) &&
    (error.turnId === null || candidate.turnId === error.turnId) &&
    ((candidate.kind === "conversation" &&
      candidate.role === "assistant" &&
      matchesErrorEcho(candidate.text, error)) ||
      // Core's Antigravity quota error stands for the quota reply the timeline already made a limit row (#2598).
      (isConvertedQuotaReply(candidate) && isAntigravityQuotaError(error)) ||
      // Core fails the turn on Google's account check after the reply that the timeline already made its row.
      (isGoogleVerifyRow(candidate) && isGoogleVerifyRow(error)));

  const isEchoWarning = (candidate: TimelineRow | undefined, error: TimelineRow) =>
    candidate?.kind === "system" &&
    candidate.systemKind === "operation" &&
    candidate.operationKind === "warning" &&
    candidate.turnId === null &&
    candidate.detail === null &&
    // A repeated warning's title ends " ×2".
    matchesErrorEcho(candidate.title.replace(/ ×\d+$/u, ""), error);

  const scan = (list: readonly TimelineRow[]) => {
    for (let i = 0; i < list.length; i += 1) {
      const r = list[i]!;
      if (r.kind === "turn" && r.children) scan(r.children);
      if (!targetIds.has(r.id)) continue;

      const prev = list[i - 1];
      if (prev && isEcho(prev, r)) gone.add(prev.id);
      // A bridge also sends its turn error as a thread warning, which lands after the row and would hide its card.
      for (let j = i + 1; isEchoWarning(list[j], r); j += 1) gone.add(list[j]!.id);
      const nested = prev?.kind === "turn" ? prev.children?.at(-1) : undefined;
      if (nested && isEcho(nested, r)) gone.add(nested.id);

      // Cloud system/error rows carry turnId = null; recover the turn from the echoed reply right before it.
      const turnId =
        r.turnId ?? (prev && gone.has(prev.id) ? prev.turnId : null);
      const turn = turnId
        ? list.find((o) => o.kind === "turn" && o.turnId === turnId)
        : undefined;
      if (
        !preserveTurns &&
        turn?.kind === "turn" &&
        turnId &&
        (turn.children === null
          ? turn.summaryCount === 0
          : turn.children.every((c) => gone.has(c.id))) &&
        list.every(
          (o) =>
            o.turnId !== turnId ||
            o === turn ||
            o === r ||
            gone.has(o.id) ||
            (o.kind === "conversation" && o.role === "user"),
        )
      ) {
        gone.add(turn.id);
      }
    }
  };
  scan(rows);
  if (gone.size === 0) return rows;

  const drop = (list: TimelineRow[]): TimelineRow[] =>
    list.flatMap((r): TimelineRow[] => {
      if (gone.has(r.id)) return [];
      if (r.kind !== "turn" || !r.children) return [r];
      const children = drop(r.children);
      const only = children.length === 1 ? children[0] : undefined;
      return !preserveTurns && only && targetIds.has(only.id)
        ? [only]
        : [{ ...r, children }];
    });
  return drop(rows);
}

/** A failed first message shows only the row saying who took over, not the failed agent's own rows. */
function hideFirstFailures(rows: TimelineRow[]): TimelineRow[] {
  const shown: TimelineRow[] = [];
  // Where the answer to the user's last message starts. Unset: an older page holds that message.
  let answer: number | undefined;
  for (const row of rows) {
    if (
      answer !== undefined &&
      row.kind === "system" &&
      row.systemKind === "operation" &&
      row.operationKind !== "parent-change" &&
      row.firstFailure
    ) {
      const failed = shown.splice(answer);
      shown.push(...failed.filter((r) => r.kind === "system" && r.status === "completed"));
    }
    shown.push(row);
    if (row.kind === "conversation" && row.role === "user") answer = shown.length;
  }
  return shown;
}

function markPlanLimitSwitches(
  rows: TimelineRow[],
  events: readonly ThreadEventWithMeta[],
  preserveTurns = false,
): TimelineRow[] {
  // Echoes go first: a bridge's warning echo sits between a limit and its switch, and would hide the switch.
  const echoIds = collectEchoDropRowIds(rows);
  if (echoIds.length > 0) {
    rows = dropErrorEchoes(
      rows,
      new Set(echoIds),
      collectCompletedTurnIds(events),
      preserveTurns,
    );
  }
  const flat: TimelineRow[] = [];
  const walk = (list: readonly TimelineRow[]) => {
    for (const r of list) {
      flat.push(r);
      if (r.kind === "turn" && r.children) walk(r.children);
    }
  };
  walk(rows);

  const refusalModels = collectRefusalModels(flat, events);
  const switches = events.filter(
    ({ event }) =>
      event.type === "system/operation" &&
      (event.operation === THREAD_HARNESS_SWITCH_OPERATION ||
        event.operation === THREAD_ACCOUNT_SWITCH_OPERATION),
  );
  if (switches.length === 0 && refusalModels.size === 0) return rows;

  const limitProviders = new Map<string, string>();
  const errorProviders = new Map<string, string>();
  const marks = new Map<
    string,
    NonNullable<TimelineNonOperationSystemRow["planLimitSwitch"]>
  >();
  const accountMarks = new Map<
    string,
    NonNullable<TimelineNonOperationSystemRow["planLimitAccountSwitch"]>
  >();
  /** Switches the limit's own row already shows. */
  const markedSeqs = new Set<number>();

  for (const { event, meta } of switches) {
    if (event.type !== "system/operation") continue;
    const { from, to, resend, provider } = event.metadata ?? {};
    if (typeof from !== "string" || typeof to !== "string") continue;

    if (event.operation === THREAD_ACCOUNT_SWITCH_OPERATION) {
      if (typeof provider !== "string") continue;
      let limit: TimelineRow | undefined;
      for (const r of flat) {
        if (
          r.sourceSeqEnd < meta.seq &&
          isPlanLimitRow(r) &&
          (!limit || r.sourceSeqEnd >= limit.sourceSeqEnd)
        ) {
          limit = r;
        }
      }
      if (limit) {
        accountMarks.set(limit.id, {
          provider,
          from: accountMarks.get(limit.id)?.from ?? from,
          to,
        });
      }
      continue;
    }

    if (from === to) continue;
    const neverStop = neverStopBridgeSchema.safeParse(
      event.metadata?.neverStop,
    ).data;
    if (neverStop?.kind === "return" || neverStop?.firstFailure) continue;
    let before: TimelineRow | undefined;
    for (const r of flat) {
      if (r.sourceSeqEnd >= meta.seq) continue;
      // The first switch after an error identifies its agent. Only the last stopped turn gets the takeover note.
      if (isPlanLimitRow(r) && !limitProviders.has(r.id)) limitProviders.set(r.id, from);
      if (r.kind === "system" && r.systemKind === "error" && !errorProviders.has(r.id)) errorProviders.set(r.id, from);
      if (r.kind === "system" && r.systemKind === "operation" && r.operationKind === "warning") continue;
      if (r.kind === "system" && r.systemKind === "operation" && r.operationKind !== "parent-change" && r.creditRefund) continue;
      if (agentSwitchOf(r)) continue;
      if (
        r.kind === "turn" &&
        flat.some(
          (other) =>
            other.kind !== "turn" &&
            other.turnId === r.turnId &&
            other.sourceSeqEnd < meta.seq,
        )
      ) {
        continue;
      }
      if (
        !before ||
        r.sourceSeqEnd > before.sourceSeqEnd ||
        (r.sourceSeqEnd === before.sourceSeqEnd && r.kind !== "turn")
      ) {
        before = r;
      }
    }
    if (!before || !isPlanLimitRow(before)) continue;
    markedSeqs.add(meta.seq);
    const first = marks.get(before.id)?.from ?? from;
    if (first === to) {
      marks.delete(before.id);
    } else {
      marks.set(before.id, {
        from: first,
        to,
        resend: resend === true,
        at: meta.createdAt,
        ...(neverStop?.kind === "bridge"
          ? {
              auto: neverStop.auto,
              model: neverStop.toModel,
              resetsAtMs: neverStop.resetsAtMs,
              limitLabel: neverStop.limitLabel,
            }
          : {}),
      });
    }
  }

  if (
    refusalModels.size === 0 &&
    limitProviders.size === 0 &&
    errorProviders.size === 0 &&
    accountMarks.size === 0
  ) {
    return rows;
  }

  const applyMarks = (list: TimelineRow[]): TimelineRow[] =>
    list.map((r) => {
      if (r.kind === "turn") {
        return r.children ? { ...r, children: applyMarks(r.children) } : r;
      }
      if (r.kind !== "system" || r.systemKind !== "error") return r;
      const harness = marks.get(r.id);
      const account = accountMarks.get(r.id);
      const provider = limitProviders.get(r.id);
      const errProvider = errorProviders.get(r.id);
      const refusalModel = refusalModels.get(r.id);
      if (!harness && !account && !provider && !errProvider && !refusalModel) {
        return r;
      }
      return {
        ...r,
        ...(provider ? { planLimitProvider: provider } : {}),
        ...(errProvider ? { errorProvider: errProvider } : {}),
        ...(refusalModel ? { refusalModel } : {}),
        ...(harness ? { planLimitSwitch: harness } : {}),
        ...(account ? { planLimitAccountSwitch: account } : {}),
      };
    });

  return applyMarks(rows).filter(
    (r) => !agentSwitchOf(r) || !markedSeqs.has(r.sourceSeqEnd),
  );
}

/** Finds the requested model for each refusal row so multi-model harnesses (like Cloudroom) name the refusing model. */
function collectRefusalModels(
  flat: readonly TimelineRow[],
  events: readonly ThreadEventWithMeta[],
): Map<string, string> {
  const refusalRows = flat.filter(
    (r): r is TimelineNonOperationSystemRow =>
      r.kind === "system" && r.systemKind === "error" && r.refusal === true,
  );
  const out = new Map<string, string>();
  if (refusalRows.length === 0) return out;

  const requestModels = new Map<string, string>();
  const requestsBySeq: { seq: number; model: string }[] = [];
  const acceptedByTurn: { seq: number; turnId: string; requestId: string }[] = [];
  const turnStarts: { seq: number; turnId: string }[] = [];
  const completedSeqByTurn = new Map<string, number>();

  for (const { event, meta } of events) {
    if (event.type === "client/turn/requested") {
      const model = event.execution?.model?.trim();
      if (model && model !== "cloud") {
        requestModels.set(event.requestId, model);
        requestsBySeq.push({ seq: meta.seq, model });
      }
    } else if (event.type === "turn/input/accepted") {
      if (!event.clientRequestId) continue;
      acceptedByTurn.push({
        seq: meta.seq,
        turnId: requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        }),
        requestId: event.clientRequestId,
      });
    } else if (event.type === "turn/started") {
      turnStarts.push({
        seq: meta.seq,
        turnId: requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        }),
      });
    } else if (event.type === "turn/completed") {
      const turnId = requireThreadEventScopeTurnId({
        type: event.type,
        scope: event.scope,
      });
      completedSeqByTurn.set(turnId, meta.seq);
    }
  }
  requestsBySeq.sort((a, b) => a.seq - b.seq);
  acceptedByTurn.sort((a, b) => a.seq - b.seq);
  turnStarts.sort((a, b) => a.seq - b.seq);

  const turnModels = new Map<string, string>();
  for (const entry of acceptedByTurn) {
    const model = requestModels.get(entry.requestId);
    if (model && !turnModels.has(entry.turnId)) turnModels.set(entry.turnId, model);
  }

  for (const r of refusalRows) {
    let model = r.turnId ? turnModels.get(r.turnId) : undefined;
    let latestReq: { seq: number; model: string } | undefined;
    for (const req of requestsBySeq) {
      if (req.seq <= r.sourceSeqEnd) latestReq = req;
      else break;
    }
    if (!model && !r.turnId) {
      // Soft-refusal and Cloud system/error rows carry turnId = null; match the turn running or just finished.
      let priorTurn: { seq: number; turnId: string } | undefined;
      for (const started of turnStarts) {
        if (started.seq <= r.sourceSeqEnd) priorTurn = started;
        else break;
      }
      if (priorTurn) {
        const endedSeq = completedSeqByTurn.get(priorTurn.turnId);
        // If that turn ended before a newer request, the error belongs to the newer request, not the old turn.
        const stalePriorTurn =
          endedSeq !== undefined &&
          latestReq !== undefined &&
          endedSeq < latestReq.seq;
        if (!stalePriorTurn) model = turnModels.get(priorTurn.turnId);
      }
    }
    if (!model && latestReq) model = latestReq.model;
    if (model) out.set(r.id, model);
  }
  return out;
}

// ── Main Assembly Pipeline ───────────────────────────────────────────────────

export function assembleTimelineRows(
  args: AssembleTimelineArgs,
): TimelineRow[] {
  const rootRows = nestDelegations(args);

  const clientReqMeta = new Map<string, EventMeta>();
  const turnsById = new Map<string, TurnBucket>();
  const drafts: (
    | { kind: "turn"; turnId: string; sourceSeqStart: number; createdAt: number }
    | { kind: "row"; row: TimelineSourceRow; sourceSeqStart: number; createdAt: number }
  )[] = [];

  for (const { event, meta } of args.events) {
    if (event.type === "client/turn/requested") {
      clientReqMeta.set(event.requestId, meta);
    }
  }

  for (const { event, meta } of args.events) {
    if (event.type === "turn/started") {
      const turnId = requireThreadEventScopeTurnId({
        type: event.type,
        scope: event.scope,
      });
      if (turnsById.has(turnId)) continue;
      turnsById.set(turnId, {
        turnId,
        threadId: event.threadId,
        sourceSeqStart: meta.seq,
        sourceSeqEnd: meta.seq,
        startedAt: meta.createdAt,
        createdAt: meta.createdAt,
        completedAt: null,
        status: "pending",
        rows: [],
        externalUserBoundarySeqs: [],
      });
      drafts.push({
        kind: "turn",
        turnId,
        sourceSeqStart: meta.seq,
        createdAt: meta.createdAt,
      });
    } else if (event.type === "turn/completed") {
      const turnId = requireThreadEventScopeTurnId({
        type: event.type,
        scope: event.scope,
      });
      const turn = turnsById.get(turnId);
      if (!turn) {
        throw new Error(
          `Timeline projection found turn/completed without turn/started for ${turnId}`,
        );
      }
      turn.threadId = event.threadId;
      turn.sourceSeqStart = Math.min(turn.sourceSeqStart, meta.seq);
      turn.sourceSeqEnd = Math.max(turn.sourceSeqEnd, meta.seq);
      turn.createdAt = Math.max(turn.createdAt, meta.createdAt);
      turn.completedAt = meta.createdAt;
      turn.status =
        event.status === "completed"
          ? "completed"
          : event.status === "failed"
            ? "error"
            : event.status === "interrupted"
              ? "interrupted"
              : assertNever(event.status);
    } else if (event.type === "turn/input/accepted") {
      const turnId = requireThreadEventScopeTurnId({
        type: event.type,
        scope: event.scope,
      });
      const turn = turnsById.get(turnId);
      if (!turn) {
        throw new Error(
          `Timeline projection found turn/input/accepted without turn/started for ${turnId}`,
        );
      }
      const reqMeta = clientReqMeta.get(event.clientRequestId);
      if (reqMeta) {
        turn.threadId = event.threadId;
        turn.sourceSeqStart = Math.min(turn.sourceSeqStart, reqMeta.seq);
        turn.sourceSeqEnd = Math.max(turn.sourceSeqEnd, reqMeta.seq);
        turn.createdAt = Math.max(turn.createdAt, reqMeta.createdAt);
      }
    }
  }

  for (let i = 0; i < rootRows.length; i += 1) {
    const row = rootRows[i]!;
    if (row.turnId === null) {
      drafts.push({
        kind: "row",
        row,
        sourceSeqStart: row.sourceSeqStart,
        createdAt: row.createdAt,
      });
      continue;
    }
    const turn = turnsById.get(row.turnId);
    if (!turn) {
      throw new Error(
        `Timeline projection found message ${row.id} for turn ${row.turnId} without turn/started`,
      );
    }
    // Older Local results could be empty. The preceding assistant error still names the model.
    if (turn.status === "error" && row.kind === "system" && row.systemKind === "error" &&
        (row.planLimit || row.title === ERROR_CATEGORY_TITLES.billing) && !row.detail?.trim()) {
      const previous = turn.rows.at(-1);
      if (previous?.kind === "conversation" && previous.role === "assistant") {
        const title = fableCreditsTitle(previous.text);
        if (title) {
          turn.rows.pop();
          turn.rows.push({ ...row, title, usageCreditsRequired: true, planLimit: false });
          continue;
        }
      }
    }
    // Drop Claude's echo before grouping can put the model fallback notice between it and the error.
    if (turn.status === "error" && row.kind === "conversation" && row.role === "assistant") {
      const echoes = (error: TimelineSourceRow | undefined) =>
        error?.kind === "system" && error.systemKind === "error" &&
        (error.refusal || error.usageCreditsRequired) &&
        (error.turnId === null || error.turnId === row.turnId) &&
        matchesErrorEcho(row.text, error);
      if (echoes(rootRows[i + 1]) || echoes(turn.rows.at(-1))) continue;
    }
    turn.rows.push(row);
  }
  // Turn bounds come from each turn's own flat rows (before delegation nesting),
  // so async delegated children from later turns do not stretch the parent turn
  // and non-delegation child rows still contribute to their turn's timestamps.
  for (const row of args.rows) {
    if (row.turnId === null) continue;
    const turn = turnsById.get(row.turnId);
    if (!turn) continue;
    turn.threadId = row.threadId;
    turn.sourceSeqStart = Math.min(turn.sourceSeqStart, row.sourceSeqStart);
    turn.sourceSeqEnd = Math.max(turn.sourceSeqEnd, row.sourceSeqEnd);
    turn.createdAt = Math.max(turn.createdAt, row.createdAt);
  }

  // Messages from people and other agents can land inside an unrelated turn.
  const humanUserRows = rootRows.filter(
    (r) => r.kind === "conversation" && r.role === "user" &&
      (r.initiator === "user" || r.initiator === "agent"),
  );
  let earliestExternalBoundary: number | undefined;
  if (humanUserRows.length > 0) {
    let sortedHumanUserRows = humanUserRows;
    for (let i = 1; i < humanUserRows.length; i += 1) {
      if (
        humanUserRows[i - 1]!.sourceSeqStart > humanUserRows[i]!.sourceSeqStart
      ) {
        sortedHumanUserRows = [...humanUserRows].sort(
          (a, b) => a.sourceSeqStart - b.sourceSeqStart,
        );
        break;
      }
    }
    for (const [turnId, turn] of turnsById) {
      let lo = 0;
      let hi = sortedHumanUserRows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sortedHumanUserRows[mid]!.sourceSeqStart <= turn.sourceSeqStart) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      const seqs: number[] = [];
      for (let i = lo; i < sortedHumanUserRows.length; i += 1) {
        const u = sortedHumanUserRows[i]!;
        if (u.sourceSeqStart >= turn.sourceSeqEnd) {
          break;
        }
        if (
          u.turnId !== turnId &&
          (seqs.length === 0 || seqs[seqs.length - 1] !== u.sourceSeqStart)
        ) {
          seqs.push(u.sourceSeqStart);
        }
      }
      if (seqs.length > 0) {
        turn.externalUserBoundarySeqs = seqs;
        const first = seqs[0]!;
        if (
          earliestExternalBoundary === undefined ||
          first < earliestExternalBoundary
        ) {
          earliestExternalBoundary = first;
        }
      }
    }
  }

  // A turn asked for before a model switch runs on the old model, even when it starts after it.
  for (const draft of drafts) {
    if (draft.kind === "turn" || !agentSwitchOf(draft.row)) continue;
    for (const turn of drafts) {
      if (
        turn.kind === "turn" &&
        turn.sourceSeqStart > draft.sourceSeqStart &&
        turnsById.get(turn.turnId)!.sourceSeqStart < draft.row.sourceSeqStart
      ) {
        draft.sourceSeqStart = turn.sourceSeqStart + 0.5;
      }
    }
  }

  drafts.sort(
    (a, b) => a.sourceSeqStart - b.sourceSeqStart || a.createdAt - b.createdAt,
  );

  const built: TimelineRow[] = [];
  for (const draft of drafts) {
    if (draft.kind === "row") {
      appendRow(built, draft.row);
      continue;
    }
    const turn = turnsById.get(draft.turnId)!;
    if (turn.status !== "pending" && turn.completedAt !== null) {
      appendAll(
        built,
        buildCompletedTurnRows(
          turn,
          args.completedTurnDisplay,
          args.includeNestedRows,
          args.turnMessageDetail,
          args.legacyAssistantIds,
        ),
      );
    } else {
      appendAll(built, turn.rows);
    }
  }

  // Re-order suffix after earliest external boundary by source sequence.
  let ordered = built;
  if (earliestExternalBoundary !== undefined) {
    const startIdx = built.findIndex(
      (r) => r.sourceSeqStart >= earliestExternalBoundary!,
    );
    if (startIdx !== -1) {
      const suffix = built
        .slice(startIdx)
        .map((row, idx) => ({ row, idx }))
        .sort(
          (a, b) =>
            a.row.sourceSeqStart - b.row.sourceSeqStart ||
            a.row.sourceSeqEnd - b.row.sourceSeqEnd ||
            a.idx - b.idx,
        )
        .map((e) => e.row);
      ordered = [...built.slice(0, startIdx), ...suffix];
    }
  }

  const converted = convertPlanLimitReplies(ordered);
  return hideFirstFailures(
    markPlanLimitSwitches(converted, args.events, args.preserveTurns),
  );
}
