import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { Dialog, DialogContent, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { SidebarMenuItem } from "@/components/ui/sidebar";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { InviteTicket, useInviteOffer } from "@/components/InviteTicket";
import { UpgradeTip } from "@/components/UpgradeTip";
import { inNativeApp, openUpgrade, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { useCreditsCohort, useHiddenUntil, usePopup } from "@/lib/popups";

// The cloud queue (docs/scopes/public-launch.md): Free accounts wait in line to start Cloud threads. Everything else,
// including Local threads, works as usual. The website decides; these only show it.
export type CloudQueue = { position: number; total: number; regionBlocked: boolean };
export type CloudCapacity = "paid" | "priority";

/** Under the new-thread composer when Metal is near capacity and reserving slots for higher plans (ADR 20261124-103714). */
export function CloudCapacityCard({ capacity, onUseLocal }: { capacity: CloudCapacity; onUseLocal: () => void }) {
  useUpgradePromptViewed("capacity_card");
  const priority = capacity === "priority";
  return (
    <section aria-label="Cloud capacity reserved" className="mt-3 flex gap-3 rounded-lg border border-warning/30 bg-surface-raised-solid p-4">
      <Icon name="Cloud" className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">
          {priority ? "Cloud capacity is reserved for priority plans" : "Cloud capacity is reserved for paid plans"}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {priority
            ? "Cloud servers are near full capacity right now, so the last VM slots are reserved for Super, Business, and Ultra plans. Your existing Cloud threads keep working, and Local threads work right now."
            : "Cloud servers are near full capacity right now, so remaining VM slots are reserved for paid plans. Your existing Cloud threads keep working, and Local threads work right now."}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!inNativeApp() && <Button type="button" size="sm" onClick={() => openUpgrade("capacity_card")}>
            <Icon name="Zap" aria-hidden />
            {priority ? "Upgrade to Super" : "Upgrade to Pro"}
          </Button>}
          <Button type="button" size="sm" variant="outline" onClick={onUseLocal}>
            <Icon name="Laptop" aria-hidden />
            Run it on Local
          </Button>
          {!inNativeApp() && <span className="text-xs text-muted-foreground">
            {priority ? "Super includes priority Cloud capacity" : "Pro is $50/month"}
          </span>}
        </div>
      </div>
    </section>
  );
}

/** "Dec 18" from an ISO date, or null. */
export const limitDay = (iso: string | null | undefined) => {
  const at = iso ? new Date(iso) : null;
  return at && Number.isFinite(at.getTime()) ? at.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : null;
};

/** Under the new-thread composer when Free's Cloud is used up (David, 2026-11-26): says so before the send, with when it
 *  comes back, and offers Local, which is free and unlimited. Send still works: the thread waits for the reset. */
export function CloudLimitCard({ limit, onUseLocal }: { limit: { kind: "credits" | "threads"; resetsAt: string | null }; onUseLocal: () => void }) {
  useUpgradePromptViewed("limit_notice");
  const day = limitDay(limit.resetsAt);
  return (
    <section aria-label="Free Cloud limit" className="mt-3 flex gap-3 rounded-lg border border-warning/30 bg-surface-raised-solid p-4">
      <Icon name="Cloud" className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">
          {limit.kind === "threads"
            ? day ? "You used Free's 10 Cloud threads this month" : "You used Free's 10 Cloud threads"
            : day ? "You used Free's Cloud Credits this month" : "You used Free's Cloud Credits"}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {day ? `Cloud starts again on ${day}.` : !inNativeApp() && "Add credits or upgrade to keep running Cloud threads."} Local threads are free and unlimited, so you can keep going right now.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!inNativeApp() && <Button type="button" size="sm" onClick={() => openUpgrade("limit_notice")}>
            <Icon name="Zap" aria-hidden />
            Upgrade to Pro
          </Button>}
          <Button type="button" size="sm" variant="outline" onClick={onUseLocal}>
            <Icon name="Laptop" aria-hidden />
            Run it on Local
          </Button>
          {!inNativeApp() && <span className="text-xs text-muted-foreground">Pro is $50/month</span>}
        </div>
      </div>
    </section>
  );
}

/** Under the new-thread composer while Cloud is picked and the account waits. */
export function CloudQueueCard({ queue, onUseLocal }: { queue: CloudQueue; onUseLocal: () => void }) {
  const local = <Button type="button" size="sm" variant="outline" onClick={onUseLocal}><Icon name="Laptop" aria-hidden />Run it on Local</Button>;
  useUpgradePromptViewed(queue.regionBlocked ? null : "queue");
  if (queue.regionBlocked) {
    return (
      <section aria-label="Cloud unavailable" className="mt-3 flex gap-3 rounded-lg border border-foreground/10 bg-surface-raised-solid p-4">
        <Icon name="Cloud" className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="text-sm font-medium text-foreground">Cloud isn't available in your region yet</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">We're adding cloud capacity region by region. Local threads work as usual.</p>
          </div>
          {local}
        </div>
      </section>
    );
  }
  // The share of the line behind you: it fills up as people ahead get in.
  const behind = queue.total > 0 ? Math.max(4, Math.round(((queue.total - queue.position + 1) / queue.total) * 100)) : 4;
  return (
    <section aria-label="Cloud queue" className="mt-3 flex gap-3 rounded-lg border border-foreground/10 bg-surface-raised-solid p-4">
      <Icon name="Cloud" className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-foreground">You're in the cloud queue</p>
          <span className="rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary">#{queue.position.toLocaleString("en-US")} in line</span>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">We let people into the cloud in small batches so it stays fast. We'll tell you here when it's your turn. Local threads work right now.</p>
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-foreground/10"><div className="h-full rounded-full bg-primary" style={{ width: `${behind}%` }} /></div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!inNativeApp() && <Button type="button" size="sm" onClick={() => openUpgrade("queue")}><Icon name="Zap" aria-hidden />Skip the queue with Pro</Button>}
          {local}
          {!inNativeApp() && <span className="text-xs text-muted-foreground">Pro is $50/month</span>}
        </div>
      </div>
    </section>
  );
}

const share = (used: number, limit: number) => limit > 0 ? Math.min(used / limit, 1) : 1;

/** Cloud Credits left as one bar, like /billing: extra credits first, in blue, then the plan's. A bar empties from the
 *  right, so extra reads as used last, as it is (ADR 0317). Without extra credits it is the plan's bar alone. */
/** When plan credits refill, all at once (ADR 20261108-142517). A paid plan's wait for that payment, charged during
 *  the day, so it's late only once the day is over. Older websites send none. */
export function refillText(resetsAt: string | null | undefined, now = Date.now(), plan?: string | null) {
  const date = refillDate(resetsAt, now);
  if (date) return `Your credits refill on ${date}.`;
  if (resetsAt) return "Your credits refill once your next payment goes through.";
  return plan === "free" ? "One-time starter credits." : "Your credits refill every month.";
}

/** The refill day, like "Dec 24"; null when unknown or that payment is late. */
export function refillDate(resetsAt: string | null | undefined, now = Date.now()) {
  if (!resetsAt || now >= Date.parse(resetsAt) + 86_400_000) return null;
  return new Date(resetsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function CreditsBar({ plan, limit, extra, extraTotal, className, planClassName, edgeClassName }: { plan: number; limit: number; extra: number; extraTotal: number; className: string; planClassName: string; edgeClassName: string }) {
  const room = limit + (extra > 0 ? Math.max(extra, extraTotal) : 0), width = (part: number) => `${room > 0 ? Math.min(100, (part / room) * 100) : 0}%`;
  return (
    <div className={cn("flex overflow-hidden rounded-full", className)}>
      {extra > 0 && <div className={cn("h-full bg-sky-400", plan > 0 && "border-r-2", edgeClassName)} style={{ width: width(extra) }} />}
      <div className={cn("h-full", extra > 0 ? null : "rounded-full", planClassName)} style={{ width: width(plan) }} />
    </div>
  );
}

/** Free accounts see their Cloud Credits left once plan + extra credits left drop under 20% of the plan (ADR
 *  20261118-090000): a new user isn't greeted by a meter. Then the chevron shrinks the card to the one-line meter for
 *  72 hours on this Mac, then it opens again. It also opens once credits run low (80% used, no extra credits): a shrink
 *  from before then doesn't count, but one made while low survives a refill. Extra credits (ADR 0328) count like
 *  Settings. Paid plans see the meter once plan + extra credits left drop under 25% of the plan, so a big pack hides it.
 *  Happy users also get the friend invite ticket right above it (docs/scopes/invites.md). Free's card is its one-line
 *  meter meanwhile, so both fit a small window. */
const SHRUNK_KEY = "cloudroom.planCard.shrunkUntil", SHRUNK_LOW_KEY = "cloudroom.planCard.shrunkLowUntil";
const SHRINK_MS = 72 * 3_600_000;

export function PlanCard() {
  const account = useCloudroomAccount().data, usage = account?.planUsage ?? null;
  const calmShrink = useHiddenUntil(SHRUNK_KEY), lowShrink = useHiddenUntil(SHRUNK_LOW_KEY);
  const used = usage?.credits ?? null, limit = usage?.creditsLimit ?? 0;
  const free = usage?.plan === "free";
  const hidden = !usage || used === null || Math.max(0, limit - used) + Math.max(0, usage.extraCredits ?? 0) > (free ? 0.2 : 0.25) * limit;
  useUpgradePromptViewed(hidden ? null : "plan_card");
  const offer = useInviteOffer(!hidden), ticket = offer && <InviteTicket {...offer} />;
  if (!usage || used === null || hidden) return null;
  if (!free) return <>{ticket}<PlanMeter plan={usage.plan} used={used} limit={limit} extra={usage.extraCredits ?? 0} extraTotal={usage.extraCreditsTotal ?? 0} /></>;
  const extra = Math.max(0, usage.extraCredits ?? 0), extraTotal = usage.extraCreditsTotal ?? 0, planLeft = Math.max(0, limit - used);
  const low = extra === 0 && share(used, limit) >= 0.8, shrunk = low ? lowShrink : calmShrink;
  if (ticket || shrunk.hidden) return <>{ticket}<PlanMeter plan="free" used={used} limit={limit} extra={extra} extraTotal={extraTotal} onExpand={ticket ? undefined : shrunk.show} /></>;
  return (
    <section aria-label="Free plan" className="rounded-lg border border-border bg-surface-raised-solid p-3">
      <p className="flex items-center justify-between text-xs text-muted-foreground">
        Free plan
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" aria-label="Shrink for 3 days" className="-m-1 rounded p-1 text-muted-foreground/60 hover:text-foreground" onClick={() => { shrunk.hideFor(SHRINK_MS); if (low) calmShrink.hideFor(SHRINK_MS); }}>
              <Icon name="ChevronDown" className="size-3.5" aria-hidden />
            </button>
          </TooltipTrigger>
          <TooltipContent>Shrink for 3 days</TooltipContent>
        </Tooltip>
      </p>
      <div className="mt-2">
        <p className="mb-1.5 text-sm text-foreground"><span className={cn("font-semibold", low && "text-warning")}>{Math.floor(planLeft + extra).toLocaleString("en-US")}</span> Cloud Credits left</p>
        {extra > 0
          ? <CreditsBar className="h-1 bg-foreground/10" plan={planLeft} limit={limit} extra={extra} extraTotal={extraTotal} planClassName="bg-primary" edgeClassName="border-surface-raised-solid" />
          : <div className="h-1 overflow-hidden rounded-full bg-foreground/10"><div className={cn("h-full rounded-full", low ? "bg-warning" : "bg-primary")} style={{ width: `${limit > 0 ? share(planLeft, limit) * 100 : 0}%` }} /></div>}
      </div>
      {/* Two equal halves, never lime (ADR 20261225-210925). In a narrow sidebar they stack. */}
      {!inNativeApp() && <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-2">
        <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5" onClick={() => openUpgrade("plan_card", 20_000)}>Buy credits</Button>
        <Button type="button" size="sm" className={cn("h-7 px-2.5", WHITE_BUTTON_CLASS)} onClick={() => openUpgrade("plan_card_pro")}>Upgrade to Pro</Button>
      </div>}
    </section>
  );
}

/** "Pro · 9,000 credits left" over a thin bar: amber from 75%, red at 0. With extra credits (ADR 0317) the number is
 *  plan + extra and the bar is CreditsBar. The white "+ buy more" chip opens /billing: a pack or the next plan.
 *  Free's shrunk card: lime until 80% used or while it has extra credits, an "Upgrade" chip, and clicking the line
 *  opens the card again. */
function PlanMeter({ plan, used, limit, extra, extraTotal, onExpand }: { plan: string; used: number; limit: number; extra: number; extraTotal: number; onExpand?: () => void }) {
  const name = plan.charAt(0).toUpperCase() + plan.slice(1);
  const planLeft = Math.max(0, limit - used), onExtra = planLeft === 0 && extra > 0, out = used >= limit && extra <= 0;
  const left = planLeft + Math.max(0, extra), calm = plan === "free" && (extra > 0 || share(used, limit) < 0.8);
  const label = <>{name} · <span className={cn("font-semibold tabular-nums", extra > 0 || calm ? "text-foreground" : out ? "text-destructive" : "text-warning-text")}>{Math.floor(left).toLocaleString("en-US")}</span> {onExtra ? "extra credits left" : "credits left"}</>;
  return (
    <div className="w-full px-2 pb-1">
      <p className="flex items-center justify-between gap-2 text-xs">
        {onExpand
          ? <button type="button" title="Show the full card" className="flex min-w-0 items-center gap-1 truncate text-muted-foreground hover:text-foreground" onClick={onExpand}>{label}<Icon name="ChevronUp" className="size-3 shrink-0" aria-hidden /></button>
          : <span className="min-w-0 truncate text-muted-foreground">{label}</span>}
        {!inNativeApp() && <button type="button" className="shrink-0 border border-foreground/30 px-1.5 leading-5 text-foreground hover:bg-foreground/5" onClick={() => openUpgrade(plan === "free" ? "plan_card_pro" : "plan_card")}>{plan === "free" ? "Upgrade" : "+ buy more"}</button>}
      </p>
      {extra > 0
        ? <CreditsBar className="mt-1.5 h-1 bg-foreground/10" plan={planLeft} limit={limit} extra={extra} extraTotal={extraTotal} planClassName={calm ? "bg-primary" : "bg-warning"} edgeClassName="border-sidebar" />
        : <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-foreground/10">
          <div className={cn("h-full rounded-full", out ? "bg-destructive" : calm ? "bg-primary" : "bg-warning")} style={{ width: `${limit > 0 ? share(planLeft, limit) * 100 : 0}%` }} />
        </div>}
    </div>
  );
}

const FREE_WITHOUT_CREDITS = ["starting new cloud threads", "idle cloud threads", "sleeping sandboxes", "waiting for your reply", "your ai tokens", "local threads", "chat history and files"];

/** Once per account, ever (ADR 0307, 0321): what changed, the one thing that uses credits, and the one-time reset
 *  (ADR 0308). Only accounts that paid before Cloud Credits see it; new users and new payers never do. */
export function CreditsExplainer() {
  const usage = useCloudroomAccount().data?.planUsage ?? null;
  const cohort = useCreditsCohort();
  const popup = usePopup("credits", cohort === false ? false : cohort && usage ? usage.plan !== "free" : null);
  if (!usage || !popup.open) return null;
  const close = () => popup.close();
  const used = usage.credits ?? 0, mono = "font-mono text-[11px] leading-[1.9]";
  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent hideCloseButton aria-describedby={undefined} className="max-w-[540px] gap-0 rounded-none border-white/15 p-0 sm:rounded-none">
        <div className="px-8 pb-7 pt-8">
          <DialogTitle className="text-3xl font-semibold tracking-tight">We simplified your usage</DialogTitle>
          <p className={cn("mt-5 flex items-center gap-2", mono)}>
            <span className="border border-white/15 px-2 text-muted-foreground line-through">agent hours</span>+
            <span className="border border-white/15 px-2 text-muted-foreground line-through">cloud agents</span>→
            <span className="border border-foreground/60 px-2">cloud credits</span>
          </p>
        </div>
        <div className="border-t border-white/10 px-8 py-7">
          <p className="flex items-baseline justify-between">
            <span className="flex items-baseline gap-2"><span className="text-5xl font-semibold tabular-nums tracking-tight">{usage.creditsLimit.toLocaleString("en-US")}</span><span className="text-sm text-muted-foreground">credits a month</span></span>
            <span className={cn("uppercase text-muted-foreground", mono)}>{usage.plan}</span>
          </p>
          <div className="mt-4 h-1 bg-foreground/10"><div className="h-full min-w-[3%] bg-primary" style={{ width: `${share(used, usage.creditsLimit) * 100}%` }} /></div>
          <p className={cn("mt-2.5 flex justify-between text-muted-foreground", mono)}><span>{Math.floor(used).toLocaleString("en-US")} used</span><span>refills in full every month</span></p>
        </div>
        <div className={cn("grid grid-cols-[0.8fr_1.2fr] border-t border-white/10", mono)}>
          <div className="border-r border-dashed border-white/10 py-6 pl-8 pr-4">
            <p className="mb-2 flex items-center gap-2"><span className="bg-primary px-1.5 text-[10px] font-bold text-primary-foreground">PAID</span><span className="text-muted-foreground">uses credits</span></p>
            <p className="font-bold"><span className="font-normal text-muted-foreground">└ </span>agents actively running</p>
          </div>
          <div className="py-6 pl-6 pr-8">
            <p className="mb-2 flex items-center gap-2"><span className="bg-success px-1.5 text-[10px] font-bold text-background">FREE</span><span className="text-muted-foreground">0 credits</span></p>
            <ul>{FREE_WITHOUT_CREDITS.map((item, i) => <li key={item} className="flex justify-between gap-3"><span><span className="text-muted-foreground">{i === FREE_WITHOUT_CREDITS.length - 1 ? "└ " : "├ "}</span>{item}</span><span className="font-bold text-success">0</span></li>)}</ul>
          </div>
        </div>
        <p className="flex gap-3 border-t border-white/10 px-8 py-5 text-sm leading-relaxed">
          <Icon name="RotateCcw" className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span><span className="font-medium">One-time reset, on us.</span> <span className="text-muted-foreground">We set everyone's usage back to 0 for free when Cloud Credits launched. Your plan, price and monthly refill don't change.</span></span>
        </p>
        <div className="px-8 pb-8 pt-1"><Button type="button" className="w-full rounded-none" onClick={close}>Got it</Button></div>
      </DialogContent>
    </Dialog>
  );
}

const PRO_REASONS = [
  "Pro gives you 55,000 Cloud Credits a month. Free gives you 1,000 one-time.",
  "Pro runs up to 50 concurrent Cloud agents and 20 active Loops. Free runs 5 and 2.",
  "Pro gets priority ahead of Free accounts when Cloud servers get busy.",
  "Pro keeps your chat history up to 1 year. Free keeps 7 days.",
];
let lastReason = Math.floor(Math.random() * PRO_REASONS.length);
const nextReason = () => PRO_REASONS[(lastReason = (lastReason + 1) % PRO_REASONS.length)];

export function FreePlanTip() {
  const usage = useCloudroomAccount().data?.planUsage ?? null;
  const [reason] = useState(nextReason);
  if (usage?.plan !== "free") return null;
  return <UpgradeTip where="free_tip" className="mt-3 px-3.5">{reason}</UpgradeTip>;
}

/** Sidebar footer badge while the account waits. Says so once when the account gets in. */
export function CloudQueueChip() {
  const queue = useCloudroomAccount().data?.cloudQueue ?? null;
  const waited = useRef(false);
  useEffect(() => {
    if (queue && !queue.regionBlocked) waited.current = true;
    else if (!queue && waited.current) {
      waited.current = false;
      appToast.success("You're in! Cloud threads are ready.");
    }
  }, [queue]);
  useUpgradePromptViewed(queue && !queue.regionBlocked ? "queue_badge" : null);
  if (!queue || queue.regionBlocked) return null;
  return (
    <SidebarMenuItem data-footer-item="cloud-queue">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" aria-label={`Cloud queue: number ${queue.position}`} className="h-[26px] gap-1 rounded-md bg-primary/15 px-2 text-xs font-medium text-primary hover:bg-primary/25 hover:text-primary [&_[data-icon-root]]:size-3.5" onClick={() => openUpgrade("queue_badge")}>
            <Icon name="Cloud" aria-hidden />
            #{queue.position.toLocaleString("en-US")}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">You're #{queue.position.toLocaleString("en-US")} in the cloud queue. Get Pro to skip it.</TooltipContent>
      </Tooltip>
    </SidebarMenuItem>
  );
}

/** Sidebar footer badge while Metal capacity is reserved for higher plans. Debounces clearing and ignores sign-out. */
export function CloudCapacityChip() {
  const account = useCloudroomAccount().data;
  const signedIn = Boolean(account?.account);
  const capacity = !signedIn || account?.cloudQueue ? null : account?.cloudCapacity ?? null;
  const waited = useRef(false);
  useEffect(() => {
    if (!signedIn) {
      waited.current = false;
      return;
    }
    if (capacity) {
      waited.current = true;
      return;
    }
    if (!waited.current) return;
    // Wait just past one 60 s mode poll before toasting so brief dips near a boundary don't spam toasts.
    const timer = setTimeout(() => {
      waited.current = false;
      appToast.success("Cloud capacity is open again.");
    }, 70_000);
    return () => clearTimeout(timer);
  }, [signedIn, capacity]);
  useUpgradePromptViewed(capacity ? "capacity_badge" : null);
  if (!capacity) return null;
  const priority = capacity === "priority";
  return (
    <SidebarMenuItem data-footer-item="cloud-capacity">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            aria-label="Cloud capacity reserved"
            className="h-[26px] gap-1 rounded-md bg-warning/15 px-2 text-xs font-medium text-warning-text hover:bg-warning/25 hover:text-warning-text [&_[data-icon-root]]:size-3.5"
            onClick={() => openUpgrade("capacity_badge")}
          >
            <Icon name="Cloud" aria-hidden />
            Cloud busy
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">
          {priority
            ? "Cloud servers are near capacity. Remaining slots are reserved for Super, Business, and Ultra. Click to upgrade."
            : "Cloud servers are near capacity. Remaining slots are reserved for paid plans. Click to upgrade."}
        </TooltipContent>
      </Tooltip>
    </SidebarMenuItem>
  );
}
