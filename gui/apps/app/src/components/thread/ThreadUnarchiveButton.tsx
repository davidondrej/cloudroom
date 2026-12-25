import { useState } from "react";
import { useNavigate } from "react-router";
import type { ThreadListEntry } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { useUnarchiveThread } from "@/hooks/mutations/thread-state-mutations";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

/** As long as the Archived toast's Undo, so there is time to click Open. */
const RESTORED_TOAST_DURATION_MS = 8_000;

/**
 * Restores archived threads from a list (Settings → Archived threads, the sidebar's Archived line). Every click keeps
 * its own state and toast. `restoredAt` says when each row was restored here, so the list hides it at once; archived
 * again later (a newer archivedAt), the row shows again.
 */
export function useRestoreArchivedThread(onOpen?: () => void) {
  const navigate = useNavigate();
  const { mutateAsync: unarchive } = useUnarchiveThread();
  const [restoredAt, setRestoredAt] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const restore = (thread: ThreadListEntry) => {
    const at = Date.now();
    setRestoredAt((current) => new Map(current).set(thread.id, at));
    // The threads archived with it come back with it, still under it, as the Archived toast's Undo does.
    unarchive({ id: thread.id, withChildren: true }).then(
      (result) => {
        // An older server (this app viewing another computer's) names none.
        const unarchivedThreadIds = result.unarchivedThreadIds ?? [thread.id];
        const others = unarchivedThreadIds.length - 1;
        if (others > 0)
          setRestoredAt((current) => {
            const next = new Map(current);
            for (const id of unarchivedThreadIds) next.set(id, at);
            return next;
          });
        appToast.success("Restored", {
          compact: true,
          duration: RESTORED_TOAST_DURATION_MS,
          id: `thread-restored-${thread.id}`,
          description:
            getThreadDisplayTitle(thread) + (others > 0 ? ` +${others}` : ""),
          action: {
            label: "Open",
            onClick: () => {
              onOpen?.();
              navigate(
                getThreadRoutePath({
                  projectId: thread.projectId,
                  threadId: thread.id,
                }),
              );
            },
          },
        });
      },
      // The mutation shows the error; the row comes back.
      () =>
        setRestoredAt((current) => {
          const next = new Map(current);
          next.delete(thread.id);
          return next;
        }),
    );
  };
  return { restore, restoredAt };
}

export function ThreadUnarchiveButton({
  isPending,
  onUnarchive,
  variant = "icon",
}: {
  isPending?: boolean;
  onUnarchive: () => void;
  variant?: "icon" | "secondary";
}) {
  const isSecondary = variant === "secondary";
  return (
    <Button
      type="button"
      variant={isSecondary ? "secondary" : "ghost"}
      size={isSecondary ? undefined : "icon"}
      aria-label="Unarchive thread"
      onClick={onUnarchive}
      disabled={Boolean(isPending)}
      className={
        isSecondary ? "h-7 shrink-0 px-2.5 text-xs font-normal" : "size-6"
      }
    >
      {isSecondary ? (
        isPending ? (
          "Restoring…"
        ) : (
          "Unarchive"
        )
      ) : isPending ? (
        <Icon name="Spinner" className="size-3 animate-spin" />
      ) : (
        <Icon name="ArchiveRestore" className="size-3" />
      )}
    </Button>
  );
}
