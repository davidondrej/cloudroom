import { useMemo, useState, type CSSProperties } from "react";
import { EXPERIMENT_TAG, type ThreadListEntry } from "@cloudroom/domain";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { durationToCompactString } from "@cloudroom/thread-view";
import { LiveDurationText } from "@/components/thread/timeline/LiveDurationText";
import { useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { HeightTransition } from "@/components/ui/height-transition";
import { useStopThread } from "@/hooks/mutations/thread-runtime-mutations";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

/** In the order the progress strip fills. */
const STATES = ["done", "failed", "waiting", "working"] as const;
type SubagentState = (typeof STATES)[number];

interface Subagent {
  thread: ThreadListEntry;
  state: SubagentState;
  startedAt: number;
  /** Null while it works. */
  finishedAt: number | null;
}

const STATE_LABEL: Record<SubagentState, string> = {
  working: "working",
  waiting: "needs you",
  done: "done",
  failed: "failed",
};

const CELL_CLASS: Record<SubagentState, string> = {
  done: "bg-primary",
  failed: "bg-destructive",
  waiting: "bg-warning",
  working: "bg-primary/25",
};

/** Up to here the line names its agents. Above it, a progress strip. */
const MAX_NAMED = 4;

const FOCUS_CLASS =
  "focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none";

/** Clockwise orbit place of each 2x2 cell, in grid order (TL, TR, BL, BR). */
const ORBIT = [0, 1, 3, 2];

const plural = (count: number) => (count === 1 ? "agent" : "agents");
const isLive = ({ finishedAt }: Subagent) => finishedAt === null;

/**
 * From the thread's own status: it only turns `idle` or `error` once the agent
 * has really stopped. The runtime display status also reports "its computer is
 * offline" as not running, which is not finished.
 */
function toSubagent(thread: ThreadListEntry): Subagent {
  const { status, createdAt, latestAttentionAt, updatedAt } = thread;
  const state = thread.hasPendingInteraction
    ? "waiting"
    : status === "error"
      ? "failed"
      : status === "idle"
        ? "done"
        : "working";
  const live = state === "waiting" || state === "working";
  // `latestAttentionAt` moves when a turn ends, so a working agent that has one was woken again: count this turn only.
  // Not for an idle one that waits for the user: on phones, asking moves it too.
  const wokenAgain =
    live && status !== "idle" && latestAttentionAt > createdAt;
  return {
    thread,
    state,
    startedAt: wokenAgain ? updatedAt : createdAt,
    finishedAt: live ? null : latestAttentionAt,
  };
}

/**
 * The agents at work, and the ones that finished since the oldest of them began.
 * A long thread has many from earlier jobs: those never count as progress.
 * Empty once nobody works.
 */
export function currentSubagents(
  childThreads: readonly ThreadListEntry[],
): Subagent[] {
  const all = childThreads
    .filter((thread) => thread.originKind === null)
    .map(toSubagent);
  const live = all.filter(isLive);
  if (live.length === 0) return [];
  const since = Math.min(...live.map((agent) => agent.startedAt));
  return all
    .filter(
      ({ startedAt, finishedAt }) =>
        finishedAt === null ||
        // Stopped before it ever finished a turn: neither done nor failed.
        (finishedAt > startedAt && finishedAt >= since),
    )
    .sort((a, b) => a.thread.createdAt - b.thread.createdAt);
}

const threadHref = ({ thread }: Subagent) =>
  getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id });

/** The title with @mentions shown as names, like the header and sidebar. */
const useSubagentName = ({ thread }: Subagent) =>
  useThreadTitleDisplayText(getThreadDisplayTitle(thread));

function SubagentName({ agent }: { agent: Subagent }) {
  return <>{useSubagentName(agent)}</>;
}

function SubagentGrid({ offset = 0 }: { offset?: number }) {
  return (
    <span className="subagent-grid" aria-hidden>
      {ORBIT.map((n, index) => (
        <i
          key={index}
          style={{ "--n": n, "--o": `${offset}ms` } as CSSProperties}
        />
      ))}
    </span>
  );
}

function StateMark({ agent, index }: { agent: Subagent; index: number }) {
  const { state, thread } = agent;
  if (state === "working" && thread.originPluginId !== EXPERIMENT_TAG) {
    return <SubagentGrid offset={index * 350} />;
  }
  return (
    <span className="flex size-[13px] shrink-0 items-center justify-center">
      {state === "working" ? (
        <Icon
          name="Beaker"
          aria-label="Experiment"
          className="size-3.5 shrink-0 motion-safe:animate-pulse"
        />
      ) : (
        <Icon
          name={
            state === "waiting"
              ? "AlertCircle"
              : state === "failed"
                ? "CircleX"
                : "CircleCheck"
          }
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            state === "waiting"
              ? "text-warning-text"
              : state === "failed"
                ? "text-destructive-text"
                : "text-primary-text",
          )}
        />
      )}
    </span>
  );
}

function RowMeta({ agent, open }: { agent: Subagent; open: boolean }) {
  const { state, startedAt, finishedAt, thread } = agent;
  if (state === "waiting" || state === "failed") {
    return (
      <span
        className={
          state === "waiting" ? "text-warning-text" : "text-destructive-text"
        }
      >
        {STATE_LABEL[state]}
      </span>
    );
  }
  if (finishedAt !== null) {
    return <>{durationToCompactString(finishedAt - startedAt)}</>;
  }
  if (thread.runtime.displayStatus === "waiting-for-host") {
    return <span title="Waiting for its computer">offline</span>;
  }
  // A folded list has no clock to run.
  return open ? <LiveDurationText startedAt={startedAt} /> : null;
}

function SubagentRow({
  agent,
  index,
  open,
}: {
  agent: Subagent;
  index: number;
  open: boolean;
}) {
  const name = useSubagentName(agent);
  return (
    <RouteAnchor
      href={threadHref(agent)}
      aria-label={`${name}, ${STATE_LABEL[agent.state]}`}
      className={cn(
        "flex h-[26px] min-w-0 items-center gap-2 rounded-md px-2 text-[13px] transition-colors hover:bg-foreground/5 pointer-coarse:h-9",
        FOCUS_CLASS,
      )}
    >
      <StateMark agent={agent} index={index} />
      <span
        title={name}
        className={cn(
          "min-w-0 flex-1 truncate",
          isLive(agent) ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {name}
      </span>
      <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">
        <RowMeta agent={agent} open={open} />
      </span>
    </RouteAnchor>
  );
}

/** One cell per agent, filling from the left. A crowd's cells touch, so the strip keeps its width. */
function ProgressStrip({ agents }: { agents: readonly Subagent[] }) {
  const cells = STATES.flatMap((state) =>
    agents.filter((agent) => agent.state === state),
  );
  return (
    <span
      aria-hidden
      className={cn(
        "hidden max-w-60 min-w-0 overflow-hidden rounded-[1.5px] @md:flex",
        cells.length <= 40 && "gap-[2px]",
      )}
      style={{ width: cells.length * 10 }}
    >
      {cells.map(({ state }, index) => (
        <span
          key={index}
          className={cn(
            "h-1.5 min-w-0 flex-1 transition-colors duration-300",
            cells.length <= 40 && "rounded-[1.5px]",
            CELL_CLASS[state],
          )}
        />
      ))}
    </span>
  );
}

function Summary({ agents }: { agents: readonly Subagent[] }) {
  const count = (state: SubagentState) =>
    agents.filter((agent) => agent.state === state).length;
  const working = count("working");
  const waiting = count("waiting");
  const failed = count("failed");
  const done = count("done");
  const live = agents.filter(isLive);
  return (
    <>
      {working > 0 ? (
        <>
          <SubagentGrid />
          <span className="shrink-0 text-muted-foreground tabular-nums">
            <Shine active>{`${working} ${plural(working)} working`}</Shine>
          </span>
        </>
      ) : (
        <>
          <StateMark agent={live[0]!} index={0} />
          <span className="shrink-0 text-warning-text">
            {`${waiting} ${plural(waiting)} ${waiting === 1 ? "needs" : "need"} you`}
          </span>
        </>
      )}
      {agents.length > MAX_NAMED ? (
        <ProgressStrip agents={agents} />
      ) : (
        <span className="min-w-0 truncate text-subtle-foreground">
          {live.map((agent, index) => (
            <span key={agent.thread.id}>
              {index > 0 ? ", " : null}
              <SubagentName agent={agent} />
            </span>
          ))}
        </span>
      )}
      <span className="flex shrink-0 gap-2 text-xs text-subtle-foreground tabular-nums empty:hidden">
        {working > 0 && waiting > 0 ? (
          <span className="text-warning-text">
            {waiting} {waiting === 1 ? "needs" : "need"} you
          </span>
        ) : null}
        {failed > 0 ? (
          <span className="text-destructive-text">{failed} failed</span>
        ) : null}
        {done > 0 ? (
          // A narrow line keeps its room for what needs the user.
          <span className={cn(waiting + failed > 0 && "hidden @md:inline")}>
            {done} done
          </span>
        ) : null}
      </span>
    </>
  );
}

function StopAll({
  agents,
  className,
}: {
  agents: readonly Subagent[];
  className: string;
}) {
  const stopThread = useStopThread();
  // Also one that is stopping: a stop its computer never confirmed stays there until you try again.
  const stoppable = agents.filter(isLive);
  if (stoppable.length === 0) return null;
  return (
    <button
      type="button"
      onClick={() => {
        for (const { thread } of stoppable) stopThread.mutate(thread.id);
      }}
      className={cn(
        "shrink-0 rounded-md border border-border px-1.5 py-px text-xs text-muted-foreground transition-[color,opacity] hover:text-foreground",
        FOCUS_CLASS,
        className,
      )}
    >
      {stoppable.length === 1 ? "Stop" : "Stop all"}
    </button>
  );
}

const ON_HOVER_CLASS =
  "ml-auto opacity-0 group-hover/subagents:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100";

const LINE_CLASS = cn(
  "flex min-h-7 min-w-0 items-center gap-2 rounded-md text-left text-sm",
  FOCUS_CLASS,
);

function LineBody({
  agents,
  sentAt,
}: {
  agents: readonly Subagent[];
  sentAt: number;
}) {
  const [open, setOpen] = useState(false);
  // Your message and its reply get the room. The main agent waking by itself never folds a list you read.
  const [foldedFor, setFoldedFor] = useState(sentAt);
  if (sentAt !== foldedFor) {
    setFoldedFor(sentAt);
    setOpen(false);
  }
  // Nothing to unfold for one agent: its line opens it.
  if (agents.length === 1) {
    return (
      <div className="flex items-center gap-2 px-2">
        <RouteAnchor
          href={threadHref(agents[0]!)}
          data-subagent-line=""
          className={LINE_CLASS}
        >
          <Summary agents={agents} />
        </RouteAnchor>
        <StopAll agents={agents} className={ON_HOVER_CLASS} />
      </div>
    );
  }
  return (
    <>
      <div className="flex items-center gap-2 px-2">
        <button
          type="button"
          data-subagent-line=""
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={LINE_CLASS}
        >
          <Summary agents={agents} />
          <Icon
            name="ChevronDown"
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
              open && "rotate-180",
            )}
          />
        </button>
        <StopAll
          agents={agents}
          className={cn(ON_HOVER_CLASS, "hidden @md:block")}
        />
      </div>
      <div inert={!open}>
        <HeightTransition visible={open}>
          {/* In the order they started, so nobody changes place when one finishes. */}
          <div
            className={cn(
              "grid max-h-80 gap-x-1 overflow-y-auto pt-1",
              agents.length > 3 && "@md:grid-cols-2",
              agents.length > 10 && "@2xl:grid-cols-3",
            )}
          >
            {agents.map((agent, index) => (
              <SubagentRow
                key={agent.thread.id}
                agent={agent}
                index={index}
                open={open}
              />
            ))}
          </div>
          {/* A narrow line has no room for it. */}
          <StopAll agents={agents} className="mx-2 mt-1.5 @md:hidden" />
        </HeightTransition>
      </div>
    </>
  );
}

/**
 * Always the chat's last line while subagents work, also below "Working..." and
 * a message the user just sent. Gone once every subagent is back
 * (docs/scopes/sidebar.md).
 */
export function SubagentLine({
  childThreads,
  sentAt,
}: {
  childThreads: readonly ThreadListEntry[];
  /** When the user last sent a message here: an open list folds. */
  sentAt: number;
}) {
  const agents = useMemo(() => currentSubagents(childThreads), [childThreads]);
  // The last group stays drawn while the line fades out.
  const [shown, setShown] = useState(agents);
  if (agents.length > 0 && agents !== shown) setShown(agents);
  if (shown.length === 0) return null;
  const visible = agents.length > 0;
  return (
    <div className="w-full" data-message-column="" inert={!visible}>
      <HeightTransition visible={visible}>
        <div className="group/subagents @container pt-3">
          {/* Folds once everyone is back: no hidden clocks, and the next job starts folded. */}
          <LineBody agents={shown} sentAt={visible ? sentAt : -1} />
        </div>
      </HeightTransition>
    </div>
  );
}
