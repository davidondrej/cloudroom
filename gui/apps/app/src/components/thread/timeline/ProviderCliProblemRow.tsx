import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { HostPlatform } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ClaudeInlineSignIn,
  InstallProgress,
  useClaudeConnection,
  useTicking,
} from "@/components/ClaudeConnection";
import {
  autoUpdateProgress,
  buildProviderCliIssue,
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import { autoStartProviderCliInstall, providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { invalidateHostProviderCliStatus } from "@/hooks/cache-owners/provider-cli-status-cache-owner";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useHosts } from "@/hooks/queries/host-queries";
import { useHostProviderCliStatus } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { sdk } from "@/lib/net/sdk";
import { FallbackAgentActions, useFallbackSwitch } from "./ErrorRecoveryRow";
import { LogoIcon } from "./PlanLimitRow";

const MISSING_CLI = /Cloudroom could not find the (Claude Code|Codex) CLI/;
// The host daemon's provider_cli_unsupported_version message.
// It may name the version and the file, and the path can hold spaces.
const OUTDATED_CLI = /Provider "([^"]+)"[^\n]* is too old for this operation/;
// The Codex bridge's own message: this Codex has no helper program, and an update brings it.
const INCOMPLETE_CODEX = /Codex can't run commands on this machine[^\n]* Update Codex, then retry/;
const PROVIDERS = { "Claude Code": "claude-code", Codex: "codex" } as const;

export interface ProviderCliProblem {
  kind: "missing" | "outdated" | "incomplete";
  name: string;
  provider: string;
  installUrl?: string;
}

export function providerCliProblem(detail: string | null): ProviderCliProblem | null {
  const missing = detail?.match(MISSING_CLI)?.[1] as
    | keyof typeof PROVIDERS
    | undefined;
  if (missing) {
    // The error names the vendor's install page: the way out when Cloudroom can't install the CLI itself.
    const installUrl = detail?.match(/https:\/\/[^\s)]+/)?.[0];
    return { kind: "missing", name: missing, provider: PROVIDERS[missing], installUrl };
  }
  if (detail && INCOMPLETE_CODEX.test(detail)) return { kind: "incomplete", name: "Codex", provider: "codex" };
  const outdated = detail?.match(OUTDATED_CLI)?.[1];
  if (!outdated) return null;
  const name = Object.entries(PROVIDERS).find(([, id]) => id === outdated)?.[0] ?? outdated;
  return { kind: "outdated", name, provider: outdated };
}

const CONFIRMED_NON_WINDOWS_PLATFORMS = new Set<HostPlatform>([
  "darwin",
  "linux",
  "wsl",
]);

/** Windows and unknown/loading hosts require an explicit Install & Connect click for missing Claude CLI. */
export function canAutoInstallProviderCli(
  provider: string,
  actionKind: string,
  platform: HostPlatform | null | undefined,
): boolean {
  if (provider !== "claude-code" || actionKind !== "install") return true;
  return platform != null && CONFIRMED_NON_WINDOWS_PLATFORMS.has(platform);
}

export function ProviderCliProblemRow({
  threadId,
  problem: { kind, name: fallbackName, provider, installUrl },
  detail,
  className,
}: {
  threadId: string;
  problem: ProviderCliProblem;
  detail: string | null;
  className?: string;
}) {
  const thread = useThread(threadId);
  const here = useThisComputer();
  const environment = useEnvironment(thread.data?.environmentId);
  const hostId = environment.data?.hostId ?? null;
  const hosts = useHosts({ enabled: hostId !== null });
  const hostPlatform = hosts.data?.find((entry) => entry.id === hostId)?.platform;
  const cliStatus = useHostProviderCliStatus({ hostId });
  const queryClient = useQueryClient();
  const failed = thread.data?.status === "error";
  // The status is cached for the session and may predate this failure, so a failed thread refreshes it before
  // trusting it (a stale "up to date" would retry into the same error; a stale "too old" would update for nothing).
  const [refreshed, setRefreshed] = useState(false);
  const mustRefresh = hostId !== null && failed;
  useEffect(() => {
    if (!mustRefresh || !hostId) return;
    let live = true;
    void invalidateHostProviderCliStatus({ queryClient, hostId }).finally(() => {
      if (live) setRefreshed(true);
    });
    return () => {
      live = false;
    };
  }, [mustRefresh, hostId, queryClient]);
  const trusted = refreshed || !mustRefresh;
  const status = trusted ? cliStatus.data?.[provider] : undefined;
  const name = status?.displayName ?? fallbackName;
  const outdated = kind !== "missing";
  // An "incomplete" row in an old chat must not start every later Codex update.
  const ok =
    status?.installed === true &&
    !(kind === "outdated" && status.versionUnsupported) &&
    !(kind === "incomplete" && failed && status.needsUpdate);
  const issue = status ? buildProviderCliIssue({ provider, status }) : null;
  const { busyJobKeys, queuedJobKeys, runningJob, runningJobKey, startInstall } =
    useProviderCliInstallRunner();
  const jobKey = hostId ? providerCliJobKey(hostId, provider) : null;
  const installing = jobKey !== null && busyJobKeys.has(jobKey);
  const since = jobKey !== null && runningJobKey === jobKey ? runningJob?.startedAt : undefined;
  const now = useTicking(since);
  const retry = useMutation({
    mutationFn: () =>
      sdk.threads.retry({ threadId, reason: `${outdated ? "Updated" : "Installed"} ${name} CLI` }),
    meta: { showErrorToast: false },
  });
  const { mutate: retryNow } = retry;
  const retryAfterInstall = useRef(false);
  const [explicitClaudeInstall, setExplicitClaudeInstall] = useState(false);
  const autoInstallAllowed =
    !issue ||
    !hasProviderCliAction(issue) ||
    canAutoInstallProviderCli(provider, issue.action.kind, hostPlatform);
  const requiresExplicitClaudeInstall =
    provider === "claude-code" &&
    issue !== null &&
    hasProviderCliAction(issue) &&
    issue.action.kind === "install" &&
    !autoInstallAllowed;
  const claudeTarget = {
    target: "local" as const,
    ...(thread.data?.environmentId
      ? { environmentId: thread.data.environmentId }
      : { hostId }),
  };
  const claudeAuth = useClaudeConnection(
    claudeTarget,
    provider === "claude-code" && ok && explicitClaudeInstall,
    false,
    true,
  );
  // Install or update by itself on confirmed non-Windows hosts, then retry (ADR 20261111-123959, 20261219-112000).
  useLayoutEffect(() => {
    if (!hostId || !issue || ok || !hasProviderCliAction(issue) || !autoInstallAllowed) return;
    retryAfterInstall.current = true;
    autoStartProviderCliInstall({ hostId, issue });
  }, [hostId, issue, ok, autoInstallAllowed]);
  // Only a thread still in error retries, so a Stop is never overridden.
  // For explicit Windows Claude installs, auto-retry only if already connected; otherwise ClaudeInlineSignIn owns onContinue.
  useEffect(() => {
    if (!ok || !retryAfterInstall.current) return;
    if (explicitClaudeInstall) {
      if (claudeAuth.data === undefined) return;
      retryAfterInstall.current = false;
      if (claudeAuth.data.state === "connected" && failed) retryNow();
      return;
    }
    retryAfterInstall.current = false;
    if (failed) retryNow();
  }, [ok, failed, retryNow, explicitClaudeInstall, claudeAuth.data]);

  const waitingForHostPlatform =
    provider === "claude-code" &&
    issue !== null &&
    hasProviderCliAction(issue) &&
    issue.action.kind === "install" &&
    hosts.isLoading;
  // A setup step, not an error: only `stuck` (nothing is installing and nothing will) shows a warning and buttons.
  const state = ok
    ? "ready"
    : installing || (outdated && status !== undefined && autoUpdateProgress(status) !== null)
      ? "setup"
      : environment.isLoading || cliStatus.isLoading || !trusted || waitingForHostPlatform
        ? "checking"
        : requiresExplicitClaudeInstall
          ? "prompt"
          : "stuck";
  const showFallback = failed && (state === "prompt" || state === "stuck");
  const sw = useFallbackSwitch(threadId, showFallback);
  const title = {
    ready: `${name} is ready`,
    setup:
      jobKey !== null && queuedJobKeys.has(jobKey)
        ? `Waiting for another ${outdated ? "update" : "install"} to finish…`
        : `${outdated ? "Updating" : "Setting up"} ${name} on ${here}…`,
    checking: `Checking ${name} on ${here}…`,
    prompt: `${name} isn't installed on ${here}`,
    stuck: `${name} couldn't be ${outdated ? "updated" : "installed"} automatically`,
  }[state];

  if (sw.switchingChecklist) {
    return sw.switchingChecklist(title, className);
  }
  const agentLogo = sw.agentOf(provider);

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
        {state === "stuck" || state === "prompt" ? (
          <LogoIcon logo={agentLogo} className="size-[18px]" />
        ) : (
          <Icon
            name={state === "ready" ? "CircleCheck" : "Spinner"}
            className={cn(
              "size-[18px] shrink-0 text-muted-foreground",
              (state === "setup" || state === "checking") && "animate-spin",
            )}
            aria-hidden
          />
        )}
        {title}
      </p>
      {state === "setup" && since !== undefined && (
        <div className="max-w-lg pl-7 text-sm">
          <InstallProgress
            since={since}
            label={
              now - since > 60_000
                ? `Still ${outdated ? "updating" : "installing"}. A slow connection can take several minutes.`
                : outdated
                  ? "Your message sends by itself when it's done."
                  : "First time only. Your message sends by itself when it's done."
            }
          />
        </div>
      )}
      {state === "ready" && retry.isPending && (
        <p className="pl-7 text-sm text-muted-foreground">Sending your message…</p>
      )}
      {state === "stuck" && installUrl && (
        <p className="pl-7 text-sm text-muted-foreground">
          Install it from{" "}
          <a
            href={installUrl}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4 hover:text-foreground"
          >
            {installUrl.replace("https://", "")}
          </a>
          , then click Retry.
        </p>
      )}
      {state === "stuck" && outdated && !(issue && hasProviderCliAction(issue)) && detail && (
        <p className="pl-7 text-sm text-muted-foreground">{detail} Then click Retry.</p>
      )}
      {state === "ready" &&
        explicitClaudeInstall &&
        claudeAuth.data?.state !== "connected" && (
          <div className="pl-7">
            <ClaudeInlineSignIn
              target={claudeTarget}
              fresh
              onContinue={failed ? () => retryNow() : undefined}
            />
          </div>
        )}
      {(state === "stuck" || state === "prompt" || state === "ready") && !retry.isPending && (
        <div className="flex flex-wrap items-center gap-2 pl-7 empty:hidden">
          {(state === "stuck" || state === "prompt") &&
            hostId &&
            issue &&
            hasProviderCliAction(issue) && (
              <Button
                type="button"
                size="sm"
                disabled={sw.busy}
                onClick={() => {
                  retryAfterInstall.current = true;
                  if (requiresExplicitClaudeInstall) {
                    setExplicitClaudeInstall(true);
                  }
                  startInstall({ hostId, issue });
                }}
              >
                <Icon name="Download" className="size-3.5" aria-hidden />
                {requiresExplicitClaudeInstall
                  ? "Install & Connect"
                  : `${outdated ? "Update" : "Install"} ${name} CLI`}
              </Button>
            )}
          {showFallback && <FallbackAgentActions sw={sw} />}
          {failed && !(state === "ready" && explicitClaudeInstall && claudeAuth.data?.state !== "connected") && (
            <Button
              type="button"
              size="sm"
              variant={showFallback ? "ghost" : "outline"}
              disabled={sw.busy}
              onClick={() => retryNow()}
            >
              <Icon name="RotateCcw" className="size-3.5" aria-hidden />
              Retry
            </Button>
          )}
        </div>
      )}
      {retry.error && (
        <p role="alert" className="pl-7 text-xs text-destructive">
          {retry.error.message.replace(/^HTTP \d+: /, "")}
        </p>
      )}
    </div>
  );
}
