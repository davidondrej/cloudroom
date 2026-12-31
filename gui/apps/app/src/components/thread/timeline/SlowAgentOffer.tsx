import { useMutation } from "@tanstack/react-query";
import type { TimelineRow } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { useActivation } from "@/components/ActivationChecklist";
import { sdk } from "@/lib/net/sdk";
import { useRanFor } from "./GpuOffer";
import { LogoIcon } from "./PlanLimitRow";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  UNCENSORED_AGENT_ID,
  usePlanLimitAgents,
} from "./plan-limit-agents";

const SLOW_MS = 60_000;
const NEW_USER_THREADS = 10;
const STOP_WAIT_MS = 20_000;

/** A new user's first message with no sign of life for a minute: a click lets DeepSeek answer it instead. */
export function SlowAgentOffer({ threadId, rows }: { threadId: string; rows: readonly TimelineRow[] }) {
  const [only, ...more] = rows.filter((row) => row.kind !== "system" || row.status !== "completed");
  return only?.kind === "conversation" && only.role === "user" && more.length === 0 ? (
    <Offer key={only.id} threadId={threadId} askedAt={only.createdAt} />
  ) : null;
}

function Offer({ threadId, askedAt }: { threadId: string; askedAt: number }) {
  const isNew = (useActivation()?.started ?? Infinity) <= NEW_USER_THREADS;
  const slow = useRanFor(SLOW_MS, askedAt) && isNew;
  const { thread, cloudroomAgent: agent } = usePlanLimitAgents(threadId, { enabled: slow, only: [CLOUDROOM_AGENT_ID] });
  const takeOver = useMutation({
    mutationFn: async ({ providerId, permissionMode }: NonNullable<typeof agent>) => {
      await sdk.threads.stop({ threadId });
      const giveUpAt = Date.now() + STOP_WAIT_MS;
      while (!["idle", "error"].includes((await sdk.threads.get({ threadId })).status) && Date.now() < giveUpAt) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      await sdk.threads.update({ threadId, providerId, model: CLOUDROOM_DEFAULT_MODEL, permissionMode, resend: true });
    },
    meta: { errorMessage: "DeepSeek couldn't take over." },
  });
  // A Cloud thread still waiting for its sandbox would wait there with any agent.
  if (!slow || !agent || thread?.status !== "active" || thread.providerId === UNCENSORED_AGENT_ID) return null;
  return (
    <Button type="button" variant="ghost" size="sm" disabled={takeOver.isPending} onClick={() => takeOver.mutate(agent)} className="mt-1 self-start text-muted-foreground">
      <LogoIcon logo={agent} className="size-3.5" />
      Taking long? Let DeepSeek answer{agent.permissionMode ? " (full access)" : ""}
    </Button>
  );
}
