import { useCallback, useState } from "react";
import type { SidebarSectionDefinition } from "@cloudroom/client-core";
import {
  ConfirmDialog,
  ConfirmDialogContent,
} from "@cloudroom/shared-ui/confirm-dialog";
import {
  ThreadSectionRenameDialog,
  type ThreadSectionRenameDialogTarget,
} from "@/components/dialogs/ThreadSectionCreateDialog";
import {
  useDeleteThreadSection,
  useUpdateThreadSection,
} from "@/hooks/mutations/thread-section-mutations";
import { useDialogState } from "@/hooks/useDialogState";
import { describeSectionMutationError } from "./comparators";

export function useSectionCrudDialogs() {
  const renameMutation = useUpdateThreadSection();
  const deleteMutation = useDeleteThreadSection();
  const renameDialog = useDialogState<ThreadSectionRenameDialogTarget>();
  const deleteDialog = useDialogState<SidebarSectionDefinition>();
  const [renameError, setRenameError] = useState<string | null>(null);

  const openRename = useCallback(
    (section: SidebarSectionDefinition) => {
      setRenameError(null);
      renameDialog.onOpen({ id: section.id, name: section.name });
    },
    [renameDialog],
  );

  const openDelete = useCallback(
    (section: SidebarSectionDefinition) => deleteDialog.onOpen(section),
    [deleteDialog],
  );

  const dialogs = (
    <>
      <ThreadSectionRenameDialog
        errorMessage={renameError}
        target={renameDialog.target}
        pending={renameMutation.isPending}
        onOpenChange={(open) => {
          if (!open) setRenameError(null);
          renameDialog.onOpenChange(open);
        }}
        onRename={(id, name) => {
          setRenameError(null);
          renameMutation.mutate(
            { id, name },
            {
              onSuccess: () => renameDialog.onClose(),
              onError: (err) =>
                setRenameError(
                  describeSectionMutationError(
                    err,
                    "Failed to rename section.",
                  ),
                ),
            },
          );
        }}
      />
      <ConfirmDialog
        open={deleteDialog.target !== null}
        onOpenChange={(open) => {
          if (!open) deleteDialog.onClose();
        }}
      >
        {deleteDialog.target ? (
          <ConfirmDialogContent
            title="Remove section?"
            description="Threads in this section will move back to Threads."
            confirmLabel="Remove section"
            pending={deleteMutation.isPending}
            onConfirm={() => {
              const target = deleteDialog.target;
              if (!target) return;
              deleteMutation.mutate(
                { id: target.id },
                { onSuccess: () => deleteDialog.onClose() },
              );
            }}
          />
        ) : null}
      </ConfirmDialog>
    </>
  );

  return { openRename, openDelete, dialogs };
}
