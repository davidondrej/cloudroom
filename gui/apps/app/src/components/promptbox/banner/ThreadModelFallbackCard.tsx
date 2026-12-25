import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ThreadTimelineModelFallback } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  checkUncensoredGate,
  UncensoredGateDialog,
  type UncensoredGateState,
} from "@/components/pickers/UncensoredGateDialog";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import {
  CLOUDROOM_AGENT_ID,
  UNCENSORED_AGENT_ID,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "@/components/thread/timeline/plan-limit-agents";
import { appToast } from "@/components/ui/app-toast";
import { useStopThread } from "@/hooks/mutations/thread-runtime-mutations";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { rawStringLocalStorage } from "@/lib/settings/storage";

interface ThreadModelFallbackCardProps {
  fallback: ThreadTimelineModelFallback;
  threadId: string;
  queuedMessageCount?: number;
}

type SwitchPhase =
  | { kind: "idle" }
  | { kind: "checking"; target: PlanLimitAgent; gen: number }
  | { kind: "stopping"; target: PlanLimitAgent; gen: number; deadlineAt: number }
  | { kind: "switching"; target: PlanLimitAgent; gen: number };

const CLOUDROOM_AUTO_MODEL = "cloudroom/cloudroom-agent";
const STOP_WAIT_TIMEOUT_MS = 30_000;

function switchBlockReason(args: {
  isCloud: boolean;
  permissionMode: string | null;
  queuedMessageCount: number;
}): string | null {
  if (!args.isCloud && args.permissionMode !== null && args.permissionMode !== "full") {
    return "Switch to Full permissions first";
  }
  if (args.isCloud && args.queuedMessageCount > 0) {
    return "Finish queued messages first";
  }
  return null;
}

function resolveCloudroomTarget(agent: PlanLimitAgent): {
  target: PlanLimitAgent;
  subtitle: string;
} {
  const auto = agent.models.find((m) => m.model === CLOUDROOM_AUTO_MODEL);
  const target = auto ? { ...agent, ...auto } : agent;
  const subtitle =
    target.model === CLOUDROOM_AUTO_MODEL || target.modelLabel === "Auto"
      ? "Auto · mix of frontier models"
      : target.modelLabel;
  return { target, subtitle };
}

function dismissalStorageKey(threadId: string): string {
  return `room.thread.model-fallback-dismissed.${threadId}`;
}

function modelLabel(model: string): string {
  const parts = model
    .replace(/^(?:anthropic[-/])?claude-/i, "")
    .split("-")
    .filter(Boolean);
  const versionStart = parts.findIndex((part) => /^\d+$/.test(part));
  const nameParts = versionStart === -1 ? parts : parts.slice(0, versionStart);
  const versionParts = versionStart === -1 ? [] : parts.slice(versionStart);
  const name = nameParts
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  const [major, minor, ...qualifiers] = versionParts;
  const version = major
    ? [minor ? `${major}.${minor}` : major, ...qualifiers].join(" ")
    : "";
  return [name, version].filter(Boolean).join(" ") || model;
}

export function ThreadModelFallbackCard({
  fallback,
  threadId,
  queuedMessageCount = 0,
}: ThreadModelFallbackCardProps) {
  const occurrence = String(fallback.sourceSeq);
  const storageKey = dismissalStorageKey(threadId);
  const [dismissedOccurrence, setDismissedOccurrence] = useState(() =>
    rawStringLocalStorage.getItem(storageKey, ""),
  );

  if (dismissedOccurrence === occurrence) {
    return null;
  }

  const dismiss = () => {
    rawStringLocalStorage.setItem(storageKey, occurrence);
    setDismissedOccurrence(occurrence);
  };

  if (fallback.reason === "refusal") {
    return (
      <RefusalFallbackCard
        fallback={fallback}
        threadId={threadId}
        queuedMessageCount={queuedMessageCount}
        onDismiss={dismiss}
      />
    );
  }

  return (
    <PromptStackCard ariaLabel="Model fallback" className="overflow-hidden">
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-8 items-center gap-1.5 px-3 py-1.5 text-xs"
      >
        <Icon
          name="AlertTriangle"
          className="size-3.5 shrink-0 text-warning-text"
          aria-hidden="true"
        />
        <span className="shrink-0 font-medium text-foreground">
          Model fallback
        </span>
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          title={fallback.message}
        >
          Switched from {modelLabel(fallback.originalModel)} to{" "}
          {modelLabel(fallback.fallbackModel)}
        </span>
        <button
          type="button"
          aria-label="Dismiss model fallback"
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          onClick={dismiss}
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </PromptStackCard>
  );
}

function SwitchTreeRow({
  name,
  subtitle,
  icon: RowIcon,
  tint,
  primary,
  cta,
  pending,
  disabled,
  isLast,
  onClick,
}: {
  name: string;
  subtitle: string;
  icon: ComponentType<{ className?: string }>;
  tint: CSSProperties | undefined;
  primary: boolean;
  cta: string;
  pending: boolean;
  disabled: boolean;
  isLast: boolean;
  onClick: () => void;
}) {
  return (
    <div className="relative pl-9">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-0 left-[18.5px] h-1/2 w-3 rounded-bl-[5px] border-b border-l border-[var(--branch-color)]"
      />
      {!isLast ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 left-[18.5px] border-l border-[var(--branch-color)]"
        />
      ) : null}
      <div className="flex min-h-8 items-center justify-between gap-2 py-1 pr-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span style={tint} className="inline-flex shrink-0">
            <RowIcon className="size-3.5" />
          </span>
          <span className="shrink-0 font-medium text-foreground">{name}</span>
          <span className="min-w-0 truncate text-muted-foreground">
            {subtitle}
          </span>
        </div>
        <button
          type="button"
          aria-label={`Switch to ${name}`}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
            primary
              ? "bg-primary text-primary-foreground hover:bg-primary/90"
              : "border border-border bg-transparent text-foreground hover:bg-state-hover",
          )}
        >
          {pending ? (
            <Icon
              name="Spinner"
              className="size-3 animate-spin"
              aria-hidden="true"
            />
          ) : null}
          {cta}
        </button>
      </div>
    </div>
  );
}

function RefusalFallbackCard({
  fallback,
  threadId,
  queuedMessageCount,
  onDismiss,
}: {
  fallback: ThreadTimelineModelFallback;
  threadId: string;
  queuedMessageCount: number;
  onDismiss: () => void;
}) {
  const { thread, permissionMode, cloudroomAgent, uncensoredAgent } =
    usePlanLimitAgents(threadId, { refusal: true });
  const queryClient = useQueryClient();
  const stopThread = useStopThread();
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't switch the agent.",
  });

  const [phase, setPhase] = useState<SwitchPhase>({ kind: "idle" });
  const [uncensoredGate, setUncensoredGate] = useState<{
    gate: UncensoredGateState;
    target: PlanLimitAgent;
    gen: number;
  } | null>(null);
  const genRef = useRef(0);

  const isCloud = thread?.executionTarget === "cloud";
  const threadStatus = thread?.status;
  const blockReason = switchBlockReason({
    isCloud,
    permissionMode,
    queuedMessageCount: Math.max(
      queuedMessageCount,
      thread?.queuedMessageCount ?? 0,
    ),
  });

  useEffect(
    () => () => {
      genRef.current += 1;
    },
    [threadId],
  );

  const commitSwitch = useCallback(
    (agent: PlanLimitAgent, gen: number) => {
      if (genRef.current !== gen) return;
      setPhase({ kind: "switching", target: agent, gen });
      update.mutate(
        {
          id: threadId,
          providerId: agent.providerId,
          model: agent.model,
          ...(isCloud ? { reasoningLevel: agent.reasoningLevel } : {}),
          resend: true,
        },
        {
          onSuccess: () => {
            void queryClient.invalidateQueries({
              queryKey: ["cloudroom-thread", threadId],
            });
          },
          onError: () => {
            if (genRef.current === gen) {
              setPhase({ kind: "idle" });
            }
          },
        },
      );
    },
    [isCloud, queryClient, threadId, update],
  );

  const beginSwitch = useCallback(
    (agent: PlanLimitAgent, gen: number) => {
      if (genRef.current !== gen || blockReason !== null) return;
      if (threadStatus === "active" || threadStatus === "stopping") {
        setPhase({
          kind: "stopping",
          target: agent,
          gen,
          deadlineAt: Date.now() + STOP_WAIT_TIMEOUT_MS,
        });
        if (threadStatus === "active") {
          stopThread.mutate(threadId, {
            onError: () => {
              if (genRef.current === gen) {
                setPhase({ kind: "idle" });
              }
            },
          });
        }
        return;
      }
      commitSwitch(agent, gen);
    },
    [blockReason, commitSwitch, stopThread, threadId, threadStatus],
  );

  // If the user clicked Switch while Opus 4.8 was still running, wait for Stop to land, then switch.
  useEffect(() => {
    if (phase.kind !== "stopping") return;
    if (threadStatus === "idle" || threadStatus === "error") {
      commitSwitch(phase.target, phase.gen);
      return;
    }
    const remaining = Math.max(0, phase.deadlineAt - Date.now());
    const timer = window.setTimeout(() => {
      if (genRef.current === phase.gen) {
        setPhase({ kind: "idle" });
        appToast.error("Couldn't stop the current turn in time. Try switching again.");
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [commitSwitch, phase, threadStatus]);

  if (
    thread &&
    (thread.providerId === UNCENSORED_AGENT_ID ||
      thread.providerId === CLOUDROOM_AGENT_ID)
  ) {
    return null;
  }

  const busy = phase.kind !== "idle" || update.isPending;
  const switchDisabled = busy || blockReason !== null;

  const switchUncensored = async (agent: PlanLimitAgent) => {
    if (switchDisabled) return;
    const gen = (genRef.current += 1);
    setPhase({ kind: "checking", target: agent, gen });
    try {
      const result = await checkUncensoredGate();
      if (genRef.current !== gen) return;
      const isRunning = threadStatus === "active" || threadStatus === "stopping";
      if (result === "ready" || (result.kind === "error" && !isRunning)) {
        beginSwitch(agent, gen);
        return;
      }
      setPhase({ kind: "idle" });
      setUncensoredGate({ gate: result, target: agent, gen });
    } catch {
      if (genRef.current === gen) {
        setPhase({ kind: "idle" });
      }
    }
  };

  const switchCloudroom = (agent: PlanLimitAgent) => {
    if (switchDisabled) return;
    const gen = (genRef.current += 1);
    beginSwitch(agent, gen);
  };

  const ctaFor = (providerId: string): { cta: string; pending: boolean } => {
    if (phase.kind === "checking" && phase.target.providerId === providerId) {
      return { cta: "Checking…", pending: true };
    }
    if (phase.kind === "stopping" && phase.target.providerId === providerId) {
      return { cta: "Stopping…", pending: true };
    }
    if (phase.kind === "switching" && phase.target.providerId === providerId) {
      return { cta: "Switching…", pending: true };
    }
    return { cta: "Switch", pending: false };
  };

  const uncensoredStatus = ctaFor(UNCENSORED_AGENT_ID);
  const cloudroomStatus = ctaFor(CLOUDROOM_AGENT_ID);
  const cloudroomChoice = cloudroomAgent
    ? resolveCloudroomTarget(cloudroomAgent)
    : null;
  const hasOptions = Boolean(uncensoredAgent || cloudroomChoice);

  const original = modelLabel(fallback.originalModel);
  const target = modelLabel(fallback.fallbackModel);
  const reasonText =
    thread?.providerId && thread.providerId !== "claude-code"
      ? `Safety filter blocked ${original}`
      : `Anthropic's safety filter blocked ${original}`;

  return (
    <section aria-label="Model fallback" className="min-w-0">
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-9 items-center gap-2 rounded-lg bg-destructive px-3 py-1.5 text-xs text-destructive-foreground"
      >
        <Icon
          name="AlertTriangle"
          className="size-3.5 shrink-0"
          aria-hidden="true"
        />
        <span className="shrink-0 font-semibold">Downgraded to {target}</span>
        <span
          className="min-w-0 flex-1 truncate text-destructive-foreground/85"
          title={fallback.message}
        >
          {reasonText}
        </span>
        <button
          type="button"
          aria-label="Dismiss model fallback"
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-destructive-foreground/80 transition-colors hover:bg-black/15 hover:text-destructive-foreground"
          onClick={() => {
            genRef.current += 1;
            onDismiss();
          }}
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {hasOptions ? (
        <div
          className="relative flex flex-col"
          style={
            {
              "--branch-color":
                "color-mix(in srgb, var(--ink) 32%, var(--background))",
            } as CSSProperties
          }
        >
          {uncensoredAgent ? (
            <SwitchTreeRow
              name={uncensoredAgent.name}
              subtitle={`No refusals · ${uncensoredAgent.modelLabel}`}
              icon={uncensoredAgent.icon}
              tint={uncensoredAgent.tint}
              primary={true}
              cta={uncensoredStatus.cta}
              pending={uncensoredStatus.pending}
              disabled={switchDisabled}
              isLast={!cloudroomChoice}
              onClick={() => void switchUncensored(uncensoredAgent)}
            />
          ) : null}
          {cloudroomChoice ? (
            <SwitchTreeRow
              name={cloudroomChoice.target.name}
              subtitle={cloudroomChoice.subtitle}
              icon={cloudroomChoice.target.icon}
              tint={cloudroomChoice.target.tint}
              primary={false}
              cta={cloudroomStatus.cta}
              pending={cloudroomStatus.pending}
              disabled={switchDisabled}
              isLast={true}
              onClick={() => switchCloudroom(cloudroomChoice.target)}
            />
          ) : null}
          {blockReason ? (
            <p className="pl-9 pt-0.5 text-[11px] text-muted-foreground">
              {blockReason}
            </p>
          ) : null}
        </div>
      ) : null}

      {uncensoredGate ? (
        <UncensoredGateDialog
          gate={uncensoredGate.gate}
          onClose={() => {
            genRef.current += 1;
            setUncensoredGate(null);
          }}
          onGateChange={(gate) =>
            setUncensoredGate((cur) => (gate && cur ? { ...cur, gate } : null))
          }
          onConfirmed={() => {
            const { target, gen } = uncensoredGate;
            setUncensoredGate(null);
            beginSwitch(target, gen);
          }}
        />
      ) : null}
    </section>
  );
}
