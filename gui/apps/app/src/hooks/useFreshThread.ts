import { useCallback } from "react";
import {
  buildFreshThreadRequest,
  type FollowUpExecutionSelection,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import type { Thread } from "@cloudroom/domain";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { useCreateThread } from "@/hooks/mutations/thread-runtime-mutations";
import { useArchiveThreadAndChildren } from "@/hooks/mutations/thread-state-mutations";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";

/**
 * "Fresh thread" on the context card: opens a new thread that takes over from
 * this one, with its subagents and loops, and archives this one (ADR
 * 20270101-193103). The new thread is never pinned: only the user pins a thread.
 */
export function useFreshThread({
  thread,
  providerId,
  execution,
}: {
  thread: Thread;
  providerId: string;
  execution: FollowUpExecutionSelection;
}): { start: () => Promise<void>; isPending: boolean } {
  const navigate = useRouteNavigate();
  const { mutateAsync: createThread, isPending } = useCreateThread();
  const { mutate: archiveThread } = useArchiveThreadAndChildren();

  const start = useCallback(async () => {
    const request = buildFreshThreadRequest({ thread, providerId, execution });
    if (request === null) return;
    // One ID per click: the create retries on its own, and the server makes one thread.
    // A failed create shows its own toast; this thread stays as it is.
    const fresh = await createThread({
      ...request,
      requestId: crypto.randomUUID(),
    }).catch(() => null);
    if (fresh === null) return;
    // The server moved the rest. Without the Loops plugin there are none.
    await callPluginRpc(fetch, "automations", "hand_over", {
      from: thread.id,
      to: fresh.id,
    }).catch(() => {});
    // Whoever left this thread meanwhile stays where they went.
    if (window.location.pathname.includes(thread.id)) {
      navigate(
        getThreadRoutePath({ projectId: fresh.projectId, threadId: fresh.id }),
      );
    }
    // A subagent still working in this thread's own sandbox can't move, so it stays open.
    archiveThread({ id: thread.id, includeLive: false });
  }, [
    archiveThread,
    createThread,
    execution,
    navigate,
    providerId,
    thread,
  ]);

  return { start, isPending };
}
