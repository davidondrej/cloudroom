import { createContext, useEffect, useRef, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import {
  checkUncensoredGate,
  UncensoredGateDialog,
  type UncensoredGateState,
} from "@/components/pickers/UncensoredGateDialog";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { ContinuePicker } from "./PlanLimitRow";
import {
  lastRowBeforeWarnings,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "./plan-limit-agents";

const LOCAL_MODEL_LOAD_ERROR_RE =
  /the local model (?:ran out of memory|failed to load|process stopped|returned invalid tool call arguments|stopped mid-reply)|model name=.* failed to load|llama-server is not installed|could not start (?:ollama|llama\.cpp|lm studio)|there is not enough memory|thinking used the full output limit|output limit reached|context overflow recovery failed/iu;

export const LatestLocalModelErrorRowIdContext = createContext<string | null>(
  null,
);

export function isLocalModelLoadErrorRow(
  row: { title?: string | null; detail?: string | null } | null | undefined,
): boolean {
  if (!row) return false;
  return LOCAL_MODEL_LOAD_ERROR_RE.test(
    `${row.title ?? ""} ${row.detail ?? ""}`,
  );
}

/** Latest stopped local-model load/OOM row gets the one-click fallback button. */
export function findLatestLocalModelErrorRowId(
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
    if (last?.kind !== "system" || last.systemKind !== "error") return null;
    return isLocalModelLoadErrorRow(last) ? last.id : null;
  }
}

/** A local model could not load or ran out of memory: one-click switch + resend on Cloudroom Agent or another connected agent. */
export function LocalModelErrorRow({
  threadId,
  title,
  detail,
  latest,
  className,
}: {
  threadId: string;
  title: string;
  detail: string | null;
  latest: boolean;
  className?: string;
}) {
  const {
    thread,
    cloudroomAgent,
    uncensoredAgent,
    primary,
    agents,
    environmentId,
  } = usePlanLimitAgents(threadId);
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't switch the agent.",
  });
  const [uncensoredGate, setUncensoredGate] = useState<{
    threadId: string;
    gate: UncensoredGateState;
  } | null>(null);
  const [checkingThreadId, setCheckingThreadId] = useState<string | null>(null);
  const uncensoredGenRef = useRef(0);
  useEffect(
    () => () => {
      uncensoredGenRef.current += 1;
    },
    [threadId],
  );
  const activeGate =
    uncensoredGate?.threadId === threadId ? uncensoredGate.gate : null;
  const checkingUncensored = checkingThreadId === threadId;
  const options = [
    ...(cloudroomAgent ? [cloudroomAgent] : []),
    ...agents.filter((agent) => agent.resetsAt === null),
  ];
  const fallback = cloudroomAgent ?? primary;
  const isCloud = thread?.executionTarget === "cloud";
  const switchTo = (agent: PlanLimitAgent) => {
    if (update.isPending) return;
    update.mutate({
      id: threadId,
      providerId: agent.providerId,
      model: agent.model,
      ...(isCloud ? { reasoningLevel: agent.reasoningLevel } : {}),
      resend: true,
    });
  };
  const continueWithUncensored = async (agent: PlanLimitAgent) => {
    if (checkingUncensored || update.isPending) return;
    const gen = uncensoredGenRef.current;
    setCheckingThreadId(threadId);
    try {
      const result = await checkUncensoredGate();
      if (uncensoredGenRef.current !== gen) return;
      if (result === "ready" || result.kind === "error") {
        switchTo(agent);
        return;
      }
      setUncensoredGate({ threadId, gate: result });
    } finally {
      if (uncensoredGenRef.current === gen) setCheckingThreadId(null);
    }
  };
  const FallbackIcon = fallback?.icon;
  const UncensoredIcon = uncensoredAgent?.icon;

  return (
    <div className={cn("flex flex-col py-1", className)}>
      <p className="flex items-center gap-3 text-xl font-semibold text-foreground">
        <Icon
          name="AlertCircle"
          className="size-[22px] shrink-0 text-destructive"
          aria-hidden
        />
        {title}
      </p>
      {detail ? (
        <p className="mt-1 pl-[34px] text-sm text-muted-foreground">{detail}</p>
      ) : null}
      {latest && (fallback || uncensoredAgent) ? (
        <div className="mt-3.5 flex flex-wrap items-center gap-2 pl-[34px]">
          {fallback ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={update.isPending}
              onClick={() => switchTo(fallback)}
            >
              {FallbackIcon ? (
                <span style={fallback.tint} className="inline-flex">
                  <FallbackIcon className="size-3.5" />
                </span>
              ) : null}
              {update.isPending
                ? `Switching to ${fallback.name}…`
                : `Continue with ${fallback.name}`}
            </Button>
          ) : null}
          {uncensoredAgent ? (
            <Button
              type="button"
              size="sm"
              variant={fallback ? "outline" : "default"}
              disabled={update.isPending || checkingUncensored}
              onClick={() => void continueWithUncensored(uncensoredAgent)}
            >
              {UncensoredIcon ? (
                <span style={uncensoredAgent.tint} className="inline-flex">
                  <UncensoredIcon className="size-3.5" />
                </span>
              ) : null}
              {`Continue with ${uncensoredAgent.name}`}
            </Button>
          ) : null}
          {fallback && options.length > 1 ? (
            <ContinuePicker
              key={fallback.providerId}
              primary={fallback}
              agents={options}
              environmentId={environmentId}
              hideLocalOnly={true}
              label="Other agent"
              onPick={switchTo}
            />
          ) : null}
        </div>
      ) : null}
      {activeGate ? (
        <UncensoredGateDialog
          gate={activeGate}
          onClose={() => setUncensoredGate(null)}
          onGateChange={(gate) =>
            setUncensoredGate(gate ? { threadId, gate } : null)
          }
          onConfirmed={() => {
            setUncensoredGate(null);
            if (uncensoredAgent) switchTo(uncensoredAgent);
          }}
        />
      ) : null}
    </div>
  );
}
