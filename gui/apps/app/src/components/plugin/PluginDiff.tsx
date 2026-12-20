import { useMemo } from "react";
import type { DiffProps } from "@cloudroom/plugin-sdk";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { DiffHost } from "@/components/code/DiffHost";
import { normalizeFilePatch } from "@/components/diff/patch-utils";

export function PluginDiff({
  patch,
  path,
  view,
  overflow,
  showLineNumbers,
  experimental_fullFileContents,
  className,
}: DiffProps) {
  const parsed = useMemo(
    () => normalizeFilePatch({ patch, path }),
    [patch, path],
  );

  if (!parsed) {
    return (
      <pre
        className={cn(
          "overflow-x-auto px-3 py-2 font-mono text-xs leading-5 text-foreground/80",
          className,
        )}
      >
        {patch}
      </pre>
    );
  }

  return (
    <DiffHost
      file={parsed.file}
      patchText={parsed.patch}
      fullFileContents={experimental_fullFileContents ?? null}
      view={view}
      overflow={overflow}
      showLineNumbers={showLineNumbers}
      className={className}
    />
  );
}
