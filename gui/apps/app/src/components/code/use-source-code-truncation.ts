import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { FileContents as PierreFileContents } from "@pierre/diffs";
import {
  truncateSourceCode,
  type SourceCodeTruncation,
} from "./source-code-budget";
import { findSourceViewport } from "./source-code-scroll";

interface SourceCodeTruncationState {
  isTruncated: boolean;
  loadFullFile: () => void;
  renderedFile: PierreFileContents;
  truncation: SourceCodeTruncation | null;
}

/**
 * Applies the leading-prefix render budget to oversized files, bypasses it
 * automatically when a target line lies past the cutoff, and preserves the
 * viewport scroll offset when expanding from prefix to full file.
 */
export function useSourceCodeTruncation(args: {
  containerRef: RefObject<HTMLDivElement | null>;
  content: string;
  fullCacheKey: string;
  path: string;
  targetLineNumber: number | null;
}): SourceCodeTruncationState {
  const { containerRef, content, fullCacheKey, path, targetLineNumber } = args;

  const truncation = useMemo(() => truncateSourceCode(content), [content]);
  const [expandedCacheKey, setExpandedCacheKey] = useState<string | null>(null);
  const savedScrollTopRef = useRef<number | null>(null);

  const showsFullFile =
    truncation === null ||
    expandedCacheKey === fullCacheKey ||
    (targetLineNumber !== null &&
      targetLineNumber > truncation.renderedLineCount);

  const isTruncated = truncation !== null && !showsFullFile;

  const renderedFile = useMemo<PierreFileContents>(() => {
    if (!isTruncated || truncation === null) {
      return { cacheKey: fullCacheKey, contents: content, name: path };
    }
    return {
      cacheKey: `${fullCacheKey}:head`,
      contents: truncation.contents,
      name: path,
    };
  }, [content, fullCacheKey, isTruncated, path, truncation]);

  const loadFullFile = useCallback(() => {
    const container = containerRef.current;
    const viewport = container === null ? null : findSourceViewport(container);
    savedScrollTopRef.current = viewport?.scrollTop ?? null;
    setExpandedCacheKey(fullCacheKey);
  }, [containerRef, fullCacheKey]);

  const mountKey = renderedFile.cacheKey;
  useLayoutEffect(() => {
    const scrollTop = savedScrollTopRef.current;
    if (scrollTop === null) return;
    savedScrollTopRef.current = null;

    const container = containerRef.current;
    const viewport = container === null ? null : findSourceViewport(container);
    if (viewport === null) return;

    viewport.scrollTop = scrollTop;
    const rafId = window.requestAnimationFrame(() => {
      viewport.scrollTop = scrollTop;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [containerRef, mountKey]);

  return {
    isTruncated,
    loadFullFile,
    renderedFile,
    truncation,
  };
}
