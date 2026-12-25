import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WaitingWake } from "room-plugin-automations/wake-events";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { clockTime, wakeKey } from "./PlanLimitRow.js";
import { timelineRowHeaderClassName } from "./TimelineRowHeader.js";

const rpc = (method: string, input: unknown) =>
  callPluginRpc(fetch, "automations", method, input);
const BUTTON =
  "shrink-0 rounded-md border border-border px-1.5 py-px text-xs transition-colors hover:text-foreground disabled:opacity-60";

/** The thread's next wake event, as one quiet line under its last message: when it wakes, why, and Cancel. Shown only
 *  while the thread rests, and read again each time it stops: agents set them only while they work. */
export function WaitingWakes({ threadId }: { threadId: string }) {
  const [all, setAll] = useState(false);
  const queryClient = useQueryClient();
  const { data = [] } = useQuery({
    queryKey: wakeKey(threadId),
    queryFn: async () => (await rpc("wake_events", { threadId })) as WaitingWake[],
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const cancel = useMutation({
    mutationFn: ({ id, projectId }: WaitingWake) =>
      projectId === null
        ? rpc("cloud_automations", { action: "delete", id })
        : rpc("automations_delete", { projectId, automationId: id }),
    onError: () => appToast.error("Couldn't cancel the wake event. Try again."),
    onSettled: () => queryClient.invalidateQueries({ queryKey: wakeKey(threadId) }),
  });
  const wakes = [...data].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return wakes.slice(0, all ? undefined : 1).map((wake) => (
    <div key={wake.id} className="w-full pt-3" data-message-column="">
      <div
        className={`flex items-center gap-2 text-sm text-subtle-foreground ${timelineRowHeaderClassName("default")}`}
      >
        <Icon name="Clock" className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="shrink-0 text-foreground">
          {wake.at === null ? "Waiting" : `Wakes ${clockTime(wake.at)}`.replace(/ (?=\d)/, " at ")}
        </span>
        <span className="min-w-0 max-w-md truncate">{wake.text}</span>
        <button type="button" className={BUTTON} disabled={cancel.isPending} onClick={() => cancel.mutate(wake)}>
          Cancel
        </button>
        {all || wakes.length === 1 ? null : (
          <button type="button" className="shrink-0 text-xs hover:text-foreground" onClick={() => setAll(true)}>
            +{wakes.length - 1} more
          </button>
        )}
      </div>
    </div>
  ));
}
