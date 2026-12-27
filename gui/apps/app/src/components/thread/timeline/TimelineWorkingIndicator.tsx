import type { CSSProperties } from "react";
import type { TimelineTitle } from "@cloudroom/thread-view";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { ExpandableTimelineRow } from "./ExpandableTimelineRow.js";
import { LiveDurationText } from "./LiveDurationText.js";
import { TimelineReasoningDetail } from "./TimelineReasoningDetail.js";
import { TimelineStatusIndicator } from "./TimelineStatusIndicator.js";
import { TimelineTitleView } from "./TimelineTitleView.js";
import { useThreadProvider } from "../thread-provider-context.js";

const INDICATOR_HEADER_CLASS_NAME = "min-h-7 items-center";

/** Nine cells by row and column; `.working-grid` and `.harness-spinner` in theme.css place and time them. */
const CELLS = Array.from({ length: 9 }, (_, index) => (
  <i key={index} style={{ "--r": Math.floor(index / 3), "--c": index % 3 } as CSSProperties} />
));

interface SpinnerMeta {
  frames: number;
  frameMs: number;
  color: string;
  mode: "mask" | "color";
}

/**
 * One 28px-per-frame strip per harness, keyed by file name: `acp-` provider ids drop the prefix.
 * No strip means the default 3x3 grid. New harnesses get the grid until David approves a custom strip.
 */
const SPINNER_URLS = import.meta.glob<string>("../../../assets/working-spinners/*.png", { eager: true, import: "default" });
const SPINNER_META = import.meta.glob<SpinnerMeta>("../../../assets/working-spinners/*.json", { eager: true, import: "default" });

function spinnerFor(providerId: string | null) {
  const slug = providerId?.replace(/^acp-/, "");
  const base = `../../../assets/working-spinners/${slug}`;
  const url = SPINNER_URLS[`${base}.png`];
  const meta = SPINNER_META[`${base}.json`];
  return url && meta ? { url, ...meta } : null;
}

function WorkingIcon() {
  const spinner = spinnerFor(useThreadProvider().providerId);
  const grid = <span className="working-grid">{CELLS}</span>;
  if (!spinner) return grid;
  const style = {
    "--spinner-url": `url("${spinner.url}")`,
    "--spinner-frames": spinner.frames,
    "--spinner-duration": `${spinner.frames * spinner.frameMs}ms`,
    "--spinner-color": spinner.color === "foreground" ? "var(--foreground)" : spinner.color,
  } as CSSProperties;
  return (
    <span className="harness-fusion" style={style}>
      {grid}
      <span className="harness-spinner" data-mode={spinner.mode}>
        <b />
        {CELLS}
      </span>
    </span>
  );
}

interface TimelineWorkingIndicatorProps {
  label?: string;
  isThinking?: boolean;
  details?: string;
  reasoningId?: string;
  shimmer?: boolean;
  /** Adds a ticking timer. */
  startedAt?: number;
}

export function TimelineWorkingIndicator({
  label,
  isThinking = false,
  details,
  reasoningId,
  shimmer = true,
  startedAt,
}: TimelineWorkingIndicatorProps) {
  const resolvedLabel = label ?? (isThinking ? "Thinking…" : "Working...");
  const hasDetails = (details?.trim().length ?? 0) > 0;

  if (isThinking || hasDetails) {
    const title: TimelineTitle = {
      segments: [{ text: resolvedLabel, em: false, shimmer, truncate: true }],
      decorations:
        startedAt === undefined
          ? []
          : [{ kind: "duration", startedAt, completedAt: null, em: false }],
      tone: "default",
      action: null,
      plain: resolvedLabel,
    };
    return (
      <div className="mt-4">
        <ExpandableTimelineRow
          reasoningExpansionKey={reasoningId}
          expandable={hasDetails}
          headerClassName={INDICATOR_HEADER_CLASS_NAME}
          title={title}
          titleContent={
            shimmer ? (
              <>
                <WorkingIcon />
                <TimelineTitleView title={title} />
              </>
            ) : undefined
          }
          renderBody={() => <TimelineReasoningDetail text={details ?? ""} />}
        />
      </div>
    );
  }

  return (
    <TimelineStatusIndicator
      label={
        shimmer ? (
          <span className="flex items-center gap-1.5">
            <WorkingIcon />
            <Shine active>{resolvedLabel}</Shine>
            {startedAt === undefined ? null : (
              <span className="tabular-nums">
                <LiveDurationText startedAt={startedAt} />
              </span>
            )}
          </span>
        ) : (
          resolvedLabel
        )
      }
      className={cn("mt-4 flex", INDICATOR_HEADER_CLASS_NAME)}
    />
  );
}
