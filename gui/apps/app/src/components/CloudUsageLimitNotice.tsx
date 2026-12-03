import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import {
  PROMPT_STACK_CARD_ROW_HEIGHT,
  PROMPT_STACK_INLAY_SEGMENT_CLASS,
  PromptStackCard,
} from "@/components/promptbox/banner/PromptStackCard";
import { useCloudroomAccount, type CloudDisk, type CloudRestore } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { sdk } from "@/lib/sdk";
import { openUpgrade, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { limitDay } from "@/components/CloudQueue";

async function askForMoreUsage() {
  const response = await fetchWithAppSurface("/api/v1/cloudroom/account/more-usage", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const value = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new Error(value?.message ?? `The request for more usage failed (HTTP ${response.status}).`);
}

/** The next plan up at a cloud limit (docs/scopes/pricing.md). Ultra has none, so it only asks the team. */
const UPGRADES: Record<string, { name: string; price: string }> = {
  free: { name: "Pro", price: "$50/mo" },
  pro: { name: "Super", price: "$150/mo" },
  super: { name: "Ultra", price: "$500/mo" },
};
/** One-click amounts of extra credits, in dollars. $1 buys 1,000 credits. */
const AMOUNTS = [10, 25, 50];

/** Out of Cloud Credits, as a row in the chat where the work stopped (ADR 20261118-214337): one title with the day Cloud
 *  comes back, that the message waits for it, the next plan up, Local for free (David, 2026-11-26), then one-click
 *  amounts of extra credits (ADR 20261112-235440). An amount opens its checkout on the website, and "Other" opens the
 *  billing page. Plans with no upgrade (Ultra, Business) can still ask the team. `launchCap` is Free's monthly cap on new
 *  cloud threads: extra credits lift it too (ADR 20261124-160120). No buttons until the plan is known. `onRunLocal`, only
 *  while a message waits to start: stops it here and opens it in a new Local thread. */
export function CloudUsageLimitNotice({ launchCap = false, onRunLocal, className }: { launchCap?: boolean; onRunLocal?: () => void; className?: string }) {
  const ask = useMutation({ mutationFn: askForMoreUsage });
  const account = useCloudroomAccount().data;
  const plan = account?.plan ?? null;
  const upgrade = plan ? UPGRADES[plan] : undefined;
  const day = limitDay(account?.planUsage?.resetsAt);
  useUpgradePromptViewed(upgrade ? "limit_notice" : null);
  return (
    <div role="status" aria-label="Cloud usage limit" className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
          <Icon name="Cloud" className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
          {launchCap
            ? day ? `Free's 10 Cloud threads are used up until ${day}` : "You used Free's 10 Cloud threads this month"
            : day ? `You're out of Cloud Credits until ${day}` : "You're out of Cloud Credits"}
        </p>
        {onRunLocal && <p className="pl-7 text-sm text-muted-foreground">Your message is saved and runs when Cloud is back. Or run it on your computer now, for free.</p>}
      </div>
      {plan && (
        <div className="flex flex-wrap items-center gap-2 pl-7">
          {upgrade && (
            <Button type="button" size="sm" onClick={() => openUpgrade("limit_notice")}>
              Upgrade to {upgrade.name}<span className="font-normal opacity-70">{upgrade.price}</span>
            </Button>
          )}
          {onRunLocal && (
            <Button type="button" size="sm" variant="outline" onClick={onRunLocal}>
              <Icon name="Laptop" aria-hidden />Run it on Local<span className="font-normal opacity-70">free</span>
            </Button>
          )}
          <span className="px-1 text-sm text-muted-foreground">{upgrade ? "or add" : "Add credits"}</span>
          {AMOUNTS.map((usd) => (
            <Button key={usd} type="button" size="sm" variant="outline" aria-label={`Add $${usd} of credits`} onClick={() => openUpgrade("limit_notice_pack", `https://www.cloudroom.dev/billing?buy=${usd * 1000}`)}>${usd}</Button>
          ))}
          <Button type="button" size="sm" variant="outline" onClick={() => openUpgrade("limit_notice_pack")}>Other</Button>
          {plan !== "free" && !upgrade && (ask.isSuccess
            ? <p role="status" className="text-sm text-muted-foreground">Sent. The Cloudroom team will reach out to set up a quick call.</p>
            : <Button type="button" size="sm" variant="outline" disabled={ask.isPending} onClick={() => ask.mutate()}>Ask for more usage</Button>)}
        </div>
      )}
      {ask.error && <p role="alert" className="pl-7 text-sm text-destructive">{ask.error.message}</p>}
    </div>
  );
}

const gb = (bytes: number) => Number((bytes / 1e9).toFixed(1));

/** A full cloud disk, as one pill above the composer. No upgrade: every plan has the same disk (ADR 0282). Its button clears
 *  caches and builds while the agent is paused, and the waiting message then sends by itself. The server shows it only
 *  once Core has measured the disk. On a VPS the host shares the disk, so clearing this thread alone often can't free enough (#3210). */
export function CloudDiskNotice({ threadId, disk, vps = false }: { threadId: string; disk: CloudDisk; vps?: boolean }) {
  const client = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const clear = useMutation({
    mutationFn: () => sdk.cloudroom.clearDisk(threadId),
    onSuccess: ({ freedBytes: freed }) => freed >= 5e8
      ? appToast.success(`Cleared ${gb(freed)} GB of caches and builds.`)
      : appToast.warning(`Only ${gb(freed)} GB of caches and builds to clear. The rest of the disk is other files.`),
    onError: (error) => appToast.error(error.message),
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] }),
  });
  if (dismissed) return null;
  const measured = disk.reason === "disk_capacity";
  const used = measured ? disk.usedBytes : null;
  const total = used !== null && disk.totalBytes ? disk.totalBytes : null;
  const divider = <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />;
  return (<>
    <div role="alert" aria-label="Cloud disk full" className="flex min-w-0 max-w-full items-center gap-2 justify-self-center rounded-full border border-border bg-background py-1 pl-3 pr-1.5 text-xs text-muted-foreground">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
      <span className="truncate text-foreground">{!measured ? "Can't check cloud disk" : disk.paused ? "Cloud disk is full" : "Cloud disk is almost full"}</span>
      {used !== null && total !== null && <span className="shrink-0 tabular-nums">{gb(used)} / {gb(total)} GB</span>}
      {divider}
      {measured && (
        <>
          <button type="button" disabled={clear.isPending} onClick={() => clear.mutate()} className="flex shrink-0 cursor-pointer items-center gap-1 text-foreground underline underline-offset-2 disabled:opacity-50">
            <Icon name="Trash2" className="size-3" aria-hidden />{clear.isPending ? "Clearing…" : "Clear caches & builds"}
          </button>
          {divider}
        </>
      )}
      <button type="button" aria-label="Dismiss" className="flex size-5 shrink-0 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground" onClick={() => setDismissed(true)}><Icon name="X" className="size-3" aria-hidden /></button>
    </div>
    {vps && measured && disk.paused && <p className="justify-self-center px-3 text-center text-xs text-muted-foreground">Free space on the VPS too: other projects, Docker images, logs.</p>}
  </>);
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

function RestoreSpinner() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-3.5 shrink-0 animate-spin">
      <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2" className="stroke-border" />
      <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2" strokeLinecap="round" strokeDasharray="11 40" className="stroke-primary" />
    </svg>
  );
}

function RestoreCheck() {
  return (
    <span className="grid size-3.5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
      <Icon name="Check" aria-hidden className="size-2.5" />
    </span>
  );
}

/** Right-aligned 2-step progress card (Load files -> Start agent) while a sleeping Cloud sandbox wakes.
 *  Background restore still runs on click (ADR 20261202-175706); this card stays hidden while just reading. */
export function CloudRestoreNotice({
  restore,
  awake,
  engaged,
  pendingDelivery,
  waitingForSend,
}: {
  restore: CloudRestore | null;
  awake: boolean;
  engaged: boolean;
  pendingDelivery: boolean;
  waitingForSend: boolean;
}) {
  const [waitingSlow, setWaitingSlow] = useState(false);
  const [startingTimedOut, setStartingTimedOut] = useState(false);
  const [phase, setPhase] = useState<RestorePhase | null>(null);

  const nextPhase: RestorePhase | null = restore && !awake && (engaged || phase !== null)
    ? "loading"
    : !phase
      ? (waitingSlow && !awake ? "waking" : null)
      : phase === "ready"
        ? "ready"
        : awake
          ? (pendingDelivery ? (startingTimedOut ? null : "starting") : "ready")
          : phase === "waking" && waitingSlow
            ? "waking"
            : null;
  if (nextPhase !== phase) setPhase(nextPhase);

  const waitGraceActive = waitingForSend && !awake && !restore && nextPhase !== "loading" && nextPhase !== "starting";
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

  const step1Done = nextPhase === "starting" || nextPhase === "ready";
  const step2Done = nextPhase === "ready";
  const detail = !step1Done && restore
    ? restore.state === "queued"
      ? (restore.queuePos && restore.queuePos > 1 ? `#${restore.queuePos} in queue` : "Queued")
      : restore.pct > 0 ? `${restore.pct}%` : null
    : null;
  const barPct = step2Done
    ? 100
    : step1Done
      ? 99
      : restore && restore.pct > 0
        ? Math.max(4, Math.min(99, restore.pct))
        : null;

  return (
    <PromptStackCard
      ariaLabel="Workspace restore progress"
      className="ml-auto mr-3 w-fit max-w-[calc(100%-1.5rem)] overflow-hidden sm:mr-4"
      style={{ minHeight: PROMPT_STACK_CARD_ROW_HEIGHT }}
    >
      <div role="status" className="p-0.5 text-xs">
        <ol className={cn("flex min-w-0 items-center gap-1.5", PROMPT_STACK_INLAY_SEGMENT_CLASS)}>
          <li className={cn("flex shrink-0 items-center gap-1.5 transition-colors duration-300", step1Done ? "text-muted-foreground" : "text-foreground")}>
            {step1Done ? <RestoreCheck /> : <RestoreSpinner />}
            <span className={cn(!step1Done && "font-medium")}>Load files</span>
            {detail && <span className="tabular-nums text-muted-foreground">{detail}</span>}
          </li>
          <li aria-hidden className="flex items-center">
            <span className={cn("h-px w-4 transition-colors duration-300", step1Done ? "bg-primary/65" : "bg-border")} />
          </li>
          <li className={cn("flex shrink-0 items-center gap-1.5 transition-colors duration-300", step1Done ? "text-foreground" : "text-muted-foreground/50")}>
            {step2Done ? <RestoreCheck /> : step1Done ? <RestoreSpinner /> : <span aria-hidden className="mx-0.5 size-2.5 rounded-full border border-current" />}
            <span className={cn(step1Done && "font-medium")}>{step2Done ? "Ready" : "Start agent"}</span>
          </li>
        </ol>
      </div>
      <div className="h-0.5 overflow-hidden bg-border">
        {barPct !== null
          ? <div className="h-full bg-primary transition-[width] duration-500" style={{ width: `${barPct}%` }} />
          : <div className="h-full w-1/3 animate-indeterminate-progress bg-gradient-to-r from-transparent via-primary to-transparent" />}
      </div>
    </PromptStackCard>
  );
}
