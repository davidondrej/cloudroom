import { createContext, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import {
  PROVIDER_AUTH_FAILED_TITLE,
  type ThreadTimelineViewRow,
} from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  restartProviderModels,
  useProviderCliFix,
} from "@/components/pickers/ModelUnavailable";
import {
  checkLockedModel,
  checkUncensoredGate,
  UncensoredGateDialog,
  type UncensoredGateState,
} from "@/components/pickers/UncensoredGateDialog";
import { lockedModelName } from "@/components/pickers/LockedModelCards";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import {
  useCloudroomAccount,
  useCloudroomThread,
  useRetryCloudStart,
} from "@/hooks/queries/cloudroom-queries";
import { useAppCommandRunner } from "@/components/commands/AppCommandProvider";
import { formatModelId } from "@/cloud/cloud-api";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import { sdk } from "@/lib/net/sdk";
import {
  inNativeApp,
  openUpgrade,
  useUpgradePromptViewed,
} from "@/lib/upgrade-prompt";
import { failedStart } from "./CloudLoginRow";
import { OutOfCreditsRow } from "./OutOfCreditsRow";
import {
  ContinuePicker,
  LogoIcon,
  MenuRow,
  SplitButton,
  SwitchChecklist,
  useAgentOf,
} from "./PlanLimitRow";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  lastRowBeforeWarnings,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "./plan-limit-agents";

const SETUP_CHECK_MS = 30_000;
const SWITCH_STALE_MS = 3 * 60_000;

export const LatestErrorRecoveryRowIdContext = createContext<string | null>(
  null,
);

export type ErrorRecoveryKind =
  | "uncensored-paywall"
  | "uncensored-signed-out"
  | "cloudroom-signed-out"
  | "credits-empty"
  | "free-cap"
  | "hermes-failed"
  | "opencode-error"
  | "provider-auth"
  | "pi-auth"
  | "locked-model"
  | "model-unavailable"
  | "host-disconnected";

export interface ErrorRecoveryMatch {
  kind: ErrorRecoveryKind;
  title: string;
  subtitle?: string;
  /** Always attribute this error to one provider, even after switching away. */
  pinnedProvider?: string;
  /** Default provider id when neither row.errorProvider nor thread is loaded. */
  fallbackProvider?: string;
  detailLabel?: string;
  retryable?: boolean;
  cloudroomPrimary?: boolean;
  hideCloudroom?: boolean;
  hideUncensored?: boolean;
  hideOtherAgents?: boolean;
  /** The paid model Free can't use, by the ID the pickers list. */
  lockedModel?: string;
}

const UNCENSORED_PAYWALL_RE = /Uncensored requires a paid Cloudroom plan/iu;
const UNCENSORED_SIGNED_OUT_RE =
  /Uncensored isn't ready:.*Sign in to Cloudroom/iu;
const CLOUDROOM_SIGNED_OUT_RE =
  /Cloudroom isn't ready:.*Sign in to (?:use )?Cloudroom/iu;
const CREDITS_EMPTY_RE = /You(?:'re|’re| are) out of Cloud Credits/iu;
const FREE_CAP_RE = /Cloudroom(?:'s|’s) free usage for today is used up/iu;
const HERMES_FAILED_RE =
  /Hermes(?:'s gateway failed the turn|'s gateway did not become ready| failed the turn: (?:Internal error|.*(?:401|402|credit balance|expired|revoked)))|No LLM provider configured\. Run `hermes model`/iu;
const OPENCODE_ERROR_RE =
  /This API key has expired\. Create a new API key in OpenCode|OpenCode failed the turn: Authentication required|Internal error: ECONNREFUSED: Unable to connect\. Is the computer able to access the url/iu;
const PROVIDER_AUTH_GENERIC_RE =
  /Authentication required: provider authentication required/iu;
const PI_AUTH_RE =
  /No API key found for ([a-z0-9_-]+)|Pi did not start with model .*Check that the provider is authenticated|log into a provider via OAuth or API key/iu;
/** The website's refusal of a paid model on Free (`paid_model` in web/lib/inference.ts), then its words before 2026-12-26. */
const LOCKED_MODEL_RE =
  /Free no longer offers the selected model, ([\w.-]+)\. |model \\?"([\w.-]+)\\?" is not offered on Free/iu;
const MODEL_UNAVAILABLE_RE =
  /issue with the selected model|no longer offers the selected model|doesn't know the selected model|model "[^"]+" (?:rejected:|is not offered)|refused model |\bmodel_not_found\b/iu;
const HOST_DISCONNECTED_RE =
  /Thread interrupted because the (?:host daemon disconnected|connection to the host was lost)/iu;

/** Pure classifier for raw/unhandled turn errors that get a PlanLimitRow-style inline recovery strip. */
export function matchErrorRecovery(
  row: ThreadTimelineViewRow,
): ErrorRecoveryMatch | null {
  if (row.kind !== "system") return null;
  if (row.systemKind !== "error" && !failedStart(row)) return null;
  if (
    row.systemKind === "error" &&
    (row.planLimit ||
      row.refusal ||
      row.usageCreditsRequired ||
      row.outage ||
      row.title === PROVIDER_AUTH_FAILED_TITLE)
  ) {
    return null;
  }
  const text = `${row.title}\n${row.detail ?? ""}`;
  if (UNCENSORED_PAYWALL_RE.test(text)) {
    return {
      kind: "uncensored-paywall",
      title: "Uncensored requires a paid plan or credits",
      pinnedProvider: "uncensored",
      hideUncensored: true,
    };
  }
  if (UNCENSORED_SIGNED_OUT_RE.test(text)) {
    return {
      kind: "uncensored-signed-out",
      title: "Sign in to use Uncensored",
      pinnedProvider: "uncensored",
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
    };
  }
  if (CLOUDROOM_SIGNED_OUT_RE.test(text)) {
    return {
      kind: "cloudroom-signed-out",
      title: "Sign in to use Cloudroom",
      pinnedProvider: "cloudroom-agent",
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
    };
  }
  if (CREDITS_EMPTY_RE.test(text)) {
    return {
      kind: "credits-empty",
      title: "You're out of Cloud Credits",
      pinnedProvider: /Uncensored/iu.test(text)
        ? "uncensored"
        : "cloudroom-agent",
      detailLabel: "Error details",
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
    };
  }
  if (FREE_CAP_RE.test(text)) {
    return {
      kind: "free-cap",
      title: "Cloudroom's free usage for today is used up",
      subtitle: "Back at midnight UTC",
      pinnedProvider: CLOUDROOM_AGENT_ID,
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
    };
  }
  if (HERMES_FAILED_RE.test(text)) {
    return {
      kind: "hermes-failed",
      title: "Hermes couldn't run this turn",
      subtitle: /No LLM provider configured/iu.test(text)
        ? "No provider configured"
        : "Gateway error",
      pinnedProvider: "acp-hermes-agent",
      detailLabel: "Hermes's message",
      retryable: true,
      cloudroomPrimary: true,
    };
  }
  if (OPENCODE_ERROR_RE.test(text)) {
    const conn = /ECONNREFUSED/iu.test(text);
    return {
      kind: "opencode-error",
      title: conn
        ? "OpenCode couldn't connect"
        : "OpenCode needs a working API key",
      ...(conn ? { subtitle: "Connection refused" } : {}),
      pinnedProvider: "acp-opencode",
      detailLabel: "OpenCode's message",
      retryable: true,
      cloudroomPrimary: true,
    };
  }
  if (PROVIDER_AUTH_GENERIC_RE.test(text)) {
    return {
      kind: "provider-auth",
      title: "Authentication required",
      detailLabel: "Error details",
      retryable: true,
      cloudroomPrimary: true,
    };
  }
  const piAuth = PI_AUTH_RE.exec(text);
  if (piAuth) {
    const prov = piAuth[1];
    const article = prov && /^[aeiou]/iu.test(prov) ? "an" : "a";
    return {
      kind: "pi-auth",
      title: prov ? `Pi needs ${article} ${prov} API key` : "Pi needs an API key",
      pinnedProvider: "pi",
      detailLabel: "Pi's message",
      retryable: true,
      cloudroomPrimary: true,
    };
  }
  const locked = LOCKED_MODEL_RE.exec(text);
  if (locked) {
    const model = (locked[1] ?? locked[2])!;
    return {
      kind: "locked-model",
      title: `${lockedModelName(model)} needs Pro or credits`,
      pinnedProvider: CLOUDROOM_AGENT_ID,
      lockedModel: `cloudroom/${model}`,
      hideCloudroom: true,
      hideUncensored: true,
      hideOtherAgents: true,
    };
  }
  const unavailable = row.title === "Model unavailable" || MODEL_UNAVAILABLE_RE.test(text);
  if (unavailable || HOST_DISCONNECTED_RE.test(text)) {
    return {
      kind: unavailable ? "model-unavailable" : "host-disconnected",
      title: unavailable ? "Model unavailable" : "Thread interrupted",
      ...(unavailable ? { detailLabel: "Provider message" } : { subtitle: "Host disconnected" }),
      retryable: true,
      hideCloudroom: true,
      hideUncensored: true,
      hideOtherAgents: true,
    };
  }
  return null;
}

export function findLatestErrorRecoveryRowId(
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
    return last && matchErrorRecovery(last) ? last.id : null;
  }
}

/** Shared one-click fallback switch state (Cloudroom install + Uncensored gate + thread switch/resend). */
export function useFallbackSwitch(threadId: string, active: boolean) {
  const [switching, setSwitching] = useState<{
    to: PlanLimitAgent;
    startedAt: number;
  } | null>(null);
  const queryEnabled = active || switching !== null;
  const {
    thread,
    environmentId,
    model,
    self,
    agents,
    primary,
    cloudroomAgent,
    cloudroomAgentMissing,
    uncensoredAgent,
  } = usePlanLimitAgents(threadId, { enabled: queryEnabled });
  const account = useCloudroomAccount(queryEnabled);
  const agentInstall = useProviderCliFix(
    CLOUDROOM_AGENT_ID,
    environmentId ? { environmentId } : undefined,
    active && cloudroomAgentMissing,
  );
  const queryClient = useQueryClient();
  const agentOf = useAgentOf();
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't continue with the other agent.",
  });
  const [setup, setSetup] = useState<"running" | "failed" | null>(null);
  const [now, setNow] = useState(Date.now);
  const [uncensoredGate, setUncensoredGate] =
    useState<UncensoredGateState | null>(null);
  const [pendingUncensored, setPendingUncensored] =
    useState<PlanLimitAgent | null>(null);
  const [checkingUncensored, setCheckingUncensored] = useState(false);
  const genRef = useRef(0);
  const installRan = useRef(false);
  const ranRef = useRef(false);

  useEffect(() => {
    setSwitching(null);
    ranRef.current = false;
  }, [threadId]);

  useEffect(() => {
    genRef.current += 1;
    setCheckingUncensored(false);
    if (!active) {
      setUncensoredGate(null);
      setPendingUncensored(null);
      setSetup(null);
    }
    return () => {
      genRef.current += 1;
    };
  }, [threadId, active]);

  useEffect(() => {
    if (!switching) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [switching]);

  const status = thread?.status;
  const stopped = status === "idle" || status === "error";
  const isCloud = thread?.executionTarget === "cloud";

  // Clear SwitchChecklist once the switched turn runs and finishes (or times out).
  useEffect(() => {
    if (!switching) {
      ranRef.current = false;
      return;
    }
    if (status === "active" || status === "starting" || status === "pending") {
      ranRef.current = true;
      return;
    }
    if (!active || ranRef.current || now - switching.startedAt > SWITCH_STALE_MS) {
      setSwitching(null);
    }
  }, [switching, status, active, now]);

  const switchTo = (agent: PlanLimitAgent) => {
    if (update.isPending) return;
    genRef.current += 1;
    ranRef.current = false;
    setCheckingUncensored(false);
    setSwitching({ to: agent, startedAt: Date.now() });
    update.mutate(
      {
        id: threadId,
        providerId: agent.providerId,
        model: agent.model,
        permissionMode: agent.permissionMode,
        ...(isCloud ? { reasoningLevel: agent.reasoningLevel } : {}),
        resend: true,
      },
      {
        onSuccess: () =>
          void queryClient.invalidateQueries({
            queryKey: ["cloudroom-thread", threadId],
          }),
        onError: () => setSwitching(null),
      },
    );
  };

  const installing = agentInstall?.installing ?? false;
  const canInstall = agentInstall !== null;
  useEffect(() => {
    if (!active || setup !== "running" || !stopped || switching) return;
    if (cloudroomAgent) {
      setSetup(null);
      switchTo(cloudroomAgent);
      return;
    }
    if (installing) {
      installRan.current = true;
      return;
    }
    if (installRan.current && canInstall) {
      setSetup("failed");
      return;
    }
    const timer = setTimeout(() => setSetup("failed"), SETUP_CHECK_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-deps -- `switchTo` runs once per user-initiated setup
  }, [active, setup, stopped, switching, cloudroomAgent, installing, canInstall]);

  const setUpCloudroom = () => {
    installRan.current = false;
    setSetup("running");
    if (agentInstall) return agentInstall.install();
    void restartProviderModels(
      queryClient,
      CLOUDROOM_AGENT_ID,
      environmentId ? { environmentId } : undefined,
    ).catch(() => setSetup("failed"));
  };

  const continueWithUncensored = async (agent: PlanLimitAgent) => {
    if (checkingUncensored || update.isPending) return;
    const gen = (genRef.current += 1);
    setCheckingUncensored(true);
    try {
      const result = await checkUncensoredGate();
      if (genRef.current !== gen) return;
      if (result === "ready" || result.kind === "error") {
        switchTo(agent);
        return;
      }
      setPendingUncensored(agent);
      setUncensoredGate(result);
    } finally {
      if (genRef.current === gen) setCheckingUncensored(false);
    }
  };

  const openUncensoredPaywall = async (onReady?: () => void) => {
    if (checkingUncensored || update.isPending) return;
    const gen = (genRef.current += 1);
    setCheckingUncensored(true);
    try {
      const result = await checkUncensoredGate(true);
      if (genRef.current !== gen) return;
      if (result === "ready") {
        if (onReady) onReady();
        else void sdk.threads.retry({ threadId, reason: "Unlocked Uncensored" });
        return;
      }
      setPendingUncensored(null);
      setUncensoredGate(result);
    } finally {
      if (genRef.current === gen) setCheckingUncensored(false);
    }
  };

  const signedIn = Boolean(account.data?.account);
  const signedOut = account.isFetched && !signedIn;
  const settingUp = setup === "running" || installing;
  const setupFailed = setup === "failed" && !installing && !cloudroomAgent;
  const offersCloudroom =
    !signedOut && (cloudroomAgent !== null || canInstall || setup !== null);
  const freeAgents = agents.filter((agent) => agent.resetsAt === null);
  const busy = update.isPending || checkingUncensored || settingUp;

  const switchingChecklist = switching
    ? (doneTitle: string, className?: string) => (
        <SwitchChecklist
          creditsTitle={doneTitle}
          from={self}
          to={switching.to}
          refusal={false}
          step={
            thread?.providerId !== switching.to.providerId
              ? 0
              : status === "active"
                ? 2
                : 1
          }
          seconds={Math.max(0, Math.round((now - switching.startedAt) / 1000))}
          className={className}
        />
      )
    : null;

  return {
    threadId,
    thread,
    model,
    self,
    isCloud,
    signedIn,
    environmentId,
    agentOf,
    primary,
    freeAgents,
    cloudroomAgent,
    uncensoredAgent,
    offersCloudroom,
    installing,
    settingUp,
    setupFailed,
    busy,
    switchingChecklist,
    switchTo,
    setUpCloudroom,
    continueWithUncensored,
    openUncensoredPaywall,
    uncensoredGate,
    setUncensoredGate,
    pendingUncensored,
    setPendingUncensored,
  };
}

export type FallbackSwitchController = ReturnType<typeof useFallbackSwitch>;

/** Composable inline buttons matching PlanLimitRow: Cloudroom + Uncensored split button + other connected agent. */
export function FallbackAgentActions({
  sw,
  cloudroomVariant = "outline",
  hideCloudroom = false,
  hideUncensored = false,
  hideOtherAgents = false,
  otherLabel,
  disabled = false,
  onUnlocked,
}: {
  sw: FallbackSwitchController;
  cloudroomVariant?: "default" | "outline";
  hideCloudroom?: boolean;
  hideUncensored?: boolean;
  hideOtherAgents?: boolean;
  otherLabel?: string;
  disabled?: boolean;
  onUnlocked?: () => void;
}) {
  const isDisabled = disabled || sw.busy;
  const showCloudroom = !hideCloudroom && sw.offersCloudroom;
  const showUncensored = !hideUncensored && sw.uncensoredAgent !== null;
  const showOther =
    !hideOtherAgents && sw.primary !== null && sw.freeAgents.length > 0;

  return (
    <>
      {showCloudroom ? (
        <Button
          type="button"
          size="sm"
          variant={cloudroomVariant}
          disabled={isDisabled}
          onClick={() =>
            sw.cloudroomAgent
              ? sw.switchTo(sw.cloudroomAgent)
              : sw.setUpCloudroom()
          }
        >
          {sw.settingUp ? (
            <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <LogoIcon logo={sw.agentOf(CLOUDROOM_AGENT_ID)} className="size-3.5" />
          )}
          {sw.installing
            ? "Installing Cloudroom"
            : sw.settingUp
              ? "Checking Cloudroom"
              : sw.setupFailed
                ? "Retry Cloudroom"
                : `Continue with ${sw.cloudroomAgent?.name ?? "Cloudroom"}`}
        </Button>
      ) : null}
      {showUncensored && sw.uncensoredAgent ? (
        <SplitButton
          logo={sw.uncensoredAgent}
          label={`Continue with ${sw.uncensoredAgent.name}`}
          variant="outline"
          disabled={isDisabled}
          onClick={() => void sw.continueWithUncensored(sw.uncensoredAgent!)}
          menuLabel="Continue on"
          moreLabel="Choose Uncensored model"
        >
          {sw.uncensoredAgent.models.map((choice) => (
            <MenuRow
              key={choice.model}
              logo={sw.uncensoredAgent!}
              label={choice.modelLabel}
              detail={choice.detail}
              onSelect={() =>
                void sw.continueWithUncensored({
                  ...sw.uncensoredAgent!,
                  ...choice,
                })
              }
            />
          ))}
        </SplitButton>
      ) : null}
      {showOther && sw.primary ? (
        <ContinuePicker
          key={sw.primary.providerId}
          primary={sw.primary}
          agents={sw.freeAgents}
          environmentId={sw.environmentId}
          hideLocalOnly={sw.isCloud}
          disabled={isDisabled}
          label={otherLabel}
          onPick={sw.switchTo}
        />
      ) : null}
      {sw.setupFailed ? (
        <span role="status" className="text-sm text-muted-foreground">
          Cloudroom didn&apos;t finish setting up.
        </span>
      ) : null}
      {sw.uncensoredGate ? (
        <UncensoredGateDialog
          gate={sw.uncensoredGate}
          onClose={() => {
            sw.setUncensoredGate(null);
            sw.setPendingUncensored(null);
          }}
          onGateChange={sw.setUncensoredGate}
          onConfirmed={() => {
            const target = sw.pendingUncensored;
            sw.setUncensoredGate(null);
            sw.setPendingUncensored(null);
            if (target) {
              sw.switchTo(target);
            } else if (onUnlocked) {
              onUnlocked();
            } else {
              void sdk.threads.retry({
                threadId: sw.threadId,
                reason: "Unlocked Uncensored",
              });
            }
          }}
        />
      ) : null}
    </>
  );
}

/** Inline recovery row for unhandled new-user turn failures, matching PlanLimitRow 1:1. */
export function ErrorRecoveryRow({
  row,
  match,
  latest,
  className,
}: {
  row: ThreadTimelineViewRow;
  match: ErrorRecoveryMatch;
  latest: boolean;
  className?: string;
}) {
  const sw = useFallbackSwitch(row.threadId, latest);
  const commands = useAppCommandRunner();
  const unavailable = match.kind === "model-unavailable";
  const navigate = useNavigate();
  const [showDetail, setShowDetail] = useState(false);
  const nativeApp = inNativeApp();
  useUpgradePromptViewed(
    latest && !nativeApp
      ? match.kind === "credits-empty"
        ? "credits_empty"
        : match.kind === "free-cap"
          ? "free_cap"
          : null
      : null,
  );
  const cloudState = useCloudroomThread(row.threadId, latest && sw.isCloud).data;
  const retryCloudStart = useRetryCloudStart(row.threadId);
  const retry = useMutation({
    mutationFn: (): Promise<unknown> =>
      sw.isCloud
        ? sdk.threads.send({
            threadId: row.threadId,
            mode: "auto",
            input: [{ type: "text", text: "Continue where you left off.", mentions: [] }],
          })
        : sdk.threads.retry({
            threadId: row.threadId,
            reason: "Retried failed turn",
            ...(unavailable && sw.model ? { confirmedModel: sw.model } : {}),
          }),
    meta: { showErrorToast: false },
  });
  const update = useUpdateThread({ threadId: row.threadId, errorMessage: "Couldn't continue with DeepSeek." });
  // Free's way on from a locked model: the thread moves to DeepSeek, which runs the same message again.
  const free = useMutation({
    mutationFn: async (): Promise<unknown> => {
      const model = (sw.model || "cloudroom/").replace(/[^/]*$/u, CLOUDROOM_DEFAULT_MODEL.split("/")[1]!);
      if (sw.isCloud)
        return update.mutateAsync({ id: row.threadId, providerId: sw.thread?.providerId, model, resend: true });
      await update.mutateAsync({ id: row.threadId, model });
      return sdk.threads.retry({ threadId: row.threadId, reason: "Continued with DeepSeek", confirmedModel: model });
    },
    meta: { showErrorToast: false },
  });
  const [lockedGate, setLockedGate] = useState<UncensoredGateState | null>(null);
  const unlock = useMutation({
    mutationFn: (model: string) => checkLockedModel(model),
    onSuccess: (gate) => (gate === "ready" ? onRetry() : setLockedGate(gate)),
  });
  const useCloudRetry = sw.isCloud && Boolean(cloudState?.failedStart);
  const retrying = free.isPending || unlock.isPending || (useCloudRetry ? retryCloudStart.isPending : retry.isPending);
  const retryError = free.error ?? (useCloudRetry ? retryCloudStart.error : retry.error);
  const onRetry = () => {
    if (useCloudRetry) retryCloudStart.mutate();
    else retry.mutate();
  };

  const rowProvider =
    row.kind === "system" && row.systemKind === "error"
      ? row.errorProvider
      : undefined;
  const providerId =
    match.pinnedProvider ??
    rowProvider ??
    sw.thread?.providerId ??
    match.fallbackProvider;
  const agent = providerId ? sw.agentOf(providerId) : null;
  const detail = row.kind === "system" ? (row.detail ?? row.title) : null;
  const title =
    unavailable && latest && sw.model
      ? `${formatModelId(sw.model)} is unavailable`
      : match.kind === "uncensored-paywall" && nativeApp
        ? "Uncensored requires an eligible plan or credits"
        : match.lockedModel && nativeApp
          ? `${lockedModelName(match.lockedModel)} needs an eligible plan or credits`
          : match.kind === "provider-auth"
            ? `${agent?.name ?? "Agent"} needs a working API key`
            : match.title;
  const detailLabel =
    match.kind === "provider-auth" && agent
      ? `${agent.name}'s message`
      : match.detailLabel;
  const subtitle =
    match.kind === "credits-empty"
      ? (agent?.name ?? "Cloudroom")
      : match.subtitle;

  if (sw.switchingChecklist) {
    return sw.switchingChecklist(title, className);
  }

  if (!latest) {
    return (
      <p
        className={cn(
          "flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground",
          className,
        )}
      >
        {agent && match.kind !== "host-disconnected" ? (
          <LogoIcon logo={agent} className="size-3.5" />
        ) : (
          <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>
          {title}
          {subtitle ? ` · ${subtitle}` : ""}
        </span>
      </p>
    );
  }

  const showConnectAgent =
    (match.kind === "credits-empty" || match.kind === "free-cap") &&
    (sw.primary === null || sw.freeAgents.length === 0);

  if (
    !nativeApp &&
    ((match.kind === "credits-empty" && !sw.isCloud) ||
      match.kind === "free-cap")
  ) {
    const isFreeCap = match.kind === "free-cap";
    return (
      <OutOfCreditsRow
        row={row}
        prompt={isFreeCap ? "free_cap" : "credits_empty"}
        title={isFreeCap ? match.title : undefined}
        description={
          isFreeCap
            ? "It's back at midnight UTC. Add credits or upgrade to skip the wait, or continue with another agent."
            : undefined
        }
        onRetry={isFreeCap && sw.isCloud ? onRetry : undefined}
        retrying={isFreeCap && sw.isCloud ? retrying : undefined}
        retryError={isFreeCap && sw.isCloud ? retryError : undefined}
        className={className}
      >
        <FallbackAgentActions
          sw={sw}
          hideCloudroom
          hideUncensored
          disabled={isFreeCap && sw.isCloud ? retrying : false}
        />
        {showConnectAgent ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void navigate(getSettingsRoutePath("providers"))}
          >
            Connect an agent
          </Button>
        ) : null}
      </OutOfCreditsRow>
    );
  }

  const showBillingCta =
    !nativeApp &&
    (match.kind === "uncensored-paywall" || match.kind === "credits-empty");
  const isSignedOutCard =
    match.kind === "uncensored-signed-out" ||
    match.kind === "cloudroom-signed-out";
  const showSignInCta = isSignedOutCard && !sw.signedIn;
  const retryPrimary =
    match.kind === "host-disconnected" || (isSignedOutCard && sw.signedIn);

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex flex-wrap items-center gap-2.5 text-base font-semibold text-foreground">
        {agent && match.kind !== "host-disconnected" ? (
          <LogoIcon logo={agent} className="size-[18px]" />
        ) : (
          <Icon
            name="AlertCircle"
            className="size-[18px] shrink-0 text-attention"
            aria-hidden
          />
        )}
        <span>{title}</span>
        {subtitle ? (
          <span className="text-sm font-normal text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </p>
      <div className="flex flex-wrap items-center gap-2 pl-7">
        {match.lockedModel && (
          <>
            <Button
              type="button"
              size="sm"
              disabled={retrying}
              onClick={() => free.mutate()}
              className="border-transparent bg-foreground text-background hover:bg-foreground/90 dark:bg-[#f3f3f3] dark:text-[#111] dark:hover:bg-[#f3f3f3]/90"
            >
              {free.isPending && <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />}
              Continue with DeepSeek
            </Button>
            {!nativeApp && (
              <Button type="button" size="sm" variant="outline" disabled={retrying} onClick={() => unlock.mutate(match.lockedModel!)}>
                <Icon name="SquareLock02" className="size-3.5" aria-hidden />
                Unlock {lockedModelName(match.lockedModel)}
              </Button>
            )}
            <UncensoredGateDialog
              gate={lockedGate}
              onClose={() => setLockedGate(null)}
              onGateChange={setLockedGate}
              onConfirmed={() => {
                setLockedGate(null);
                onRetry();
              }}
            />
          </>
        )}
        {unavailable && (
          <>
            <Button type="button" size="sm" disabled={retrying}
              onClick={(event) => {
                const pane = event.currentTarget.closest("[data-thread-view], [data-thread-window]");
                commands.dispatch("modelPicker.toggle", pane?.querySelector("[data-follow-up-composer-anchor]") ?? null);
              }}>
              Choose another model
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={retrying}
              onClick={() => void navigate(getSettingsRoutePath("providers"))}>
              Switch account
            </Button>
          </>
        )}
        {showBillingCta ? (
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={sw.busy}
            onClick={() => {
              if (match.kind === "uncensored-paywall") {
                void sw.openUncensoredPaywall(onRetry);
              } else {
                openUpgrade("credits_empty");
              }
            }}
          >
            Add credits
            <Icon name="ArrowUpRight" className="size-3.5" aria-hidden />
          </Button>
        ) : null}
        {showSignInCta ? (
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={sw.busy}
            onClick={() => void navigate(getSettingsRoutePath("account"))}
          >
            Sign in
          </Button>
        ) : null}
        <FallbackAgentActions
          sw={sw}
          cloudroomVariant={match.cloudroomPrimary ? "default" : "outline"}
          hideCloudroom={match.hideCloudroom}
          hideUncensored={match.hideUncensored}
          hideOtherAgents={match.hideOtherAgents}
          disabled={retrying}
          onUnlocked={onRetry}
        />
        {showConnectAgent ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void navigate(getSettingsRoutePath("providers"))}
          >
            Connect an agent
          </Button>
        ) : null}
        {match.retryable ? (
          <Button
            type="button"
            size="sm"
            variant={retryPrimary ? "default" : "ghost"}
            disabled={retrying || sw.busy}
            onClick={onRetry}
          >
            <Icon
              name={retrying ? "Spinner" : "RotateCcw"}
              className={cn("size-3.5", retrying && "animate-spin")}
              aria-hidden
            />
            {retrying ? "Retrying…" : "Retry"}
          </Button>
        ) : null}
      </div>
      {retryError ? (
        <p role="alert" className="-mt-1 pl-7 text-xs text-destructive">
          {retryError.message.replace(/^HTTP \d+: /, "")}
        </p>
      ) : null}
      {detailLabel && detail ? (
        <div className="pl-7 text-sm text-muted-foreground">
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1 hover:text-foreground"
            onClick={() => setShowDetail((open) => !open)}
          >
            {detailLabel}
            <Icon
              name={showDetail ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
              aria-hidden
            />
          </button>
          {showDetail ? (
            <p className="mt-2 max-w-[620px] whitespace-pre-wrap font-mono text-xs leading-relaxed">
              {detail}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
