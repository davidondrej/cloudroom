import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { hideEmail, usePrivacyMode } from "@cloudroom/shared-ui/lib/privacy-mode";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { SwitchAntigravityCloudButton } from "@/components/AntigravityCloudLogin";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { sdk } from "@/lib/sdk";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { switchAccount, usePlanLimitAccounts } from "./plan-limit-accounts";
import { usePlanLimitAgents } from "./plan-limit-agents";
import { ContinuePicker } from "./PlanLimitRow";

const HELP_URL = "https://support.google.com/accounts?p=al_alert";
const GOOGLE_G = [
  ["#4285F4", "M21.805 10.023H12v3.954h5.608c-.242 1.272-.975 2.35-2.077 3.073v2.555h3.364c1.969-1.813 3.105-4.484 3.105-7.655 0-.671-.06-1.314-.195-1.927Z"],
  ["#34A853", "M12 22c2.7 0 4.964-.895 6.618-2.395l-3.364-2.555c-.931.625-2.124 1.005-3.254 1.005-2.609 0-4.823-1.76-5.614-4.125H2.932v2.636A10 10 0 0 0 12 22Z"],
  ["#FBBC05", "M6.386 13.93a6.007 6.007 0 0 1 0-3.86V7.434H2.932a10 10 0 0 0 0 9.132l3.454-2.636Z"],
  ["#EA4335", "M12 5.945c1.475 0 2.795.509 3.836 1.504l2.877-2.877C16.964 2.945 14.7 2 12 2a10 10 0 0 0-9.068 5.434l3.454 2.636C7.177 7.705 9.391 5.945 12 5.945Z"],
] as const;

const rowText = (row: ThreadTimelineViewRow): string | null =>
  row.kind === "system" && row.systemKind === "error" ? `${row.title}\n${row.detail ?? ""}` : null;

/** Google blocked the Antigravity account until its owner passes a check (the bridge's `antigravityVerifyError`). */
export function isGoogleVerifyRow(row: ThreadTimelineViewRow): boolean {
  return /^Verification Required$/mu.test(rowText(row) ?? "");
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
  const threadId = row.threadId;
  const { thread, environmentId, agents, primary } = usePlanLimitAgents(threadId);
  const isCloud = thread?.executionTarget === "cloud";
  // Cloud keeps its own Antigravity login: the accounts here are this computer's, so a Cloud thread shows none.
  const accounts = usePlanLimitAccounts(isCloud ? "" : (thread?.providerId ?? ""), true);
  const [privacy] = usePrivacyMode();
  const [others, setOthers] = useState(false);
  // A turn that failed sends again; an older or Cloud reply only showed the warning, so there is nothing to resend.
  const failed = !isCloud && thread?.status === "error";
  const retry = useMutation({
    mutationFn: () => sdk.threads.retry({ threadId, reason: "Verified with Google" }),
    meta: { showErrorToast: false },
  });
  const account = useMutation({
    meta: { errorMessage: "Couldn't switch accounts." },
    mutationFn: (accountId: string) =>
      switchAccount({ providerId: thread?.providerId ?? "", accountId, threadId, isCloud: false, where: null }),
    onSuccess: () => failed && retry.mutate(),
  });
  const update = useUpdateThread({ threadId, errorMessage: "Couldn't continue with the other agent." });
  const { mutate: retryNow } = retry;
  // Back from Google's page: send the message again, once.
  const verifying = useRef(false);
  useEffect(() => {
    if (!latest || !failed) return;
    const back = () => {
      if (!verifying.current) return;
      verifying.current = false;
      retryNow();
    };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [latest, failed, retryNow]);
  const link = /https:\/\/accounts\.google\.com\/\S+/u.exec(rowText(row) ?? "")?.[0];
  const busy = retry.isPending || account.isPending || update.isPending;

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <svg viewBox="0 0 24 24" className="size-[22px] shrink-0" aria-hidden="true">
          {GOOGLE_G.map(([color, d]) => (
            <path key={color} d={d} fill={color} />
          ))}
        </svg>
        <p className="text-xl font-semibold tracking-tight text-foreground">Google paused this account</p>
        {latest && accounts.inUse ? (
          <span className="pl-1 text-sm text-muted-foreground">{hideEmail(accounts.inUse.label, privacy)}</span>
        ) : null}
      </div>
      {latest ? (
        <>
          <ol className="list-decimal space-y-1 pl-5 text-foreground">
            <li>
              Click <b>Verify with Google</b> below.
            </li>
            <li>Finish Google's check in your browser.</li>
            <li>Come back here. {failed ? "Your message sends again by itself." : "Then send your message again."}</li>
          </ol>
          <div className="flex flex-wrap items-center gap-4">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => {
                verifying.current = true;
                openUrlInExternalBrowser(link ?? HELP_URL);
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
        </>
      ) : null}
    </div>
  );
}
