import type { DragEndEvent } from "@dnd-kit/core";
import { useCallback, useRef } from "react";
import { moveThreadToProject } from "@/components/thread/ThreadActionsMenu";
import {
  usePinThread,
  useUnpinAndMoveThread,
  useUnpinThread,
  useUpdateThread,
} from "@/hooks/mutations/thread-state-mutations";
import { buildPinInsertRequest } from "./decision";
import type {
  SectionThreadDndLookup,
  SectionThreadDropDecision,
  SectionThreadReorderTarget,
} from "./types";

interface CommitDropContext {
  decision: SectionThreadDropDecision;
  event: DragEndEvent;
  lookup: SectionThreadDndLookup;
  reorderTarget: SectionThreadReorderTarget | null;
  handlePinnedDragEnd: (event: DragEndEvent) => void;
  onSettled: () => void;
}

/**
 * Runs drop mutations on independent async chains (never sharing a TanStack
 * observer's per-call onSettled slot) and serializes competing drops for the
 * same thread ID so earlier writes cannot overwrite later ones.
 */
export function useSectionThreadDropExecutor() {
  const updateMutation = useUpdateThread();
  const pinMutation = usePinThread();
  const unpinMutation = useUnpinThread();
  const unpinAndMoveMutation = useUnpinAndMoveThread();
  const queueByThreadIdRef = useRef<Map<string, Promise<void>>>(new Map());

  const enqueueThreadMutation = useCallback(
    (
      threadId: string,
      task: () => Promise<unknown>,
      onSettled?: () => void,
    ): void => {
      const queue = queueByThreadIdRef.current;
      const previous = queue.get(threadId) ?? Promise.resolve();
      const execution: Promise<void> = previous
        .catch(() => undefined)
        .then(() => task().then(() => undefined))
        .catch(() => undefined)
        .finally(() => {
          onSettled?.();
          if (queue.get(threadId) === execution) {
            queue.delete(threadId);
          }
        });
      queue.set(threadId, execution);
    },
    [],
  );

  return useCallback(
    ({
      decision,
      event,
      lookup,
      reorderTarget,
      handlePinnedDragEnd,
      onSettled,
    }: CommitDropContext): "pending" | "immediate" => {
      if (decision.kind === "rejected") {
        return "immediate";
      }

      if (decision.kind === "reorder-pinned") {
        handlePinnedDragEnd(event);
        return "immediate";
      }

      if (decision.kind === "move-project") {
        // Cloud project moves wait on sandbox work; clear the ghost immediately (#1252).
        enqueueThreadMutation(decision.activeId, async () => {
          const moved = await moveThreadToProject(decision.activeId, {
            id: decision.projectId,
            name: decision.projectName,
          });
          if (moved && decision.unpin) {
            await unpinMutation.mutateAsync({ id: decision.activeId });
          }
        });
        return "immediate";
      }

      const executeAsyncSteps = async () => {
        switch (decision.kind) {
          case "move":
            await updateMutation.mutateAsync({
              id: decision.activeId,
              sectionId: decision.sectionId,
            });
            return;

          case "detach":
            await updateMutation.mutateAsync({
              id: decision.activeId,
              parentThreadId: null,
              sectionId: decision.sectionId,
            });
            return;

          case "nest":
            if (decision.unpin) {
              await unpinMutation.mutateAsync({ id: decision.activeId });
            }
            await updateMutation.mutateAsync({
              id: decision.activeId,
              parentThreadId: decision.parentThreadId,
              sectionId: decision.sectionId,
            });
            return;

          case "pin":
            await pinMutation.mutateAsync({
              id: decision.activeId,
              detachFromParentId: decision.detachFromParentId,
              position: buildPinInsertRequest(
                lookup,
                decision.activeId,
                reorderTarget,
              ),
            });
            return;

          case "unpin":
            if (decision.move) {
              await unpinAndMoveMutation.mutateAsync({
                id: decision.activeId,
                sectionId: decision.sectionId,
              });
            } else {
              await unpinMutation.mutateAsync({ id: decision.activeId });
            }
            return;
        }
      };

      enqueueThreadMutation(decision.activeId, executeAsyncSteps, onSettled);
      return "pending";
    },
    [
      enqueueThreadMutation,
      pinMutation,
      unpinAndMoveMutation,
      unpinMutation,
      updateMutation,
    ],
  );
}
