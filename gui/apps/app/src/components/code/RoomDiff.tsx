import { useMemo, useRef, type CSSProperties } from "react";
import type { FileDiffOptions, SelectedLineRange } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePierreLineSelectionActions } from "@/components/diff/line-selection";
import {
  buildDiffDomSelectionText,
  buildDiffLineCopyText,
  buildDiffLineSelectionText,
  buildFileDiffPatchText,
  enrichGitDiffFileForContext,
  type ParsedGitDiffFile,
} from "@/components/diff/patch-utils";
import { usePreferredTheme } from "@/hooks/useTheme";
import { useResolvedCodeThemePair } from "@/lib/code-theme";
import { usePierreStrictModeRecoveryOptions } from "@/lib/pierre-strict-mode-recovery";
import { PierreWorkerPoolBoundary } from "@/lib/pierre-worker-pool-boundary";
import { useRequirePierreWorkerPool } from "@/lib/pierre-worker-pool-gate";
import { DiffLoadingSkeleton } from "./code-loading-skeletons";
import {
  buildPierreInteractiveOptions,
  type RoomDiffProps,
} from "./code-rendering";

const DIFF_SURFACE_VARS = {
  "--diffs-font-size": "12px",
  "--diffs-line-height": "18px",
} as CSSProperties;

const EXPAND_CONTEXT_LINES = 30;

function useEnrichedDiffFile(
  file: ParsedGitDiffFile,
  patchText: string | undefined,
  oldPath: string | undefined,
  oldContent: string | undefined,
  newPath: string | undefined,
  newContent: string | undefined,
): ParsedGitDiffFile {
  return useMemo(() => {
    if (
      oldPath === undefined ||
      oldContent === undefined ||
      newPath === undefined ||
      newContent === undefined
    ) {
      return file;
    }
    return enrichGitDiffFileForContext({
      fileDiff: file,
      newFile: { contents: newContent, name: newPath },
      oldFile: { contents: oldContent, name: oldPath },
      patchText: patchText ?? buildFileDiffPatchText(file),
    });
  }, [file, newContent, newPath, oldContent, oldPath, patchText]);
}

function RoomDiff({
  className,
  file,
  fullFileContents,
  onSelectionAddToChat,
  overflow,
  patchText,
  showLineNumbers,
  view,
}: RoomDiffProps) {
  const activeDiff = useEnrichedDiffFile(
    file,
    patchText,
    fullFileContents?.old.path,
    fullFileContents?.old.content,
    fullFileContents?.new.path,
    fullFileContents?.new.content,
  );
  const expandable = activeDiff !== file && activeDiff.isPartial === false;
  const interactive = onSelectionAddToChat !== undefined;

  const rootRef = useRef<HTMLDivElement>(null);
  const themePair = useResolvedCodeThemePair();
  const colorScheme = usePreferredTheme();

  const textFormatters = useMemo(
    () => ({
      copy: (range: SelectedLineRange) =>
        buildDiffLineCopyText({
          displayStyle: view,
          fileDiff: activeDiff,
          range,
        }),
      domFallback: ({
        containerElement,
      }: {
        containerElement: HTMLElement | null;
      }) =>
        buildDiffDomSelectionText({ containerElement, fileDiff: activeDiff }),
      selection: (range: SelectedLineRange) =>
        buildDiffLineSelectionText({
          displayStyle: view,
          fileDiff: activeDiff,
          range,
        }),
    }),
    [activeDiff, view],
  );

  const selection = usePierreLineSelectionActions({
    buildCopyText: textFormatters.copy,
    buildFallbackSelectionText: textFormatters.domFallback,
    buildSelectionText: textFormatters.selection,
    containerRef: rootRef,
    enabled: interactive,
    onSelectionAddToChat,
  });

  const {
    onGutterUtilityClick,
    onLineSelectionChange,
    onLineSelectionEnd,
    onLineSelectionStart,
  } = selection;

  const baseOptions = useMemo<FileDiffOptions<undefined>>(
    () => ({
      diffStyle: view,
      disableFileHeader: true,
      disableLineNumbers: !showLineNumbers,
      ...(expandable ? { expansionLineCount: EXPAND_CONTEXT_LINES } : {}),
      overflow,
      theme: themePair,
      themeType: colorScheme,
      ...buildPierreInteractiveOptions(
        {
          onGutterUtilityClick,
          onLineSelectionChange,
          onLineSelectionEnd,
          onLineSelectionStart,
        },
        {
          allowLineSelection: interactive,
          interactiveActions: interactive,
        },
      ),
    }),
    [
      colorScheme,
      expandable,
      interactive,
      onGutterUtilityClick,
      onLineSelectionChange,
      onLineSelectionEnd,
      onLineSelectionStart,
      overflow,
      showLineNumbers,
      themePair,
      view,
    ],
  );

  const options = usePierreStrictModeRecoveryOptions(baseOptions);
  const poolReady = useRequirePierreWorkerPool();

  if (!poolReady) {
    return <DiffLoadingSkeleton />;
  }

  return (
    <div
      ref={rootRef}
      className={cn("overflow-x-auto", className)}
      onPointerDownCapture={selection.onPointerDownCapture}
      onPointerMoveCapture={selection.onPointerMoveCapture}
      onPointerUpCapture={selection.onPointerUpCapture}
    >
      <div className="w-full max-w-full" style={DIFF_SURFACE_VARS}>
        <PierreWorkerPoolBoundary>
          <FileDiff
            fileDiff={activeDiff}
            options={options}
            selectedLines={selection.selectedRange}
          />
        </PierreWorkerPoolBoundary>
      </div>
      {selection.menu}
    </div>
  );
}

export default RoomDiff;
