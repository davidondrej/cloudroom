import { RenameDialog, RenameDialogContent } from "./RenameDialog";

export const THREAD_RENAME_DIALOG_SHELL_CLASS =
  "max-w-[26rem] sm:gap-3 sm:rounded-2xl sm:p-5";

export interface ThreadRenameDialogTarget {
  id: string;
  currentTitle: string;
}

export interface ThreadRenameDialogPayload {
  title: string;
}

interface ThreadRenameDialogProps {
  target: ThreadRenameDialogTarget | null;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (threadId: string, payload: ThreadRenameDialogPayload) => void;
}

export function ThreadRenameDialog({
  target,
  pending = false,
  onOpenChange,
  onRename,
}: ThreadRenameDialogProps) {
  return (
    <RenameDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      shellClassName={THREAD_RENAME_DIALOG_SHELL_CLASS}
    >
      {target ? (
        <ThreadRenameDialogContent
          key={target.id}
          target={target}
          pending={pending}
          onRename={onRename}
        />
      ) : null}
    </RenameDialog>
  );
}

interface ThreadRenameDialogContentProps {
  target: ThreadRenameDialogTarget;
  pending: boolean;
  onRename: (threadId: string, payload: ThreadRenameDialogPayload) => void;
}

export function ThreadRenameDialogContent({
  target,
  pending,
  onRename,
}: ThreadRenameDialogContentProps) {
  return (
    <RenameDialogContent
      entityLabel="thread"
      initialName={target.currentTitle}
      pending={pending}
      autoCapitalize="sentences"
      compact
      onRename={(title) => onRename(target.id, { title })}
    />
  );
}
