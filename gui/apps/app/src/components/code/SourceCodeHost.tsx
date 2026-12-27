import { lazy, type ReactNode } from "react";
import {
  DEFAULT_CODE_OVERFLOW,
  type RoomSourceCodeProps,
} from "./code-rendering";
import { CodeReplacementFrame } from "./CodeReplacementFrame";
import { useSourceCodeRendererReplacement } from "./codeRendererProvider";

const LazyRoomSourceCode = lazy(() => import("./RoomSourceCode"));

interface SourceCodeHostProps extends Omit<
  RoomSourceCodeProps,
  "highlightedLines" | "overflow"
> {
  fallback?: ReactNode;
  highlightedLines?: RoomSourceCodeProps["highlightedLines"];
  overflow?: RoomSourceCodeProps["overflow"];
}

export function SourceCodeHost(props: SourceCodeHostProps) {
  const {
    cacheKey,
    className,
    content,
    fallback = null,
    highlightedLines = null,
    onSelectionAddToChat,
    overflow = DEFAULT_CODE_OVERFLOW,
    path,
    scrollToHighlightedLines,
  } = props;

  const replacement = useSourceCodeRendererReplacement();

  return (
    <CodeReplacementFrame
      builtIn={
        <LazyRoomSourceCode
          cacheKey={cacheKey}
          className={className}
          content={content}
          highlightedLines={highlightedLines}
          onSelectionAddToChat={onSelectionAddToChat}
          overflow={overflow}
          path={path}
          scrollToHighlightedLines={scrollToHighlightedLines}
        />
      }
      className={className}
      fallback={fallback}
      renderPlugin={(slot, delegates) => (
        <slot.component
          {...delegates}
          content={content}
          highlightedLines={highlightedLines}
          overflow={overflow}
          path={path}
        />
      )}
      replacement={replacement}
      slotKind="sourceCodeRenderer"
    />
  );
}
