import { memo, useMemo } from "react";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import {
  getPlainDiffFallback,
  getRenderablePatchText,
} from "@cloudroom/client-core";
import type { TimelineFileChange } from "@cloudroom/server-contract";
import type { DiffPresentation } from "@/components/code/code-rendering";
import { GitDiffCard } from "@/components/diff/diff-card";
import { EventCodeBlock } from "@/components/ui/event-code-block.js";
import { TimelineDetailScroll } from "../scroll/detail-scroll.js";

export interface TimelineFileDiffBlockProps {
  change: TimelineFileChange;
  workspaceRootPath: string | undefined;
}

interface ParsedFileChange {
  plain: string | null;
  parsed: {
    disableLineNumbers: boolean;
    fileDiff: FileDiffMetadata;
    patch: string;
  } | null;
}

const parsedChangeMemo = new WeakMap<TimelineFileChange, ParsedFileChange>();

function resolveParsedChange(change: TimelineFileChange): ParsedFileChange {
  const cached = parsedChangeMemo.get(change);
  if (cached) return cached;

  const patchInput = getRenderablePatchText(change);
  let parsed: ParsedFileChange["parsed"] = null;
  if (patchInput) {
    try {
      const patches = parsePatchFiles(patchInput.patch);
      const fileDiff =
        patches.length === 1 && patches[0]?.files.length === 1
          ? patches[0].files[0]
          : undefined;
      if (fileDiff) {
        parsed = {
          disableLineNumbers: patchInput.disableLineNumbers,
          fileDiff,
          patch: patchInput.patch,
        };
      }
    } catch {
      parsed = null;
    }
  }

  const entry: ParsedFileChange = {
    parsed,
    plain: getPlainDiffFallback(change, parsed !== null),
  };
  parsedChangeMemo.set(change, entry);
  return entry;
}

export const TimelineFileDiffBlock = memo(function TimelineFileDiffBlock({
  change,
  workspaceRootPath,
}: TimelineFileDiffBlockProps) {
  const { parsed, plain } = useMemo(() => resolveParsedChange(change), [change]);
  const presentation = useMemo<DiffPresentation | null>(
    () =>
      parsed
        ? {
            view: "unified",
            overflow: "scroll",
            showLineNumbers: !parsed.disableLineNumbers,
          }
        : null,
    [parsed],
  );

  if (!parsed && plain === null) {
    return (
      <div className="rounded-md border border-border bg-surface-raised px-2 py-1.5 text-xs text-muted-foreground">
        No diff available.
      </div>
    );
  }

  const scrollKey = `${parsed ? "p" : "n"}:${plain?.length ?? 0}`;

  if (parsed && presentation) {
    return (
      <TimelineDetailScroll
        size="base"
        contentKey={scrollKey}
        className="mt-1"
        scrollClassName="rounded-lg border border-border bg-background"
        showAboveFade={false}
      >
        <div data-timeline-file-diff="">
          <GitDiffCard
            fileDiff={parsed.fileDiff}
            patchText={parsed.patch}
            presentation={presentation}
            filePathRoot={workspaceRootPath}
            cardClassName="rounded-none border-0 bg-transparent"
            showStuckHeaderEdge={false}
            stickyHeader
          />
        </div>
      </TimelineDetailScroll>
    );
  }

  return (
    <TimelineDetailScroll
      size="base"
      contentKey={scrollKey}
      className="mt-1 rounded-md border border-border bg-surface-raised"
    >
      <div className="min-w-fit">
        <EventCodeBlock className="rounded-none border-0 bg-transparent">
          {plain!}
        </EventCodeBlock>
      </div>
    </TimelineDetailScroll>
  );
});
