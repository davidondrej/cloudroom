import { useMemo } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { getDetailScrollMaxHeightClass } from "@/components/ui/detail-scroll-size.js";
import { TimelineDetailScroll } from "../scroll/detail-scroll.js";
import { terminalOutputHtml } from "../terminal-output-html.js";

const ANSI_BG_PATTERN = /background-color:var\(--ansi-(\d+)\)/gu;
const DEFAULT_BG_DECL = "background-color:var(--background)";

function ensureAnsiBackgroundContrast(html: string): string {
  return html
    .replace(ANSI_BG_PATTERN, (match, idx: string) => {
      const n = Number(idx);
      return n >= 0 && n < 16
        ? `${match};color:var(--ansi-bg-fg-${n})`
        : match;
    })
    .replaceAll(DEFAULT_BG_DECL, `${DEFAULT_BG_DECL};color:var(--foreground)`);
}

export function TerminalOutputBlock({
  commandLine,
  exitCode,
  metadataLines,
  output,
  streaming,
}: {
  output: string;
  commandLine: string;
  exitCode: number | null;
  metadataLines: readonly string[];
  streaming: boolean;
}) {
  const html = useMemo(
    () =>
      output.length > 0
        ? ensureAnsiBackgroundContrast(terminalOutputHtml(output))
        : null,
    [output],
  );

  const metaChars = metadataLines.reduce((sum, line) => sum + line.length, 0);
  const scrollKey = `${commandLine.length}:${metaChars}:${output.length}:${exitCode ?? ""}`;

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="px-4 py-3 font-mono text-xs leading-tight text-foreground opacity-70">
        {commandLine ? (
          <div
            className={cn(
              "overflow-auto whitespace-pre-wrap break-words",
              getDetailScrollMaxHeightClass("base"),
            )}
          >
            {commandLine}
          </div>
        ) : null}
        {metadataLines.map((line, idx) => (
          <div key={`${idx}:${line}`} className="mt-1 text-muted-foreground">
            {line}
          </div>
        ))}
        {html ? (
          <TimelineDetailScroll
            size="base"
            streaming={streaming}
            contentKey={scrollKey}
            className="mt-1.5"
            scrollClassName="whitespace-pre leading-tight text-muted-foreground"
          >
            <div dangerouslySetInnerHTML={{ __html: html }} />
          </TimelineDetailScroll>
        ) : null}
        {exitCode !== null ? (
          <div className="mt-1.5 font-mono text-xs leading-tight text-muted-foreground">
            exit code {exitCode}
          </div>
        ) : null}
      </div>
    </div>
  );
}
