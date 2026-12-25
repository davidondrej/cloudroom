import { RenameDialog, RenameDialogContent } from "./RenameDialog";

export interface ThreadSectionRenameDialogTarget {
  id: string;
  name: string;
}

interface ThreadSectionRenameDialogProps {
  errorMessage?: string | null;
  target: ThreadSectionRenameDialogTarget | null;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (id: string, name: string) => void;
}

export function ThreadSectionRenameDialog({
  errorMessage,
  target,
  pending = false,
  onOpenChange,
  onRename,
}: ThreadSectionRenameDialogProps) {
  return (
    <RenameDialog open={target !== null} onOpenChange={onOpenChange}>
      {target ? (
        <RenameDialogContent
          key={target.id}
          entityLabel="section"
          initialName={target.name}
          pending={pending}
          autoCapitalize="sentences"
          errorMessage={errorMessage}
          onRename={(name) => onRename(target.id, name)}
        />
      ) : null}
    </RenameDialog>
  );
}
