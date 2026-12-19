import { useState } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { ExpandablePanel } from "@/components/ui/disclosure.js";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import { timelineRowHeaderClassName } from "./TimelineRowHeader.js";

// The header a loop puts on each prompt it sends: Local (gui/plugins/automations/src/run.ts; older ones have no
// name) or Cloud (web/lib/automations.ts).
const HEADER =
  /^\[(?:room-cli automation due:([^\s\]"]+)(?: "(.+?)")?|Cloudroom automation "(.+?)" due: ?([^\s\]]+))\]\s*/;

/** `room-cli wake` names a loop after its prompt's first characters, cut mid-sentence. This is that whole sentence. */
function wakeName(name: string, prompt: string) {
  const start = name.slice("Wake: ".length);
  const at = prompt.indexOf(start.replace(/…$/, ""));
  return (at < 0 ? start : prompt.slice(at)).split(/[.!?](?=\s|$)|\n/, 1)[0]!;
}

/** The loop that sent this message, or null when a person wrote it. */
export function loopRun(text: string) {
  const match = HEADER.exec(text);
  if (match === null) return null;
  const body = text.slice(match[0].length).trim();
  // Core's own loops end in the computer and session they are for.
  const name = (match[2] ?? match[3] ?? body.split("\n", 1)[0]!.slice(0, 80)).replace(/( · [0-9a-f]{12})? · cr_\w+$/, "");
  return {
    id: match[1] ?? match[4]!,
    cloud: match[1] === undefined,
    name: name.startsWith("Wake: ") ? wakeName(name, body) : name,
    body,
  };
}

/** A loop's prompt as one quiet gray line, so it doesn't look like the user wrote it. Click shows what it sent. */
export function LoopRunMarker({
  run,
  createdAt,
}: {
  run: NonNullable<ReturnType<typeof loopRun>>;
  createdAt: number;
}) {
  const [open, setOpen] = useState(false);
  const date = new Date(createdAt);
  const time = date.toLocaleString(undefined, {
    ...(date.toDateString() === new Date().toDateString()
      ? {}
      : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });

  return (
    <div className="w-full pt-3" data-message-column="">
      <ExpandablePanel
        isExpanded={open}
        onToggle={() => setOpen(!open)}
        headerToneClass="text-subtle-foreground transition-colors hover:text-muted-foreground focus-visible:text-muted-foreground"
        headerClassName={timelineRowHeaderClassName("default")}
        summaryContentClassName="min-w-0"
        summaryContent={
          <span
            className="flex items-center gap-2"
            title={open ? "Hide what the loop sent" : "Show what the loop sent"}
          >
            <Icon
              name="Repeat"
              className="size-3.5 shrink-0 opacity-80"
              aria-hidden="true"
            />
            <span className="shrink-0 text-foreground">Loop</span>
            <span className="min-w-0 max-w-md truncate">{run.name}</span>
            <span className="shrink-0 tabular-nums opacity-55">{time}</span>
          </span>
        }
      >
        <div className="mt-2 rounded-xl bg-surface-recessed px-4 py-3 text-sm">
          <MarkdownPreview content={run.body} />
          {/* Not --border: the Default theme tints it lime. */}
          <div className="mt-3 border-t border-foreground/10 pt-2 text-xs text-muted-foreground/70">
            {run.cloud ? "Cloud" : "Local"} loop ·{" "}
            <span className="font-mono">{run.id}</span> · sent {time}
          </div>
        </div>
      </ExpandablePanel>
    </div>
  );
}
