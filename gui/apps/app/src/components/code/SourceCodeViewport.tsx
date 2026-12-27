import { useCallback, useState, type ReactNode } from "react";
import { Virtualizer as PierreVirtualizer } from "@pierre/diffs";
import { VirtualizerContext } from "@pierre/diffs/react";
import { Button } from "@cloudroom/shared-ui/button";
import type { SourceCodeTruncation } from "./source-code-budget";
import { SOURCE_VIEWPORT_ATTR } from "./source-code-scroll";

const VIEWPORT_DATA_ATTR = { [SOURCE_VIEWPORT_ATTR]: "" } as const;

export function SourceCodeViewport({ children }: { children: ReactNode }) {
  const [virtualizer] = useState(() =>
    typeof window === "undefined" ? undefined : new PierreVirtualizer(),
  );

  const attachViewport = useCallback(
    (node: HTMLDivElement | null) => {
      if (node === null || virtualizer === undefined) return;
      virtualizer.setup(node);
      return () => {
        virtualizer.cleanUp();
      };
    },
    [virtualizer],
  );

  return (
    <VirtualizerContext.Provider value={virtualizer}>
      <div
        ref={attachViewport}
        className="min-h-0 flex-1 overflow-y-auto"
        {...VIEWPORT_DATA_ATTR}
      >
        <div>{children}</div>
      </div>
    </VirtualizerContext.Provider>
  );
}

export function SourceCodeTruncationNotice({
  onLoadFullFile,
  truncation,
}: {
  onLoadFullFile: () => void;
  truncation: SourceCodeTruncation;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3 text-xs text-muted-foreground">
      <span>
        Showing the first {truncation.renderedLineCount.toLocaleString()} of{" "}
        {truncation.totalLineCount.toLocaleString()} lines.
      </span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs underline underline-offset-4 hover:underline"
        onClick={onLoadFullFile}
      >
        Load full file
      </Button>
    </div>
  );
}
