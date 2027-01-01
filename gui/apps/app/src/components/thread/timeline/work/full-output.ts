import { useCallback, useMemo } from "react";
import type {
  TimelineCommandWorkRow,
  TimelineOutputPreview,
  TimelineRow,
  TimelineToolWorkRow,
} from "@cloudroom/server-contract";
import { useThreadTimelineTurnSummaryDetails } from "@/hooks/queries/thread-queries";

export type TimelinePreviewableWorkRow =
  | TimelineCommandWorkRow
  | TimelineToolWorkRow;

export type TimelineWorkRowFullOutputState =
  | "complete"
  | "streaming-preview"
  | "limited-preview"
  | "expired-preview"
  | "loading"
  | "error"
  | "loaded";

export interface TimelineWorkRowFullOutput {
  output: string;
  state: TimelineWorkRowFullOutputState;
  retry: () => void;
}

function walkPreviewable(
  rows: readonly TimelineRow[],
  match: (candidate: TimelinePreviewableWorkRow) => boolean,
): TimelinePreviewableWorkRow | null {
  for (const row of rows) {
    if (
      row.kind === "work" &&
      (row.workKind === "command" || row.workKind === "tool") &&
      match(row)
    ) {
      return row;
    }
    const nested =
      row.kind === "turn"
        ? row.children
        : row.kind === "work" && row.workKind === "delegation"
          ? row.childRows
          : null;
    if (nested) {
      const hit = walkPreviewable(nested, match);
      if (hit) return hit;
    }
  }
  return null;
}

function stateForLoadedPreview(
  preview: TimelineOutputPreview | undefined,
): TimelineWorkRowFullOutputState {
  if (!preview) return "loaded";
  switch (preview.experimental_fullOutputAvailability) {
    case "available":
      return "error";
    case "detail-limit":
      return "limited-preview";
    case "retention-expired":
      return "expired-preview";
  }
}

export function useTimelineWorkRowFullOutput(
  row: TimelinePreviewableWorkRow,
): TimelineWorkRowFullOutput {
  const preview = row.outputPreview;
  const expired =
    preview?.experimental_fullOutputAvailability === "retention-expired";
  const canFetch =
    preview !== undefined &&
    !expired &&
    row.turnId !== null &&
    row.status !== "pending";

  const { data, isError, refetch } = useThreadTimelineTurnSummaryDetails(
    {
      sourceSeqStart: row.sourceSeqStart,
      sourceSeqEnd: row.sourceSeqEnd,
      threadId: row.threadId,
      turnId: row.turnId ?? "",
    },
    { enabled: canFetch, refetchOnMount: false },
  );

  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  const fetched = useMemo(() => {
    if (!canFetch || !data) return null;
    const hit =
      walkPreviewable(data.rows, (c) => c.id === row.id) ??
      walkPreviewable(
        data.rows,
        (c) => c.workKind === row.workKind && c.callId === row.callId,
      );
    return hit ? { output: hit.output, preview: hit.outputPreview } : null;
  }, [canFetch, data, row.callId, row.id, row.workKind]);

  if (!preview) return { output: row.output, state: "complete", retry };
  if (expired) return { output: row.output, state: "expired-preview", retry };
  if (fetched) {
    return {
      output: fetched.output,
      state: stateForLoadedPreview(fetched.preview),
      retry,
    };
  }
  if (!canFetch) return { output: row.output, state: "streaming-preview", retry };
  if (isError || data !== undefined) {
    return { output: row.output, state: "error", retry };
  }
  return { output: row.output, state: "loading", retry };
}
