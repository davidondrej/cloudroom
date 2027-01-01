import type { TimelineRow } from "@cloudroom/server-contract";
import { fileChangeRow } from "@/test/fixtures/thread-timeline-rows";

export interface ExplorationStep {
  callId: string;
  intent:
    | { type: "read"; path: string }
    | { type: "search"; query: string; path: string }
    | { type: "list_files"; path: string };
}

export function explorationRow(
  step: ExplorationStep,
  seq: number,
  ids: { idPrefix: string; threadId: string; turnId: string },
): TimelineRow {
  const common = {
    id: `${ids.idPrefix}:${step.callId}`,
    threadId: ids.threadId,
    turnId: ids.turnId,
    sourceSeqStart: seq,
    sourceSeqEnd: seq,
    startedAt: seq,
    createdAt: seq,
    completedAt: seq,
    kind: "work" as const,
    status: "completed" as const,
    callId: step.callId,
    cmd: null,
  };
  if (step.intent.type === "read") {
    return { ...common, workKind: "file-read", path: step.intent.path };
  }
  return {
    ...common,
    workKind: "search",
    mode: step.intent.type === "search" ? "content" : "list",
    query: step.intent.type === "search" ? step.intent.query : "",
    path: step.intent.path,
  };
}

const DEMO_THREAD = "thr_cloudroom_demo";
const DEMO_TURN = "turn_projection_cleanup";
const REPO_ROOT = "/workspace/cloudroom/gui";

function demoChange(spec: {
  seq: number;
  callId: string;
  startedAt: number;
  createdAt: number;
  relPath: string;
  kind: "update" | "delete";
  diff: string | null;
  added: number;
  removed: number;
}): TimelineRow {
  return fileChangeRow({
    id: `${DEMO_THREAD}:fileChange:${spec.seq}`,
    threadId: DEMO_THREAD,
    turnId: DEMO_TURN,
    sourceSeqStart: spec.seq,
    sourceSeqEnd: spec.seq,
    startedAt: spec.startedAt,
    createdAt: spec.createdAt,
    status: "completed",
    callId: spec.callId,
    change: {
      path: `${REPO_ROOT}/${spec.relPath}`,
      kind: spec.kind,
      movePath: null,
      diff: spec.diff,
      diffStats: { added: spec.added, removed: spec.removed },
    },
    stdout: null,
    stderr: null,
    approvalStatus: null,
  });
}

export const fileChangeAssistantStream = demoChange({
  seq: 35564,
  callId: "call_stream_proj",
  startedAt: 1777337123100,
  createdAt: 1777337123900,
  relPath: "packages/core-ui/src/assistant-stream-projection.ts",
  kind: "update",
  diff: [
    "@@ -24,3 +24,3 @@",
    "   visibleReasoningKeys: Set<string>;",
    "-  closedMessageKeys: Set<string>;",
    "+  finalizedKeys: Set<string>;",
    " }",
  ].join("\n"),
  added: 1,
  removed: 1,
});

export const fileChangeIndex = demoChange({
  seq: 35573,
  callId: "call_pkg_exports",
  startedAt: 1777337124000,
  createdAt: 1777337125300,
  relPath: "packages/core-ui/src/index.ts",
  kind: "update",
  diff: [
    "@@ -110,3 +110,2 @@",
    ' export { extractThreadContextWindowUsage } from "./usage.js";',
    '-export { extractActiveThinking } from "./legacy-thinking.js";',
    "@@ -126,2 +125,5 @@",
    "-export { toViewMessages, toViewProjection } from \"./projection.js\";",
    "+export {",
    "+  toViewMessages,",
    "+  toViewProjection,",
    "+  toViewProjectionEntries,",
    '+} from "./projection.js";',
  ].join("\n"),
  added: 5,
  removed: 2,
});

export const fileChangeTimelineService = demoChange({
  seq: 35595,
  callId: "call_srv_timeline",
  startedAt: 1777337125400,
  createdAt: 1777337127100,
  relPath: "apps/server/src/services/threads/timeline.ts",
  kind: "update",
  diff: [
    "@@ -6,2 +6,3 @@",
    "   toViewMessages,",
    "+  toViewProjectionEntries,",
    "   toViewProjection,",
    "@@ -256,2 +257,9 @@",
    "   const parentMode = thread.parentThreadId !== null && !options.showAllParentEvents;",
    "+  const usageRows = listContextWindowUsageRows(db, { threadId: thread.id });",
    "+  if (parentMode) {",
    "+    return {",
    "+      rows: buildParentConversationRows(toViewMessages(decodedEvents, { threadStatus: thread.status })),",
    "+      activeThinking: null,",
    "+      contextWindowUsage: extractThreadContextWindowUsage(usageRows) ?? undefined,",
    "+    };",
    "+  }",
  ].join("\n"),
  added: 9,
  removed: 0,
});

export const fileChangeActiveThinkingDelete = demoChange({
  seq: 35611,
  callId: "call_drop_legacy",
  startedAt: 1777337127200,
  createdAt: 1777337127900,
  relPath: "packages/core-ui/src/active-thinking.ts",
  kind: "delete",
  diff: null,
  added: 0,
  removed: 0,
});

export const fileChangeToViewMessages = demoChange({
  seq: 35671,
  callId: "call_view_messages",
  startedAt: 1777337128000,
  createdAt: 1777337129500,
  relPath: "packages/core-ui/src/to-view-messages.ts",
  kind: "update",
  diff: [
    "@@ -497,2 +497,7 @@",
    "+function recordOpenTurn(state: ProjectionState, turnId: string | null): void {",
    "+  if (!turnId || state.closedTurnIds.has(turnId)) return;",
    "+  state.openTurnIds.add(turnId);",
    "+}",
  ].join("\n"),
  added: 4,
  removed: 0,
});
