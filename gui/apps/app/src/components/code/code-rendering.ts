import type {
  CodeOverflowMode,
  DiffViewMode,
  ExperimentalDiffFullFileContents,
  SourceCodeLineRange,
} from "@cloudroom/plugin-sdk";
import type { PierreLineSelectionActions } from "@/components/diff/line-selection";
import type { ParsedGitDiffFile } from "@/components/diff/patch-utils";

export const DEFAULT_CODE_OVERFLOW: CodeOverflowMode = "scroll";
export const DEFAULT_DIFF_VIEW: DiffViewMode = "unified";

export interface DiffPresentation {
  overflow: CodeOverflowMode;
  showLineNumbers: boolean;
  view: DiffViewMode;
}

export interface RoomSourceCodeProps {
  cacheKey?: string;
  className?: string;
  content: string;
  highlightedLines: SourceCodeLineRange | null;
  onSelectionAddToChat?: (text: string) => void;
  overflow: CodeOverflowMode;
  path: string;
  scrollToHighlightedLines?: boolean;
}

export interface RoomDiffProps extends DiffPresentation {
  className?: string;
  file: ParsedGitDiffFile;
  fullFileContents: ExperimentalDiffFullFileContents | null;
  onSelectionAddToChat?: (text: string) => void;
  patchText?: string;
}

export function buildPierreInteractiveOptions(
  actions: Pick<
    PierreLineSelectionActions,
    | "onGutterUtilityClick"
    | "onLineSelectionChange"
    | "onLineSelectionEnd"
    | "onLineSelectionStart"
  >,
  settings: {
    allowLineSelection: boolean;
    interactiveActions: boolean;
  },
) {
  return {
    enableGutterUtility: settings.interactiveActions,
    enableLineSelection: settings.allowLineSelection,
    lineHoverHighlight: settings.interactiveActions
      ? ("number" as const)
      : ("disabled" as const),
    onGutterUtilityClick: settings.interactiveActions
      ? actions.onGutterUtilityClick
      : undefined,
    onLineSelectionChange: actions.onLineSelectionChange,
    onLineSelectionEnd: actions.onLineSelectionEnd,
    onLineSelectionStart: actions.onLineSelectionStart,
  };
}
