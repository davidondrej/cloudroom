import { COMPUTER_TITLE } from "@cloudroom/domain/computer-name";
import { installPercent } from "@cloudroom/domain/install-progress";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useSidebarThreads,
  type ExperimentalSidebarFooterDisclosureProps,
  UrlLink,
  useRoomContext,
  useRealtime,
} from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  formatUsageReset,
  formatUsdCents,
  usageBarColorClass,
} from "@cloudroom/shared-ui/lib/usage-format";
import { hideEmail, useStreamerMode } from "@cloudroom/shared-ui/lib/streamer-mode";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
} from "@cloudroom/shared-ui/option-display";
import {
  selectUsageMachine,
  usageRpcSuccessSchema,
  type UsageMachine,
  type UsageProvider,
  type UsageSnapshot,
  type UsageWindow as UsageWindowValue,
} from "./usage-schema.js";
import {
  emptyUsageMessage,
  hasReportedUsage,
  offlineUsageMessage,
  UsageFeedback,
  usageFeedbackMessages,
} from "./usage-feedback.js";

import {
  loadPlanSummary,
  planMeterLeft,
  planMeterPercent,
  type PlanSummary,
} from "./plan-usage.js";

export interface UsageStoreSnapshot {
  data: UsageSnapshot | null;
  error: string | null;
  isRefreshing: boolean;
}

const CARD_MAX_AGE_MS = 2 * 60_000;
const FOCUS_MAX_AGE_MS = 5 * 60_000;
const BACKGROUND_REFRESH_MS = 5 * 60_000;
const storeListeners = new Set<() => void>();
let storeSnapshot: UsageStoreSnapshot = {
  data: null,
  error: null,
  isRefreshing: false,
};
let activeRefreshCount = 0;
let lastMachineId: string | null = null;
let lastPlan: PlanSummary | null = null;
let lastPlanAt = 0;

function updateStore(next: UsageStoreSnapshot): void {
  storeSnapshot = next;
  for (const listener of storeListeners) listener();
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}

function getStoreSnapshot(): UsageStoreSnapshot {
  return storeSnapshot;
}

function rpcErrorMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const error = Reflect.get(body, "error");
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return null;
  const message = Reflect.get(error, "message");
  return typeof message === "string" ? message : null;
}

function refreshUsage({
  force,
  machineIds,
  maxAgeMs,
  providerId = null,
  signal,
}: {
  force: boolean;
  machineIds: string[] | null;
  maxAgeMs: number;
  providerId?: string | null;
  signal?: AbortSignal;
}): Promise<void> {
  activeRefreshCount += 1;
  updateStore({ ...storeSnapshot, error: null, isRefreshing: true });
  return (async () => {
    try {
      const response = await fetch(
        "/api/v1/plugins/provider-usage/rpc/getUsage",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ force, machineIds, maxAgeMs, providerId }),
          signal:
            signal === undefined
              ? AbortSignal.timeout(60_000)
              : AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        },
      );
      if (!response.ok)
        throw new Error(`Usage request returned HTTP ${response.status}.`);
      const body: unknown = await response.json();
      const parsed = usageRpcSuccessSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error(
          rpcErrorMessage(body) ?? "Provider usage could not be loaded.",
        );
      }
      updateStore({
        data: parsed.data.result,
        error: null,
        isRefreshing: activeRefreshCount > 1,
      });
    } catch (cause) {
      if (signal?.aborted === true) {
        return;
      }
      console.warn("Provider usage refresh failed", cause);
      updateStore({
        ...storeSnapshot,
        error: "Couldn’t refresh usage.",
      });
    } finally {
      activeRefreshCount -= 1;
      if (activeRefreshCount === 0 && storeSnapshot.isRefreshing) {
        updateStore({ ...storeSnapshot, isRefreshing: false });
      }
    }
  })();
}

/** Time until plan credits refill. A paid plan's wait for its renewal, charged during that day, so a day past it the
 *  payment is late. */
function refillCountdown(resetsAt: string): string {
  if (Date.now() >= Date.parse(resetsAt) + 86_400_000) return "after payment";
  return formatResetCountdown(resetsAt) ?? "—";
}

function formatResetCountdown(resetsAt: string | null): string | null {
  if (resetsAt === null) return null;
  const remaining = new Date(resetsAt).getTime() - Date.now();
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return "now";
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}
const USAGE_BLOCKS = 12;

function usageTextColorClass(usedPercent: number): string {
  if (usedPercent >= 95) return "text-destructive-text";
  if (usedPercent >= 80) return "text-warning-text";
  return "text-sidebar-foreground";
}

function UsageBlocks({ usedPercent }: { usedPercent: number }) {
  const lit = Math.max(
    1,
    Math.round((Math.min(100, usedPercent) / 100) * USAGE_BLOCKS),
  );
  return (
    // A cramped row (a scrollbar on the narrowest card) takes space from the bar first: 1px blocks, then clipped, never the numbers.
    <span
      aria-hidden="true"
      className="flex min-w-0 gap-[1.5px] overflow-hidden"
    >
      {Array.from({ length: USAGE_BLOCKS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "h-[9px] w-[clamp(2px,calc((100cqw_-_12ch_-_81px_-_var(--usage-label,calc(7ch_+_1px)))/12),5px)] min-w-px rounded-[1px]",
            index < lit ? usageBarColorClass(usedPercent) : "bg-sidebar-border",
          )}
        />
      ))}
    </span>
  );
}

/** A row's short label. A model's weekly row ("Weekly · Fable") reads "7d fable"; narrow cards drop its "7d". */
function rowLabel(label: string): { prefix: string | null; label: string } {
  const fiveHourModel = /^Five-hour · (.+)$/u.exec(label)?.[1];
  if (fiveHourModel) return { prefix: "5h", label: fiveHourModel };
  const model = /^Weekly · (.+)$/u.exec(label)?.[1];
  if (model) return { prefix: "7d", label: model };
  const planModel = /^Plan · (.+)$/u.exec(label)?.[1];
  if (planModel) return { prefix: "plan", label: planModel };
  return {
    prefix: null,
    label: label
      .replace(/^Five-hour limit$|^5 hours$/u, "5h")
      .replace(/^Weekly limit$|^Weekly/u, "7d")
      .replace(/^Daily limit$/u, "1d")
      .replace(/^Limit hit$/u, "limit")
      .replace(/^Plan usage$/u, "plan")
      .replace(/^On-demand spend$/u, "spend"),
  };
}

/** Widens the card's label column to fit its model rows, so every bar lines up, Cloudroom's and each agent's. */
function labelColumnStyle(
  windows: readonly { label: string }[],
): CSSProperties | undefined {
  const models = windows.flatMap(({ label }) => {
    const row = rowLabel(label);
    return row.prefix === null ? [] : [row];
  });
  if (models.length === 0) return undefined;
  // 1px of slack: the prefix and the model are separate text runs, which can round past a whole number of ch.
  const width = (lengths: number[]) =>
    `calc(${Math.max(7, ...lengths)}ch + 1px)`;
  return {
    "--usage-label": width(
      models.map((row) => `${row.prefix} ${row.label}`.length),
    ),
    "--usage-label-narrow": width(models.map((row) => row.label.length)),
  } as CSSProperties;
}

function UsageLine({
  last,
  label,
  prefix = null,
  usedPercent,
  detail,
  trailingSlot = false,
}: {
  last: boolean;
  label: string;
  prefix?: string | null;
  usedPercent: number;
  detail: string;
  trailingSlot?: boolean;
}) {
  return (
    <span className="@container flex items-center gap-[7px] whitespace-nowrap">
      <span aria-hidden="true" className="text-subtle-foreground">
        {last ? "└" : "├"}
      </span>
      {/* Under 190px a row can't fit "7d fable" plus bars, percent and countdown, so it shows just "fable". */}
      <span className="w-[var(--usage-label,calc(7ch+1px))] shrink-0 truncate lowercase text-muted-foreground @max-[190px]:w-[var(--usage-label-narrow,calc(7ch+1px))]">
        {prefix === null ? null : (
          <span className="@max-[190px]:hidden">{prefix} </span>
        )}
        {label}
      </span>
      <UsageBlocks usedPercent={usedPercent} />
      <span
        className={cn(
          "w-[30px] shrink-0 text-right tabular-nums",
          usageTextColorClass(usedPercent),
        )}
      >
        {Math.round(usedPercent)}%
      </span>
      {/* Starts at the 10ch the bar leaves it, so a long detail truncates instead of squeezing the bar. A row's
          chevron sits over the detail's last 20px, inside it, so every row sizes the same and its bar lines up (#3908). */}
      <span
        aria-hidden="true"
        className="ml-[1ch] min-w-0 grow basis-[10ch] truncate tabular-nums text-subtle-foreground"
      >
        {trailingSlot ? <span className="block truncate pr-5">{detail}</span> : detail}
      </span>
    </span>
  );
}

function PlanUsage({ plan }: { plan: PlanSummary }) {
  return (
    <section
      aria-label="Cloudroom plan"
      className="border-b border-dashed border-sidebar-border pb-1.5"
    >
      {/* Too narrow for one line, "+ buy more" wraps whole onto its own; the plan name gives way first. */}
      <h2 className="flex min-w-0 flex-wrap items-center gap-x-2 font-normal">
        <img src="/icon-192.png?v=room" alt="" aria-hidden="true" className="size-3 shrink-0 object-contain" />
        <span className="shrink-0 lowercase text-primary-text">cloudroom</span>
        <span className="min-w-0 flex-1 truncate text-subtle-foreground">
          {plan.plan}
        </span>
        {/* Every plan can buy extra credits or upgrade on the billing page (ADR 20261112-235440), except in the native
            app, which shows no purchase links (App Review 3.1.3(f), phone roadmap Phase 5). */}
        {!("cloudroomNative" in window) && <UrlLink
          href={BILLING_URL}
          target="_blank"
          rel="noreferrer"
          onClick={() => { lastPlanAt = 0; }}
          className="ml-auto shrink-0 border border-border px-1.5 leading-5 text-primary-text no-underline hover:bg-primary/10"
        >
          + buy more
        </UrlLink>}
      </h2>
      {plan.meters.map((meter, index) => (
        <p
          key={meter.label}
          title={`${meter.used.toLocaleString("en-US")} of ${meter.limit.toLocaleString("en-US")} ${meter.label} used, ${meter.period ?? plan.period}`}
        >
          <span aria-hidden="true">
            <UsageLine
              last={!plan.left && index === plan.meters.length - 1}
              label={meter.label}
              usedPercent={planMeterPercent(meter)}
              detail={!plan.resetsAt ? planMeterLeft(meter) : meter.label === "extra" ? planMeterLeft(meter, "") : refillCountdown(plan.resetsAt)}
            />
          </span>
          <span className="sr-only">
            {`${meter.label}: ${Math.round(planMeterPercent(meter))}% used, ${planMeterLeft(meter)}`}
          </span>
        </p>
      ))}
      {/* Like the agents' rows: % used, then time until every plan credit comes back (ADR 20261108-142517); the
          credits left go on the line below. */}
      {plan.left && (
        <p className="flex items-center gap-[7px] whitespace-nowrap text-subtle-foreground">
          <span aria-hidden="true">└</span>
          <span className="min-w-0 truncate tabular-nums">{plan.left}</span>
        </p>
      )}
    </section>
  );
}

function UsageWindow({
  window,
  last,
  trailing,
}: {
  window: UsageWindowValue;
  last: boolean;
  trailing?: React.ReactNode;
}) {
  const [showReset, setShowReset] = useState(false);
  const reset = formatUsageReset(window.resetsAt);
  const countdown = formatResetCountdown(window.resetsAt);
  const value =
    window.cost === null
      ? Math.round(window.usedPercent) + "% used"
      : formatUsdCents(window.cost.usedUsdCents, true) +
        " / " +
        formatUsdCents(window.cost.limitUsdCents, false);
  const { prefix, label } = rowLabel(window.label);
  const row = (
    <button
      type="button"
      className="block w-full rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
      title={`${window.label} · ${reset ?? "Reset time not reported"}`}
      aria-label={`${window.label}: ${value}. ${reset ?? "Reset time not reported"}`}
      aria-expanded={showReset}
      onClick={() => setShowReset((shown) => !shown)}
    >
      <UsageLine
        last={last}
        label={label}
        prefix={prefix}
        usedPercent={window.usedPercent}
        detail={countdown ?? "—"}
        trailingSlot={Boolean(trailing)}
      />
      {showReset ? (
        <span className="block whitespace-normal pl-3.5 text-subtle-foreground">
          {reset ?? "Reset time not reported."}
          {window.cost === null ? "" : ` · ${value}`}
        </span>
      ) : null}
    </button>
  );
  if (!trailing) return row;
  return (
    <div className="relative">
      {row}
      <div className="absolute right-0 top-0">{trailing}</div>
    </div>
  );
}

function CreditsNote({ detail }: { detail: string | null }) {
  return (
    <p role="status" className="flex gap-[7px] text-destructive-text">
      <span aria-hidden="true" className="text-subtle-foreground">
        └
      </span>
      <span className="min-w-0">
        paying API prices{detail === null ? "" : ` · ${detail}`}
      </span>
    </p>
  );
}

function accountsOnCredits(
  snapshot: UsageSnapshot | null,
): Map<string, string> {
  const paid = new Map<string, string>();
  for (const machine of snapshot?.machines ?? [])
    for (const provider of machine.providers)
      if (
        provider.usage?.status === "ok" &&
        provider.usage.credits &&
        provider.inUse !== false
      )
        paid.set(
          `${provider.providerId}:${accountName(provider) ?? machine.id}`,
          provider.displayName,
        );
  return paid;
}

/** A tree-style status line under a provider, like `└ not installed`. */
function UsageNote({ children }: { children: string }) {
  return (
    <p className="flex gap-[7px] text-muted-foreground">
      <span aria-hidden="true" className="text-subtle-foreground">
        └
      </span>
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/** Signs in on this Mac; a missing Codex installs first, and `onUpdate` gets install start and sign-in URL (ADR 20261111-123959). */
async function signInMacCodex(
  onUpdate: (update: { installingSince: number | null; url: string | null }) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const call = async (method: "GET" | "POST") => {
    const response = await fetch(
      "/api/v1/cloudroom/mac/codex-login",
      method === "POST" ? { method, headers: { "content-type": "application/json" }, body: "{}", signal } : { signal },
    );
    if (!response.ok) throw new Error("Codex sign-in could not start.");
    return (await response.json()) as { state: string; message?: string; installing_since?: number | null; verification_url?: string | null };
  };
  let status = await call("POST");
  while (status.state === "waiting") {
    onUpdate({ installingSince: status.installing_since ?? null, url: status.verification_url ?? null });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (signal.aborted) return false;
    status = await call("GET");
  }
  if (status.state === "error") throw new Error(status.message ?? "Codex sign-in failed.");
  return status.state === "done";
}

/** "sign in" next to the note, styled like "+ buy more" in grey (David, 2026-11-16). */
const SIGN_IN_CLASS =
  "shrink-0 border border-subtle-foreground/70 px-1.5 leading-5 text-sidebar-foreground tabular-nums hover:bg-sidebar-accent disabled:opacity-60";

/** Sign in instead of "run `codex` in a terminal" (ADR 20261111-123959). */
function CodexSignIn({ label, onSignedIn }: { label: string; onSignedIn: () => void }) {
  const [state, setState] = useState<"idle" | "waiting" | "error">("idle");
  // Each 2 s poll refreshes the percent.
  const [installing, setInstalling] = useState<number | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { abortRef.current?.abort(); }, []);
  const signIn = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState("waiting");
    setUrl(null);
    setCopied(false);
    setError("");
    signInMacCodex((update) => {
      setInstalling(update.installingSince === null ? null : installPercent(update.installingSince));
      if (update.url) setUrl(update.url);
    }, controller.signal).then(
      (done) => {
        if (abortRef.current !== controller) return;
        setState("idle"); setInstalling(null); setUrl(null);
        if (done) onSignedIn();
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setState("error"); setInstalling(null); setUrl(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  };
  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setState("idle");
    setInstalling(null);
    setUrl(null);
    void fetch("/api/v1/cloudroom/mac/codex-login", { method: "DELETE", headers: { "content-type": "application/json" } }).catch(() => {});
  };
  const copyLink = () => {
    if (!url) return;
    void navigator.clipboard?.writeText(url).then(() => setCopied(true), () => {});
  };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <UsageNote>{installing !== null ? "installing codex" : state === "waiting" ? "finish in your browser" : label}</UsageNote>
        <button type="button" className={SIGN_IN_CLASS} disabled={state === "waiting"} onClick={signIn}>
          {installing !== null ? `installing ${installing}%` : state === "waiting" ? "waiting…" : "sign in"}
        </button>
        {state === "waiting" && url ? (
          <button type="button" className={SIGN_IN_CLASS} onClick={copyLink}>{copied ? "copied" : "copy link"}</button>
        ) : null}
        {state === "waiting" ? (
          <button type="button" className={SIGN_IN_CLASS} onClick={cancel}>cancel</button>
        ) : null}
      </div>
      {state === "error" ? <p role="alert" className="text-destructive">{error}</p> : null}
    </div>
  );
}

/** Other agents sign in with their own login command in the app's login terminal, like the model picker. */
function TerminalSignIn({ label, providerId, signIn }: { label: string; providerId: string; signIn: UsageSignIn }) {
  return (
    <div className="flex items-center gap-2">
      <UsageNote>{label}</UsageNote>
      <button
        type="button"
        className={SIGN_IN_CLASS}
        onClick={() =>
          window.dispatchEvent(
            new CustomEvent("cloudroom:provider-login", {
              detail: { providerId, hostId: signIn.hostId, onDone: signIn.onSignedIn },
            }),
          )
        }
      >
        sign in
      </button>
    </div>
  );
}

/** Sign-in runs on the computer running Cloudroom, so other machines and stored accounts keep their hint. */
type UsageSignIn = { hostId: string; onSignedIn: () => void };

/** Antigravity's and Cursor's third-party model limits fold under a chevron (Cursor: F#5982). Cursor's and Grok
 *  Build's extra spend does too (David, 2027-01-02). */
const COLLAPSIBLE_EXTRA = new Set(["acp-antigravity", "acp-cursor", "acp-grok"]);

function isExtraWindow(label: string): boolean {
  return /\b3p\b/iu.test(label) || label === "On-demand spend";
}

function ProviderUsageBody({ provider, signIn }: { provider: UsageProvider; signIn?: UsageSignIn | undefined }) {
  const [showExtra, setShowExtra] = useState(false);
  const usage = provider.usage;
  if (usage === null) return <UsageNote>Usage not reported.</UsageNote>;
  switch (usage.status) {
    case "ok": {
      const extraWindows = COLLAPSIBLE_EXTRA.has(provider.providerId)
        ? usage.windows.filter((window) => isExtraWindow(window.label))
        : [];
      // With nothing else to show, the extras stay open.
      const hasCollapsibleExtra =
        extraWindows.length > 0 && extraWindows.length < usage.windows.length;
      const primaryWindows = hasCollapsibleExtra
        ? usage.windows.filter((window) => !isExtraWindow(window.label))
        : usage.windows;
      const shownWindows = !hasCollapsibleExtra
        ? usage.windows
        : showExtra
          ? [...primaryWindows, ...extraWindows]
          : primaryWindows;
      const toggle = showExtra ? "Hide" : "Show";
      const hasSpend = extraWindows.some(
        (window) => window.label === "On-demand spend",
      );
      const toggleAnchorLabel =
        hasCollapsibleExtra && primaryWindows.length > 0
          ? primaryWindows[primaryWindows.length - 1]!.label
          : null;
      return shownWindows.length === 0 ? (
        usage.credits ? (
          <CreditsNote detail={usage.credits.detail} />
        ) : (
          <UsageNote>No usage limits reported for this plan.</UsageNote>
        )
      ) : (
        <div>
          {shownWindows.map((window, index) => (
            <UsageWindow
              key={window.label}
              window={window}
              last={!usage.credits && index === shownWindows.length - 1}
              trailing={
                toggleAnchorLabel === window.label ? (
                  <button
                    type="button"
                    aria-label={`${toggle} ${hasSpend ? "extra usage" : "third-party limits"}`}
                    aria-expanded={showExtra}
                    title={`${toggle} ${hasSpend ? "extra usage" : "third-party model limits"}`}
                    onClick={() => setShowExtra((open) => !open)}
                    className="ml-1 mt-[1px] flex size-4 shrink-0 items-center justify-center rounded text-subtle-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                  >
                    <Icon
                      name={showExtra ? "ChevronUp" : "ChevronDown"}
                      aria-hidden="true"
                      className="size-3"
                    />
                  </button>
                ) : undefined
              }
            />
          ))}
          {usage.credits ? <CreditsNote detail={usage.credits.detail} /> : null}
        </div>
      );
    }
    case "not_installed":
      return <UsageNote>Not installed on this machine.</UsageNote>;
    case "unauthenticated":
    case "expired": {
      const label = usage.status === "expired" ? "session expired" : "signed out";
      if (signIn && provider.providerId === "codex")
        return <CodexSignIn label={label} onSignedIn={signIn.onSignedIn} />;
      if (signIn) return <TerminalSignIn label={label} providerId={provider.providerId} signIn={signIn} />;
      return <UsageNote>{usage.status === "expired" ? provider.expiredHint : provider.signInHint}</UsageNote>;
    }
    case "error":
      return <UsageNote>{usage.message}</UsageNote>;
  }
}

function accountName(account: UsageProvider): string | null {
  return (
    account.accountLabel ??
    (account.usage?.status === "ok" ? account.usage.accountEmail : null)
  );
}

/** Agents whose accounts live on Settings → Agents → Accounts (the Accounts plugin). */
const ACCOUNT_AGENTS = new Set([
  "claude-code",
  "codex",
  "acp-cursor",
  "acp-grok",
  "acp-antigravity",
]);

/** A quiet grey "+" at the end of an agent's row that pops on hover: opens the Accounts page on that agent. */
function AddAccountButton({
  providerId,
  name,
}: {
  providerId: string;
  name: string;
}) {
  if (!ACCOUNT_AGENTS.has(providerId)) return null;
  const label = `Add ${name} account`;
  return (
    <UrlLink
      href={`/settings/plugins/accounts?agent=${encodeURIComponent(providerId)}`}
      title={label}
      aria-label={label}
      className="group flex size-[18px] shrink-0 items-center justify-center rounded-[4px] bg-sidebar-accent text-muted-foreground no-underline transition-colors duration-150 hover:bg-foreground/15 hover:text-sidebar-foreground"
    >
      <Icon name="Plus" aria-hidden="true" className="size-3 transition-transform duration-[350ms] ease-[cubic-bezier(0.34,1.9,0.64,1)] group-hover:scale-125 motion-reduce:transition-none" />
    </UrlLink>
  );
}

/** The account threads use, next to the provider name. With several accounts, it switches between them. */
function AccountChip({
  accounts,
  refresh,
}: {
  accounts: UsageProvider[];
  refresh: () => void;
}) {
  const shown =
    accounts.find((account) => account.inUse) ??
    (accounts.length === 1 ? accounts[0] : undefined);
  // Streamer mode hides emails. A name the user wrote stays.
  const [privacy] = useStreamerMode();
  const name = (account: UsageProvider) => {
    const label = accountName(account);
    return label === null ? null : hideEmail(label, privacy);
  };
  const label = shown ? name(shown) : null;
  const switchable = accounts.filter((account) => account.accountId);
  const chip = "block min-w-0 truncate font-normal text-subtle-foreground";
  if (label === null) return null;
  if (switchable.length < 2)
    return (
      <span title={label} className={chip}>
        {label}
      </span>
    );
  const use = async (account: UsageProvider) => {
    await fetch("/api/v1/plugins/accounts/rpc/accounts.use", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: account.providerId,
        id: account.accountId,
        where: "usage_box",
      }),
    }).catch(() => undefined);
    refresh();
  };
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={label}
          aria-label={`Account in use: ${label}`}
          className={cn(chip, "text-left hover:text-sidebar-foreground")}
        >
          {label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        {switchable.map((account) => (
          <DropdownMenuItem
            key={account.id}
            role="menuitemradio"
            aria-checked={account.inUse === true}
            onSelect={() => void use(account)}
            className="flex items-center gap-2"
          >
            <span className="min-w-0 flex-1 truncate">
              {name(account) ?? `This ${COMPUTER_TITLE}`}
            </span>
            <Icon
              name="Check"
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                account.inUse ? "opacity-100" : "opacity-0",
              )}
            />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MachineSelector({
  machines,
  activeMachine,
  onSelect,
}: {
  machines: UsageMachine[];
  activeMachine: UsageMachine | null;
  onSelect: (machineId: string) => void;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={machines.length === 0}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={
            activeMachine === null
              ? "Usage machine"
              : "Usage machine: " + activeMachine.displayName
          }
          disabled={machines.length === 0}
          className={cn(
            OPTION_BASE_CLASS_NAME,
            OPTION_INTERACTIVE_CLASS_NAME,
            LIST_HOVER_TRANSITION,
            "h-6 shrink overflow-hidden px-1 font-mono text-[10.5px] font-normal text-subtle-foreground hover:bg-sidebar-accent",
          )}
        >
          <span className="block min-w-0 flex-1 truncate">
            ~/{activeMachine?.displayName ?? "usage"}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        mobileTitle="Usage source"
        className="max-w-72"
      >
        {machines.map((machine) => {
          const isActive = machine.id === activeMachine?.id;
          return (
            <DropdownMenuItem
              key={machine.id}
              role="menuitemradio"
              aria-label={machine.displayName}
              aria-checked={isActive}
              onSelect={() => onSelect(machine.id)}
              className="flex items-center gap-2"
            >
              <Icon
                name={machine.id.startsWith("source:") ? "Layers" : "Laptop"}
                className="size-3.5 shrink-0"
              />
              <span className="min-w-0 flex-1 truncate">
                {machine.displayName}
              </span>
              <Icon
                name="Check"
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0",
                  isActive ? "opacity-100" : "opacity-0",
                )}
              />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const formatMinutes = (minutes: number) =>
  minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;

/** Today's and the last 7 days' active minutes, shown only while the Time in Cloudroom plugin is enabled. */
function TimeInCloudroom() {
  const [time, setTime] = useState<{ today: number; week: number } | null>(null);
  useEffect(() => {
    let live = true;
    let timer: number | null = null;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      const { days = {} } = (await (await fetch("/api/v1/cloudroom/time-in-app")).json()) as { days?: Record<string, number> };
      const day = (back: number) => new Date(Date.now() - back * 864e5).toLocaleDateString("en-CA");
      const week = [0, 1, 2, 3, 4, 5, 6].reduce((sum, back) => sum + (days[day(back)] ?? 0), 0);
      if (live) setTime({ today: days[day(0)] ?? 0, week });
    };
    // The plugin list is checked once, when the panel opens; then the minutes, once a minute.
    void (async () => {
      const list = (await (await fetch("/api/v1/plugins")).json()) as { plugins?: { id: string; enabled: boolean }[] };
      if (!live || !list.plugins?.some((plugin) => plugin.id === "time-in-cloudroom" && plugin.enabled)) return;
      await load();
      if (live) timer = window.setInterval(() => void load().catch(() => {}), 60_000);
    })().catch(() => {});
    return () => {
      live = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, []);
  if (time === null) return null;
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <section aria-label="Time in Cloudroom" className="flex shrink-0 items-center gap-1 tabular-nums">
            <Icon name="Clock" aria-hidden="true" className="size-3 shrink-0" />
            {formatMinutes(time.today)}
          </section>
        </TooltipTrigger>
        <TooltipContent side="top" className="grid grid-cols-[auto_auto] gap-x-4 border border-border bg-popover text-popover-foreground shadow-md">
          <span className="text-muted-foreground">Today</span>
          <span className="text-right tabular-nums">{formatMinutes(time.today)}</span>
          <span className="text-muted-foreground">Last 7 days</span>
          <span className="text-right tabular-nums">{formatMinutes(time.week)}</span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

const PLAN_RETRY_MS = 10_000;
// Hovering the footer button mounts the card early, so a plan read this recently is reused instead of asking the website again.
const PLAN_REUSE_MS = 60_000;
const MONO_CLASS = "font-mono text-[10.5px] leading-[1.75]";
const CARD_HEADER_CLASS =
  "mx-1.5 flex h-9 min-w-0 shrink-0 items-center gap-1 border-b border-sidebar-border pr-1 font-mono text-[10.5px] text-subtle-foreground";
const BILLING_URL = "https://www.cloudroom.dev/billing?from=usage_panel";

function usePlanSummary(): [PlanSummary | null, () => void] {
  const [plan, setPlan] = useState(lastPlan);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | null = null;
    const load = () => {
      const next = (summary: PlanSummary | null) => {
        if (controller.signal.aborted) return;
        timer = window.setTimeout(load, summary === null ? PLAN_RETRY_MS : CARD_MAX_AGE_MS);
      };
      if (document.visibilityState === "hidden") return next(lastPlan);
      loadPlanSummary(controller.signal).then(
        (summary) => {
          lastPlan = summary;
          lastPlanAt = Date.now();
          setPlan(summary);
          next(summary);
        },
        () => next(null),
      );
    };
    const age = Date.now() - lastPlanAt;
    if (reloads === 0 && lastPlan !== null && age < PLAN_REUSE_MS)
      timer = window.setTimeout(load, CARD_MAX_AGE_MS - age);
    else load();
    return () => {
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [reloads]);
  return [plan, useCallback(() => setReloads((count) => count + 1), [])];
}

export function ProviderUsageStatusContent({
  dismiss,
  snapshot,
  threadMachineId,
  plan = null,
  reloadPlan,
  refreshEnabled = true,
}: ExperimentalSidebarFooterDisclosureProps & {
  snapshot: UsageStoreSnapshot;
  threadMachineId: string | null;
  plan?: PlanSummary | null;
  reloadPlan?: () => void;
  refreshEnabled?: boolean;
}) {
  const [privacy] = useStreamerMode();
  const [, refreshCountdowns] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(
      () => refreshCountdowns((tick) => tick + 1),
      60_000,
    );
    return () => window.clearInterval(timer);
  }, []);
  const machines = snapshot.data?.machines ?? [];
  const [requestedMachineId, setRequestedMachineId] = useState<string | null>(
    lastMachineId,
  );
  const activeMachine = selectUsageMachine(
    machines,
    requestedMachineId,
    threadMachineId,
  );
  const providers = useMemo(() => {
    const groups = new Map<
      string,
      UsageProvider & { accounts: UsageProvider[] }
    >();
    for (const account of activeMachine?.providers ?? []) {
      if (account.usage?.status === "not_installed" || account.duplicate)
        continue;
      // This computer's Antigravity login appears only while connected (David, 2026-11-21). Added accounts always do.
      if (
        account.providerId === "acp-antigravity" &&
        (!account.accountId || account.accountId === "local") &&
        account.usage?.status !== "ok"
      )
        continue;
      const group = groups.get(account.providerId);
      if (group) group.accounts.push(account);
      else
        groups.set(account.providerId, {
          ...account,
          id: account.providerId,
          accounts: [account],
        });
    }
    return [...groups.values()];
  }, [activeMachine]);
  const hasUsage = hasReportedUsage(
    providers.flatMap((provider) => provider.accounts),
  );
  const feedback =
    activeMachine === null
      ? snapshot.error !== null
        ? usageFeedbackMessages.loadFailed
        : snapshot.isRefreshing
          ? usageFeedbackMessages.loading
          : usageFeedbackMessages.noSources
      : activeMachine.status === "disconnected"
        ? offlineUsageMessage(activeMachine, hasUsage)
        : snapshot.error !== null || activeMachine.error !== null
          ? hasUsage
            ? usageFeedbackMessages.refreshFailed
            : usageFeedbackMessages.loadFailed
          : providers.length === 0
            ? emptyUsageMessage(activeMachine)
            : null;
  const activeMachineId = activeMachine?.id ?? null;
  const hasProviders = providers.length > 0;

  useEffect(() => {
    if (!refreshEnabled || activeMachineId === null || !hasProviders) return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void refreshUsage({
        force: false,
        machineIds: [activeMachineId],
        maxAgeMs: CARD_MAX_AGE_MS,
      });
    };
    refresh();
    const timer = window.setInterval(refresh, CARD_MAX_AGE_MS);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [activeMachineId, hasProviders, refreshEnabled]);

  const selectMachine = useCallback((machineId: string) => {
    lastMachineId = machineId;
    setRequestedMachineId(machineId);
  }, []);

  return (
    // Grows to fit every subscription; only a very short window scrolls the list (David, 2026-11-21).
    <div className="flex max-h-[calc(100dvh-8rem)] flex-col">
      <div data-provider-usage-header="" className={CARD_HEADER_CLASS}>
        <div className="flex min-w-0 flex-1">
          <MachineSelector
            machines={machines}
            activeMachine={activeMachine}
            onSelect={selectMachine}
          />
        </div>
        <TimeInCloudroom />
        <button
          type="button"
          aria-label="Reload provider usage"
          disabled={snapshot.isRefreshing}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-subtle-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring disabled:opacity-50"
          onClick={() => {
            reloadPlan?.();
            void refreshUsage({
              force: true,
              machineIds: activeMachineId === null ? null : [activeMachineId],
              maxAgeMs: 0,
            });
          }}
        >
          <Icon
            name="RotateCcw"
            aria-hidden="true"
            className={
              "size-3 " + (snapshot.isRefreshing ? "animate-spin" : "")
            }
          />
        </button>
        <button
          type="button"
          aria-label="Collapse provider usage"
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-subtle-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          onClick={dismiss}
        >
          <Icon name="ChevronDown" aria-hidden="true" className="size-3.5" />
        </button>
      </div>
      <div
        className={cn(
          "min-h-0 space-y-1.5 overflow-y-auto px-[11px] pb-2.5 pt-1.5",
          MONO_CLASS,
        )}
        style={labelColumnStyle(
          providers.flatMap((provider) =>
            provider.accounts.flatMap((account) =>
              account.usage?.status === "ok" ? account.usage.windows : [],
            ),
          ),
        )}
      >
        {plan === null || plan.meters.length === 0 ? null : (
          <PlanUsage plan={plan} />
        )}
        {feedback === null ? null : (
          <UsageFeedback
            message={feedback}
            compact={!!dismiss && feedback === usageFeedbackMessages.refreshFailed}
            loading={feedback === usageFeedbackMessages.loading}
          />
        )}
        {providers.map((provider) => (
          <section key={provider.id} aria-label={provider.displayName}>
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="flex min-w-0 flex-1 items-center gap-2 font-normal">
                <ProviderIcon
                  providerKind="agent"
                  provider={provider}
                  fallback="Bot"
                  className="size-3 shrink-0"
                />
                <span className="shrink-0 lowercase text-primary-text">
                  {provider.displayName}
                </span>
                <AccountChip
                  accounts={provider.accounts}
                  refresh={() =>
                    void refreshUsage({
                      force: false,
                      machineIds:
                        activeMachineId === null ? null : [activeMachineId],
                      maxAgeMs: CARD_MAX_AGE_MS,
                    })
                  }
                />
              </h2>
              <AddAccountButton
                providerId={provider.id}
                name={provider.displayName}
              />
            </div>
            {(provider.accounts.some((account) => account.accountId)
              ? [
                  provider.accounts.find((account) => account.inUse) ??
                    provider.accounts[0]!,
                ]
              : provider.accounts
            ).map((account) => (
                  <div key={account.id}>
                    {account.accountLabel === null ||
                    provider.accounts.length === 1 ||
                    account.accountId ? null : (
                      <h3
                        title={hideEmail(account.accountLabel, privacy)}
                        className="truncate text-subtle-foreground"
                      >
                        {hideEmail(account.accountLabel, privacy)}
                      </h3>
                    )}
                    {account.usage === null && snapshot.isRefreshing ? (
                      <UsageNote>{usageFeedbackMessages.loading}</UsageNote>
                    ) : account.usage === null &&
                      (activeMachine?.error != null ||
                        snapshot.error !== null) ? (
                      <UsageNote>{usageFeedbackMessages.unavailable}</UsageNote>
                    ) : (
                      <ProviderUsageBody
                        provider={account}
                        signIn={
                          !activeMachine?.primary ||
                          (account.accountId && account.accountId !== "local")
                            ? undefined
                            : {
                                hostId: activeMachine.id,
                                onSignedIn: () =>
                                  void refreshUsage({
                                    force: true,
                                    machineIds: [activeMachine.id],
                                    maxAgeMs: 0,
                                  }),
                              }
                        }
                      />
                    )}
                  </div>
                ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function ProviderUsageStatus(props: ExperimentalSidebarFooterDisclosureProps) {
  const snapshot = useSyncExternalStore(
    subscribeStore,
    getStoreSnapshot,
    getStoreSnapshot,
  );
  const { threadId } = useRoomContext();
  const sidebarThreads = experimental_useSidebarThreads();
  const threadMachineId = useMemo(
    () =>
      sidebarThreads.threads.find((thread) => thread.id === threadId)?.host
        ?.id ?? null,
    [sidebarThreads.threads, threadId],
  );
  const [plan, reloadPlan] = usePlanSummary();
  useRealtime(
    "usage-updated",
    useCallback(() => {
      const machines = storeSnapshot.data?.machines ?? [];
      const active = selectUsageMachine(machines, lastMachineId, threadMachineId);
      void refreshUsage({
        force: false,
        machineIds: active ? [active.id] : null,
        maxAgeMs: 24 * 60 * 60_000,
      });
    }, [threadMachineId]),
  );
  return (
    <ProviderUsageStatusContent
      {...props}
      snapshot={snapshot}
      threadMachineId={threadMachineId}
      plan={plan}
      reloadPlan={reloadPlan}
    />
  );
}

export default definePluginApp((app) => {
  const footer = app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "usage",
    label: "Provider usage",
    icon: "ChartColumn",
    component: ProviderUsageStatus,
  });
  app.contentScripts.register({
    id: "refresh-usage",
    mount({ signal }) {
      let timer: number | null = null;
      let hiddenAt = document.visibilityState === "hidden" ? Date.now() : null;
      let blurredAt: number | null = null;
      const scheduleSafetyRefresh = () => {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
        if (signal.aborted) return;
        timer = window.setTimeout(runSafetyRefresh, BACKGROUND_REFRESH_MS);
      };
      const reconcile = async (maxAgeMs: number) => {
        if (storeSnapshot.data === null)
          await refreshUsage({
            force: false,
            machineIds: null,
            maxAgeMs,
            signal,
          });
        const machineIds = (storeSnapshot.data?.machines ?? [])
          .filter((machine) => machine.status === "connected")
          .map((machine) => machine.id);
        if (machineIds.length > 0 && !signal.aborted)
          await refreshUsage({ force: false, machineIds, maxAgeMs, signal });
      };
      const runSafetyRefresh = () => {
        void reconcile(BACKGROUND_REFRESH_MS);
        scheduleSafetyRefresh();
      };
      let notified = new Set<string>();
      const showCredits = () => {
        const paid = accountsOnCredits(storeSnapshot.data);
        const names = [...new Set(paid.values())];
        footer.setAlert(
          names.length === 0
            ? null
            : `${names.join(" and ")} on usage credits at API pricing`,
        );
        for (const [key, name] of paid)
          if (
            !notified.has(key) &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          )
            new Notification(`${name} is using usage credits`, {
              body: "Your plan limit is at 100%. New requests are billed at API pricing.",
              tag: `provider-usage-credits-${key}`,
            });
        if (storeSnapshot.data !== null) notified = new Set(paid.keys());
      };
      const unsubscribe = subscribeStore(showCredits);
      const onActive = () => {
        const inactiveAt =
          hiddenAt === null
            ? blurredAt
            : blurredAt === null
              ? hiddenAt
              : Math.min(hiddenAt, blurredAt);
        hiddenAt = null;
        blurredAt = null;
        if (
          inactiveAt !== null &&
          Date.now() - inactiveAt >= FOCUS_MAX_AGE_MS
        ) {
          void reconcile(FOCUS_MAX_AGE_MS);
        }
        scheduleSafetyRefresh();
      };
      const onVisibilityChange = () => {
        if (document.visibilityState === "hidden") {
          hiddenAt ??= Date.now();
          return;
        }
        onActive();
      };
      const onBlur = () => {
        blurredAt ??= Date.now();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("blur", onBlur);
      window.addEventListener("focus", onActive);
      void reconcile(BACKGROUND_REFRESH_MS);
      scheduleSafetyRefresh();
      return () => {
        unsubscribe();
        footer.setAlert(null);
        if (timer !== null) window.clearTimeout(timer);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("blur", onBlur);
        window.removeEventListener("focus", onActive);
      };
    },
  });
});
