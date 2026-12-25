import type { Thread } from "@cloudroom/domain";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import {
  ConfirmDialog,
  ConfirmDialogContent,
} from "@cloudroom/shared-ui/confirm-dialog";

export interface ThreadDeleteDialogTarget {
  thread: Thread;
  childThreadCount?: number;
}

interface ThreadDeleteDialogProps {
  target: ThreadDeleteDialogTarget | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: (target: ThreadDeleteDialogTarget) => void;
}

export function ThreadDeleteDialog({
  target,
  pending,
  onOpenChange,
  onDelete,
}: ThreadDeleteDialogProps) {
  return (
    <ConfirmDialog open={target !== null} onOpenChange={onOpenChange}>
      {target ? (
        <ThreadDeleteDialogContent
          target={target}
          pending={pending}
          onDelete={onDelete}
        />
      ) : null}
    </ConfirmDialog>
  );
}

interface ThreadDeleteDialogContentProps {
  target: ThreadDeleteDialogTarget;
  pending: boolean;
  onDelete: (target: ThreadDeleteDialogTarget) => void;
}

export function ThreadDeleteDialogContent({
  target,
  pending,
  onDelete,
}: ThreadDeleteDialogContentProps) {
  return (
    <ConfirmDialogContent
      title="Delete thread?"
      description={`“${getThreadDisplayTitle(target.thread)}”${target.childThreadCount ? " and its child threads are" : " is"} gone for good.`}
      confirmLabel="Delete thread"
      pending={pending}
      onConfirm={() => onDelete(target)}
    />
  );
}
