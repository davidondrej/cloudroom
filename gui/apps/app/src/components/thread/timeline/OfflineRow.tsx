import { useContext, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TimelineNonOperationSystemRow, TimelineRow } from "@cloudroom/server-contract";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useThread } from "@/hooks/queries/thread-queries";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { ThreadRunningContext } from "./CloudLoginRow";

const CHECK_MS = 5_000;
const BACK_MS = 2_000;
/** The app's Wi-Fi icon, from the dot outward. */
const WIFI = [
  "M12 18h.01",
  "M8.25 14.5C10.25 12.5 13.75 12.5 15.75 14.5",
  "M18.5 11.5C14.7324 8.16667 9.5 8.16667 5.5 11.5",
  "M2 8.5C8.31579 3.16669 15.6842 3.16668 22 8.49989",
];

type Offline = TimelineNonOperationSystemRow & { offline: "now" | "past" };

export function isOfflineRow(row: ThreadTimelineViewRow | TimelineRow | undefined): row is Offline {
  return row?.kind === "system" && row.systemKind !== "operation" && row.offline !== undefined;
}

/**
 * Whether the computer has no internet, asked for as long as the agent `waits`. The row only says that the agent gets no
 * answer, and its next try can be 40 seconds away. `undefined`: nobody knows yet.
 */
export function useNoInternet(
  row: ThreadTimelineViewRow | TimelineRow | undefined,
  waits: boolean,
): boolean | undefined {
  const now = isOfflineRow(row) && row.offline === "now";
  const { data, isError } = useQuery({
    queryKey: ["internet", now ? row.id : null],
    queryFn: () => callPluginRpc(fetch, "internet-watch", "online") as Promise<boolean>,
    enabled: now && waits,
    refetchInterval: CHECK_MS,
    retry: false,
  });
  if (!now) return undefined;
  // Without the plugin, the agent's word counts.
  return isError || (data === undefined ? undefined : !data);
}

/** One line for the whole time the agent had no internet (David, 2026-12-28, design 2 of 4). */
export function OfflineRow({ row, className }: { row: Offline; className?: string }) {
  const running = useContext(ThreadRunningContext);
  const queued = (useThread(row.threadId).data?.queuedMessageCount ?? 0) > 0;
  const waits = running || queued;
  const now = row.offline === "now";
  const noInternet = useNoInternet(row, waits) === true;
  // "Back online" is only for someone who saw the internet go.
  const [sawIt, setSawIt] = useState(false);
  if (noInternet && !sawIt) setSawIt(true);
  useEffect(() => {
    if (now || !sawIt) return;
    const timer = setTimeout(() => setSawIt(false), BACK_MS);
    return () => clearTimeout(timer);
  }, [now, sawIt]);
  // The internet works, so "Working..." says enough.
  if (now && waits && !noInternet && !sawIt) return null;

  // After a Stop it isn't back. And an agent that gave up for good stays "off".
  const state = now && (noInternet || !waits) ? "off" : sawIt && waits ? "back" : "past";
  const line = (
    <svg
      aria-hidden
      className={cn(
        "h-px min-w-0 flex-1 overflow-visible transition-colors duration-500",
        state === "off" ? "text-foreground/35" : state === "back" ? "text-success/60" : "text-foreground/12",
      )}
    >
      <line
        x2="100%"
        y1="0.5"
        y2="0.5"
        stroke="currentColor"
        strokeDasharray={state === "off" ? "4 5" : "9 0"}
        className="transition-[stroke-dasharray] duration-500 ease-out"
      />
    </svg>
  );
  return (
    <div
      role={state === "past" ? "separator" : "status"}
      title={row.detail ?? undefined}
      data-message-column=""
      className={cn("mt-4 flex min-h-7 w-full items-center gap-3 text-sm animate-in fade-in-0 duration-300", className)}
    >
      {line}
      <span
        key={state}
        className={cn(
          "flex items-center gap-2 animate-in fade-in-40 duration-200",
          state === "past" ? "text-xs text-muted-foreground" : "font-medium text-foreground",
        )}
      >
        {state === "past" ? null : (
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={cn("size-4 shrink-0", state === "back" ? "text-success" : "text-attention", state === "off" && waits && "wifi-search")}
          >
            {WIFI.map((d, index) => (
              <path key={d} d={d} strokeWidth={index === 0 ? 3.5 : undefined} style={{ animationDelay: `${index * 170}ms` }} />
            ))}
          </svg>
        )}
        {state === "past" ? row.title : state === "back" ? "Back online" : noInternet ? "No internet" : "Couldn't reach Claude"}
      </span>
      {line}
    </div>
  );
}
