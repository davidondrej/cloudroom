import { Fragment, lazy, Suspense, useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { formatPendingInteractionUserQuestionOptionLabel } from "@cloudroom/core-ui";
import type { JsonValue, ThreadEventPlanStep } from "@cloudroom/domain";
import type { PluginTimelineRendererProps, PluginTimelineRendererRow } from "@cloudroom/plugin-sdk";
import type { TimelineRowPresentation, TimelineToolArgs } from "@cloudroom/server-contract";
import { activityIconClass, activityRowClass, activityTextClass, type ActivityRowState } from "@cloudroom/shared-ui/activity-row-styles";
import { Button } from "@cloudroom/shared-ui/button";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { WorkflowProgress } from "@cloudroom/shared-ui/workflow-progress";
import {
  assertNever, fileNameFromPath,
  type TimelineQuestionViewWorkRow, type TimelineViewWorkRow, type TimelineViewWorkflowWorkRow,
} from "@cloudroom/thread-view";
import { useCloudImageRetry } from "@/cloud/cloud-image-retry";
import { PluginSlotMount } from "@/components/plugin/PluginSlotMount.js";
import type { DetailScrollSize } from "@/components/ui/detail-scroll-size.js";
import { EventCodeBlock } from "@/components/ui/event-code-block.js";
import { ImageLightbox } from "@/components/ui/image-lightbox.js";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import { getImageDimensions, rememberImageDimensions } from "@/lib/composer/image-previews";
import { buildThreadHostFileContentUrl } from "@/lib/links/content-urls";
import { resolveTimelineRenderer } from "@/lib/plugins/resolvers";
import { EMPTY_PLUGIN_SLOT_SNAPSHOT, getPluginSlotSnapshot, subscribePluginSlots, type PluginTimelineRendererSlot } from "@/lib/plugins/slots";
import { useThreadProvider } from "../../thread-provider-context.js";
import type { ThreadTimelineImageViewSrcResolver } from "../model/timeline-contracts.js";
import { ConversationMessageInlineOverflowToggle, useIsOverflowing } from "../prose/overflow.js";
import { TimelineDetailScroll } from "../scroll/detail-scroll.js";
import type { TimelineFileDiffBlockProps } from "./file-diff-chunk.js";
import {
  useTimelineWorkRowFullOutput,
  type TimelinePreviewableWorkRow, type TimelineWorkRowFullOutput, type TimelineWorkRowFullOutputState,
} from "./full-output.js";
import { TerminalOutputBlock } from "./terminal-block.js";

const LazyFileDiffChunk = lazy(() => import("./file-diff-chunk.js").then((m) => ({ default: m.TimelineFileDiffBlock })));

function LazyTimelineFileDiffBlock(props: TimelineFileDiffBlockProps) {
  return (
    <Suspense
      fallback={
        <div className="mt-1 space-y-1.5 rounded-lg border border-border bg-background px-3 py-3" data-testid="timeline-file-diff-skeleton">
          <Skeleton className="h-3 w-full rounded-sm" />
          <Skeleton className="h-3 w-[93%] rounded-sm" />
          <Skeleton className="h-3 w-[87%] rounded-sm" />
        </div>
      }
    >
      <LazyFileDiffChunk {...props} />
    </Suspense>
  );
}

export type PluginRenderableWorkRow = Extract<TimelineViewWorkRow, { workKind: "extension" | "tool" }>;
export const isPluginRenderableWorkRow = (row: TimelineViewWorkRow): row is PluginRenderableWorkRow =>
  row.workKind === "extension" || row.workKind === "tool";

export function usePluginTimelineRenderer(row: TimelineViewWorkRow | null): PluginTimelineRendererSlot | null {
  const slots = useSyncExternalStore(
    subscribePluginSlots,
    () => getPluginSlotSnapshot().timelineRenderers,
    () => EMPTY_PLUGIN_SLOT_SNAPSHOT.timelineRenderers,
  );
  const { pluginId: providerPluginId } = useThreadProvider();
  return useMemo(() => {
    if (!row || slots.length === 0 || !isPluginRenderableWorkRow(row)) return null;
    return resolveTimelineRenderer(
      slots,
      row.workKind === "extension" ? { kind: "extension", extensionKind: row.extensionKind } : { kind: "tool", providerPluginId },
    );
  }, [providerPluginId, row, slots]);
}

export function PluginTimelineRendererBody({
  row, slot, original,
}: {
  row: PluginRenderableWorkRow;
  slot: PluginTimelineRendererSlot;
  original: () => ReactElement | null;
}) {
  const { providerId } = useThreadProvider();
  const Original = useCallback(() => original(), [original]);
  const descriptor: PluginTimelineRendererRow = {
    id: row.id, threadId: row.threadId, turnId: row.turnId,
    kind: row.workKind === "extension" ? row.extensionKind : "tool",
    toolName: row.workKind === "tool" ? row.toolName : null,
    status: row.status, startedAt: row.startedAt, completedAt: row.completedAt,
  };
  const payload: JsonValue = row.workKind === "extension" ? row.payload : { arguments: row.toolArgs, output: row.output };
  const rendererProps: PluginTimelineRendererProps = {
    row: descriptor, payload, presentation: row.presentation ?? null, thread: { id: row.threadId, providerId }, Original,
  };
  return (
    <PluginSlotMount pluginId={slot.pluginId} slotKind="timelineRenderer" slotId={slot.kind} instanceId={row.id} crashFallback={original()}>
      <slot.component {...rendererProps} />
    </PluginSlotMount>
  );
}

function PresentationDetail({ presentation }: { presentation: TimelineRowPresentation | undefined }) {
  const detail = presentation?.detail;
  return detail && detail.trim() ? <MarkdownPreview content={detail} className="text-xs text-muted-foreground" imagePolicy="alt-text" /> : null;
}

type StepStatus = NonNullable<ThreadEventPlanStep["status"]>;
const STEP_META: Record<StepStatus, { state: ActivityRowState; glyph: IconName }> = {
  pending: { state: "pending", glyph: "Square" },
  active: { state: "active", glyph: "Square" },
  completed: { state: "completed", glyph: "Check" },
  failed: { state: "completed", glyph: "X" },
};

function PlanStepsWorkRowBody({ row }: { row: Extract<TimelineViewWorkRow, { workKind: "plan-steps" }> }) {
  return (
    <div className="space-y-2">
      <PresentationDetail presentation={row.presentation} />
      {row.explanation ? <p className="text-xs text-muted-foreground">{row.explanation}</p> : null}
      <ul className="space-y-1" data-testid="plan-steps-body">
        {row.steps.map((step, idx) => {
          const status = step.status ?? "pending";
          const { state, glyph } = STEP_META[status];
          return (
            <li key={`${idx}:${step.step}`} className={activityRowClass(state, "flex min-w-0 items-center gap-2 text-xs")} data-plan-step-status={status}>
              <Icon name={glyph} className={cn("size-3.5 shrink-0", status === "active" ? "text-foreground" : activityIconClass(state))} aria-hidden="true" />
              <span className={activityTextClass(state, "min-w-0 flex-1 truncate")} title={step.step}>
                <Shine active={state === "active"}>{step.step}</Shine>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function QuestionWorkRowBody({ row }: { row: TimelineQuestionViewWorkRow }) {
  if (row.lifecycle !== "answered" && row.lifecycle !== "resolving") return null;
  return (
    <div className="space-y-3 text-xs leading-snug">
      {row.questions.map((question) => {
        const ans = row.answers?.[question.id] ?? null;
        const chosen = ans?.selected.map((value) => formatPendingInteractionUserQuestionOptionLabel({ question, value })) ?? [];
        const freeText = ans?.freeText ?? null;
        return (
          <div key={question.id}>
            <div className="text-subtle-foreground">{question.prompt}</div>
            {chosen.length > 0 || freeText !== null ? (
              <div className="mt-0.5 text-foreground">
                {chosen.length > 0 ? <div>{chosen.join(", ")}</div> : null}
                {freeText ? <div className="whitespace-pre-wrap">{freeText}</div> : null}
              </div>
            ) : (
              <div className="mt-0.5 text-subtle-foreground">No answer</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function WorkflowWorkRowBody({ row, size = "delegation", collapsiblePhases = false }: {
  row: TimelineViewWorkflowWorkRow;
  size?: DetailScrollSize;
  collapsiblePhases?: boolean;
}) {
  if (!row.workflow) {
    return row.summary || row.error ? <div className="px-2 py-1 text-xs text-muted-foreground">{row.summary ?? row.error}</div> : null;
  }
  const scrollKey = row.workflow.agents.map((a) => `${a.index}:${a.state}:${a.lastProgressAt}`).join("|");
  return (
    <TimelineDetailScroll size={size} streaming={collapsiblePhases ? false : row.status === "pending"} contentKey={scrollKey} scrollClassName={collapsiblePhases ? "px-2.5 py-2" : undefined}>
      <WorkflowProgress progress={row.workflow} settled={row.status !== "pending"} error={row.error} collapsiblePhases={collapsiblePhases} />
    </TimelineDetailScroll>
  );
}

const stringifyArg = (v: unknown): string =>
  typeof v === "string" ? v : v === null ? "null" : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v, null, 2);

function ToolCallDetailBlock({ toolName, args, output, streaming = false }: {
  toolName: string;
  args: TimelineToolArgs;
  output: string;
  streaming?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const entries = args ? Object.entries(args) : [];
  const overflows = useIsOverflowing({ elementRef: headerRef, enabled: !expanded, measurementKey: `${toolName}\u0000${JSON.stringify(entries)}` });

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <TimelineDetailScroll size="base" overflowX="hidden" streaming={streaming} contentKey={output} scrollClassName="px-4 py-3 font-mono text-xs leading-tight text-foreground opacity-70">
        <div ref={headerRef} className={cn("relative whitespace-pre-wrap break-words leading-tight", !expanded && "line-clamp-3")}>
          <span className="font-semibold">{toolName}</span>
          {entries.map(([k, v]) => (
            <Fragment key={k}>{"\n"}<span className="text-muted-foreground">{k}: </span><span>{stringifyArg(v)}</span></Fragment>
          ))}
          {overflows && !expanded ? (
            <ConversationMessageInlineOverflowToggle buttonBackgroundClassName="bg-card" fadeFromClassName="from-card" label="Show more" onToggle={() => setExpanded(true)} />
          ) : null}
        </div>
        {expanded ? (
          <div className="mt-1 flex justify-end">
            <button type="button" onClick={() => setExpanded(false)} className="text-muted-foreground hover:text-foreground" aria-expanded>Show less</button>
          </div>
        ) : null}
        {output.trim().length > 0 ? (
          <div className="mt-2 border-t border-border pt-2">
            <pre className="m-0 min-w-0 overflow-x-auto whitespace-pre">{output}</pre>
          </div>
        ) : null}
      </TimelineDetailScroll>
    </div>
  );
}

function previewBannerText(state: TimelineWorkRowFullOutputState, totalChars: number): string | null {
  const n = `${totalChars.toLocaleString()} characters`;
  switch (state) {
    case "streaming-preview": return `Preview of ${n}. The full output loads when this finishes.`;
    case "limited-preview": return `Preview of ${n}. The full output exceeds the detail response limit.`;
    case "expired-preview": return `Preview of ${n}. The full output is no longer available because its retention period ended.`;
    case "loading": return `Loading the full output (${n})…`;
    case "error": return `Failed to load the full output (${n}).`;
    case "complete": case "loaded": return null;
    default: return assertNever(state);
  }
}

function OutputPreviewBanner({ fullOutput, row }: { fullOutput: TimelineWorkRowFullOutput; row: TimelinePreviewableWorkRow }) {
  const text = row.outputPreview ? previewBannerText(fullOutput.state, row.outputPreview.totalChars) : null;
  if (!text) return null;
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="timeline-output-preview-note">
      <span>{text}</span>
      {fullOutput.state === "error" ? (
        <Button type="button" variant="outline" size="sm" onClick={fullOutput.retry} className="h-6 cursor-pointer px-2">
          <Icon name="RotateCcw" />Retry
        </Button>
      ) : null}
    </div>
  );
}

function ImageWorkBody({ resolveImageViewSrc, row }: {
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  row: Extract<TimelineViewWorkRow, { workKind: "image-view" | "image-generation" }>;
}) {
  const [failedId, setFailedId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const rawSrc = !row.path || (row.workKind === "image-generation" && row.error)
    ? null
    : resolveImageViewSrc
      ? resolveImageViewSrc({ path: row.path, threadId: row.threadId })
      : buildThreadHostFileContentUrl(row.threadId, row.path);
  const retry = useCloudImageRetry(rawSrc ?? "");
  const activeSrc = rawSrc ? retry.src : null;
  const loadKey = `${activeSrc ?? ""}|${row.completedAt ?? ""}|${row.status}`;
  const name = row.path ? fileNameFromPath(row.path) : "";
  const alt = `${row.workKind === "image-generation" ? "Generated" : "Viewed"} image: ${name}`;

  if (retry.waitingForWake || failedId === loadKey || !activeSrc || !rawSrc) {
    return (
      <EmptyStatePanel className="rounded-lg">
        <div className="whitespace-pre-wrap break-words">
          {row.workKind === "image-generation" && row.error ? row.error : retry.waitingForWake ? "Image loads when this thread wakes." : "Image preview unavailable."}
        </div>
        <div className="mt-1 break-all font-mono text-xs">{row.path}</div>
      </EmptyStatePanel>
    );
  }

  const dims = getImageDimensions(rawSrc);
  return (
    <>
      <button
        type="button" onClick={() => setOpen(true)} aria-label={`Open image preview: ${name}`}
        className="block w-full max-w-80 cursor-zoom-in overflow-hidden rounded-lg border border-border bg-surface-recessed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:max-w-96"
      >
        <img
          data-streamer-mode-hide="Picture" src={activeSrc} alt="" width={dims?.width} height={dims?.height}
          className="block h-auto w-full object-contain"
          style={dims ? undefined : { aspectRatio: "auto 4 / 3" }}
          loading={dims ? undefined : "lazy"} decoding="async"
          onLoad={(e) => {
            retry.onLoad();
            const { naturalWidth, naturalHeight } = e.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) rememberImageDimensions(rawSrc, naturalWidth, naturalHeight);
          }}
          onError={() => { retry.onError(); setFailedId(loadKey); }}
        />
      </button>
      <ImageLightbox imageAlt={alt} imageSrc={open ? activeSrc : null} onClose={() => setOpen(false)} title={alt} />
    </>
  );
}

function PreviewableWorkBody({ row }: { row: TimelinePreviewableWorkRow }) {
  const full = useTimelineWorkRowFullOutput(row);
  return (
    <div className="space-y-1">
      {row.workKind === "command" ? (
        <TerminalOutputBlock
          commandLine={`$ ${row.command}`} metadataLines={row.source ? [`source: ${row.source}`] : []}
          output={full.output} exitCode={row.exitCode} streaming={row.status === "pending"}
        />
      ) : (
        <>
          <PresentationDetail presentation={row.presentation} />
          <ToolCallDetailBlock toolName={row.toolName} args={row.toolArgs} output={full.output} streaming={row.status === "pending"} />
        </>
      )}
      <OutputPreviewBanner fullOutput={full} row={row} />
    </div>
  );
}

export function WorkRowBody({ resolveImageViewSrc, row, workspaceRootPath }: {
  resolveImageViewSrc?: ThreadTimelineImageViewSrcResolver;
  row: TimelineViewWorkRow;
  workspaceRootPath: string | undefined;
}) {
  switch (row.workKind) {
    case "command":
    case "tool":
      return <PreviewableWorkBody row={row} />;
    case "file-change":
      return (
        <div className="space-y-2">
          <LazyTimelineFileDiffBlock change={row.change} workspaceRootPath={workspaceRootPath} />
          {row.stderr ? (
            <TimelineDetailScroll size="base" contentKey={row.stderr} className="rounded-md">
              <EventCodeBlock tone="danger" className="rounded-none border-0 px-2 py-1.5">{row.stderr}</EventCodeBlock>
            </TimelineDetailScroll>
          ) : null}
        </div>
      );
    case "question":
      return <QuestionWorkRowBody row={row} />;
    case "workflow":
      return (
        <div className="space-y-2">
          <PresentationDetail presentation={row.presentation} />
          <WorkflowWorkRowBody row={row} />
        </div>
      );
    case "plan-steps":
      return <PlanStepsWorkRowBody row={row} />;
    case "extension":
      return <PresentationDetail presentation={row.presentation} />;
    case "image-generation":
    case "image-view":
      return <ImageWorkBody row={row} resolveImageViewSrc={resolveImageViewSrc} />;
    case "delegation": case "approval": case "web-search": case "web-fetch": case "file-read": case "search":
      return null;
    default:
      return assertNever(row);
  }
}
