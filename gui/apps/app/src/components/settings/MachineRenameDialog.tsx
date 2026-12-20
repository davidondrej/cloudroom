import type { Host } from "@cloudroom/domain";
import {
  RenameDialog,
  RenameDialogContent,
} from "@/components/dialogs/RenameDialog";
import { useRenameHost } from "@/hooks/mutations/host-mutations";
import { getMutationErrorMessage } from "@/lib/mutation-errors";

const HOST_NAME_MAX_LENGTH = 100;

interface MachineRenameDialogProps {
  target: Host | null;
  onOpenChange: (open: boolean) => void;
}

export function MachineRenameDialog({
  target,
  onOpenChange,
}: MachineRenameDialogProps) {
  const renameHost = useRenameHost();
  return (
    <RenameDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !renameHost.isPending) {
          renameHost.reset();
          onOpenChange(false);
        }
      }}
    >
      {target ? (
        <RenameDialogContent
          key={target.id}
          entityLabel="machine"
          initialName={target.name}
          pending={renameHost.isPending}
          autoCapitalize="words"
          maxLength={HOST_NAME_MAX_LENGTH}
          errorMessage={
            renameHost.isError
              ? getMutationErrorMessage({
                  error: renameHost.error,
                  fallbackMessage: "Couldn't rename the machine.",
                })
              : null
          }
          onRename={(name) =>
            renameHost.mutate(
              { hostId: target.id, name },
              { onSuccess: () => onOpenChange(false) },
            )
          }
        />
      ) : null}
    </RenameDialog>
  );
}
