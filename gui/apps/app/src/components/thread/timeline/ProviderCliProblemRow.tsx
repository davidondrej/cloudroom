import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { InstallProgress, useTicking } from "@/components/ClaudeConnection";
import {
  autoUpdateProgress,
  buildProviderCliIssue,
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import { autoStartProviderCliInstall, providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { invalidateHostProviderCliStatus } from "@/hooks/cache-owners/provider-cli-status-cache-owner";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useHostProviderCliStatus } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { sdk } from "@/lib/sdk";

const MISSING_CLI = /Cloudroom could not find the (Claude Code|Codex) CLI/;
// The host daemon's provider_cli_unsupported_version message.
// It may name the version and the file, and the path can hold spaces.
const OUTDATED_CLI = /Provider "([^"]+)"[^\n]* is too old for this operation/;
const PROVIDERS = { "Claude Code": "claude-code", Codex: "codex" } as const;

export interface ProviderCliProblem {
  kind: "missing" | "outdated";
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
  const outdated = detail?.match(OUTDATED_CLI)?.[1];
  if (!outdated) return null;
  const name = Object.entries(PROVIDERS).find(([, id]) => id === outdated)?.[0] ?? outdated;
  return { kind: "outdated", name, provider: outdated };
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
  const outdated = kind === "outdated";
  const ok = status?.installed === true && (!outdated || !status.versionUnsupported);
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
  // Install or update by itself, then retry (ADR 20261111-123959). Before paint, so the row never flashes its fallback
  // first.
  useLayoutEffect(() => {
    if (!hostId || !issue || ok || !hasProviderCliAction(issue)) return;
    retryAfterInstall.current = true;
    autoStartProviderCliInstall({ hostId, issue });
  }, [hostId, issue, ok]);
  // Only a thread still in error retries, so a Stop is never overridden.
  useEffect(() => {
    if (ok && retryAfterInstall.current) {
      retryAfterInstall.current = false;
      if (failed) retryNow();
    }
  }, [ok, failed, retryNow]);

  // A setup step, not an error: only `stuck` (nothing is installing and nothing will) shows a warning and buttons.
  const state = ok
    ? "ready"
    : installing || (outdated && status !== undefined && autoUpdateProgress(status) !== null)
      ? "setup"
      : environment.isLoading || cliStatus.isLoading || !trusted
        ? "checking"
        : "stuck";
  const title = {
    ready: `${name} is ready`,
    setup:
      jobKey !== null && queuedJobKeys.has(jobKey)
        ? `Waiting for another ${outdated ? "update" : "install"} to finish…`
        : `${outdated ? "Updating" : "Setting up"} ${name} on ${here}…`,
    checking: `Checking ${name} on ${here}…`,
    stuck: `${name} couldn't be ${outdated ? "updated" : "installed"} automatically`,
  }[state];

  return (
    <div className={cn("flex flex-col gap-2.5 py-1", className)}>
      <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
        <Icon
          name={state === "ready" ? "CircleCheck" : state === "stuck" ? "AlertCircle" : "Spinner"}
          className={cn(
            "size-[18px] shrink-0",
            state === "stuck" ? "text-attention" : "text-muted-foreground",
            (state === "setup" || state === "checking") && "animate-spin",
          )}
          aria-hidden
        />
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
      {(state === "stuck" || state === "ready") && !retry.isPending && (
        <div className="flex flex-wrap items-center gap-2 pl-7 empty:hidden">
          {state === "stuck" && hostId && issue && hasProviderCliAction(issue) && (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                retryAfterInstall.current = true;
                startInstall({ hostId, issue });
              }}
            >
              <Icon name="Download" className="size-3.5" aria-hidden />
              {outdated ? "Update" : "Install"} {name} CLI
            </Button>
          )}
          {failed && (
            <Button type="button" size="sm" variant="outline" onClick={() => retryNow()}>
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
