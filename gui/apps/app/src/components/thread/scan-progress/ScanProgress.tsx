import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { HostPlatform } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { sdk } from "@/lib/sdk";

const LOOPS_PLUGIN_ID = "automations";
const DAYS = 91;
const BODY_HEIGHT = 108;
const COLLAPSE_SCROLL_PX = 140;

const counts = z.array(z.number()).catch([]);
const scanSchema = z.object({
  // "done": the scan posted its report, so later turns in its thread aren't the scan (#4220).
  stage: z.enum(["finding", "reading", "patterns", "done"]).catch("finding"),
  chats: z.number().catch(0),
  days: counts,
  read: counts,
  readers: z.number().catch(0),
  readersDone: z.number().catch(0),
  secrets: z.number().catch(0),
  // The Cyber scan shares this card: repos instead of chats (docs/scopes/cyber-scan.md).
  kind: z.enum(["workflow", "cyber"]).catch("workflow"),
  critical: z.number().catch(0),
  // Off macOS, collect.py skips computer checks; older scan metadata omits this field (#3758).
  computerChecks: z.boolean().optional().catch(undefined),
});
type Scan = z.output<typeof scanSchema>;

const STAGE_LABEL: Record<Scan["kind"], Record<Scan["stage"], string>> = {
  workflow: {
    finding: "finding your chats",
    reading: "reading your chats",
    patterns: "finding patterns",
    done: "done",
  },
  cyber: {
    finding: "checking your computer and repos",
    reading: "reviewing your repos",
    patterns: "writing your report",
    done: "done",
  },
};
const WAITING_TEXT: Record<Scan["kind"], [string, string, string]> = {
  workflow: [
    "Finding your chats",
    "Looking through 13 weeks on this computer",
    "Your chats are read in the cloud",
  ],
  cyber: [
    "Checking your computer",
    "And every repo active in the last 30 days",
    "Repos are cloned to the cloud",
  ],
};
const CYBER_REPOS_ONLY_WAITING_TEXT: [string, string, string] = [
  "Checking your repos",
  "Every repo active in the last 30 days",
  "Repos are cloned to the cloud",
];

function resolveCyberComputerChecks(
  saved: boolean | undefined,
  hostPlatform: HostPlatform | null | undefined,
): boolean {
  if (saved !== undefined) return saved;
  if (!hostPlatform || hostPlatform === "unknown") return true;
  return hostPlatform === "darwin";
}

const fmt = (n: number) => n.toLocaleString("en-US");

export function ScanProgress({ threadId }: { threadId: string }) {
  const { data: thread } = useThread(threadId, { refetchOnMount: false });
  // Workflow scans run Local only; a Cloud Loop run has no progress card to poll for.
  if (thread?.originPluginId !== LOOPS_PLUGIN_ID || thread.executionTarget === "cloud") return null;
  return (
    <ScanProgressLoader
      threadId={threadId}
      busy={thread.status === "starting" || thread.status === "active"}
    />
  );
}

function ScanProgressLoader({
  threadId,
  busy,
}: {
  threadId: string;
  busy: boolean;
}) {
  const { data } = useQuery({
    queryKey: ["workflow-scan-progress", threadId],
    queryFn: ({ signal }) =>
      sdk.threads.getPluginMetadata({
        threadId,
        pluginId: LOOPS_PLUGIN_ID,
        signal,
      }),
    refetchInterval: busy ? 3_000 : false,
  });
  const raw = data?.workflowScan;
  const scan =
    raw !== undefined &&
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw)
      ? scanSchema.parse(raw)
      : null;
  // Older Cyber scan threads didn't save `computerChecks`: fall back to the host's platform, not the viewer's browser.
  const primaryHostPlatform = useSystemConfig({
    enabled: scan?.kind === "cyber" && scan.computerChecks === undefined,
  }).data?.primaryHostPlatform;
  if (scan === null) return null;
  return (
    <ScanProgressCard
      scan={scan}
      busy={busy}
      computerChecks={resolveCyberComputerChecks(
        scan.computerChecks,
        primaryHostPlatform,
      )}
    />
  );
}

function useScrollCollapse() {
  const ref = useRef<HTMLDivElement>(null);
  const [collapse, setCollapse] = useState(0);
  useEffect(() => {
    let scroller = ref.current?.parentElement ?? null;
    while (
      scroller &&
      !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)
    ) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const element = scroller;
    const update = () =>
      setCollapse(
        Math.min(1, Math.max(0, element.scrollTop / COLLAPSE_SCROLL_PX)),
      );
    update();
    element.addEventListener("scroll", update, { passive: true });
    return () => element.removeEventListener("scroll", update);
  }, []);
  return { ref, collapse: collapse * collapse * (3 - 2 * collapse) };
}

function ScanProgressCard({
  scan,
  busy,
  computerChecks,
}: {
  scan: Scan;
  busy: boolean;
  computerChecks: boolean;
}) {
  const { ref, collapse } = useScrollCollapse();
  const read = scan.read.reduce((sum, n) => sum + n, 0);
  // A follow-up turn after the report keeps the card Done (#4220).
  const running = busy && scan.stage !== "done";
  const finished = scan.stage === "patterns" || scan.stage === "done";
  const cyber = scan.kind === "cyber";
  const stageLabel =
    cyber && !computerChecks && scan.stage === "finding"
      ? "checking your repos"
      : STAGE_LABEL[scan.kind][scan.stage];
  const waitingText =
    cyber && !computerChecks
      ? CYBER_REPOS_ONLY_WAITING_TEXT
      : WAITING_TEXT[scan.kind];
  const waiting = running && scan.chats === 0 && scan.stage === "finding";
  const status = waiting
    ? ""
    : running
      ? `${scan.readers ? Math.round((scan.readersDone / scan.readers) * 100) : 0}%`
      : finished
        ? "Done"
        : "Stopped";
  return (
    <div
      ref={ref}
      className="sticky top-2 z-20 px-2"
      style={{ marginBottom: BODY_HEIGHT * collapse }}
    >
      <div
        className="rounded-xl border border-border bg-background px-3.5"
        style={{
          paddingBlock: 14 - 5 * collapse,
          boxShadow: `0 10px 30px rgba(0,0,0,${0.45 * collapse})`,
        }}
      >
        <div className="flex h-5 items-center gap-2 text-xs">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              running || finished ? "bg-primary" : "bg-muted-foreground",
              running && "animate-pulse",
            )}
          />
          <span className="font-semibold text-foreground">
            {cyber ? "Cyber scan" : "Workflow scan"}
          </span>
          <span className="truncate text-muted-foreground">
            · {running ? stageLabel : finished ? "done" : "stopped"}
          </span>
          <span className="ml-auto flex items-center gap-3">
            <span
              className="flex items-center gap-3"
              style={{
                opacity: collapse,
                transform: `translateY(${(1 - collapse) * 6}px)`,
              }}
            >
              <Heatmap scan={scan} cell={4} gap={1} waiting={waiting} />
              {waiting ? null : (
                <span className="text-[12px] font-semibold text-foreground tabular-nums">
                  {cyber ? `${scan.readersDone}/${scan.readers}` : fmt(read)}
                </span>
              )}
            </span>
            <span className="text-muted-foreground tabular-nums">{status}</span>
          </span>
        </div>
        <div
          className="overflow-hidden"
          style={{
            height: BODY_HEIGHT * (1 - collapse),
            opacity: 1 - collapse * 1.4,
          }}
        >
          <div
            className="flex items-end gap-4 pt-3"
            style={{
              transform: `scale(${1 - 0.15 * collapse})`,
              transformOrigin: "top left",
            }}
          >
            <Heatmap scan={scan} cell={11} gap={3} waiting={waiting} />
            {waiting ? (
              <div className="min-w-0 pb-1">
                <div className="text-[17px] leading-none font-semibold text-foreground">
                  {waitingText[0]}
                </div>
                <div className="mt-2 text-[11px] text-muted-foreground">
                  {waitingText[1]}
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {waitingText[2]}
                </div>
              </div>
            ) : cyber ? (
              <div className="min-w-0 pb-0.5">
                <div className="text-[26px] leading-none font-semibold text-foreground tabular-nums">
                  {fmt(scan.chats)}
                  <span className="text-[15px] text-muted-foreground">
                    {" "}
                    repos
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {computerChecks
                    ? "checked, plus this computer"
                    : "checked · computer checks are Mac only"}
                </div>
                <div className="mt-2 text-[11px] text-muted-foreground tabular-nums">
                  <span className="text-primary">{scan.readersDone}</span>/
                  {scan.readers} cloud reviews ·{" "}
                  <span
                    className={
                      scan.critical ? "text-destructive-text" : undefined
                    }
                  >
                    {fmt(scan.critical)} critical
                  </span>
                </div>
              </div>
            ) : (
              <div className="min-w-0 pb-0.5">
                <div className="text-[26px] leading-none font-semibold text-foreground tabular-nums">
                  {scan.chats ? fmt(read) : "—"}
                  <span className="text-[15px] text-muted-foreground">
                    {" "}
                    / {scan.chats ? fmt(scan.chats) : "—"}
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  chats read across 13 weeks
                </div>
                <div className="mt-2 text-[11px] text-muted-foreground tabular-nums">
                  <span className="text-primary">{scan.readersDone}</span>/
                  {scan.readers} readers · {fmt(scan.secrets)} secrets masked
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const WAVE_KEYFRAMES =
  "@keyframes scan-progress-wave{0%,28%,100%{opacity:.07}11%{opacity:.6}}@media (prefers-reduced-motion:reduce){[data-scan-wave]{animation:none!important;opacity:.12}}";

function Heatmap({
  scan,
  cell,
  gap,
  waiting,
}: {
  scan: Scan;
  cell: number;
  gap: number;
  waiting: boolean;
}) {
  const max = Math.max(1, ...scan.days);
  if (waiting) {
    return (
      <div className="flex" style={{ gap }} aria-hidden>
        <style>{WAVE_KEYFRAMES}</style>
        {Array.from({ length: DAYS / 7 }, (_, week) => (
          <div key={week} className="flex flex-col" style={{ gap }}>
            {Array.from({ length: 7 }, (_, weekday) => (
              <span
                key={weekday}
                data-scan-wave=""
                className="rounded-[2px] bg-primary"
                style={{
                  width: cell,
                  height: cell,
                  opacity: 0.07,
                  animation: "scan-progress-wave 2.2s ease-in-out infinite",
                  animationDelay: `${week * 0.08 + weekday * 0.025}s`,
                }}
              />
            ))}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex" style={{ gap }} aria-hidden>
      {Array.from({ length: DAYS / 7 }, (_, week) => (
        <div key={week} className="flex flex-col" style={{ gap }}>
          {Array.from({ length: 7 }, (_, weekday) => {
            const day = week * 7 + weekday;
            const total = scan.days[day] ?? 0;
            const done = Math.min(total, scan.read[day] ?? 0);
            const level = Math.sqrt(total / max);
            const lit = total > 0 && done > 0;
            return (
              <span
                key={weekday}
                className={cn(
                  "rounded-[2px]",
                  lit ? "bg-primary" : "bg-foreground",
                )}
                style={{
                  width: cell,
                  height: cell,
                  opacity:
                    total === 0
                      ? 0.05
                      : lit
                        ? (0.3 + level * 0.7) * (done === total ? 1 : 0.45)
                        : 0.07 + level * 0.13,
                }}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}
