import type { CSSProperties } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import type { TimelineTitle } from "@cloudroom/thread-view";
import { useThreadProvider } from "../../thread-provider-context.js";
import { ExpandableTimelineRow, TimelineTitleView } from "../work/row-chrome.js";
import {
  LiveDurationText,
  TimelineReasoningDetail,
  TimelineStatusIndicator,
} from "./status-widgets.js";

const ROW_HEADER_CLASS = "min-h-7 items-center";

/** Nine cells by row and column; `.working-grid` and `.harness-spinner` in theme.css place and time them. */
const GRID_CELLS = Array.from({ length: 9 }, (_, i) => (
  <i
    key={i}
    style={{ "--r": Math.floor(i / 3), "--c": i % 3 } as CSSProperties}
  />
));

interface HarnessSpinnerSpec {
  frames: number;
  frameMs: number;
  /** A hex color, or the theme's "foreground" or "primary". */
  color: string;
  mode: "mask" | "color";
  /** The cubes take the logo's color instead of lime. */
  cubes?: "logo";
}

/**
 * One 28px-per-frame strip per harness, keyed by file name: `acp-` provider ids drop the prefix.
 * No strip means the default 3x3 grid. New harnesses get the grid until David approves a custom strip.
 */
const STRIP_URLS = import.meta.glob<string>(
  "../../../../assets/working-spinners/*.png",
  { eager: true, import: "default" },
);
const STRIP_SPECS = import.meta.glob<HarnessSpinnerSpec>(
  "../../../../assets/working-spinners/*.json",
  { eager: true, import: "default" },
);

function lookupSpinner(providerId: string | null) {
  if (!providerId) return null;
  const key = `../../../../assets/working-spinners/${providerId.replace(/^acp-/, "")}`;
  const url = STRIP_URLS[`${key}.png`];
  const spec = STRIP_SPECS[`${key}.json`];
  return url && spec ? { url, ...spec } : null;
}

function WorkingSpinner() {
  const spec = lookupSpinner(useThreadProvider().providerId);
  const baseGrid = <span className="working-grid">{GRID_CELLS}</span>;
  if (!spec) return baseGrid;

  const vars = {
    "--spinner-url": `url("${spec.url}")`,
    "--spinner-frames": spec.frames,
    "--spinner-duration": `${spec.frames * spec.frameMs}ms`,
    "--spinner-color": spec.color.startsWith("#")
      ? spec.color
      : `var(--${spec.color})`,
  } as CSSProperties;

  return (
    <span
      className="harness-fusion"
      data-color={spec.color}
      data-cubes={spec.cubes}
      data-mode={spec.mode}
      style={vars}
    >
      {baseGrid}
      <span className="harness-spinner">
        <b />
        {GRID_CELLS}
      </span>
    </span>
  );
}

export function TimelineWorkingIndicator({
  label,
  isThinking = false,
  details,
  reasoningId,
  liveThinking = false,
  shimmer = true,
  startedAt,
}: {
  label?: string;
  isThinking?: boolean;
  details?: string;
  reasoningId?: string;
  /** Opens the thought, and leaves it open or closed for the next ones too. */
  liveThinking?: boolean;
  shimmer?: boolean;
  /** Adds a ticking timer. */
  startedAt?: number;
}) {
  const text = label ?? (isThinking ? "Thinking…" : "Working...");
  const hasDetailText = Boolean(details?.trim());

  if (isThinking || hasDetailText) {
    const title: TimelineTitle = {
      segments: [{ text, em: false, shimmer, truncate: true }],
      decorations:
        startedAt === undefined
          ? []
          : [{ kind: "duration", startedAt, completedAt: null, em: false }],
      tone: "default",
      action: null,
      plain: text,
    };
    return (
      <div className="mt-4">
        <ExpandableTimelineRow
          reasoningExpansionKey={liveThinking ? "live-thinking" : reasoningId}
          autoExpanded={liveThinking}
          expandable={hasDetailText}
          headerClassName={ROW_HEADER_CLASS}
          title={title}
          titleContent={
            shimmer ? (
              <>
                <WorkingSpinner />
                <TimelineTitleView title={title} />
              </>
            ) : undefined
          }
          renderBody={() => (
            <TimelineReasoningDetail text={details ?? ""} live={liveThinking} />
          )}
        />
      </div>
    );
  }

  return (
    <TimelineStatusIndicator
      className={cn("mt-4 flex", ROW_HEADER_CLASS)}
      label={
        shimmer ? (
          <span className="flex items-center gap-1.5">
            <WorkingSpinner />
            <Shine active>{text}</Shine>
            {startedAt !== undefined ? (
              <span className="tabular-nums">
                <LiveDurationText startedAt={startedAt} />
              </span>
            ) : null}
          </span>
        ) : (
          text
        )
      }
    />
  );
}
