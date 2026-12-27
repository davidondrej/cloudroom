import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount, type CloudRestore } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { sdk } from "@/lib/net/sdk";
import { inNativeApp, openUpgrade, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { limitDay } from "@/components/CloudQueue";

async function askForMoreUsage() {
  const response = await fetchWithAppSurface("/api/v1/cloudroom/account/more-usage", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const value = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new Error(value?.message ?? `The request for more usage failed (HTTP ${response.status}).`);
}

/** The next plan up at a cloud limit (docs/scopes/pricing.md). Ultra has none, so it only asks the team. */
export const UPGRADES: Record<string, { name: string; price: string }> = {
  free: { name: "Pro", price: "$50/mo" },
  pro: { name: "Super", price: "$150/mo" },
  super: { name: "Ultra", price: "$500/mo" },
};
/** One-click amounts of extra credits, in dollars. $1 buys 1,000 credits. */
const AMOUNTS = [20, 50, 100, 200];

/** Out of Cloud Credits, as a row in the chat where the work stopped (ADR 20261118-214337): one title with the day Cloud
 *  comes back, that the message waits for it, the next plan up, Local for free (David, 2026-11-26), then one-click
 *  amounts of extra credits (ADR 20261112-235440). An amount opens its checkout on the website, and "Other", plain text,
 *  opens the billing page. The upgrade is white, never lime (ADR 20261225-222023). Plans with no upgrade (Ultra, Business)
 *  can still ask the team. `launchCap` is Free's monthly cap on new cloud threads: extra credits lift it too (ADR
 *  20261124-160120). No buttons until the plan is known. `onRunLocal`, only while a message waits to start: stops it here
 *  and opens it in a new Local thread. */
export function CloudUsageLimitNotice({ launchCap = false, onRunLocal, className }: { launchCap?: boolean; onRunLocal?: () => void; className?: string }) {
  const ask = useMutation({ mutationFn: askForMoreUsage });
  const account = useCloudroomAccount().data;
  const plan = account?.plan ?? null;
  // The native app shows no plans or prices (App Review 3.1.3(f)); asking the team for more stays.
  const native = inNativeApp();
  const upgrade = plan && !native ? UPGRADES[plan] : undefined;
  const day = limitDay(account?.planUsage?.resetsAt);
  useUpgradePromptViewed(upgrade ? "limit_notice" : null);
  return (
    <div role="status" aria-label="Cloud usage limit" className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
          <Icon name="Cloud" className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
          {launchCap
            ? day ? `Free's 10 Cloud threads are used up until ${day}` : "You used Free's 10 Cloud threads"
            : day ? `You're out of Cloud Credits until ${day}` : "You're out of Cloud Credits"}
        </p>
        {onRunLocal && <p className="pl-7 text-sm text-muted-foreground">Your message is saved and runs when Cloud is back. Or run it on your computer now, for free.</p>}
      </div>
      {plan && (
        <div className="flex flex-wrap items-center gap-2 pl-7">
          {upgrade && (
            <Button type="button" size="sm" className={WHITE_BUTTON_CLASS} onClick={() => openUpgrade("limit_notice")}>
              Upgrade to {upgrade.name}<span className="font-normal opacity-70">{upgrade.price}</span>
            </Button>
          )}
          {onRunLocal && (
            <Button type="button" size="sm" variant="outline" onClick={onRunLocal}>
              <Icon name="Laptop" aria-hidden />Run it on Local<span className="font-normal opacity-70">free</span>
            </Button>
          )}
          {!native && <>
            <span className="px-1 text-sm text-muted-foreground">{upgrade ? "or add" : "Add credits"}</span>
            {AMOUNTS.map((usd) => (
              <Button key={usd} type="button" size="sm" variant="outline" aria-label={`Add $${usd} of credits`} onClick={() => openUpgrade("limit_notice_pack", usd * 1000)}>${usd}</Button>
            ))}
            <Button type="button" size="sm" variant="ghost" className="px-1 text-muted-foreground underline-offset-4 hover:bg-transparent hover:underline" onClick={() => openUpgrade("limit_notice_pack")}>Other</Button>
          </>}
          {!UPGRADES[plan] && (ask.isSuccess
            ? <p role="status" className="text-sm text-muted-foreground">Sent. The Cloudroom team will reach out to set up a quick call.</p>
            : <Button type="button" size="sm" variant="outline" disabled={ask.isPending} onClick={() => ask.mutate()}>Ask for more usage</Button>)}
        </div>
      )}
      {plan && !plan.startsWith("business") && !native && !launchCap && <p className="pl-7 text-sm text-muted-foreground">Keep auto top-up on when you pay, so your agents don't stop again.</p>}
      {ask.error && <p role="alert" className="pl-7 text-sm text-destructive">{ask.error.message}</p>}
    </div>
  );
}

/** During an outage (ADR 20261113-202742): continue from the thread's older copy instead of waiting. It asks once more,
 *  since newer work is lost. */
export function ContinueFromCopyButton({ threadId }: { threadId: string }) {
  const client = useQueryClient();
  const [sure, setSure] = useState(false);
  const pick = useMutation({
    mutationFn: () => sdk.cloudroom.continueFromCopy(threadId),
    onError: (error) => appToast.error(error.message),
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] }),
  });
  return (
    <button type="button" disabled={pick.isPending} onClick={() => sure ? pick.mutate() : setSure(true)} className="shrink-0 cursor-pointer text-foreground underline underline-offset-2 disabled:opacity-50">
      {pick.isPending ? "Moving…" : sure ? "Newer changes are lost. Continue?" : "Continue from copy"}
    </button>
  );
}

const WAKE_GRACE_MS = 3_000;
const STARTING_CAP_MS = 30_000;
const READY_FLASH_MS = 1_200;

type RestorePhase = "waking" | "loading" | "starting" | "ready";

const RESTORE_STEPS = ["Wake cloud", "Load files", "Start agent"] as const;

function RestoreSpinner() {
  return (
    <span aria-hidden className="block size-2.5 shrink-0 animate-spin">
      <svg viewBox="0 0 16 16">
        <circle cx="8" cy="8" r="5.8" fill="none" strokeWidth="1.6" className="stroke-foreground/12" />
        <circle cx="8" cy="8" r="5.8" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="10 38" className="stroke-muted-foreground/85" />
      </svg>
    </span>
  );
}

/** Right-aligned borderless neutral-gray 3-step trail (Wake cloud -> Load files -> Start agent) while a sleeping Cloud sandbox wakes (ADR 20261205-095438). */
export function CloudRestoreNotice({
  restore,
  awake,
  waking = false,
  agentStarting = false,
  waitingForSend,
}: {
  restore: CloudRestore | null;
  awake: boolean;
  waking?: boolean;
  agentStarting?: boolean;
  waitingForSend: boolean;
}) {
  const [waitingSlow, setWaitingSlow] = useState(false);
  const [startingTimedOut, setStartingTimedOut] = useState(false);
  const [phase, setPhase] = useState<RestorePhase | null>(null);

  const nextPhase: RestorePhase | null = restore && !awake
    ? "loading"
    : !phase
      ? (waitingSlow && !awake ? "waking" : null)
      : phase === "ready"
        ? "ready"
        : awake
          ? (agentStarting ? (startingTimedOut ? null : "starting") : "ready")
          : phase === "waking" && waitingSlow
            ? "waking"
            : null;
  if (nextPhase !== phase) setPhase(nextPhase);

  const waitGraceActive = (waking || waitingForSend) && !awake && !restore && nextPhase !== "loading" && nextPhase !== "starting";
  useEffect(() => {
    if (!waitGraceActive) return;
    const timer = window.setTimeout(() => setWaitingSlow(true), WAKE_GRACE_MS);
    return () => { window.clearTimeout(timer); setWaitingSlow(false); };
  }, [waitGraceActive]);

  useEffect(() => {
    if (nextPhase !== "starting") return;
    const timer = window.setTimeout(() => setStartingTimedOut(true), STARTING_CAP_MS);
    return () => { window.clearTimeout(timer); setStartingTimedOut(false); };
  }, [nextPhase]);

  useEffect(() => {
    if (nextPhase !== "ready") return;
    const timer = window.setTimeout(() => setPhase(null), READY_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [nextPhase]);

  if (!nextPhase) return null;

  const stepIndex = nextPhase === "waking" ? 0 : nextPhase === "loading" ? 1 : nextPhase === "starting" ? 2 : 3;
  const ready = stepIndex === 3;
  const detail = stepIndex === 1 && restore
    ? restore.state === "queued"
      ? (restore.queuePos && restore.queuePos > 1 ? `#${restore.queuePos} in queue` : "Queued")
      : restore.pct > 0 ? `${restore.pct}%` : null
    : null;

  return (
    <div
      role="status"
      aria-label="Workspace restore progress"
      className="ml-auto mr-3 flex min-h-6 w-fit max-w-[calc(100%-1.5rem)] items-center px-1.5 text-[11px] leading-none sm:mr-4"
    >
      <ol className="flex min-w-0 items-center gap-1.5">
        {RESTORE_STEPS.map((label, idx) => {
          const done = stepIndex > idx;
          const active = stepIndex === idx;
          const displayLabel = idx === 2 && ready ? "Ready" : label;
          return (
            <li key={label} className="flex shrink-0 items-center gap-1.5">
              {idx > 0 && (
                <Icon
                  name="ChevronRight"
                  aria-hidden
                  className={cn(
                    "size-2.5 shrink-0 transition-colors duration-300",
                    stepIndex >= idx ? "text-muted-foreground/35" : "text-muted-foreground/20",
                  )}
                />
              )}
              <span className="flex items-center gap-1">
                {done ? (
                  <Icon
                    name="Check"
                    aria-hidden
                    className={cn(
                      "size-2.5 shrink-0 transition-colors duration-300",
                      idx === 2 && ready ? "text-muted-foreground/85" : "text-muted-foreground/45",
                    )}
                  />
                ) : active ? (
                  <RestoreSpinner />
                ) : null}
                <span
                  className={cn(
                    "transition-colors duration-300",
                    done && (idx === 2 && ready ? "text-foreground/75" : "text-muted-foreground/45"),
                    !done && !active && "text-muted-foreground/30",
                  )}
                >
                  <Shine active={active}>{displayLabel}</Shine>
                </span>
                {idx === 1 && active && detail && (
                  <span className="tabular-nums text-subtle-foreground/70">{detail}</span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
