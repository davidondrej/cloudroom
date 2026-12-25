import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useClaudeConnection } from "@/components/ClaudeConnection";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { openCodexConnection } from "@/lib/cloud-reconnect";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

function useCloudCodexAuth(active: boolean) {
  const account = useCloudroomAccount(active).data;
  const accountId = account?.account?.id;
  const enabled = active && (Boolean(accountId) || account?.selfHosted === true) && account?.ready === true;
  const queryKey = ["cloudroom-codex-auth", accountId] as const;
  const query = useQuery({
    queryKey,
    enabled,
    queryFn: ({ signal }) => sdk.cloudroom.codexAuth(signal),
    retry: false,
    refetchInterval: (q) => (q.state.data?.state === "waiting" ? 1_500 : false),
  });
  return { queryKey, query };
}

/** True when a Cloud send to Codex would be refused ("codex_auth_required"): Cloud has no Codex login yet.
 *  Once shown, stays visible through sign-in until Codex connects or the user moves on. */
export function useCloudCodexMissing(active: boolean): boolean {
  const { query } = useCloudCodexAuth(active);
  const state = query.data?.state;
  const missing = active && (state === "missing" || state === "expired");
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (missing) setShown(true);
    else if (!active || state === "connected") setShown(false);
  }, [missing, active, state]);
  return missing || (active && shown && state !== "connected");
}

/** Inside the composer, above the prompt: Send waits, and the prompt stays, until Codex connects or the user switches. */
export function CloudCodexStrip({ onSwitchToClaude }: { onSwitchToClaude: (() => void) | null }) {
  const queryClient = useQueryClient();
  const { queryKey, query } = useCloudCodexAuth(true);
  const claude = useClaudeConnection({ target: "cloud" }, onSwitchToClaude !== null, true);
  const [copied, setCopied] = useState(false);
  const connect = useMutation({
    mutationFn: async () => {
      const result = await sdk.cloudroom.codexLogin(crypto.randomUUID());
      if (result.state === "waiting" && result.user_code) openCodexConnection();
      else if (result.state === "waiting" && result.verification_url && result.login_id === "oauth") {
        openUrlInExternalBrowser(result.verification_url);
      } else if (result.state !== "connected" && result.state !== "waiting") {
        throw new Error(result.message ?? "Codex could not connect. Try again.");
      }
      queryClient.setQueryData(queryKey, result);
      return result;
    },
    meta: { showErrorToast: false },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const cancel = useMutation({
    mutationFn: () => sdk.cloudroom.cancelCodexLogin(query.data?.login_id ?? "oauth"),
    meta: { showErrorToast: false },
    onSuccess: (result) => queryClient.setQueryData(queryKey, result),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  const data = query.data;
  const waiting = data?.state === "waiting";
  const errorMessage = connect.error instanceof Error
    ? connect.error.message
    : data?.state === "error"
      ? data.message
      : null;

  const copyLink = () => {
    if (!data?.verification_url) return;
    void navigator.clipboard?.writeText(data.verification_url).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  };

  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs">
      <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-warning-text" aria-hidden />
      <span className="min-w-0 flex-1 text-foreground">
        {waiting
          ? "Finish signing in to ChatGPT in your browser."
          : errorMessage ?? "Codex isn't connected in Cloud, so this can't send yet."}
      </span>
      {waiting ? (
        <>
          {data?.verification_url ? (
            <>
              <button
                type="button"
                className="font-medium text-primary-text hover:underline"
                onClick={() => openUrlInExternalBrowser(data.verification_url!)}
              >
                Reopen
              </button>
              <span className="text-muted-foreground/50" aria-hidden>·</span>
              <button
                type="button"
                className="font-medium text-foreground/80 hover:underline"
                onClick={copyLink}
              >
                {copied ? "Copied" : "Copy link"}
              </button>
              <span className="text-muted-foreground/50" aria-hidden>·</span>
            </>
          ) : null}
          <button
            type="button"
            disabled={cancel.isPending}
            className="font-medium text-foreground/80 hover:underline disabled:opacity-50"
            onClick={() => cancel.mutate()}
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            disabled={connect.isPending}
            className="font-medium text-primary-text hover:underline disabled:opacity-50"
            onClick={() => connect.mutate()}
          >
            {connect.isPending ? "Connecting…" : errorMessage ? "Try again" : "Connect Codex"}
          </button>
          {onSwitchToClaude && claude.data?.state === "connected" ? (
            <>
              <span className="text-muted-foreground/50" aria-hidden>·</span>
              <button
                type="button"
                className="font-medium text-foreground/80 hover:underline"
                onClick={onSwitchToClaude}
              >
                Switch to Claude
              </button>
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
