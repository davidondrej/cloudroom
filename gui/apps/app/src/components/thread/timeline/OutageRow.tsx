import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { ContinuePicker } from "./PlanLimitRow";
import { usePlanLimitAgents } from "./plan-limit-agents";

const GOOGLE_STATUS_URL = "https://aistudio.google.com/status";

/** Google had no capacity for an Antigravity model. Picking another agent switches the thread for the next message. */
export function OutageRow({
  threadId,
  title,
  detail,
  className,
}: {
  threadId: string;
  title: string;
  detail: string | null;
  className?: string;
}) {
  const { primary, agents, environmentId } = usePlanLimitAgents(threadId);
  const update = useUpdateThread({
    threadId,
    errorMessage: "Couldn't switch the agent.",
  });
  return (
    <div className={cn("flex flex-col py-1", className)}>
      <p className="flex items-center gap-3 text-xl font-semibold text-foreground">
        <svg
          viewBox="0 0 24 24"
          fill="#8E75B2"
          className="size-[22px] shrink-0"
          aria-hidden
        >
          <path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" />
        </svg>
        {title}
      </p>
      {detail ? (
        <p className="mt-1 pl-[34px] text-sm text-muted-foreground">{detail}</p>
      ) : null}
      <div className="mt-3.5 flex flex-wrap items-center gap-2 pl-[34px]">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => openUrlInExternalBrowser(GOOGLE_STATUS_URL)}
        >
          Google status
          <Icon
            name="ArrowUpRight"
            className="size-3.5 text-muted-foreground"
            aria-hidden
          />
        </Button>
        {primary ? (
          <ContinuePicker
            key={primary.providerId}
            primary={primary}
            agents={agents.filter((agent) => agent.resetsAt === null)}
            environmentId={environmentId}
            label={`Use ${primary.name}`}
            onPick={(agent) =>
              update.mutate({
                id: threadId,
                providerId: agent.providerId,
                model: agent.model,
                reasoningLevel: agent.reasoningLevel,
              })
            }
          />
        ) : null}
      </div>
    </div>
  );
}
