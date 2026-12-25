import { createContext, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { z } from "zod";
import { PROVIDER_AUTH_FAILED_TITLE, type ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { hideEmail, useStreamerMode } from "@cloudroom/shared-ui/lib/streamer-mode";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ClaudeInlineSignIn,
  useClaudeConnection,
  useInstallPercent,
  type ClaudeConnectionTarget,
} from "@/components/ClaudeConnection";
import { CopyableInlineLabel } from "@/components/ui/copy-button";
import { useCloudroomThread, useRetryCloudStart } from "@/hooks/queries/cloudroom-queries";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useSystemConfig, useSystemProviders } from "@/hooks/queries/system-queries";
import { useThreadQueuedMessages } from "@/hooks/queries/thread-detail-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { cancelCloudReconnect, reconnectCloud, useCloudReconnect } from "@/lib/cloud-reconnect";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { isLoopbackHostname } from "@/lib/links/addresses";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import {
  getProviderIconInfo,
  getProviderIconTintStyle,
} from "@/lib/display/provider-icons";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import {
  nextAccount,
  switchAccount,
  usePlanLimitAccounts,
  type PlanLimitAccount,
} from "./plan-limit-accounts";
import { isGoogleVerifyRow } from "./GoogleVerifyRow";
import { hermesLoginRow } from "./CloudLoginRow";
import { FallbackAgentActions, useFallbackSwitch } from "./ErrorRecoveryRow";
import { MenuRow, SplitButton } from "./PlanLimitRow";
import { lastRowBeforeWarnings } from "./plan-limit-agents";

/** The latest auth-failure or Hermes-login error row at the tail of a stopped thread. */
export const LatestAuthFailureRowIdContext = createContext<string | null>(null);

const LOGIN_COMMANDS: Record<string, string> = {
  "acp-cursor": "cursor-agent login",
};

const SHORT_NAMES: Record<string, string> = {
  "claude-code": "Claude",
  codex: "Codex",
  "acp-cursor": "Cursor",
};

export function isAuthFailureRow(row: ThreadTimelineViewRow): boolean {
  return (
    row.kind === "system" &&
    row.systemKind === "error" &&
    row.title === PROVIDER_AUTH_FAILED_TITLE
  );
}

/** Returns the tail auth-failure row id while the thread is stopped. */
export function findLatestAuthFailureRowId(
  rows: readonly ThreadTimelineViewRow[],
  running: boolean,
): string | null {
  if (running) return null;
  let candidates = rows;
  for (;;) {
    const last = lastRowBeforeWarnings(candidates);
    if (last?.kind === "turn" && last.children) {
      candidates = last.children;
      continue;
    }
    return last && (isAuthFailureRow(last) || isGoogleVerifyRow(last) || hermesLoginRow(last)) ? last.id : null;
  }
}

/** Signs in on this Mac; a missing Codex installs first, and `onUpdate` gets install start and sign-in URL (ADR 20261111-123959). */
async function signInMacCodex(
  onUpdate: (update: { installingSince: number | null; url: string | null }) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const call = async (method: "GET" | "POST") => {
    const response = await fetch(
      "/api/v1/cloudroom/mac/codex-login",
      method === "POST"
        ? { method, headers: { "content-type": "application/json" }, body: "{}", signal }
        : { signal },
    );
    if (!response.ok) throw new Error("Codex sign-in could not start.");
    return (await response.json()) as {
      state: string;
      message?: string;
      installing_since?: number | null;
      verification_url?: string | null;
    };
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
  if (status.state === "error") {
    throw new Error(status.message ?? "Codex sign-in failed.");
  }
  return status.state === "done";
}

function CodexInlineSignIn({
  onSignedIn,
  continuing,
}: {
  onSignedIn: () => void;
  continuing: boolean;
}) {
  const [waiting, setWaiting] = useState(false);
  const [installingSince, setInstallingSince] = useState<number | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const installing = useInstallPercent(installingSince);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { abortRef.current?.abort(); }, []);
  const signIn = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setWaiting(true);
    setUrl(null);
    setCopied(false);
    setError("");
    signInMacCodex((update) => {
      setInstallingSince(update.installingSince);
      if (update.url) setUrl(update.url);
    }, controller.signal)
      .then((done) => { if (done && !controller.signal.aborted) onSignedIn(); }, (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (abortRef.current === controller) {
          setWaiting(false);
          setInstallingSince(null);
          setUrl(null);
        }
      });
  };
  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setWaiting(false);
    setInstallingSince(null);
    setUrl(null);
    void fetch("/api/v1/cloudroom/mac/codex-login", { method: "DELETE", headers: { "content-type": "application/json" } }).catch(() => {});
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="tabular-nums"
          disabled={waiting || continuing}
          onClick={signIn}
        >
          {waiting || continuing ? (
            <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
          ) : null}
          {continuing
            ? "Starting…"
            : installing !== null
              ? `Installing ${installing}%`
              : waiting
                ? "Waiting…"
                : "Sign in"}
        </Button>
        {waiting && url ? (
          <>
            <Button type="button" size="sm" variant="ghost" onClick={() => openUrlInExternalBrowser(url)}>
              <Icon name="ExternalLink" className="size-3.5" aria-hidden />
              Open again
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void copyToClipboardWithToast(url, { successMessage: null, errorMessage: "Copy failed." }).then(setCopied)}
            >
              {copied ? "Copied" : "Copy link"}
            </Button>
          </>
        ) : null}
        {waiting ? (
          <Button type="button" size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        ) : null}
      </div>
      {installing !== null || waiting ? (
        <p className="text-xs text-muted-foreground">
          {installing !== null
            ? "Installing Codex first."
            : "Finish signing in in your browser."}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The banner's Reconnect, for a Cloud thread. Core then runs what the dead login refused and the messages behind it. */
function CodexCloudSignIn({ threadId, healing }: { threadId: string; healing: boolean }) {
  const { waiting, url, error } = useCloudReconnect("codex");
  const saved = 1 + (useThreadQueuedMessages(threadId).data?.length ?? 0);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={healing || waiting} onClick={() => reconnectCloud("codex", () => {})}>
          {healing || waiting ? <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden /> : null}
          {healing ? "Reconnecting…" : waiting ? "Waiting…" : "Sign in"}
        </Button>
        {waiting && url ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => openUrlInExternalBrowser(url)}>
            <Icon name="ExternalLink" className="size-3.5" aria-hidden />
            Open again
          </Button>
        ) : null}
        {waiting ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => cancelCloudReconnect("codex")}>
            Cancel
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-muted-foreground">
        {waiting
          ? "Finish signing in in your browser."
          : `${saved > 1 ? `Your ${saved} messages are saved. They run` : "Your message is saved. It runs"} as soon as ${healing ? "Codex reconnects" : "you sign in"}.`}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const claudeStartSchema = z.object({ sessionId: z.string(), authorizeUrl: z.string().nullable() });
const claudePollSchema = z.object({
  status: z.enum(["pending", "complete", "error"]),
  message: z.string().nullable(),
  authorizeUrl: z.string().nullish(),
});
const isRemoteBrowser = () =>
  typeof window !== "undefined" &&
  window.location.protocol !== "file:" &&
  Boolean(window.location.hostname) &&
  !isLoopbackHostname(window.location.hostname);
const maskEmails = (text: string, privacy: boolean) =>
  text.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, (email) => hideEmail(email, privacy));

/** Inline sign-in / switch controls for an added Claude account managed by the `accounts` plugin. */
function AddedClaudeInlineSignIn({
  account,
  others,
  threadId,
  onContinue,
  continuing,
}: {
  account: PlanLimitAccount;
  others: readonly PlanLimitAccount[];
  threadId: string;
  onContinue: () => void;
  continuing: boolean;
}) {
  const [privacy] = useStreamerMode();
  const remote = isRemoteBrowser();
  const [step, setStep] = useState<{ sessionId: string; url: string | null; second: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onContinueRef = useRef(onContinue);
  useEffect(() => {
    onContinueRef.current = onContinue;
  }, [onContinue]);

  const start = useMutation({
    mutationFn: async () =>
      claudeStartSchema.parse(
        await callPluginRpc(fetch, "accounts", "claude.start", { id: account.id }),
      ),
    meta: { showErrorToast: false },
    onMutate: () => setError(null),
    onSuccess: (started) => {
      setStep({ sessionId: started.sessionId, url: started.authorizeUrl, second: false });
      if (started.authorizeUrl) openUrlInExternalBrowser(started.authorizeUrl);
    },
    onError: (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
  });

  const pickOther = useMutation({
    mutationFn: (accountId: string) =>
      switchAccount({ providerId: "claude-code", accountId, threadId, isCloud: false, where: null }),
    meta: { showErrorToast: false },
    onMutate: () => setError(null),
    onError: (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
  });

  useEffect(() => {
    if (!step) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(
      () => {
        if (cancelled || inFlight) return;
        inFlight = true;
        void callPluginRpc(fetch, "accounts", "claude.poll", { sessionId: step.sessionId })
          .then((raw) => {
            if (cancelled) return;
            const result = claudePollSchema.parse(raw);
            if (result.status === "complete") {
              setStep(null);
              onContinueRef.current();
            } else if (result.status === "error") {
              setStep(null);
              setError(result.message ?? "Claude sign-in failed.");
            } else if (result.authorizeUrl && result.authorizeUrl !== step.url) {
              setStep({ ...step, url: result.authorizeUrl, second: step.url !== null });
              openUrlInExternalBrowser(result.authorizeUrl);
            }
          })
          // A failed call keeps polling, as in Settings: the server ends an expired sign-in with `error`.
          .catch(() => {})
          .finally(() => {
            inFlight = false;
          });
      },
      step.url === null ? 500 : 2000,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [step]);

  const busy = start.isPending || pickOther.isPending;

  return (
    <div className="flex flex-col gap-2">
      {step ? (
        step.url === null ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Icon name="Spinner" className="size-3.5 animate-spin text-primary" aria-hidden />
            <span>Starting sign-in…</span>
            <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setStep(null)}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => openUrlInExternalBrowser(step.url!)}>
                <Icon name="ExternalLink" className="size-3.5" aria-hidden />
                Open sign-in page
              </Button>
              <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setStep(null)}>
                Cancel
              </Button>
            </div>
            <p className="text-muted-foreground">
              {(() => {
                const target = account.email ? maskEmails(account.email, privacy) : null;
                return step.second
                  ? target
                    ? `Approve ${target} once more in your browser for Cloud (2 of 2).`
                    : "Approve once more in your browser for Cloud (2 of 2)."
                  : target
                    ? `Approve ${target} in your browser (1 of 2). This updates automatically.`
                    : "Approve in your browser (1 of 2). This updates automatically.";
              })()}
            </p>
            <div className="max-w-sm rounded-md border border-input px-2 py-1">
              <CopyableInlineLabel text={step.url} label="Copy sign-in link" successMessage="Sign-in link copied." />
            </div>
          </div>
        )
      ) : !account.localSignedOut ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={continuing || busy} onClick={onContinue}>
            <Icon name="RotateCcw" className="size-3.5" aria-hidden />
            {continuing ? "Starting…" : "Continue"}
          </Button>
          {remote ? (
            <span className="text-xs text-muted-foreground">Sign in again on your computer.</span>
          ) : (
            <Button type="button" size="sm" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => start.mutate()}>
              {start.isPending ? "Opening sign-in…" : "Sign in again"}
            </Button>
          )}
        </div>
      ) : (
        // The plan-limit row's layout (David, 2026-12-03): one button signs in, the other switches, its arrow lists accounts.
        <div className="flex flex-wrap items-center gap-2">
          {remote ? (
            <span className="text-xs text-muted-foreground">Sign in to this Claude account on your computer.</span>
          ) : (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => start.mutate()}>
              <Icon name={start.isPending ? "Spinner" : "RotateCcw"} className={cn("size-3.5", start.isPending && "animate-spin")} aria-hidden />
              {start.isPending ? "Opening sign-in…" : "Sign in again"}
            </Button>
          )}
          {pickOther.isPending ? (
            <Button type="button" size="sm" variant="outline" disabled>
              <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
              Switching account
            </Button>
          ) : others.length > 0 ? (
            <SplitButton
              logo={null}
              label="Switch account"
              onClick={() => {
                const next = nextAccount(others, "");
                if (next) pickOther.mutate(next.id);
              }}
              menuLabel="Switch to"
              moreLabel="Other accounts"
            >
              {others.map((other) => (
                <MenuRow key={other.id} logo={null} label={maskEmails(other.label, privacy)} onSelect={() => pickOther.mutate(other.id)} />
              ))}
            </SplitButton>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="text-xs leading-relaxed text-destructive">
          {error.split(/([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g).map((part, index) =>
            index % 2 === 1 ? (
              <span
                key={index}
                className="mx-0.5 inline-block rounded bg-foreground/[0.10] px-1.5 py-px font-medium text-foreground"
              >
                {maskEmails(part, privacy)}
              </span>
            ) : (
              part
            ),
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Inline auth-failure row in the timeline (Option A, David 2026-11-21): replaces the raw
 * "Provider authorization failed" error box and the old floating sign-in card above the composer.
 */
export function AuthFailureRow({
  row,
  latest,
  className,
}: {
  row: ThreadTimelineViewRow;
  latest: boolean;
  className?: string;
}) {
  const thread = useThread(row.threadId).data;
  const environmentQuery = useEnvironment(thread?.environmentId);
  const environment = environmentQuery.data;
  const providers = useSystemProviders().data;
  const isCloud = thread?.executionTarget === "cloud";
  const cloudState = useCloudroomThread(row.threadId, latest && isCloud).data;
  const retryCloudStart = useRetryCloudStart(row.threadId);
  const retry = useMutation({
    // Turn retry is Local-only. Core continues a Cloud thread itself once a new login lands; this follow-up is the
    // manual way, for a sandbox that was asleep then.
    mutationFn: (): Promise<unknown> =>
      isCloud
        ? sdk.threads.send({ threadId: row.threadId, mode: "auto", input: [{ type: "text", text: "Continue where you left off.", mentions: [] }] })
        : sdk.threads.retry({ threadId: row.threadId, reason: "Signed in again" }),
    meta: { showErrorToast: false },
  });
  const [showDetail, setShowDetail] = useState(false);
  const [privacy] = useStreamerMode();

  const rowProvider =
    row.kind === "system" && row.systemKind === "error"
      ? row.errorProvider
      : undefined;
  const providerId = rowProvider ?? thread?.providerId ?? "claude-code";
  const provider = providers?.find((entry) => entry.id === providerId) ?? null;
  const name = SHORT_NAMES[providerId] ?? provider?.displayName ?? providerId;
  const Logo = getProviderIconInfo("agent", providerId, provider).icon;
  const tint = provider ? getProviderIconTintStyle(provider) : undefined;
  const detail = row.kind === "system" ? row.detail : null;

  const isClaude = providerId === "claude-code";
  const hostId = environment?.hostId ?? null;
  const claudeTarget: ClaudeConnectionTarget = isCloud
    ? { target: "cloud" }
    : { target: "local", hostId, environmentId: thread?.environmentId ?? null };
  const stopped =
    !thread || thread.status === "idle" || thread.status === "error";
  const active = latest && stopped;
  const sw = useFallbackSwitch(row.threadId, active);
  const checkAdded = active && isClaude && !isCloud;
  const claudeAccounts = usePlanLimitAccounts("claude-code", true, {
    enabled: checkAdded,
    fresh: true,
  });
  const systemConfig = useSystemConfig({ enabled: checkAdded && Boolean(hostId) });
  const accountsReady =
    !checkAdded ||
    (claudeAccounts.loaded &&
      (!thread?.environmentId || !environmentQuery.isPending) &&
      (!hostId || !systemConfig.isPending));
  const onThisComputer =
    !hostId ||
    (systemConfig.data?.primaryHostId != null &&
      hostId === systemConfig.data.primaryHostId);
  const addedAccount =
    accountsReady &&
    claudeAccounts.inUse &&
    claudeAccounts.inUse.id !== "local" &&
    (onThisComputer || claudeAccounts.inUse.remoteReady || claudeAccounts.inUse.limitedLogin)
      ? claudeAccounts.inUse
      : null;
  // A thread on another machine runs on the account's one-year token. Signing in here would give the account a full
  // login, which that machine can't use, so the row only points to Settings.
  const remoteAccount = addedAccount && !onThisComputer ? addedAccount : null;
  const claudeAuth = useClaudeConnection(
    claudeTarget,
    active && isClaude && (isCloud || (accountsReady && !addedAccount)),
    false,
    true,
  );
  // Cloud only knows a login is saved, not that Claude accepts it.
  const claudeConnected =
    isClaude &&
    !isCloud &&
    (addedAccount
      ? !addedAccount.localSignedOut
      : claudeAuth.data?.state === "connected");

  if (sw.switchingChecklist) {
    return sw.switchingChecklist(`${name} login expired`, className);
  }

  if (!active) {
    return (
      <p
        className={cn(
          "flex items-center gap-2 py-1 text-sm text-muted-foreground",
          className,
        )}
      >
        <span className="inline-flex shrink-0" style={tint}>
          <Logo className="size-3.5" />
        </span>
        {name} login expired
      </p>
    );
  }

  const useCloudRetry = isCloud && Boolean(cloudState?.failedStart || cloudState?.authRequired);
  const onContinue = () => {
    if (useCloudRetry) retryCloudStart.mutate();
    else retry.mutate();
  };
  const continuing = useCloudRetry ? retryCloudStart.isPending : retry.isPending;
  const retryError = useCloudRetry ? retryCloudStart.error : retry.error;
  const command = LOGIN_COMMANDS[providerId];

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex flex-wrap items-center gap-2.5 text-base font-semibold text-foreground">
        <span className="inline-flex shrink-0" style={tint}>
          <Logo className="size-[18px]" />
        </span>
        <span>{name} login expired</span>
        {addedAccount ? (
          <span className="text-sm font-normal text-muted-foreground">{maskEmails(addedAccount.label, privacy)}</span>
        ) : null}
        {claudeConnected ? (
          <span className="inline-flex items-center gap-1 text-sm font-normal text-muted-foreground">
            <Icon name="Check" className="size-3.5 text-success" aria-hidden />
            Connected
          </span>
        ) : null}
      </p>
      <div className="pl-7">
        <div className="flex flex-wrap items-start gap-2">
          {isClaude && !remoteAccount ? (
            addedAccount ? (
              <AddedClaudeInlineSignIn
                key={addedAccount.id}
                account={addedAccount}
                others={claudeAccounts.others}
                threadId={row.threadId}
                onContinue={onContinue}
                continuing={continuing}
              />
            ) : isCloud || accountsReady ? (
              <ClaudeInlineSignIn
                target={claudeTarget}
                onContinue={onContinue}
                continuing={continuing}
                fresh
                rejected={isCloud}
              />
            ) : null
          ) : providerId === "codex" && !isCloud ? (
            <CodexInlineSignIn onSignedIn={onContinue} continuing={continuing} />
          ) : providerId === "codex" ? (
            <CodexCloudSignIn threadId={row.threadId} healing={cloudState?.codexHealing === true} />
          ) : (
            <div className="flex flex-col gap-2">
              {remoteAccount ? (
                <p className="text-xs text-muted-foreground">
                  If Continue fails, sign in again in Settings → Agents → Accounts.
                </p>
              ) : command ? (
                <p className="text-xs text-muted-foreground">
                  Run <code className="font-mono text-foreground">{command}</code> in your terminal, then continue.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={continuing || sw.busy}
                  onClick={onContinue}
                >
                  <Icon name="RotateCcw" className="size-3.5" aria-hidden />
                  {continuing ? "Retrying…" : "Continue"}
                </Button>
                <FallbackAgentActions sw={sw} disabled={continuing} />
              </div>
            </div>
          )}
          {(isClaude && !remoteAccount) || (providerId === "codex" && !isCloud) ? (
            <FallbackAgentActions sw={sw} disabled={continuing} />
          ) : null}
        </div>
        {retryError ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {retryError.message.replace(/^HTTP \d+: /, "")}
          </p>
        ) : null}
      </div>
      {detail && !addedAccount ? (
        <div className="pl-7">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
            onClick={() => setShowDetail((open) => !open)}
          >
            <span>{name}'s message</span>
            <Icon
              name={showDetail ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
              aria-hidden
            />
          </button>
          {showDetail ? (
            <p className="mt-2 max-w-[620px] whitespace-pre-wrap font-mono text-xs leading-relaxed text-muted-foreground">
              {detail}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inline sign-in row for cases with no timeline error row yet:
 * - a pending local Claude thread when Claude isn't signed in on this host, or
 * - a Cloud Claude thread waiting on auth without a CloudLoginRow / AuthFailureRow.
 */
export function PendingClaudeSignInRow({
  threadId,
  isCloud,
  hostId,
  environmentId,
  className,
}: {
  threadId: string;
  isCloud: boolean;
  hostId?: string | null;
  environmentId?: string | null;
  className?: string;
}) {
  const providers = useSystemProviders().data;
  const retryCloudStart = useRetryCloudStart(threadId);
  const target: ClaudeConnectionTarget = isCloud
    ? { target: "cloud" }
    : { target: "local", hostId: hostId ?? null, environmentId: environmentId ?? null };
  const auth = useClaudeConnection(target, true, false, isCloud);
  const connected = auth.data?.state === "connected";
  if (
    !isCloud &&
    (connected || !auth.data || auth.data.state === "unavailable")
  ) {
    return null;
  }

  const provider = providers?.find((entry) => entry.id === "claude-code") ?? null;
  const Logo = getProviderIconInfo("agent", "claude-code", provider).icon;
  const tint = provider ? getProviderIconTintStyle(provider) : undefined;

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex flex-wrap items-center gap-2.5 text-base font-semibold text-foreground">
        <span className="inline-flex shrink-0" style={tint}>
          <Logo className="size-[18px]" />
        </span>
        <span>
          {isCloud ? "Claude disconnected in Cloud" : "Sign in to Claude to continue"}
        </span>
        {connected ? (
          <span className="inline-flex items-center gap-1 text-sm font-normal text-muted-foreground">
            <Icon name="Check" className="size-3.5 text-success" aria-hidden />
            Connected
          </span>
        ) : null}
      </p>
      <div className="pl-7">
        <ClaudeInlineSignIn
          target={target}
          onContinue={isCloud ? () => retryCloudStart.mutate() : undefined}
          continuing={isCloud ? retryCloudStart.isPending : false}
        />
        {isCloud && retryCloudStart.error ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {retryCloudStart.error.message}
          </p>
        ) : null}
      </div>
    </div>
  );
}
