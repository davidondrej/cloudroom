import { createContext } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { ContinuePicker } from "./PlanLimitRow";
import {
  lastRowBeforeWarnings,
  usePlanLimitAgents,
  type PlanLimitAgent,
} from "./plan-limit-agents";

const LOCAL_MODEL_LOAD_ERROR_RE =
  /the local model (?:ran out of memory|failed to load|process stopped)|model name=.* failed to load|llama-server is not installed|could not start (?:ollama|llama\.cpp|lm studio)|there is not enough memory/iu;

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
  const { thread, cloudroomAgent, primary, agents, environmentId } =
    usePlanLimitAgents(threadId);
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't switch the agent.",
  });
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
  const FallbackIcon = fallback?.icon;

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
      {latest && fallback ? (
        <div className="mt-3.5 flex flex-wrap items-center gap-2 pl-[34px]">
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
          {options.length > 1 ? (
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
    </div>
  );
}
