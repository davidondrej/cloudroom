import { useEffect, useLayoutEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { InstallProgress, useTicking } from "@/components/ClaudeConnection";
import {
  buildProviderCliIssue,
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import { autoStartProviderCliInstall, providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useHostProviderCliStatus } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { sdk } from "@/lib/sdk";

const MISSING_CLI = /Cloudroom could not find the (Claude Code|Codex) CLI/;
const PROVIDERS = { "Claude Code": "claude-code", Codex: "codex" } as const;

export function missingProviderCli(detail: string | null) {
  const name = detail?.match(MISSING_CLI)?.[1] as
    | keyof typeof PROVIDERS
    | undefined;
  // The error names the vendor's install page: the way out when Cloudroom can't install the CLI itself.
  const installUrl = detail?.match(/https:\/\/[^\s)]+/)?.[0];
  return name ? { name, provider: PROVIDERS[name], installUrl } : null;
}

export function MissingProviderCliRow({
  threadId,
  name,
  provider,
  installUrl,
  className,
}: {
  threadId: string;
  name: string;
  provider: string;
  installUrl?: string;
  className?: string;
}) {
  const thread = useThread(threadId);
  const here = useThisComputer();
  const environment = useEnvironment(thread.data?.environmentId);
  const hostId = environment.data?.hostId ?? null;
  const cliStatus = useHostProviderCliStatus({ hostId });
  const status = cliStatus.data?.[provider];
  const issue = status ? buildProviderCliIssue({ provider, status }) : null;
  const { busyJobKeys, queuedJobKeys, runningJob, runningJobKey, startInstall } =
    useProviderCliInstallRunner();
  const jobKey = hostId ? providerCliJobKey(hostId, provider) : null;
  const installing = jobKey !== null && busyJobKeys.has(jobKey);
  const since = jobKey !== null && runningJobKey === jobKey ? runningJob?.startedAt : undefined;
  const now = useTicking(since);
  const failed = thread.data?.status === "error";
  const retry = useMutation({
    mutationFn: () =>
      sdk.threads.retry({ threadId, reason: `Installed ${name} CLI` }),
    meta: { showErrorToast: false },
  });
  const { mutate: retryNow } = retry;
  const retryAfterInstall = useRef(false);
  // Install by itself, then retry (ADR 20261111-123959). Before paint, so the row never flashes its fallback first.
  useLayoutEffect(() => {
    if (!hostId || !issue || status?.installed || !hasProviderCliAction(issue)) return;
    retryAfterInstall.current = true;
    autoStartProviderCliInstall({ hostId, issue });
  }, [hostId, issue, status?.installed]);
  useEffect(() => {
    if (status?.installed && retryAfterInstall.current) {
      retryAfterInstall.current = false;
      if (failed) retryNow();
    }
  }, [status?.installed, failed, retryNow]);

  // A setup step, not an error: only `stuck` (nothing is installing and nothing will) shows a warning and buttons.
  const state = status?.installed
    ? "ready"
    : installing
      ? "setup"
      : environment.isLoading || cliStatus.isLoading
        ? "checking"
        : "stuck";
  const title = {
    ready: `${name} is ready`,
    setup:
      jobKey !== null && queuedJobKeys.has(jobKey)
        ? "Waiting for another install to finish…"
        : `Setting up ${name} on ${here}…`,
    checking: `Checking ${name} on ${here}…`,
    stuck: `${name} couldn't be installed automatically`,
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
                ? "Still installing. A slow connection can take several minutes."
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
              Install {name} CLI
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
