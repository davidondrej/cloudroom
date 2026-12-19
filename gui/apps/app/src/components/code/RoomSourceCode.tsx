import { useCallback, useMemo, useRef, type CSSProperties } from "react";
import type { SelectedLineRange, VirtualFileMetrics } from "@pierre/diffs";
import { File as PierreFile, type FileOptions } from "@pierre/diffs/react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePierreLineSelectionActions } from "@/components/diff/line-selection";
import { usePreferredTheme } from "@/hooks/useTheme";
import { useResolvedCodeThemePair } from "@/lib/code-theme";
import { usePierreStrictModeRecoveryOptions } from "@/lib/pierre-strict-mode-recovery";
import { PierreWorkerPoolBoundary } from "@/lib/pierre-worker-pool-boundary";
import { SourceLoadingSkeleton } from "./code-loading-skeletons";
import {
  buildPierreInteractiveOptions,
  type RoomSourceCodeProps,
} from "./code-rendering";
import {
  formatSourceLineCopy,
  formatSourceLineSelection,
  resolveSourceCodeCacheKey,
} from "./source-code-budget";
import { useSourceCodeTargetScroll } from "./source-code-scroll";
import {
  SourceCodeTruncationNotice,
  SourceCodeViewport,
} from "./SourceCodeViewport";
import { usePierrePoolReadiness } from "./use-pierre-pool-readiness";
import { useSourceCodeTruncation } from "./use-source-code-truncation";

const LINE_HEIGHT_PX = 18;
const GAP_BLOCK_PX = 16;

const SOURCE_TYPOGRAPHY_STYLE: CSSProperties = {
  "--diffs-font-size": "12px",
  "--diffs-gap-block": `${GAP_BLOCK_PX}px`,
  "--diffs-line-height": `${LINE_HEIGHT_PX}px`,
} as CSSProperties;

const VIRTUAL_METRICS: VirtualFileMetrics = {
  diffHeaderHeight: 0,
  hunkLineCount: 50,
  lineHeight: LINE_HEIGHT_PX,
  spacing: GAP_BLOCK_PX,
};

function RoomSourceCode({
  cacheKey,
  className,
  content,
  highlightedLines,
  onSelectionAddToChat,
  overflow,
  path,
  scrollToHighlightedLines = false,
}: RoomSourceCodeProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const preferredTheme = usePreferredTheme();
  const codeTheme = useResolvedCodeThemePair();
  const hasAddToChat = onSelectionAddToChat !== undefined;

  const fullCacheKey = useMemo(
    () => resolveSourceCodeCacheKey(path, content, cacheKey),
    [cacheKey, content, path],
  );

  const buildSelectionText = useCallback(
    (range: SelectedLineRange) =>
      formatSourceLineSelection(path, content, range),
    [content, path],
  );

  const buildCopyText = useCallback(
    (range: SelectedLineRange) => formatSourceLineCopy(content, range),
    [content],
  );

  const selection = usePierreLineSelectionActions({
    buildCopyText,
    buildSelectionText,
    containerRef,
    enabled: hasAddToChat,
    onSelectionAddToChat,
  });

  const selectedLines = useMemo<SelectedLineRange | null>(() => {
    if (selection.selectedRange !== null) {
      return selection.selectedRange;
    }
    return highlightedLines === null
      ? null
      : { end: highlightedLines.end, start: highlightedLines.start };
  }, [highlightedLines, selection.selectedRange]);

  const targetLineNumber = scrollToHighlightedLines
    ? (highlightedLines?.start ?? null)
    : null;

  const { isTruncated, loadFullFile, renderedFile, truncation } =
    useSourceCodeTruncation({
      containerRef,
      content,
      fullCacheKey,
      path,
      targetLineNumber,
    });

  const pool = usePierrePoolReadiness(renderedFile);

  const {
    onGutterUtilityClick,
    onLineSelectionChange,
    onLineSelectionEnd,
    onLineSelectionStart,
  } = selection;

  const baseOptions = useMemo<FileOptions<undefined>>(
    () => ({
      disableFileHeader: true,
      overflow,
      theme: codeTheme,
      themeType: preferredTheme,
      ...buildPierreInteractiveOptions(
        {
          onGutterUtilityClick,
          onLineSelectionChange,
          onLineSelectionEnd,
          onLineSelectionStart,
        },
        {
          allowLineSelection: highlightedLines !== null || hasAddToChat,
          interactiveActions: hasAddToChat,
        },
      ),
    }),
    [
      codeTheme,
      hasAddToChat,
      highlightedLines,
      onGutterUtilityClick,
      onLineSelectionChange,
      onLineSelectionEnd,
      onLineSelectionStart,
      overflow,
      preferredTheme,
    ],
  );

  const options = usePierreStrictModeRecoveryOptions(baseOptions);

  useSourceCodeTargetScroll({
    containerRef,
    contents: renderedFile.contents,
    fileName: renderedFile.name,
    gapBlockPx: GAP_BLOCK_PX,
    isHighlighted: pool.isFileHighlighted,
    isReady: pool.isReady,
    lineHeightPx: LINE_HEIGHT_PX,
    targetLineNumber,
  });

  if (!pool.isReady) {
    return <SourceLoadingSkeleton />;
  }

  return (
    <div
      ref={containerRef}
      className={cn("flex min-h-0 flex-1 flex-col", className)}
      style={SOURCE_TYPOGRAPHY_STYLE}
      data-room-source-code-line-number={targetLineNumber ?? undefined}
      onPointerDownCapture={selection.onPointerDownCapture}
      onPointerMoveCapture={selection.onPointerMoveCapture}
      onPointerUpCapture={selection.onPointerUpCapture}
    >
      <PierreWorkerPoolBoundary>
        <SourceCodeViewport>
          {/* Key on cacheKey so @pierre/diffs VirtualizedFile (which uses `this.file ??= file`) mounts fresh content. */}
          <PierreFile
            key={renderedFile.cacheKey}
            disableWorkerPool={pool.workersFailed}
            file={renderedFile}
            metrics={VIRTUAL_METRICS}
            options={options}
            selectedLines={selectedLines}
          />
          {isTruncated && truncation !== null ? (
            <SourceCodeTruncationNotice
              onLoadFullFile={loadFullFile}
              truncation={truncation}
            />
          ) : null}
        </SourceCodeViewport>
      </PierreWorkerPoolBoundary>
      {selection.menu}
    </div>
  );
}

export default RoomSourceCode;
