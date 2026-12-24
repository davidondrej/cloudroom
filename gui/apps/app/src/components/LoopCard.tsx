import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { useCreateThread } from "@/hooks/mutations/thread-runtime-mutations";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { fetchWithAppSurface, getAppSurface } from "@/lib/shell/surface";
import { useProviders } from "@/lib/plugins/sdk-hooks";
import {
  getRootComposeRoutePath,
  getThreadRoutePath,
} from "@cloudroom/client-core";

// Rotating top-right Loops discovery card (docs/scopes/corner-cards.md):
// Shown to active signed-in users (20+ manual messages & 2+ active days in last 14 days) with <3 active recurring
// loops. Randomly rotates across 3 animated designs ("top1", "repeat", "orbit"; "orbit" is 0-loop only).
// Clicking starts a Local thread that analyzes the user's last 14 days of manual prompts (Local + Cloud) and proposes
// the top 4 repetitive workflows to turn into a new agent Loop.
export type LoopCardVariant = "top1" | "repeat" | "orbit";

type LoopCardOffer =
  | { show: false }
  | { show: true; variant: LoopCardVariant; activeLoops: number };

/** Asks after Wrapped (20 s) and before Partner (25 s), matching its priority in CORNER_CARDS. */
const WAIT_MS = 22_000;

export const LOOP_DISCOVERY_PROMPT =
  "Analyze all of the manual user prompts I've sent over the past 14 days inside Cloudroom (both Local threads and Cloud threads, including archived ones — use `room-cli thread list --include-archived --all --fields id,title,projectId,executionTarget,updatedAt` and `room-cli thread log`).\n\n" +
  "Look for what is very repetitive: specific workflows or sequences of actions that would be ideal to turn into a new agent Loop.\n\n" +
  "Present me with the top 4 options for a new agent Loop we could create that would automate a small, meaningful part of my workflow. For each option, keep it short: what it does, how often it should run, and which project it fits. Don't create any loop until I pick one.";

const LOOP_CARD_CSS = `
@keyframes cr-lc-ripple {
  0%, 100% { opacity: 0.11; }
  22% { opacity: 0.42; }
  48% { opacity: 0.11; }
}
@keyframes cr-lc-ping {
  0% { transform: scale(1); opacity: 0.85; }
  75%, 100% { transform: scale(2.7); opacity: 0; }
}
@keyframes cr-lc-chip-1 {
  0%, 5% { opacity: 0; transform: translate(18px, -18px); }
  14%, 44% { opacity: 1; transform: translate(0, -18px); }
  56%, 100% { opacity: 0; transform: translate(0, 0) scale(0.92); }
}
@keyframes cr-lc-chip-2 {
  0%, 13% { opacity: 0; transform: translate(18px, 0); }
  22%, 44% { opacity: 1; transform: translate(0, 0); }
  56%, 100% { opacity: 0; transform: translate(0, 0) scale(0.92); }
}
@keyframes cr-lc-chip-3 {
  0%, 21% { opacity: 0; transform: translate(18px, 18px); }
  30%, 44% { opacity: 1; transform: translate(0, 18px); }
  56%, 100% { opacity: 0; transform: translate(0, 0) scale(0.92); }
}
@keyframes cr-lc-merged {
  0%, 48% { opacity: 0; transform: scale(0.9); }
  58%, 88% { opacity: 1; transform: scale(1); }
  96%, 100% { opacity: 0; transform: scale(0.96); }
}
@keyframes cr-lc-caption {
  0%, 58% { opacity: 0; transform: translateY(3px); }
  66%, 88% { opacity: 1; transform: translateY(0); }
  96%, 100% { opacity: 0; transform: translateY(0); }
}
@keyframes cr-lc-orbit {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  [data-loop-card-anim] { animation: none !important; }
  [data-loop-card-merged] { opacity: 1 !important; transform: none !important; }
  [data-loop-card-chip] { opacity: 0 !important; }
}
`;

// Design 1: tilted 10x7 grid with one pulsing lime square rippling across the rest.
const GRID_COLS = 10;
const GRID_ROWS = 7;
const LIME_COL = 5;
const LIME_ROW = 2;

function Top1Graphic() {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute -right-[16px] -bottom-[12px] flex origin-bottom-right -rotate-[14deg] flex-col gap-[3px]">
      {Array.from({ length: GRID_ROWS }, (_, row) => (
        <span key={row} className="flex gap-[3px]">
          {Array.from({ length: GRID_COLS }, (_, col) => {
            const isLime = row === LIME_ROW && col === LIME_COL;
            const dist = Math.hypot(col - LIME_COL, row - LIME_ROW);
            if (isLime) {
              return (
                <span key={col} className="relative flex size-[12px] items-center justify-center">
                  <span
                    data-loop-card-anim=""
                    className="absolute inset-0 rounded-[2.5px] border border-[#BFFF00]"
                    style={{ animation: "cr-lc-ping 3.6s cubic-bezier(0.2, 0.7, 0.2, 1) infinite" }}
                  />
                  <span className="size-[12px] rounded-[2.5px] bg-[#BFFF00] shadow-[0_0_12px_rgba(191,255,0,0.6)]" />
                </span>
              );
            }
            return (
              <span
                key={col}
                data-loop-card-anim=""
                className="size-[12px] rounded-[2.5px] bg-[#F5F0E1]"
                style={{
                  opacity: 0.11,
                  animation: "cr-lc-ripple 3.6s ease-out infinite",
                  animationDelay: `${Math.round(dist * 95)}ms`,
                }}
              />
            );
          })}
        </span>
      ))}
    </span>
  );
}

// Design 3: Mon/Tue/Wed "Review PRs" chips fold into one dark-and-lime "Review PRs · daily" loop chip.
function RepeatGraphic() {
  const chipBase =
    "absolute right-0 flex h-[24px] w-[124px] items-center justify-between rounded-[6px] border border-[#0a0a0a]/15 bg-[#fffdf6] px-2 font-mono text-[9.5px] text-[#0a0a0a] shadow-[0_2px_6px_rgba(0,0,0,.06)]";
  return (
    <span aria-hidden="true" className="pointer-events-none absolute right-4 bottom-5 flex h-[76px] w-[140px] flex-col items-end justify-center">
      <span className="relative flex h-[28px] w-full items-center justify-end">
        <span data-loop-card-anim="" data-loop-card-chip="" className={chipBase} style={{ animation: "cr-lc-chip-1 4s ease-in-out infinite" }}>
          <span className="text-[#0a0a0a]/45">Mon</span>
          <span className="font-semibold">Review PRs</span>
        </span>
        <span data-loop-card-anim="" data-loop-card-chip="" className={chipBase} style={{ animation: "cr-lc-chip-2 4s ease-in-out infinite" }}>
          <span className="text-[#0a0a0a]/45">Tue</span>
          <span className="font-semibold">Review PRs</span>
        </span>
        <span data-loop-card-anim="" data-loop-card-chip="" className={chipBase} style={{ animation: "cr-lc-chip-3 4s ease-in-out infinite" }}>
          <span className="text-[#0a0a0a]/45">Wed</span>
          <span className="font-semibold">Review PRs</span>
        </span>
        <span
          data-loop-card-anim=""
          data-loop-card-merged=""
          className="absolute right-0 flex h-[28px] items-center gap-1.5 rounded-[7px] bg-[#141414] px-2.5 font-mono text-[10px] font-semibold text-[#BFFF00] shadow-[0_6px_16px_rgba(0,0,0,.22)]"
          style={{ animation: "cr-lc-merged 4s ease-in-out infinite" }}
        >
          <Icon name="Repeat" className="size-3 shrink-0 text-[#BFFF00]" aria-hidden="true" />
          <span>Review PRs</span>
          <span className="font-normal text-[#F5F0E1]/60">daily</span>
        </span>
      </span>
      <span
        data-loop-card-anim=""
        data-loop-card-merged=""
        className="mt-2 font-mono text-[9.5px] tracking-[0.04em] text-[#0a0a0a]/55"
        style={{ animation: "cr-lc-caption 4s ease-in-out infinite" }}
      >
        3 threads → 1 loop
      </span>
    </span>
  );
}

// Design 4: the Loops page's own Orbit dial, empty, with a lime comet sweeping the outer ring.
const ORBIT_RINGS = [62, 53, 44, 35, 26];
const ORBIT_TICKS = 36;
const ORBIT_CENTER = 72;

function orbitArc(radius: number, fromDeg: number, toDeg: number): string {
  const rad = (deg: number) => ((deg - 90) * Math.PI) / 180;
  const x1 = ORBIT_CENTER + radius * Math.cos(rad(fromDeg));
  const y1 = ORBIT_CENTER + radius * Math.sin(rad(fromDeg));
  const x2 = ORBIT_CENTER + radius * Math.cos(rad(toDeg));
  const y2 = ORBIT_CENTER + radius * Math.sin(rad(toDeg));
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

function OrbitGraphic() {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute -right-[24px] -bottom-[14px] flex size-[154px] items-center justify-center">
      <svg viewBox="0 0 144 144" className="size-full overflow-visible">
        {ORBIT_RINGS.map((radius) =>
          Array.from({ length: ORBIT_TICKS }, (_, tick) => {
            const angle = (tick / ORBIT_TICKS) * 360;
            const rad = ((angle - 90) * Math.PI) / 180;
            const x1 = ORBIT_CENTER + (radius - 2.2) * Math.cos(rad);
            const y1 = ORBIT_CENTER + (radius - 2.2) * Math.sin(rad);
            const x2 = ORBIT_CENTER + (radius + 2.2) * Math.cos(rad);
            const y2 = ORBIT_CENTER + (radius + 2.2) * Math.sin(rad);
            return (
              <line
                key={`${radius}-${tick}`}
                x1={x1.toFixed(2)}
                y1={y1.toFixed(2)}
                x2={x2.toFixed(2)}
                y2={y2.toFixed(2)}
                stroke="#F5F0E1"
                strokeOpacity={0.14}
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            );
          }),
        )}
        <g
          data-loop-card-anim=""
          style={{
            transformOrigin: `${ORBIT_CENTER}px ${ORBIT_CENTER}px`,
            animation: "cr-lc-orbit 3.8s linear infinite",
          }}
        >
          {Array.from({ length: 14 }, (_, index) => (
            <path
              key={index}
              d={orbitArc(66, -(index + 1) * 5, -index * 5 + 0.5)}
              fill="none"
              stroke="#BFFF00"
              strokeWidth={2.4}
              strokeLinecap="round"
              strokeOpacity={0.85 * (1 - index / 14) ** 1.6}
            />
          ))}
          <circle cx={ORBIT_CENTER} cy={ORBIT_CENTER - 66} r={3.2} fill="#BFFF00" />
        </g>
      </svg>
      <span className="absolute flex flex-col items-center text-center leading-none">
        <span className="font-mono text-[19px] font-bold text-[#F5F0E1] tabular-nums">0</span>
        <span className="mt-1 font-mono text-[7.5px] tracking-[0.12em] text-[#F5F0E1]/50 uppercase">Runs a day</span>
      </span>
    </span>
  );
}

export function LoopCardView({
  variant,
  activeLoops,
  pending,
  className,
  style,
  onOpen,
  onClose,
}: {
  variant: LoopCardVariant;
  activeLoops: number;
  pending?: boolean;
  className?: string;
  style?: CSSProperties;
  onOpen: () => void;
  onClose: () => void;
}) {
  const isPaper = variant === "repeat";
  const eyebrow =
    variant === "top1"
      ? "Loops · Top 1%"
      : variant === "repeat"
        ? "Loops · Made from your work"
        : "Loops · Telemetry";
  const headline =
    variant === "top1" ? (
      <>
        The top 1%
        <br />
        run Loops.
      </>
    ) : variant === "repeat" ? (
      <>
        Done it twice?
        <br />
        Loop it.
      </>
    ) : (
      <>
        Zero loops
        <br />
        in orbit.
      </>
    );
  const cta =
    variant === "top1"
      ? activeLoops === 0
        ? "Create your first Loop"
        : "Find your next Loop"
      : variant === "repeat"
        ? "Find my Loops"
        : "Launch your first";

  return (
    <div
      data-testid="loop-card"
      data-variant={variant}
      style={style}
      className={cn(
        "relative h-[176px] w-[340px] overflow-hidden rounded-[10px] shadow-[0_18px_50px_rgba(0,0,0,.65),0_2px_8px_rgba(0,0,0,.5)]",
        isPaper
          ? "bg-[#F5F0E1] text-[#0a0a0a]"
          : "bg-[#0c0c0c] text-[#F5F0E1] ring-1 ring-[#F5F0E1]/15 ring-inset",
        className,
      )}
    >
      <style>{LOOP_CARD_CSS}</style>
      <button
        type="button"
        disabled={pending}
        onClick={onOpen}
        className="absolute inset-0 flex cursor-pointer flex-col px-4 pt-[26px] text-left outline-none disabled:cursor-default focus-visible:ring-2 focus-visible:ring-current focus-visible:ring-inset"
      >
        {variant === "top1" ? <Top1Graphic /> : variant === "repeat" ? <RepeatGraphic /> : <OrbitGraphic />}
        <span
          className={cn(
            "relative block font-mono text-[10px] tracking-[0.16em] uppercase",
            isPaper ? "text-[#0a0a0a]/65" : "text-[#BFFF00]",
          )}
        >
          {eyebrow}
        </span>
        <span className="relative mt-2 block text-[27px] leading-[1.05] font-extrabold tracking-[-0.045em]">
          {headline}
        </span>
        <span
          className={cn(
            "absolute bottom-4 left-4 flex h-8 items-center gap-[7px] rounded-[7px] px-3.5 text-[13px] font-semibold",
            isPaper ? "bg-[#0a0a0a] text-[#F5F0E1]" : "bg-[#BFFF00] text-[#0a0a0a]",
          )}
        >
          {pending ? (
            "Starting…"
          ) : (
            <>
              {cta}
              <Icon name="ArrowRight" className="size-3.5" aria-hidden="true" />
            </>
          )}
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        disabled={pending}
        onClick={onClose}
        className="absolute top-[22px] right-3 flex size-6 cursor-pointer items-center justify-center rounded hover:bg-current/10"
      >
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function LoopCard() {
  const navigate = useNavigate();
  const status = useCloudroomAccount().data;
  const accountId = status?.account?.id ?? null;
  const { providers } = useProviders();
  const defaultProviderId = useSystemConfig().data?.generalSettings.defaultProviderId ?? null;
  const { localHostId } = useHostDaemon();
  const { mutateAsync: createThread } = useCreateThread();
  const [waited, setWaited] = useState(false);
  const [dismissedAccount, setDismissedAccount] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const handled = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, []);

  const available = providers.filter((provider) => provider.available);
  const providerId =
    available.find((provider) => provider.id === defaultProviderId)?.id ??
    available.find((provider) => provider.id === "claude-code")?.id ??
    available.find((provider) => provider.id === "codex")?.id ??
    available[0]?.id ??
    null;

  const eligibleLocally =
    getAppSurface() === "desktop" &&
    waited &&
    Boolean(accountId) &&
    !status?.selfHosted &&
    providerId !== null &&
    localHostId !== null &&
    dismissedAccount !== accountId;

  const { data } = useQuery<LoopCardOffer>({
    queryKey: ["cloudroom-loop-card", accountId],
    enabled: eligibleLocally,
    staleTime: 10 * 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetchWithAppSurface("/api/v1/cloudroom/loop-card", { signal });
      return response.ok ? ((await response.json()) as LoopCardOffer) : { show: false };
    },
  });

  const variant = data?.show ? data.variant : null;
  const corner = useCorner("loop", eligibleLocally && variant ? variant : null, variant ?? undefined);
  useEffect(() => {
    if (!corner) handled.current = false;
  }, [corner]);

  if (!corner || !data?.show || !providerId || !localHostId) return null;

  const finish = (answer: "opened" | "closed") => {
    corner.answer(answer);
    if (accountId) setDismissedAccount(accountId);
  };

  const onClose = () => {
    if (handled.current || pending) return;
    handled.current = true;
    finish("closed");
  };

  const onOpen = async () => {
    if (handled.current || pending) return;
    handled.current = true;
    setPending(true);
    try {
      const thread = await createThread({
        projectId: PERSONAL_PROJECT_ID,
        providerId,
        title: data.activeLoops === 0 ? "Find my first Loop" : "Find my next Loop",
        input: [{ type: "text", text: LOOP_DISCOVERY_PROMPT, mentions: [] }],
        environment: { type: "host", hostId: localHostId, workspace: { type: "personal" } },
        requestId: crypto.randomUUID(),
      });
      finish("opened");
      void navigate(getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id }));
    } catch {
      finish("opened");
      appToast.error("Couldn't start the thread automatically — press send to run it.");
      void navigate(getRootComposeRoutePath(), {
        state: {
          focusPrompt: true,
          initialPrompt: LOOP_DISCOVERY_PROMPT,
          replaceInitialPrompt: true,
          executionTarget: "local",
        },
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <LoopCardView
      variant={data.variant}
      activeLoops={data.activeLoops}
      pending={pending}
      className={corner.className}
      style={corner.style}
      onOpen={() => void onOpen()}
      onClose={onClose}
    />
  );
}
