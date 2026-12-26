import { useState } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useThreadProvider } from "@/components/thread/thread-provider-context.js";
import { ExpandablePanel } from "@/components/ui/disclosure.js";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import { rowTime } from "./LoopRunMarker.js";
import { LogoIcon, useAgentOf } from "./PlanLimitRow.js";

/** What RepoSync told the agent (core/src/workspace/repo_sync.rs), or null for any other message. */
export function repoSyncNote(text: string): string | null {
  return /^\[Cloudroom\] (?:GitHub refused )?RepoSync/.test(text)
    ? text.slice("[Cloudroom] ".length)
    : null;
}

/** The note in one line. A push conflict, the usual one, gets a few words; any other starts with what went wrong. */
const subject = (note: string) =>
  note
    .replace(
      /^RepoSync could not push \S+ to `(.+?)`: your commits conflict.*/s,
      "Fix a push conflict on $1",
    )
    .replace(/^RepoSync (.)/, (_, first: string) => first.toUpperCase())
    .replaceAll("`", "");

/** RepoSync's note to the agent as one lit row, from → to, so it doesn't look like the user wrote it (David, 2026-12-26,
 *  design 2 of 5). Click shows the whole note. */
export function RepoSyncRow({
  note,
  createdAt,
}: {
  note: string;
  createdAt: number;
}) {
  const [open, setOpen] = useState(false);
  const agentOf = useAgentOf();
  const { providerId } = useThreadProvider();
  const agent = providerId === null ? null : agentOf(providerId);
  return (
    <div className="w-full py-1" data-message-column="">
      <ExpandablePanel
        isExpanded={open}
        onToggle={() => setOpen(!open)}
        headerToneClass="text-foreground"
        headerClassName="flex w-full rounded-md bg-linear-to-r from-warning/20 via-warning/6 via-55% to-transparent py-2 pl-2.5 pr-3 leading-relaxed"
        summaryContentClassName="flex min-w-0 flex-1 flex-wrap items-center gap-x-3.5"
        summaryContent={
          <>
            <span className="flex shrink-0 items-center gap-2 font-semibold">
              <span className="flex items-center gap-2 text-warning-text">
                <Icon name="GitMerge" className="size-[15px]" aria-hidden />
                RepoSync
              </span>
              {agent ? (
                <>
                  <Icon
                    name="ArrowRight"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                  <LogoIcon logo={agent} className="size-3.5" />
                  {agent.name}
                </>
              ) : null}
            </span>
            <span className="min-w-48 flex-1 truncate text-muted-foreground">
              {subject(note)}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground/60">
              {rowTime(createdAt)}
            </span>
          </>
        }
      >
        <div className="mt-2 rounded-xl bg-surface-recessed px-4 py-3 text-sm">
          <MarkdownPreview content={note} />
        </div>
      </ExpandablePanel>
    </div>
  );
}
