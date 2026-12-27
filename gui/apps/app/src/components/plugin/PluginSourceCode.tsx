import type { SourceCodeProps } from "@cloudroom/plugin-sdk";
import { SourceCodeHost } from "@/components/code/SourceCodeHost";

export function PluginSourceCode(props: SourceCodeProps) {
  return (
    <SourceCodeHost
      content={props.content}
      path={props.path}
      overflow={props.overflow}
      highlightedLines={props.highlightedLines ?? null}
      className={props.className}
    />
  );
}
