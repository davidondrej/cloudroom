import type {
  ThreadTimelineViewRow,
  TimelineViewWorkRow,
} from "@cloudroom/thread-view";

export function joinSignatureParts(
  parts: readonly (string | number | boolean | null | undefined)[],
): string {
  return parts
    .map((part) => (part == null ? `<${part}>` : String(part)))
    .join("\u001f");
}

// This runs for every row on every update, so results stay with the row object.
function cached<Key extends object>(
  compute: (key: Key) => string,
): (key: Key) => string {
  const signatures = new WeakMap<Key, string>();
  return (key) => {
    let signature = signatures.get(key);
    if (signature === undefined) {
      signature = compute(key);
      signatures.set(key, signature);
    }
    return signature;
  };
}

// Speed trap: list only what a row draws, never the whole row. Command and tool
// output can be megabytes, and conversation and diff text are long too.
function workFields(row: TimelineViewWorkRow): unknown[] {
  switch (row.workKind) {
    case "command":
      return [
        row.command,
        row.source,
        row.exitCode,
        row.approvalStatus,
        row.activityIntents,
      ];
    case "tool":
      return [row.toolName, row.approvalStatus];
    case "file-change": {
      const { kind, path, movePath, diffStats } = row.change;
      return [row.approvalStatus, kind, path, movePath, diffStats];
    }
    case "web-search":
      return [row.queries];
    case "web-fetch":
      return [row.url, row.prompt, row.pattern];
    case "image-view":
      return [row.path];
    case "image-generation":
      return [row.prompt, row.path, row.error, row.transparentBackground];
    case "file-read":
      return [row.path, row.cmd];
    case "search":
      return [row.mode, row.query, row.path, row.cmd];
    case "plan-steps":
      return [row.explanation, row.steps];
    case "extension":
      return [row.extensionKind, row.payload];
    case "approval":
      return [
        row.interactionId,
        row.approvalKind,
        row.lifecycle,
        row.target,
        row.approvalKind === "permission-grant" && [
          row.grantScope,
          row.statusReason,
        ],
      ];
    case "question":
      return [
        row.interactionId,
        row.lifecycle,
        row.statusReason,
        row.questions,
        row.answers,
      ];
    case "delegation":
      return [
        row.toolName,
        row.childRef,
        row.background,
        row.subagentType,
        row.description,
      ];
    case "workflow":
      return [
        row.itemId,
        row.taskType,
        row.taskStatus,
        row.workflowName,
        row.description,
        row.summary,
        row.error,
        row.usage?.totalTokens,
        row.workflow?.phases,
        row.workflow?.agents.map((agent) => [
          agent.index,
          agent.label,
          agent.state,
          agent.attempt,
          agent.tokens,
          agent.toolCalls,
          agent.durationMs,
          agent.lastProgressAt,
          agent.error,
        ]),
      ];
  }
}

function kindFields(row: ThreadTimelineViewRow): unknown[] {
  switch (row.kind) {
    case "conversation": {
      const { webImages, localImages, localFiles } = row.attachments ?? {};
      const { kind, status } = row.turnRequest ?? {};
      return [row.role, kind, status, webImages, localImages, localFiles];
    }
    case "system": {
      const fields = [row.status, row.systemKind, row.title, row.detail];
      if (row.systemKind !== "operation") {
        return [
          ...fields,
          row.planLimit,
          row.planLimitProvider,
          row.refusal,
          row.refusalModel,
          row.outage,
          row.planLimitSwitch,
          row.planLimitAccountSwitch,
        ];
      }
      return row.operationKind === "parent-change"
        ? [...fields, row.operationKind, row.parentChange]
        : [
            ...fields,
            row.operationKind,
            row.neverStopReturn?.toProvider,
            row.neverStopReturn?.toModel,
            row.creditRefund?.id,
            row.creditRefund?.credits,
          ];
    }
    case "work":
      return [
        row.workKind,
        row.status,
        row.inClosedStep,
        "callId" in row && row.callId,
        "completedAt" in row && row.completedAt,
        "presentation" in row && row.presentation,
        ...workFields(row),
      ];
    case "bundle-summary":
    case "step-summary":
      return [row.status];
    case "turn":
      return [row.status, row.summaryCount, row.completedAt];
  }
}

function childRows(
  row: ThreadTimelineViewRow,
): readonly ThreadTimelineViewRow[] | null {
  if ("children" in row) return row.children;
  return "childRows" in row ? row.childRows : null;
}

/** Changes exactly when something the row draws from its data changes. */
export const timelineRowRenderSignature = cached(
  (row: ThreadTimelineViewRow): string => {
    const children = childRows(row);
    const own = JSON.stringify([
      row.kind,
      row.id,
      row.threadId,
      row.turnId,
      row.sourceSeqStart,
      row.sourceSeqEnd,
      row.startedAt,
      row.createdAt,
      ...kindFields(row),
    ]);
    return joinSignatureParts([
      own,
      children && timelineRowsSignature(children),
    ]);
  },
);

export const timelineRowsSignature = cached(
  (rows: readonly ThreadTimelineViewRow[]): string =>
    rows.map(timelineRowRenderSignature).join("\u001e"),
);
