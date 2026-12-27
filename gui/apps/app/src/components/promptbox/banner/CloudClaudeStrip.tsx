import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  ClaudeConnectionButton,
  useClaudeConnection,
  type ClaudeConnectionTarget,
} from "@/components/ClaudeConnection";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import {
  useHostProviderCliStatus,
  useSystemConfig,
  useSystemProviderStates,
} from "@/hooks/queries/system-queries";
import { useCloudLocked } from "@/hooks/useCloudLocked";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

export type CloudClaudeState = "ready" | "checking" | "missing";

export interface ClaudeSendGateResult {
  blocked: boolean;
  checking: boolean;
  needsInstall: boolean;
  reason: string | null;
}

function localRoutingArgs(hostId?: string | null, environmentId?: string | null) {
  if (environmentId) return { environmentId };
  if (hostId) return { hostId };
  return {};
}

/** Shared Send gate for Claude Code on Cloud and Local targets. Unknown/loading never blocks.
 *  Once shown, stays through install or sign-in until Claude connects or the user moves on. */
export function useClaudeSendGate({
  active,
  target,
  hostId,
  environmentId,
}: ClaudeConnectionTarget & { active: boolean }): ClaudeSendGateResult {
  const isLocal = target === "local";
  const routing = isLocal ? localRoutingArgs(hostId, environmentId) : {};
  const auth = useClaudeConnection(
    { target, ...(isLocal ? routing : {}) },
    active,
    true,
  );
  const environment = useEnvironment(environmentId ?? undefined, {
    enabled: active && isLocal && Boolean(environmentId),
  });
  const primaryHostId = useSystemConfig({
    enabled: active && isLocal && !environmentId && !hostId,
  }).data?.primaryHostId ?? null;
  const effectiveHostId = isLocal
    ? environmentId
      ? (environment.data?.hostId ?? null)
      : (hostId ?? primaryHostId)
    : null;
  const localStates = useSystemProviderStates({
    enabled: active && isLocal,
    ...routing,
    poll: false,
  });
  const cliStatus = useHostProviderCliStatus({
    hostId: effectiveHostId,
    enabled: active && isLocal && effectiveHostId !== null,
  });

  const authState = auth.data?.state;
  const claudeHealth = isLocal
    ? localStates.data?.providers.find((p) => p.providerId === "claude-code")?.status
    : undefined;
  const cliInstalled = isLocal
    ? cliStatus.data?.["claude-code"]?.installed
    : undefined;

  // Any live auth response from `claude auth status` proves the CLI is installed, beating a stale CLI cache.
  const cliResponded =
    authState === "connected" ||
    authState === "missing" ||
    authState === "expired" ||
    authState === "waiting";
  const needsInstall =
    active &&
    isLocal &&
    !cliResponded &&
    (cliInstalled === false ||
      (cliInstalled !== true && claudeHealth === "not_installed"));

  // Auth status from `claude auth status --json` wins over stale 60s health cache and preserves API keys.
  const connected = isLocal
    ? !needsInstall &&
      (authState === "connected" ||
        (authState === undefined && claudeHealth === "ready"))
    : authState === "connected";

  const missing =
    active &&
    (needsInstall ||
      authState === "missing" ||
      authState === "expired" ||
      (!isLocal && (authState === "error" || authState === "waiting")) ||
      (isLocal &&
        authState === undefined &&
        (claudeHealth === "unauthenticated" || claudeHealth === "expired")));

  const targetKey = `${target}:${environmentId ?? ""}:${hostId ?? ""}`;
  const [shownForKey, setShownForKey] = useState<string | null>(null);
  const shown = shownForKey === targetKey;

  useEffect(() => {
    if (missing) setShownForKey(targetKey);
    else if (!active || connected) setShownForKey(null);
  }, [missing, active, connected, targetKey]);

  const blocked = missing || (active && shown && !connected);
  const checking =
    active &&
    !isLocal &&
    !blocked &&
    auth.isPending &&
    auth.fetchStatus === "fetching";
  const reason = !blocked
    ? null
    : !isLocal
      ? "Connect Claude Code to send in Cloud"
      : needsInstall
        ? "Install & Connect Claude Code to send locally"
        : "Connect Claude Code to send locally";

  return { blocked, checking, needsInstall, reason };
}

/** Cloud Claude auth gate for sending to Claude Code in Cloud. */
export function useCloudClaudeState(active: boolean): CloudClaudeState {
  const gate = useClaudeSendGate({ active, target: "cloud" });
  if (gate.blocked) return "missing";
  if (gate.checking) return "checking";
  return "ready";
}

/** Backwards-compatible wrapper for Cloud-only callers. */
export function useCloudClaudeMissing(active: boolean): boolean {
  return useCloudClaudeState(active) === "missing";
}

/** Inside the composer, above the prompt: Send waits, and the prompt stays, until Claude connects or the user switches. */
export function CloudClaudeStrip({
  target = "cloud",
  hostId,
  environmentId,
  needsInstall = false,
  onSwitchToCodex,
  onSwitchToCloudroom,
}: {
  target?: "cloud" | "local";
  hostId?: string | null;
  environmentId?: string | null;
  needsInstall?: boolean;
  onSwitchToCodex?: (() => void) | null;
  onSwitchToCloudroom?: (() => void) | null;
}) {
  const isLocal = target === "local";
  const routing = isLocal ? localRoutingArgs(hostId, environmentId) : {};
  const account = useCloudroomAccount().data;
  const accountId = account?.account?.id;
  const signedIn = Boolean(account?.ready && (accountId || account?.selfHosted));

  const cloudCodex = useQuery({
    queryKey: ["cloudroom-codex-auth", accountId],
    enabled: !isLocal && Boolean(onSwitchToCodex) && signedIn,
    queryFn: ({ signal }) => sdk.cloudroom.codexAuth(signal),
    retry: false,
  });
  const localStates = useSystemProviderStates({
    enabled: isLocal && (Boolean(onSwitchToCodex) || Boolean(onSwitchToCloudroom)),
    ...routing,
    poll: false,
  });

  const codexReady = isLocal
    ? localStates.data?.providers.some(
        (p) => p.providerId === "codex" && p.status === "ready",
      ) === true
    : cloudCodex.data?.state === "connected";
  const cloudroomReady =
    signedIn &&
    (!isLocal ||
      localStates.data?.providers.some(
        (p) => p.providerId === "cloudroom-agent" && p.status === "ready",
      ) === true);

  return (
    <div role="alert" className="flex items-center gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs">
      <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-warning-text" aria-hidden />
      <span className="min-w-0 flex-1 text-foreground">
        Claude Code isn&apos;t connected, so this can&apos;t send yet.
      </span>
      <ClaudeConnectionButton
        target={target}
        {...(isLocal ? routing : {})}
        quiet
        text={needsInstall ? "Install & Connect" : undefined}
        startInstallOnOpen={needsInstall}
        className="h-auto border-0 bg-transparent p-0 font-medium text-primary-text shadow-none hover:bg-transparent hover:underline"
      />
      {onSwitchToCodex && codexReady ? (
        <>
          <span className="text-muted-foreground/50" aria-hidden>·</span>
          <button type="button" className="font-medium text-foreground/80 hover:underline" onClick={onSwitchToCodex}>
            Switch to Codex
          </button>
        </>
      ) : onSwitchToCloudroom && cloudroomReady ? (
        <>
          <span className="text-muted-foreground/50" aria-hidden>·</span>
          <button type="button" className="font-medium text-foreground/80 hover:underline" onClick={onSwitchToCloudroom}>
            Switch to Cloudroom Agent
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Inline strip when Cloudroom Agent is selected without a Cloudroom account. */
export function CloudroomSignInStrip({
  onSwitchToCodex,
  onSwitchToClaude,
}: {
  onSwitchToCodex?: (() => void) | null;
  onSwitchToClaude?: (() => void) | null;
}) {
  const [opening, setOpening] = useState(false);
  const signIn = () => {
    setOpening(true);
    void sdk.cloudroom
      .signIn()
      .then(({ url }) => openUrlInExternalBrowser(url))
      .catch((error: Error) => appToast.error(error.message))
      .finally(() => setOpening(false));
  };
  return (
    <div role="alert" className="flex items-center gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs">
      <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-warning-text" aria-hidden />
      <span className="min-w-0 flex-1 text-foreground">
        Sign in to Cloudroom to use Cloudroom Agent.
      </span>
      <button
        type="button"
        disabled={opening}
        className="font-medium text-primary-text hover:underline disabled:opacity-50"
        onClick={signIn}
      >
        {opening ? "Opening…" : "Sign in"}
      </button>
      {onSwitchToCodex ? (
        <>
          <span className="text-muted-foreground/50" aria-hidden>·</span>
          <button type="button" className="font-medium text-foreground/80 hover:underline" onClick={onSwitchToCodex}>
            Switch to Codex
          </button>
        </>
      ) : onSwitchToClaude ? (
        <>
          <span className="text-muted-foreground/50" aria-hidden>·</span>
          <button type="button" className="font-medium text-foreground/80 hover:underline" onClick={onSwitchToClaude}>
            Switch to Claude Code
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Shared Local thread auth gate + header strip for existing-thread composers. */
export function useLocalThreadAuthGate({
  active,
  providerId,
  environmentId,
  hostId,
  canSwitchProvider,
  offeredProviderIds,
  onSelectProviderModel,
}: {
  active: boolean;
  providerId: string;
  environmentId: string | null;
  hostId?: string | null;
  canSwitchProvider: boolean;
  offeredProviderIds: readonly string[];
  onSelectProviderModel: (selection: { providerId: string; model: string }) => void;
}): { blockedReason: string | null; header: ReactNode } {
  const cloudLocked = useCloudLocked();
  const routing = localRoutingArgs(hostId, environmentId);
  const claudeGate = useClaudeSendGate({
    active: active && providerId === "claude-code",
    target: "local",
    ...routing,
  });
  const cloudroomSignedOut = active && providerId === "cloudroom-agent" && cloudLocked;
  const switchProvider = useCallback(
    (nextProviderId: string) => {
      if (!canSwitchProvider) return;
      void sdk.system
        .executionOptions({ ...routing, providerId: nextProviderId })
        .then((res) => {
          const defaultModel =
            res.models.find((m) => m.isDefault)?.model ?? res.models[0]?.model;
          if (defaultModel) {
            onSelectProviderModel({ providerId: nextProviderId, model: defaultModel });
          }
        })
        .catch(() => {});
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- routing keys are scalar environmentId/hostId
    [canSwitchProvider, environmentId, hostId, onSelectProviderModel],
  );
  const switchToCodex = useCallback(() => switchProvider("codex"), [switchProvider]);
  const switchToCloudroom = useCallback(() => switchProvider("cloudroom-agent"), [switchProvider]);
  const switchToClaude = useCallback(() => switchProvider("claude-code"), [switchProvider]);

  const codex = canSwitchProvider && offeredProviderIds.includes("codex") ? switchToCodex : null;
  const cloudroom = canSwitchProvider && offeredProviderIds.includes("cloudroom-agent") ? switchToCloudroom : null;
  const claude = canSwitchProvider && offeredProviderIds.includes("claude-code") ? switchToClaude : null;

  const blockedReason = !active
    ? null
    : (claudeGate.reason ?? (cloudroomSignedOut ? "Sign in to use Cloudroom Agent" : null));
  const header = claudeGate.blocked ? (
    <CloudClaudeStrip
      target="local"
      {...routing}
      needsInstall={claudeGate.needsInstall}
      onSwitchToCodex={codex}
      onSwitchToCloudroom={cloudroom}
    />
  ) : cloudroomSignedOut ? (
    <CloudroomSignInStrip onSwitchToCodex={codex} onSwitchToClaude={claude} />
  ) : undefined;

  return { blockedReason, header };
}
