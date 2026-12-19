import { lazy, useMemo, type ReactNode } from "react";
import type { ExperimentalDiffFullFileContents } from "@cloudroom/plugin-sdk";
import {
  buildFileDiffPatchText,
  type ParsedGitDiffFile,
} from "@/components/diff/patch-utils";
import {
  DEFAULT_CODE_OVERFLOW,
  DEFAULT_DIFF_VIEW,
  type DiffPresentation,
} from "./code-rendering";
import { CodeReplacementFrame } from "./CodeReplacementFrame";
import { useDiffRendererReplacement } from "./codeRendererProvider";

const LazyRoomDiff = lazy(() => import("./RoomDiff"));

interface DiffHostProps extends Partial<DiffPresentation> {
  className?: string;
  fallback?: ReactNode;
  file: ParsedGitDiffFile;
  fullFileContents: ExperimentalDiffFullFileContents | null;
  onSelectionAddToChat?: (text: string) => void;
  patchText?: string;
}

export function DiffHost(props: DiffHostProps) {
  const {
    className,
    fallback = null,
    file,
    fullFileContents,
    onSelectionAddToChat,
    overflow = DEFAULT_CODE_OVERFLOW,
    patchText,
    showLineNumbers = true,
    view = DEFAULT_DIFF_VIEW,
  } = props;

  const replacement = useDiffRendererReplacement();
  const activePlugin = replacement.kind === "plugin";

  const serializedPatch = useMemo(
    () => (activePlugin ? (patchText ?? buildFileDiffPatchText(file)) : ""),
    [activePlugin, file, patchText],
  );

  return (
    <CodeReplacementFrame
      builtIn={
        <LazyRoomDiff
          className={className}
          file={file}
          fullFileContents={fullFileContents}
          onSelectionAddToChat={onSelectionAddToChat}
          overflow={overflow}
          patchText={patchText}
          showLineNumbers={showLineNumbers}
          view={view}
        />
      }
      className={className}
      fallback={fallback}
      renderPlugin={(slot, delegates) => (
        <slot.component
          {...delegates}
          experimental_fullFileContents={fullFileContents}
          overflow={overflow}
          patch={serializedPatch}
          path={file.name}
          showLineNumbers={showLineNumbers}
          view={view}
        />
      )}
      replacement={replacement}
      slotKind="diffRenderer"
    />
  );
}
