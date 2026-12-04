import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { googleVerifyLink, type ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { hideEmail, usePrivacyMode } from "@cloudroom/shared-ui/lib/privacy-mode";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { SwitchAntigravityCloudButton } from "@/components/AntigravityCloudLogin";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { sdk } from "@/lib/sdk";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { switchAccount, usePlanLimitAccounts } from "./plan-limit-accounts";
import { usePlanLimitAgents } from "./plan-limit-agents";
import { ContinuePicker } from "./PlanLimitRow";

const ANTIGRAVITY = "acp-antigravity";
const HELP_URL = "https://support.google.com/accounts?p=al_alert";
const GOOGLE_G = [
  ["#4285F4", "M21.805 10.023H12v3.954h5.608c-.242 1.272-.975 2.35-2.077 3.073v2.555h3.364c1.969-1.813 3.105-4.484 3.105-7.655 0-.671-.06-1.314-.195-1.927Z"],
  ["#34A853", "M12 22c2.7 0 4.964-.895 6.618-2.395l-3.364-2.555c-.931.625-2.124 1.005-3.254 1.005-2.609 0-4.823-1.76-5.614-4.125H2.932v2.636A10 10 0 0 0 12 22Z"],
  ["#FBBC05", "M6.386 13.93a6.007 6.007 0 0 1 0-3.86V7.434H2.932a10 10 0 0 0 0 9.132l3.454-2.636Z"],
  ["#EA4335", "M12 5.945c1.475 0 2.795.509 3.836 1.504l2.877-2.877C16.964 2.945 14.7 2 12 2a10 10 0 0 0-9.068 5.434l3.454 2.636C7.177 7.705 9.391 5.945 12 5.945Z"],
] as const;

const linkOf = (row: ThreadTimelineViewRow): string | null =>
  row.kind === "system" && row.systemKind === "error" ? googleVerifyLink(row.title, row.detail) : null;

/** Google blocked the Antigravity account until its owner passes a check (the bridge's `antigravityVerifyError`). */
export const isGoogleVerifyRow = (row: ThreadTimelineViewRow): boolean => linkOf(row) !== null;

function Card({ email, className, children }: { email?: string; className?: string | undefined; children?: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <svg viewBox="0 0 24 24" className="size-[22px] shrink-0" aria-hidden="true">
          {GOOGLE_G.map(([color, d]) => (
            <path key={color} d={d} fill={color} />
          ))}
        </svg>
        <p className="text-xl font-semibold tracking-tight text-foreground">Google paused this account</p>
        {email ? <span className="pl-1 text-sm text-muted-foreground">{email}</span> : null}
      </div>
      {children}
    </div>
  );
}

export function GoogleVerifyRow({
  row,
  latest,
  className,
}: {
  row: ThreadTimelineViewRow;
  /** The thread stopped on this row: older ones show only what happened. */
  latest: boolean;
  className?: string;
}) {
  // Once the thread runs another agent, the card only says what happened: its accounts and steps are Antigravity's.
  const providerId = useThread(row.threadId).data?.providerId;
  return latest && providerId === ANTIGRAVITY ? (
    <LiveCard row={row} className={className} />
  ) : (
    <Card className={className} />
  );
}

function LiveCard({ row, className }: { row: ThreadTimelineViewRow; className?: string | undefined }) {
  const threadId = row.threadId;
  const { thread, environmentId, agents, primary } = usePlanLimitAgents(threadId);
  const isCloud = thread?.executionTarget === "cloud";
  const hostId = useEnvironment(thread?.environmentId).data?.hostId ?? null;
  const primaryHostId = useSystemConfig({ enabled: Boolean(hostId) }).data?.primaryHostId;
  // The accounts are this computer's. Cloud keeps its own Antigravity login, and another computer has its own.
  const accounts = usePlanLimitAccounts(ANTIGRAVITY, true, {
    enabled: !isCloud && (!hostId || hostId === primaryHostId),
  });
  const [privacy] = usePrivacyMode();
  const [others, setOthers] = useState(false);
  // A failed turn can be sent again. An older reply, or one from a Core without this error, left nothing to resend.
  const failed = thread?.status === "error";
  const retry = useMutation({
    mutationFn: (reason: string) => sdk.threads.retry({ threadId, reason }),
    meta: { showErrorToast: false },
  });
  const { mutate: retryNow } = retry;
  const account = useMutation({
    meta: { errorMessage: "Couldn't switch accounts." },
    // No thread ID: this is no plan limit, so the plugin notes none and the card resends by itself.
    mutationFn: (accountId: string) =>
      switchAccount({ providerId: ANTIGRAVITY, accountId, isCloud: false, where: null }),
    onSuccess: () => {
      if (failed) retryNow("Switched account");
    },
  });
  const update = useUpdateThread({ threadId, errorMessage: "Couldn't continue with the other agent." });
  // Back from Google's page: a Local thread sends the message again, once. A Cloud thread's user resends.
  const resends = failed && !isCloud;
  const verifying = useRef(false);
  useEffect(() => {
    if (!resends) return;
    const back = () => {
      if (!verifying.current) return;
      verifying.current = false;
      retryNow("Verified with Google");
    };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [resends, retryNow]);
  const busy = retry.isPending || account.isPending || update.isPending;

  return (
    <Card
      className={className}
      {...(accounts.inUse ? { email: hideEmail(accounts.inUse.label, privacy) } : {})}
    >
      <ol className="list-decimal space-y-1 pl-5 text-foreground">
        <li>
          Click <b>Verify with Google</b> below.
        </li>
        <li>Finish Google's check in your browser.</li>
        <li>Come back here. {resends ? "Your message sends again by itself." : "Then send your message again."}</li>
      </ol>
      <div className="flex flex-wrap items-center gap-4">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => {
            verifying.current = true;
            openUrlInExternalBrowser(linkOf(row) || HELP_URL);
          }}
        >
          {busy ? "Sending again…" : "Verify with Google"}
          <Icon name="ArrowUpRight" className="size-3.5" aria-hidden />
        </Button>
        {others ? (
          <>
            {accounts.others.map((other) => (
              <Button
                key={other.id}
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => account.mutate(other.id)}
              >
                Use {hideEmail(other.label, privacy)}
              </Button>
            ))}
            {isCloud ? <SwitchAntigravityCloudButton /> : null}
            {primary ? (
              <ContinuePicker
                key={primary.providerId}
                primary={primary}
                agents={agents.filter((agent) => agent.resetsAt === null)}
                environmentId={environmentId}
                onPick={(agent) =>
                  update.mutate({
                    id: threadId,
                    providerId: agent.providerId,
                    model: agent.model,
                    reasoningLevel: agent.reasoningLevel,
                    resend: failed,
                  })
                }
              />
            ) : null}
          </>
        ) : accounts.others.length > 0 || isCloud || primary ? (
          <button
            type="button"
            className="w-fit cursor-pointer text-sm text-muted-foreground underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground"
            onClick={() => setOthers(true)}
          >
            Use another account or agent
          </button>
        ) : null}
      </div>
      {retry.error ? (
        <p role="alert" className="text-xs text-destructive">
          {retry.error.message.replace(/^HTTP \d+: /u, "")}
        </p>
      ) : null}
    </Card>
  );
}
