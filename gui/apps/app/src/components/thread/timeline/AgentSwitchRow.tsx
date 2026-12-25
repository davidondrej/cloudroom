import { createContext } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  DIRECTOR_PLUGIN_ID,
  PERSONAL_PROJECT_ID,
  type AgentSwitch,
} from "@cloudroom/domain";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { stripModelBrandPrefix } from "@/components/pickers/model-brand-prefix";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { useSystemExecutionOptions } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { formatModelName } from "../../../../../../plugins/automations/lib/format-schedule";
import { LogoIcon, useAgentOf } from "./PlanLimitRow";
import { lastRowBeforeWarnings } from "./plan-limit-agents";

export function agentSwitchOf(row: ThreadTimelineViewRow): AgentSwitch | null {
  return row.kind === "system" &&
    row.systemKind === "operation" &&
    row.operationKind !== "parent-change"
    ? (row.agentSwitch ?? null)
    : null;
}

/** The switch at the end of the chat: its model runs from the next turn. The old one may still be at work above it. */
export const WaitingAgentSwitchRowIdContext = createContext<string | null>(
  null,
);
export function findWaitingAgentSwitchRowId(
  rows: readonly ThreadTimelineViewRow[],
): string | null {
  const last = lastRowBeforeWarnings(rows);
  return last && agentSwitchOf(last) ? last.id : null;
}

/** The name the model picker shows, from the saved list. A model it no longer lists is named after its ID. */
function useModelName({ providerId, model }: AgentSwitch["from"]): string {
  const { data } = useSystemExecutionOptions({ providerId, enabled: false });
  const listed = [
    ...(data?.models ?? []),
    ...(data?.selectedOnlyModels ?? []),
  ].find((entry) => entry.model === model || entry.id === model);
  const provider = data?.providers.find((entry) => entry.id === providerId);
  return stripModelBrandPrefix(
    listed?.displayName ?? formatModelName(model),
    provider?.strings?.brandPrefix,
  ).replace(/ \(([^()]+)\)$/u, " $1");
}

/** The Director's chat shows each model change as one quiet line (David, 2026-12-16, design 1B of 6). */
export function AgentSwitchRow({
  threadId,
  agentSwitch: { from, to },
  waiting,
  className,
}: {
  threadId: string;
  agentSwitch: AgentSwitch;
  waiting: boolean;
  className?: string;
}) {
  const agentOf = useAgentOf();
  const fromName = useModelName(from);
  const toName = useModelName(to);
  const navigate = useRouteNavigate();
  // An archived chat has no next turn.
  const open = useThread(threadId).data?.archivedAt === null;
  const startFresh = useMutation({
    meta: { errorMessage: "Couldn't start a fresh chat." },
    mutationFn: async () =>
      (await callPluginRpc(fetch, DIRECTOR_PLUGIN_ID, "resetChat")) as {
        threadId: string;
      },
    onSuccess: (fresh) =>
      navigate(
        getThreadRoutePath({
          projectId: PERSONAL_PROJECT_ID,
          threadId: fresh.threadId,
        }),
      ),
  });
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 pt-1 text-sm text-muted-foreground",
        waiting ? "pb-1" : "pb-7",
        className,
      )}
    >
      <span className="flex items-center gap-2">
        <LogoIcon logo={agentOf(from.providerId)} className="size-3.5" />
        {fromName}
        <Icon name="ArrowRight" className="size-3.5" aria-hidden />
      </span>
      <span className="flex items-center gap-2">
        <LogoIcon logo={agentOf(to.providerId)} className="size-3.5" />
        <span>
          <span className="text-foreground">{toName}</span>
          {!waiting ? " took over" : open ? " takes over next turn" : null}
        </span>
      </span>
      {waiting && open ? (
        <button
          type="button"
          disabled={startFresh.isPending}
          onClick={() => startFresh.mutate()}
          className="ml-1.5 cursor-pointer text-foreground underline-offset-2 hover:underline disabled:cursor-default disabled:text-muted-foreground disabled:no-underline"
        >
          {startFresh.isPending ? "Starting fresh…" : "Start fresh"}
        </button>
      ) : null}
    </div>
  );
}
