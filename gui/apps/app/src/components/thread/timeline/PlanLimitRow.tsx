import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import type {
  TimelineFirstFailure,
  TimelineNonOperationSystemRow,
} from "@cloudroom/server-contract";
import { ANTIGRAVITY_QUOTA_USED_UP } from "@cloudroom/thread-view";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { formatUsageReset } from "@cloudroom/shared-ui/lib/usage-format";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { sdk } from "@/lib/net/sdk";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useSystemConfig, useSystemProviders } from "@/hooks/queries/system-queries";
import {
  getProviderIconInfo,
  getProviderIconTintStyle,
} from "@/lib/display/provider-icons";
import {
  restartProviderModels,
  useProviderCliFix,
} from "@/components/pickers/ModelUnavailable";
import { ModelReasoningPicker } from "@/components/pickers/ModelReasoningPicker";
import {
  checkUncensoredGate,
  UncensoredGateDialog,
  type UncensoredGateState,
} from "@/components/pickers/UncensoredGateDialog";
import { AntigravityCloudDialog } from "@/components/AntigravityCloudLogin";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  cloudroomModelLabel,
  GEMINI_AGENT_ID,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "./plan-limit-agents";
import {
  atLimit,
  nextAccount,
  reportLimitCardViewed,
  switchAccount,
  usePlanLimitAccounts,
} from "./plan-limit-accounts";

type Logo = {
  icon: ComponentType<{ className?: string }>;
  tint: CSSProperties | undefined;
};
type Agent = Logo & { name: string };
type PlanLimitSwitch = NonNullable<
  TimelineNonOperationSystemRow["planLimitSwitch"]
>;
type PlanLimitAccountSwitch = NonNullable<
  TimelineNonOperationSystemRow["planLimitAccountSwitch"]
>;

/** Only a recent limit's card counts as seen: an old thread opened again after a restart would count it twice. */
const CARD_VIEW_MS = 24 * 60 * 60_000;
/** After Cloudroom Agent installs, its model should list within seconds. Past this, setup didn't work. */
const SETUP_CHECK_MS = 30_000;
/** A switch whose new agent never got going (say its message is still queued) stops showing as in progress. */
const SWITCH_STALE_MS = 3 * 60_000;
/** "Retry at" wakes the thread a minute after the reset. */
const RETRY_NAME = "Wake: retry after the plan limit";
const RETRY_DELAY_MS = 60_000;
/** The card's retry is a wake event too, so whatever refreshes the thread's wake events refreshes the card. */
export const wakeKey = (threadId: string) => ["wake-events", threadId];
const retryKey = (threadId: string, projectId: string | undefined) => [
  ...wakeKey(threadId),
  RETRY_NAME,
  projectId,
];

/** A plan limit stopped the last turn: switch to another account of the same agent, or continue on another agent (ADR 0211 switch, then resend).
 *  A refusal (say OpenAI's cybersecurity filter) gets the same card without the account switch: every account has the
 *  same filter (ADR 20261119-091500). */
export function PlanLimitRow({
  creditsTitle,
  rowId,
  rowAt,
  threadId,
  limitProvider,
  switched,
  refusal = false,
  refusalModel,
  title,
  detail = null,
  className,
}: {
  creditsTitle?: string | undefined;
  /** The limit's timeline row: its card counts as viewed once per app run. */
  rowId: string;
  /** When the limit stopped the turn (ms). */
  rowAt: number;
  threadId: string;
  /** The agent that hit the limit, once a later switch named it. */
  limitProvider?: string | undefined;
  /** The thread already moved to another agent with resend: the card shows it picking up. */
  switched?: PlanLimitSwitch | undefined;
  /** The provider refused the work instead of hitting a limit. */
  refusal?: boolean | undefined;
  /** The model that ran the refusing turn (used to name the model on multi-model harnesses like Cloudroom). */
  refusalModel?: string | undefined;
  title?: string | undefined;
  /** The provider's own words, folded away on a refusal. */
  detail?: string | null;
  className?: string;
}) {
  const {
    thread,
    environmentId,
    model,
    selfModel,
    self,
    selfResetsAt,
    selfLimit,
    reasoningLevel,
    permissionMode,
    agents,
    agentsLoaded,
    primary,
    cloudroomAgent,
    cloudroomAgentMissing,
    uncensoredAgent,
  } = usePlanLimitAgents(threadId, { refusal, refusalModel });
  // Cloudroom Agent that isn't on this computer yet is installed by the same click, then takes over.
  const agentInstall = useProviderCliFix(
    CLOUDROOM_AGENT_ID,
    environmentId ? { environmentId } : undefined,
    cloudroomAgentMissing,
  );
  const [setup, setSetup] = useState<"running" | "failed" | null>(null);
  const isCloud = thread?.executionTarget === "cloud";
  const environmentQuery = useEnvironment(isCloud ? null : environmentId);
  const hostId = environmentQuery.data?.hostId ?? null;
  const systemConfig = useSystemConfig();
  const generalSettings = systemConfig.data?.generalSettings;
  const updateGeneralSettings = useUpdateGeneralSettings();
  const neverStopEnabled = generalSettings?.neverStopEnabled === true;
  const hostKnown =
    isCloud ||
    ((!environmentId || !environmentQuery.isPending) &&
      (!hostId || !systemConfig.isPending));
  const isRemote =
    !isCloud && Boolean(hostId) && hostId !== systemConfig.data?.primaryHostId;
  const accounts = usePlanLimitAccounts(thread?.providerId ?? "", !isCloud, {
    enabled: Boolean(thread) && hostKnown,
    remote: isRemote,
  });
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [signIn, setSignIn] = useState(false);
  const [uncensoredGate, setUncensoredGate] =
    useState<UncensoredGateState | null>(null);
  const [pendingUncensored, setPendingUncensored] =
    useState<PlanLimitAgent | null>(null);
  const [checkingUncensored, setCheckingUncensored] = useState(false);
  const uncensoredGenRef = useRef(0);
  useEffect(() => {
    uncensoredGenRef.current += 1;
    return () => {
      uncensoredGenRef.current += 1;
    };
  }, [threadId]);
  const navigate = useNavigate();
  // Kept from the click: the thread moves to `to` midway, and `from` is the agent or model that stopped.
  const [switching, setSwitching] = useState<{
    from: Pick<Agent, "name"> | null;
    to: PlanLimitAgent;
    startedAt: number;
  } | null>(null);
  const agentOf = useAgentOf();
  const now = useNow(switching !== null || switched !== undefined);
  const status = thread?.status;
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't continue with the other agent.",
  });
  const accountSwitch = useMutation({
    meta: { errorMessage: "Couldn't switch accounts." },
    mutationFn: switchAccount,
    onError: () => setBusy(null),
  });
  const retry = useMutation({
    meta: { errorMessage: "Couldn't schedule the retry." },
    mutationFn: scheduleRetry,
    // The saved wake is the card's state: no reread of the project's loops.
    onSuccess: async (runAt, args) => {
      const queryKey = retryKey(threadId, args.projectId);
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, runAt - RETRY_DELAY_MS);
      void queryClient.invalidateQueries({ queryKey: wakeKey(threadId), exact: true });
    },
  });
  // After a new Cloud sign-in, the turn the limit stopped runs again.
  const resume = useMutation({
    meta: { errorMessage: "Couldn't continue the thread." },
    mutationFn: () => sdk.threads.retry({ threadId, reason: "Switched account" }),
    onError: () => setBusy(null),
  });
  const pending = accountSwitch.isPending;
  useEffect(() => {
    if (busy === null || pending) return;
    const timer = setTimeout(() => setBusy(null), 60_000);
    return () => clearTimeout(timer);
  }, [busy, pending]);
  const stopped = status === "idle" || status === "error";
  const noticeResetAt = relativeResetAt(detail, rowAt);
  const resetsAt =
    selfResetsAt ||
    (noticeResetAt === null || noticeResetAt <= Date.now()
      ? null
      : new Date(noticeResetAt).toISOString());
  const resetsAtMs = resetsAt ? Date.parse(resetsAt) : null;
  const effectiveLimitLabel =
    modelLimitName(detail) ??
    (selfLimit !== "plan limit" ? selfLimit : limitName(detail));
  const activeRefusalModel = refusalModel ?? (model || undefined);
  const switchTo = (
    agent: PlanLimitAgent,
    bridgeOptions?: { auto?: boolean },
  ) => {
    const isBridge =
      !refusal && !creditsTitle && agent.providerId === CLOUDROOM_AGENT_ID;
    const from =
      refusal && thread
        ? {
            name: refusalSubject({
              providerId: thread.providerId,
              providerName: self?.name ?? thread.providerId,
              model: activeRefusalModel,
              modelDisplayName: selfModel?.displayName,
              modelCreator: selfModel?.modelInfo?.creator,
            }).pastName,
          }
        : self;
    setSwitching({ from, to: agent, startedAt: Date.now() });
    update.mutate(
      {
        id: threadId,
        providerId: agent.providerId,
        model: agent.model,
        permissionMode: agent.permissionMode,
        ...(isCloud ? { reasoningLevel: agent.reasoningLevel } : {}),
        resend: true,
        ...(isBridge
          ? {
              neverStop: {
                kind: "bridge" as const,
                auto: bridgeOptions?.auto === true,
                resetsAtMs:
                  resetsAtMs !== null && Number.isFinite(resetsAtMs)
                    ? resetsAtMs
                    : null,
                limitLabel: effectiveLimitLabel,
              },
            }
          : {}),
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
  const continueWithUncensored = async (agent: PlanLimitAgent) => {
    if (checkingUncensored) return;
    const gen = uncensoredGenRef.current;
    setCheckingUncensored(true);
    try {
      const result = await checkUncensoredGate();
      if (uncensoredGenRef.current !== gen) return;
      // If the check fails (e.g. transient outage), let the server enforce the gate.
      if (result === "ready" || result.kind === "error") {
        switchTo(agent);
        return;
      }
      setPendingUncensored(agent);
      setUncensoredGate(result);
    } finally {
      if (uncensoredGenRef.current === gen) setCheckingUncensored(false);
    }
  };
  const installing = agentInstall?.installing ?? false;
  const canInstall = agentInstall !== null;
  const installRan = useRef(false);
  // Setup is installing, then checking for its model, then the switch, or Retry. After a failure only a click switches.
  useEffect(() => {
    if (setup !== "running" || !stopped || switching) return;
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
      // The install ended and it still isn't installed: the install's own message says why.
      setSetup("failed");
      return;
    }
    const timer = setTimeout(() => setSetup("failed"), SETUP_CHECK_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-deps -- `switchTo` is this render's own, and runs once per click
  }, [setup, stopped, switching, cloudroomAgent, installing, canInstall]);
  const setUpAgent = () => {
    installRan.current = false;
    setSetup("running");
    if (agentInstall) return agentInstall.install();
    // Installed, but its model didn't list: look again.
    void restartProviderModels(
      queryClient,
      CLOUDROOM_AGENT_ID,
      environmentId ? { environmentId } : undefined,
    ).catch(() => setSetup("failed"));
  };
  const shown =
    !!thread && stopped && !switching && !switched;
  const waitingRetry = useWaitingRetry(
    thread?.projectId,
    threadId,
    shown && !refusal && !creditsTitle,
  );
  const provider = thread?.providerId ?? "";
  const execution =
    thread?.executionTarget === "cloud" ? "cloud_sandbox" : "local";
  useEffect(() => {
    if (!shown || refusal || creditsTitle || !accounts.loaded || !agentsLoaded) return;
    if (Date.now() - rowAt > CARD_VIEW_MS) return;
    reportLimitCardViewed({
      key: rowId,
      provider,
      execution,
      can_switch_account: accounts.others.length > 0,
      other_agents: agents.length,
    });
  }, [shown, refusal, creditsTitle, accounts.loaded, agentsLoaded, rowId, rowAt, provider, execution, accounts.others.length, agents.length]);
  if (!thread) return null;
  const autoSwitchFailed =
    switched?.auto === true &&
    stopped &&
    (thread.status === "error" || now - switched.at > SWITCH_STALE_MS);
  if ((switching || switched) && !autoSwitchFailed) {
    if (switched?.auto) {
      return (
        <NeverStopRelaySeam
          switched={switched}
          detail={detail}
          className={className}
        />
      );
    }
    if (switched && stopped && now - switched.at > SWITCH_STALE_MS) {
      return (
        <PlanLimitSwitchedRow
          creditsTitle={creditsTitle}
          switched={switched}
          refusal={refusal}
          refusalModel={refusalModel}
          detail={detail}
          className={className}
        />
      );
    }
    const to = switching?.to ?? agentOf(switched!.to);
    const landed =
      switched !== undefined || thread.providerId === switching?.to.providerId;
    const switchedFrom = switched
      ? refusal
        ? {
            name: refusalSubject({
              providerId: switched.from,
              providerName: agentOf(switched.from).name,
              model: refusalModel,
            }).pastName,
          }
        : agentOf(switched.from)
      : null;
    return (
      <SwitchChecklist
        creditsTitle={creditsTitle}
        from={switching?.from ?? switchedFrom}
        to={to}
        refusal={refusal}
        step={!landed ? 0 : status === "active" ? 2 : 1}
        seconds={Math.max(
          0,
          Math.round((now - (switching?.startedAt ?? switched!.at)) / 1000),
        )}
        className={className}
      />
    );
  }
  if (!stopped) {
    return (
      <PlanLimitPastRow
        creditsTitle={creditsTitle}
        provider={limitProvider ?? thread.providerId}
        rowAt={rowAt}
        refusal={refusal}
        refusalModel={activeRefusalModel}
        title={title}
        detail={detail}
        className={className}
      />
    );
  }
  const cloudAgy = isCloud && thread.providerId === "acp-antigravity";
  const cloudAgySignIn = cloudAgy && accounts.others.length === 0;
  const pickAccount = (accountId?: string) => {
    if (cloudAgySignIn || !accountId) {
      if (cloudAgy) setSignIn(true);
      return;
    }
    setBusy("Switching account");
    accountSwitch.mutate({
      providerId: thread.providerId,
      accountId,
      threadId,
      isCloud,
    });
  };
  const name = self?.name ?? thread.providerId;
  const limit = effectiveLimitLabel;
  const reset = creditsTitle ? null : formatUsageReset(resetsAt) ?? detailReset(detail, rowAt);
  const canSwitch = !refusal && (cloudAgy || accounts.others.length > 0);
  const inUse = accounts.inUse;
  const listed = accounts.others;
  const subject = refusal
    ? refusalSubject({
        providerId: thread.providerId,
        providerName: name,
        model: activeRefusalModel,
        modelDisplayName: selfModel?.displayName,
        modelCreator: selfModel?.modelInfo?.creator,
      })
    : null;
  const SelfIcon = self?.icon;
  const retryAt = refusal || creditsTitle
    ? null
    : (waitingRetry ?? (resetsAt ? Date.parse(resetsAt) : null));
  const retryScheduled = waitingRetry !== null;
  const settingUp = setup === "running" || installing;
  const setupFailed = setup === "failed" && !installing && !cloudroomAgent;
  // Setup keeps the button while the agent is neither missing nor listed yet.
  const offersAgent = cloudroomAgent !== null || canInstall || setup !== null;
  const cloudroomFastModels =
    cloudroomAgent?.models.filter((choice) => choice.tier !== "frontier") ?? [];
  const cloudroomFrontierModels =
    cloudroomAgent?.models.filter((choice) => choice.tier === "frontier") ?? [];
  const cloudroomButton = offersAgent ? (
    cloudroomAgent && cloudroomAgent.models.length > 0 ? (
      <SplitButton
        logo={cloudroomAgent}
        label={`Continue with ${cloudroomAgent.modelLabel}`}
        variant={refusal ? "outline" : "contrast"}
        disabled={settingUp}
        onClick={() => switchTo(cloudroomAgent)}
        menuLabel="Cloudroom Agent · Fast & low credit"
        moreLabel="Choose Cloudroom model"
      >
        {cloudroomFastModels.map((choice) => (
          <MenuRow
            key={choice.model}
            logo={cloudroomAgent}
            label={choice.modelLabel}
            detail={choice.detail}
            checked={choice.model === cloudroomAgent.model}
            onSelect={() => switchTo({ ...cloudroomAgent, ...choice })}
          />
        ))}
        {cloudroomFrontierModels.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="font-normal text-subtle-foreground">
              API-rate models · uses more credits
            </DropdownMenuLabel>
            {cloudroomFrontierModels.map((choice) => (
              <MenuRow
                key={choice.model}
                logo={cloudroomAgent}
                label={choice.modelLabel}
                detail={choice.detail}
                checked={choice.model === cloudroomAgent.model}
                onSelect={() => switchTo({ ...cloudroomAgent, ...choice })}
              />
            ))}
          </>
        ) : null}
      </SplitButton>
    ) : (
      <Button
        type="button"
        size="sm"
        variant={refusal ? "outline" : "contrast"}
        disabled={settingUp}
        onClick={() =>
          cloudroomAgent ? switchTo(cloudroomAgent) : setUpAgent()
        }
      >
        {settingUp ? (
          <Icon
            name="Spinner"
            className="size-3.5 animate-spin"
            aria-hidden
          />
        ) : (
          <LogoIcon logo={agentOf(CLOUDROOM_AGENT_ID)} className="size-3.5" />
        )}
        {installing
          ? "Installing Cloudroom"
          : settingUp
            ? "Checking Cloudroom"
            : setupFailed
              ? "Retry Cloudroom"
              : cloudroomAgent
                ? `Continue with ${cloudroomAgent.modelLabel}`
                : "Continue with Cloudroom"}
      </Button>
    )
  ) : null;
  const handleToggleNeverStop = (checked: boolean) => {
    if (!generalSettings) return;
    updateGeneralSettings.mutate({
      ...generalSettings,
      neverStopEnabled: checked,
      ...(cloudroomAgent?.model
        ? { neverStopModel: cloudroomAgent.model }
        : {}),
    });
    if (checked) {
      if (cloudroomAgent) switchTo(cloudroomAgent, { auto: true });
      else setUpAgent();
    }
  };
  const freeAgents = agents.filter((agent) => agent.resetsAt === null);
  const otherFreeAgents = primary
    ? freeAgents.filter((agent) => agent.providerId !== primary.providerId)
    : [];
  const uncensoredButton = uncensoredAgent ? (
    <SplitButton
      logo={uncensoredAgent}
      label={`Continue with ${uncensoredAgent.name}`}
      variant={refusal ? "default" : "outline"}
      disabled={checkingUncensored}
      onClick={() => void continueWithUncensored(uncensoredAgent)}
      menuLabel="Continue on"
      moreLabel="Choose Uncensored model"
    >
      {uncensoredAgent.models.map((choice) => (
        <MenuRow
          key={choice.model}
          logo={uncensoredAgent}
          label={choice.modelLabel}
          detail={choice.detail}
          onSelect={() =>
            void continueWithUncensored({ ...uncensoredAgent, ...choice })
          }
        />
      ))}
    </SplitButton>
  ) : null;

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
        {SelfIcon && !subject?.hideAgentIcon ? (
          <SelfIcon className="size-[18px] shrink-0 text-muted-foreground" />
        ) : (
          <Icon
            name="AlertCircle"
            className="size-[18px] shrink-0 text-attention"
            aria-hidden
          />
        )}
        {creditsTitle ?? (subject ? `${subject.activeName} refused this task` : `${name} hit its ${limit}`)}
        {subject || reset ? (
          <span className="text-sm font-normal text-muted-foreground">
            {subject ? subject.filterLabel : reset}
          </span>
        ) : null}
      </p>
      {busy ? (
        <div className="pl-7">
          <Button type="button" size="sm" variant="outline" disabled>
            <Icon
              name="Spinner"
              className="size-3.5 animate-spin"
              aria-hidden
            />
            {busy}
          </Button>
        </div>
      ) : canSwitch || primary || uncensoredButton || retryAt || offersAgent ? (
        <div className="flex flex-col gap-2.5 pl-7">
          <div className="flex flex-wrap items-center gap-2">
            {refusal ? uncensoredButton : cloudroomButton}
            {canSwitch ? (
              <SplitButton
                logo={self}
                label="Switch account"
                onClick={() =>
                  pickAccount(nextAccount(accounts.others, model)?.id)
                }
                menuLabel="Switch to"
                moreLabel="Other accounts"
              >
                {listed.map((account) => (
                  <MenuRow
                    key={account.id}
                    logo={self}
                    label={account.label}
                    detail={atLimit(account, model) ? "At limit" : null}
                    onSelect={() => pickAccount(account.id)}
                  />
                ))}
                {inUse ? (
                  <>
                    <DropdownMenuSeparator />
                    <MenuRow logo={self} label={inUse.label} checked />
                  </>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="gap-2"
                  onSelect={() =>
                    navigate(
                      `/settings/plugins/accounts?agent=${encodeURIComponent(thread.providerId)}`,
                    )
                  }
                >
                  <Icon name="Settings" className="size-4" aria-hidden />
                  Manage accounts
                </DropdownMenuItem>
              </SplitButton>
            ) : null}
            {primary ? (
              refusal && primary.providerId === GEMINI_AGENT_ID ? (
                <SplitButton
                  logo={primary}
                  label="Continue with Gemini"
                  onClick={() => switchTo(primary)}
                  menuLabel="Continue on"
                  moreLabel="Choose model or agent"
                >
                  {primary.models.map((choice) => (
                    <MenuRow
                      key={choice.model}
                      logo={primary}
                      label={choice.modelLabel}
                      detail={choice.detail}
                      onSelect={() => switchTo({ ...primary, ...choice })}
                    />
                  ))}
                  {otherFreeAgents.length > 0 ? (
                    <>
                      <DropdownMenuSeparator />
                      {otherFreeAgents.map((other) => (
                        <MenuRow
                          key={other.providerId}
                          logo={other}
                          label={other.name}
                          detail={other.modelLabel}
                          onSelect={() => switchTo(other)}
                        />
                      ))}
                    </>
                  ) : null}
                </SplitButton>
              ) : (
                <ContinuePicker
                  key={primary.providerId}
                  primary={primary}
                  agents={freeAgents}
                  environmentId={environmentId}
                  hideLocalOnly={isCloud}
                  onPick={switchTo}
                />
              )
            ) : null}
            {!refusal ? uncensoredButton : cloudroomButton}
            {retryAt ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={retry.isPending || retryScheduled}
                onClick={() =>
                  retry.mutate({
                    projectId: thread.projectId,
                    threadId,
                    providerId: thread.providerId,
                    model,
                    reasoningLevel,
                    permissionMode,
                    runAt: retryAt,
                  })
                }
              >
                <Icon
                  name={retryScheduled ? "Check" : "Clock"}
                  className="size-3.5"
                  aria-hidden
                />
                {retryScheduled ? "Retries" : "Retry"} at {clockTime(retryAt)}
              </Button>
            ) : null}
            {setupFailed ? (
              <span role="status" className="text-sm text-muted-foreground">
                Cloudroom didn't finish setting up.
              </span>
            ) : null}
          </div>
          {!refusal && !creditsTitle && offersAgent && generalSettings ? (
            <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
              <Switch
                checked={neverStopEnabled}
                disabled={updateGeneralSettings.isPending || settingUp}
                onCheckedChange={handleToggleNeverStop}
                aria-label="Auto-continue on plan limits"
              />
              <span>
                Auto-continue on Cloudroom (
                {cloudroomAgent?.modelLabel ??
                  cloudroomModelLabel(CLOUDROOM_DEFAULT_MODEL)}
                ) when limits hit
              </span>
            </label>
          ) : null}
        </div>
      ) : null}
      {cloudAgy ? (
        <AntigravityCloudDialog
          mode={signIn ? "google" : null}
          onClose={() => setSignIn(false)}
          onConnected={() => {
            setBusy("Switching account");
            resume.mutate();
          }}
        />
      ) : null}
      {uncensoredGate ? (
        <UncensoredGateDialog
          gate={uncensoredGate}
          onClose={() => {
            setUncensoredGate(null);
            setPendingUncensored(null);
          }}
          onGateChange={setUncensoredGate}
          onConfirmed={() => {
            const target = pendingUncensored;
            setUncensoredGate(null);
            setPendingUncensored(null);
            if (target) switchTo(target);
          }}
        />
      ) : null}
      {/* Uncensored's own 429 says what to do next ("pick another model"), and it has no accounts to switch (#3960). */}
      {!refusal && thread.providerId === "uncensored" && detail ? (
        <p className="max-w-[620px] whitespace-pre-wrap pl-7 text-sm text-muted-foreground">
          {detail}
        </p>
      ) : null}
      {subject && detail ? (
        <div className="pl-7 text-sm text-muted-foreground">
          <button
            type="button"
            className="flex items-center gap-1 hover:text-foreground"
            onClick={() => setShowDetail(!showDetail)}
          >
            {subject.messageLabel}
            <Icon
              name={showDetail ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
              aria-hidden
            />
          </button>
          {showDetail ? (
            <p className="mt-2 max-w-[620px] whitespace-pre-wrap">{detail}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** "Retry at 21:32": a one-time wake of this thread just after the reset, the same loop `room-cli wake` creates. */
export async function scheduleRetry(args: {
  projectId: string;
  threadId: string;
  providerId: string;
  model: string;
  reasoningLevel: string | null;
  permissionMode: string | null;
  runAt: number;
}): Promise<number> {
  const runAt = Math.max(args.runAt, Date.now()) + RETRY_DELAY_MS;
  const wake = (await callPluginRpc(
    fetch,
    "automations",
    "automations_create",
    {
      projectId: args.projectId,
      name: RETRY_NAME,
      trigger: { triggerType: "once", runAt },
      execution: {
        mode: "agent",
        prompt: "The plan limit has reset. Continue where you left off.",
        providerId: args.providerId,
        model: args.model,
        ...(args.reasoningLevel ? { reasoningLevel: args.reasoningLevel } : {}),
        permissionMode: args.permissionMode ?? "full",
        environment: { type: "project-default" },
        targetThreadId: args.threadId,
      },
      origin: "app",
      createdByThreadId: args.threadId,
    },
  )) as { trigger?: { runAt?: number } } | null;
  // A wake still waiting for this thread comes back as is (#3497).
  return wake?.trigger?.runAt ?? runAt;
}

/** The reset time of this thread's "Retry at" wake that hasn't run yet, so the card keeps "Retries at" when it
 *  mounts again (#3497). A wake event turns off when it runs. */
function useWaitingRetry(
  projectId: string | undefined,
  threadId: string,
  enabled: boolean,
): number | null {
  const { data } = useQuery({
    queryKey: retryKey(threadId, projectId),
    enabled: enabled && projectId !== undefined,
    queryFn: async () => {
      const loops = (await callPluginRpc(
        fetch,
        "automations",
        "automations_list",
        { projectId },
      )) as {
        name: string;
        enabled?: boolean;
        trigger?: { triggerType: string; runAt?: number };
        execution?: { targetThreadId?: string };
      }[];
      const wake = loops.find(
        (loop) =>
          loop.name === RETRY_NAME &&
          loop.enabled === true &&
          loop.trigger?.triggerType === "once" &&
          loop.execution?.targetThreadId === threadId,
      );
      return wake?.trigger?.runAt === undefined
        ? null
        : wake.trigger.runAt - RETRY_DELAY_MS;
    },
  });
  return data ?? null;
}

/** "09:59 PM", with the day ("Sat 09:59 PM") when it isn't today. */
export function clockTime(at: number): string {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString([], {
    ...(today ? {} : { weekday: "short" as const }),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Each step is a real signal: the switch request (new agent starting), the thread on the new agent (hidden "continue"
 *  with the conversation on its way), then its turn running. The card goes once the new agent shows output. */
export function SwitchChecklist({
  creditsTitle,
  from,
  to,
  step,
  seconds,
  refusal,
  className,
}: {
  creditsTitle?: string | undefined;
  refusal: boolean;
  from: Pick<Agent, "name"> | null;
  to: Agent;
  step: number;
  seconds: number;
  className?: string | undefined;
}) {
  const steps = [
    `Starting ${to.name}`,
    "Sharing the conversation",
    `${to.name} picks up the task`,
  ];
  return (
    <div className={cn("flex flex-col gap-2.5 py-1", className)}>
      <p className="flex items-center gap-2.5 text-base font-semibold text-foreground">
        <LogoIcon logo={to} className="size-[18px]" />
        Switching to {to.name}
        <span className="text-sm font-normal tabular-nums text-muted-foreground">
          {seconds} s
        </span>
      </p>
      <ul className="flex flex-col gap-2 pl-7 text-sm">
        <SwitchStep state="done">
          {creditsTitle ?? `${from?.name ?? "The last agent"} ${refusal ? "refused the task" : "hit its plan limit"}`}
        </SwitchStep>
        {steps.map((label, index) => (
          <SwitchStep
            key={label}
            state={index < step ? "done" : index === step ? "active" : "todo"}
          >
            {label}
          </SwitchStep>
        ))}
      </ul>
    </div>
  );
}

function SwitchStep({
  state,
  children,
}: {
  state: "done" | "active" | "todo";
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex items-center gap-2.5",
        state === "active" ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {state === "done" ? (
        <Icon name="Check" className="size-3.5 text-success" aria-hidden />
      ) : state === "active" ? (
        <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
      ) : (
        <span className="mx-px size-3 rounded-full border border-muted-foreground/50" />
      )}
      {children}
    </li>
  );
}

/** Hairline inline relay seam shown when Never Stop auto-bridges a plan limit (Design 4). */
export function NeverStopRelaySeam({
  switched,
  detail = null,
  className,
}: {
  switched: PlanLimitSwitch;
  detail?: string | null;
  className?: string;
}) {
  const agentOf = useAgentOf();
  const autoReturn =
    useSystemConfig().data?.generalSettings?.neverStopAutoReturn ?? true;
  const to = agentOf(switched.to);
  const label = switched.limitLabel ?? limitName(detail);
  const shortLimit = label.replace(/^5-hour limit$/iu, "5h limit");
  const modelLabel = switched.model
    ? cloudroomModelLabel(switched.model)
    : to.name;
  const returnsLabel =
    autoReturn &&
    switched.resetsAtMs !== null &&
    switched.resetsAtMs !== undefined &&
    Number.isFinite(switched.resetsAtMs)
      ? `Returns ${clockTime(switched.resetsAtMs)}`
      : null;

  return (
    <div
      className={cn(
        "flex items-center gap-3 py-2 text-xs text-muted-foreground",
        className,
      )}
    >
      <span className="h-px flex-1 bg-border/60" aria-hidden />
      <span className="flex flex-wrap items-center justify-center gap-1.5">
        <LogoIcon logo={to} className="size-3.5" />
        <span className="capitalize">{shortLimit}</span>
        <Icon name="ArrowRight" className="size-3" aria-hidden />
        <span>
          Bridged to <strong className="font-medium text-foreground">{modelLabel}</strong>{" "}
          (Cloudroom)
        </span>
        {returnsLabel ? <span>· {returnsLabel}</span> : null}
      </span>
      <span className="h-px flex-1 bg-border/60" aria-hidden />
    </div>
  );
}

/** Matching hairline seam shown when Never Stop returns the thread to its original agent after reset. */
export function NeverStopReturnRow({
  toProvider,
  className,
}: {
  toProvider: string;
  className?: string;
}) {
  const to = useAgentOf()(toProvider);
  return (
    <div
      className={cn(
        "flex items-center gap-3 py-2 text-xs text-muted-foreground",
        className,
      )}
    >
      <span className="h-px flex-1 bg-border/60" aria-hidden />
      <span className="flex items-center gap-1.5">
        <LogoIcon logo={to} className="size-3.5" />
        <span>Limit reset</span>
        <Icon name="ArrowRight" className="size-3" aria-hidden />
        <span>
          Returned to <strong className="font-medium text-foreground">{to.name}</strong>
        </span>
      </span>
      <span className="h-px flex-1 bg-border/60" aria-hidden />
    </div>
  );
}

const FIRST_FAILURES: Record<TimelineFirstFailure["kind"], { reason: string; fix?: string }> = {
  signed_out: { reason: "isn't signed in", fix: "Connect" },
  missing: { reason: "isn't installed", fix: "Install" },
  limit: { reason: "hit its plan limit" },
  failed: { reason: "couldn't answer" },
};

/** The first message to an agent failed, so DeepSeek took over: one quiet line, with the way to fix that agent. */
export function FirstFailureRow({
  failure,
  detail,
  className,
}: {
  failure: TimelineFirstFailure;
  detail: string | null;
  className?: string;
}) {
  const agent = useAgentOf()(failure.provider);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { reason, fix } = FIRST_FAILURES[failure.kind];
  return (
    <div className={cn("py-1 text-sm text-muted-foreground", className)}>
      <p className="flex flex-wrap items-center gap-x-1.5">
        <LogoIcon logo={agent} className="size-3.5" />
        <span>
          {agent.name} {reason}, so{" "}
          <strong className="font-medium text-foreground">
            {cloudroomModelLabel(failure.model).replace(/ 1214$/u, "")}
          </strong>{" "}
          took over
        </span>
        {fix || detail ? (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              aria-expanded={fix ? undefined : open}
              onClick={() =>
                fix
                  ? void navigate(getSettingsRoutePath("providers"))
                  : setOpen(!open)
              }
              className="cursor-pointer text-foreground underline-offset-2 hover:underline"
            >
              {fix ? `${fix} ${agent.name}` : "Details"}
            </button>
          </>
        ) : null}
      </p>
      {open ? (
        <p className="whitespace-pre-wrap pl-5 pt-1 font-mono text-xs">{detail}</p>
      ) : null}
    </div>
  );
}

/** After a switch, the plan-limit row is one line: who hit the limit and who took over. */
export function PlanLimitSwitchedRow({
  creditsTitle,
  switched,
  refusal = false,
  refusalModel,
  detail = null,
  className,
}: {
  creditsTitle?: string | undefined;
  switched: PlanLimitSwitch;
  refusal?: boolean | undefined;
  refusalModel?: string | undefined;
  detail?: string | null;
  className?: string;
}) {
  const agentOf = useAgentOf();
  if (switched.auto) {
    return (
      <NeverStopRelaySeam
        switched={switched}
        detail={detail}
        className={className}
      />
    );
  }
  const from = agentOf(switched.from);
  const to = agentOf(switched.to);
  const subject = refusal
    ? refusalSubject({
        providerId: switched.from,
        providerName: from.name,
        model: refusalModel,
      })
    : null;
  return (
    <p
      className={cn(
        "flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground",
        className,
      )}
    >
      {subject?.hideAgentIcon ? (
        <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <LogoIcon logo={from} className="size-3.5" />
      )}
      {creditsTitle ?? `${subject ? subject.pastName : from.name} ${refusal ? "refused the task" : `hit its ${limitName(detail)}`}`}
      <Icon name="ArrowRight" className="size-3.5" aria-hidden />
      <LogoIcon logo={to} className="size-3.5" />
      {to.name} took over
    </p>
  );
}

/** An earlier or running plan-limit / refusal row without a switch: one quiet line, like AuthFailureRow. */
export function PlanLimitPastRow({
  creditsTitle,
  provider,
  rowAt,
  refusal = false,
  refusalModel,
  title,
  detail = null,
  className,
}: {
  creditsTitle?: string | undefined;
  provider: string | undefined;
  rowAt?: number | undefined;
  refusal?: boolean | undefined;
  refusalModel?: string | undefined;
  title?: string | undefined;
  detail?: string | null;
  className?: string;
}) {
  const agentOf = useAgentOf();
  const [showDetail, setShowDetail] = useState(false);
  const providerId =
    provider ??
    pastLimitProvider(title, detail) ??
    (refusal && refusalModel?.startsWith("cloudroom/")
      ? CLOUDROOM_AGENT_ID
      : refusal && refusalModel?.includes("/")
        ? "pi"
        : null);
  const agent = providerId ? agentOf(providerId) : null;
  const name = agent?.name ?? "Agent";
  const subject =
    refusal && providerId
      ? refusalSubject({
          providerId,
          providerName: name,
          model: refusalModel,
        })
      : null;
  const reset = refusal || creditsTitle ? null : detailReset(detail, rowAt);
  const expandableRefusal = refusal && Boolean(detail);
  const summary = (
    <>
      {agent && !subject?.hideAgentIcon ? (
        <LogoIcon logo={agent} className="size-3.5" />
      ) : (
        <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden />
      )}
      <span>
        {creditsTitle ?? (refusal
          ? `${subject ? subject.pastName : name} refused the task`
          : `${name} hit its ${limitName(detail)}`)}
        {reset ? ` · ${reset}` : ""}
      </span>
    </>
  );
  if (!expandableRefusal) {
    return (
      <p
        className={cn(
          "flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground",
          className,
        )}
      >
        {summary}
      </p>
    );
  }
  return (
    <div className={cn("flex flex-col gap-1 py-1 text-sm text-muted-foreground", className)}>
      <button
        type="button"
        className="flex flex-wrap items-center gap-2 text-left hover:text-foreground"
        onClick={() => setShowDetail((open) => !open)}
      >
        {summary}
        <Icon
          name={showDetail ? "ChevronDown" : "ChevronRight"}
          className="size-3.5"
          aria-hidden
        />
      </button>
      {showDetail ? (
        <p className="max-w-[620px] whitespace-pre-wrap pl-5.5 text-xs leading-relaxed">
          {detail}
        </p>
      ) : null}
    </div>
  );
}

/** After an account switch, the plan-limit row is one quiet line (ADR 20261107-082837). */
export function PlanLimitAccountSwitchedRow({
  creditsTitle,
  switched,
  detail,
  className,
}: {
  creditsTitle?: string | undefined;
  switched: PlanLimitAccountSwitch;
  /** The limit error's text, which names the window Claude hit. */
  detail: string | null;
  className?: string;
}) {
  const agent = useAgentOf()(switched.provider);
  return (
    <p
      className={cn(
        "flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground",
        className,
      )}
    >
      <LogoIcon logo={agent} className="size-3.5" />
      {creditsTitle ? `${switched.from} · ${creditsTitle}` : `${switched.from} hit its ${limitName(detail)}`}
      <Icon name="ArrowRight" className="size-3.5" aria-hidden />
      <LogoIcon logo={agent} className="size-3.5" />
      Continued on {switched.to}
    </p>
  );
}

/** Model-specific Claude limits ("You've hit your Fable limit") keep their capitalized model name. */
function modelLimitName(detail: string | null): string | null {
  const named = /\b(fable|opus|sonnet) limit\b/iu.exec(detail ?? "");
  if (!named?.[1]) return null;
  const model = named[1];
  return `${model.charAt(0).toUpperCase()}${model.slice(1).toLowerCase()} limit`;
}

/** Claude names the window it hit ("You've hit your weekly limit"); otherwise it is the plan limit. */
function limitName(detail: string | null): string {
  const model = modelLimitName(detail);
  if (model) return model;
  const named =
    /\b(weekly|session|daily|monthly|5-hour|five-hour) limit\b/iu.exec(
      detail ?? "",
    );
  return named ? named[0].toLowerCase() : "plan limit";
}

const RELATIVE_RESET_FRESH_MS = 60_000;
const RESET_UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

/** When a notice's "Resets in 29h32m5s" is over, counted from the row that carries it. */
function relativeResetAt(detail: string | null, rowAt: number): number | null {
  // Only a compact duration: "2 hr 26 min" is another agent's wording and is left to its own reset.
  const reset = /\bresets in ((?:\d+\s*[dhms]\s*)+)(?![a-z])/iu.exec(detail ?? "")?.[1];
  if (!reset) return null;
  let ms = 0;
  for (const [, count, unit] of reset.toLowerCase().matchAll(/(\d+)\s*([dhms])/gu)) {
    ms += Number(count) * RESET_UNIT_MS[unit!]!;
  }
  // Past a year it is no reset time (and no valid date).
  return ms > 0 && ms < 366 * RESET_UNIT_MS.d! ? rowAt + ms : null;
}

function detailReset(detail: string | null, rowAt?: number): string | null {
  if (!detail) return null;
  const resets = /\bresets\s+([^.\n]+)/iu.exec(detail);
  const value = resets?.[1]?.trim().replace(/[,;:]$/, "");
  if (value && value.length <= 40) {
    if (
      /^in\b/iu.test(value) &&
      rowAt !== undefined &&
      Date.now() - rowAt > RELATIVE_RESET_FRESH_MS
    ) {
      // An old row says when, not "in 29h": that was counted from the row.
      const at = relativeResetAt(detail, rowAt);
      return at === null || at <= Date.now()
        ? null
        : formatUsageReset(new Date(at).toISOString());
    }
    return `Resets ${value}`;
  }
  const resumes = /\bresumes at\s+([^,.\n]+)/iu.exec(detail);
  const at = resumes?.[1]?.trim();
  if (at && at.length <= 40) return `Resets ${at}`;
  return null;
}

function providerNamedInLimit(text: string): string | undefined {
  if (/^(?:Claude's plan limit|Claude Code rate limit rejected)\b/mu.test(text)) {
    return "claude-code";
  }
  if (
    /^(?:Codex(?:'s plan limit\b| error\b|:)|Reported by Codex\b)/mu.test(text)
  ) {
    return "codex";
  }
  if (/^Cursor's plan limit\b/mu.test(text)) return "acp-cursor";
  if (/^Grok Build's plan limit\b/mu.test(text)) return "acp-grok";
  if (/^Kimi Code failed the turn:/mu.test(text)) return "acp-kimi";
  if (/^Pi's plan limit\b/mu.test(text)) return "pi";
  if (
    /^(?:Individual|Third-party) quota reached\b/imu.test(text) ||
    text.startsWith(ANTIGRAVITY_QUOTA_USED_UP)
  ) {
    return "acp-antigravity";
  }
  return undefined;
}

function pastLimitProvider(
  title: string | undefined,
  detail: string | null,
): string | null {
  const named =
    providerNamedInLimit(title ?? "") ?? providerNamedInLimit(detail ?? "");
  if (named) return named;

  const evidence = `${title ?? ""}\n${detail ?? ""}`;
  if (evidence.includes("claude.ai/settings/usage")) return "claude-code";
  if (evidence.includes("chatgpt.com/codex")) return "codex";
  if (evidence.includes("https://www.kimi.com/settings/subscription")) return "acp-kimi";

  const text = (detail ?? title ?? "").trimStart();
  if (
    modelLimitName(text) !== null ||
    /^You['’]ve hit your (?:weekly|session|5-hour|five-hour) limit\s*·\s*resets\b/iu.test(
      text,
    )
  ) {
    return "claude-code";
  }
  return null;
}

const FALLBACK_AGENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "acp-cursor": "Cursor",
  "acp-grok": "Grok Build",
  "acp-dsh": "DeepSeek Harness",
  "acp-kimi": "Kimi Code",
  pi: "Pi",
  uncensored: "Uncensored",
  "acp-antigravity": "Antigravity",
};

const LAB_DISPLAY_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  deepseek: "DeepSeek",
  moonshot: "Moonshot",
  moonshotai: "Moonshot",
  zai: "Z.ai",
  xai: "xAI",
  "x-ai": "xAI",
  meta: "Meta",
  "meta-llama": "Meta",
  mistral: "Mistral",
  mistralai: "Mistral",
  qwen: "Qwen",
  alibaba: "Alibaba",
  minimax: "MiniMax",
  amazon: "Amazon",
  cohere: "Cohere",
  nvidia: "NVIDIA",
};

const MODEL_WORD_CASE: Record<string, string> = {
  deepseek: "DeepSeek",
  gpt: "GPT",
  glm: "GLM",
  claude: "Claude",
  gemini: "Gemini",
  kimi: "Kimi",
  qwen: "Qwen",
  grok: "Grok",
  llama: "Llama",
  minimax: "MiniMax",
  mistral: "Mistral",
  openai: "OpenAI",
};

const GENERIC_MODEL_NAMES = new Set([
  "auto",
  "cloud",
  "cloudroom",
  "cloudroom-agent",
  "default",
]);

const WRAPPER_ROUTE_PREFIXES = new Set([
  "cloudroom",
  "llamacpp",
  "lmstudio",
  "mlx",
  "ollama",
  "openrouter",
  "vercel",
  "vllm",
]);

function bareModelId(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

function humanizeModelId(model: string | undefined): string | null {
  if (!model) return null;
  const bare = bareModelId(model);
  if (!bare || GENERIC_MODEL_NAMES.has(bare.toLowerCase())) return null;
  const parts = bare.split("-").filter(Boolean);
  const words: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    const formatted =
      MODEL_WORD_CASE[lower] ??
      (/^o[134](?:$|\.)/u.test(lower)
        ? lower
        : /^[a-z]/u.test(part)
          ? `${part.charAt(0).toUpperCase()}${part.slice(1)}`
          : part);
    if (words.at(-1) === "GPT" && /^\d/u.test(formatted)) {
      words[words.length - 1] = `GPT-${formatted}`;
    } else {
      words.push(formatted);
    }
  }
  return words.length > 0 ? words.join(" ") : null;
}

function labName(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  const key = trimmed?.toLowerCase();
  if (!trimmed || !key || WRAPPER_ROUTE_PREFIXES.has(key)) return null;
  return (
    LAB_DISPLAY_NAMES[key] ?? `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`
  );
}

function modelVendor(
  model: string | undefined,
  creator?: string,
): string | null {
  const fromCreator = labName(creator);
  if (fromCreator) return fromCreator;
  if (!model) return null;
  const segments = model.trim().split("/").filter(Boolean);
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const fromRoute = labName(segments[i]);
    if (fromRoute) return fromRoute;
  }
  const bare = bareModelId(model).toLowerCase();
  if (!bare || GENERIC_MODEL_NAMES.has(bare)) return null;
  if (bare.startsWith("deepseek")) return "DeepSeek";
  if (/^(?:claude|opus|sonnet|haiku|fable)\b/u.test(bare)) return "Anthropic";
  if (/^(?:gpt|codex|o[134])(?:$|[.-])/u.test(bare)) return "OpenAI";
  if (/^(?:gemini|gemma)\b/u.test(bare)) return "Google";
  if (/^(?:kimi|moonshot)\b/u.test(bare)) return "Moonshot";
  if (bare.startsWith("glm")) return "Z.ai";
  if (/^(?:qwen|qwq)\b/u.test(bare)) return "Qwen";
  if (bare.startsWith("grok")) return "xAI";
  if (bare.startsWith("llama")) return "Meta";
  if (/^(?:mistral|mixtral|codestral|devstral)\b/u.test(bare)) return "Mistral";
  if (bare.startsWith("minimax")) return "MiniMax";
  return null;
}

/** Names the refusing model on multi-model harnesses (Cloudroom, Pi) so Cloudroom is never blamed for a model's refusal. */
function refusalSubject({
  providerId,
  providerName,
  model,
  modelDisplayName,
  modelCreator,
}: {
  providerId: string;
  providerName: string;
  model?: string | undefined;
  modelDisplayName?: string | undefined;
  modelCreator?: string | undefined;
}): {
  activeName: string;
  pastName: string;
  filterLabel: string;
  messageLabel: string;
  hideAgentIcon: boolean;
} {
  const isCloudroom = providerId === CLOUDROOM_AGENT_ID;
  const cleanDisplay = modelDisplayName?.trim();
  const namedModel =
    (cleanDisplay && !GENERIC_MODEL_NAMES.has(cleanDisplay.toLowerCase())
      ? cleanDisplay
      : null) ?? humanizeModelId(model);
  if (isCloudroom || (providerId === "pi" && namedModel)) {
    const vendor = modelVendor(model, modelCreator);
    return {
      activeName: namedModel ?? "This model",
      pastName: namedModel ?? "The model",
      filterLabel: vendor ? `${vendor}'s safety filter` : "Safety filter",
      messageLabel: vendor ? `${vendor}'s message` : "Model's message",
      hideAgentIcon: true,
    };
  }
  const vendor =
    providerId === "codex"
      ? "OpenAI"
      : providerId === "claude-code"
        ? "Anthropic"
        : providerId === "acp-antigravity"
          ? "Google"
          : providerId === "acp-dsh"
            ? "DeepSeek"
            : providerName;
  return {
    activeName: providerName,
    pastName: providerName,
    filterLabel: `${vendor}'s safety filter`,
    messageLabel: `${vendor}'s message`,
    hideAgentIcon: false,
  };
}

export function useAgentOf(): (providerId: string) => Agent {
  const providers = useSystemProviders().data;
  return (providerId) => {
    const provider = providers?.find((entry) => entry.id === providerId);
    return {
      name:
        provider?.displayName ?? FALLBACK_AGENT_NAMES[providerId] ?? providerId,
      icon: getProviderIconInfo("agent", providerId, provider ?? null).icon,
      tint: provider ? getProviderIconTintStyle(provider) : undefined,
    };
  };
}

/** The clock, ticking each second only while a switch is in progress. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

export function LogoIcon({ logo, className }: { logo: Logo; className: string }) {
  const Glyph = logo.icon;
  return (
    <span className="inline-flex shrink-0" style={logo.tint}>
      <Glyph className={className} />
    </span>
  );
}

export function SplitButton({
  logo,
  label,
  variant = "outline",
  disabled = false,
  onClick,
  menuLabel,
  moreLabel,
  children,
}: {
  logo: Logo | null;
  label: string;
  variant?: "outline" | "default" | "contrast";
  disabled?: boolean;
  onClick: () => void;
  menuLabel: string;
  moreLabel: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center">
      <Button
        type="button"
        size="sm"
        variant={variant}
        disabled={disabled}
        className="rounded-r-none"
        onClick={onClick}
      >
        {logo ? <LogoIcon logo={logo} className="size-3.5" /> : null}
        {label}
      </Button>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant={variant}
            disabled={disabled}
            aria-label={moreLabel}
            className={cn(
              "rounded-l-none px-1.5",
              variant === "default"
                ? "border-l border-primary-foreground/20"
                : variant === "contrast"
                  ? "border-l border-background/20"
                  : "border-l-0",
            )}
          >
            <Icon name="ChevronDown" className="size-3.5" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          mobileTitle={menuLabel}
          className="w-64"
        >
          <DropdownMenuLabel className="font-normal text-subtle-foreground">
            {menuLabel}
          </DropdownMenuLabel>
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** "Continue with <agent>" opens the composer's model picker on that agent: every other agent is a tab, each on its
 *  matching model, and picking a model switches the thread. */
export function ContinuePicker({
  primary,
  agents,
  environmentId,
  hideLocalOnly,
  disabled,
  onPick,
  label,
}: {
  primary: PlanLimitAgent;
  agents: PlanLimitAgent[];
  environmentId: string | null;
  hideLocalOnly?: boolean;
  disabled?: boolean;
  onPick: (agent: PlanLimitAgent) => void;
  /** A plain button with this text, instead of "Continue with <agent> ⌄". */
  label?: string;
}) {
  const [providerId, setProviderId] = useState(primary.providerId);
  const agent =
    agents.find((candidate) => candidate.providerId === providerId) ?? primary;
  return (
    <ModelReasoningPicker
      customTrigger={
        <Button type="button" size="sm" variant="outline" disabled={disabled}>
          <LogoIcon logo={primary} className="size-3.5" />
          {label ?? `Continue with ${primary.name}`}
          {label ? null : (
            <Icon name="ChevronDown" className="size-3.5" aria-hidden />
          )}
        </Button>
      }
      providerOptions={agents.map((option) => ({
        value: option.providerId,
        label: option.name,
        icon: option.icon,
      }))}
      providerRouting={environmentId ? { environmentId } : {}}
      selectedProviderId={agent.providerId}
      onSelectedProviderChange={setProviderId}
      hasMultipleProviders={agents.length > 1}
      modelValue={agent.model}
      modelOptions={agent.models.map((choice) => ({
        value: choice.model,
        label: choice.modelLabel,
      }))}
      onModelChange={(model) => {
        const choice = agent.models.find((option) => option.model === model);
        if (choice) onPick({ ...agent, ...choice });
      }}
      reasoningValue={agent.reasoningLevel}
      reasoningOptions={[]}
      onReasoningChange={() => {}}
      serviceTier={undefined}
      onServiceTierChange={() => {}}
      showServiceTiers={false}
      hideLocalOnly={hideLocalOnly}
      commandShortcutsEnabled={false}
      modal={false}
    />
  );
}

export function MenuRow({
  logo,
  label,
  detail,
  disabled,
  checked,
  onSelect,
}: {
  logo: Logo | null;
  label: string;
  detail?: string | null;
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
}) {
  return (
    <DropdownMenuItem
      disabled={disabled || checked}
      className="gap-2"
      onSelect={onSelect}
    >
      {logo ? <LogoIcon logo={logo} className="size-4" /> : null}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail ? <span className="text-subtle-foreground">{detail}</span> : null}
      {checked ? <Icon name="Check" className="size-4" aria-hidden /> : null}
    </DropdownMenuItem>
  );
}
