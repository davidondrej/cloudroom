import { useThreads } from "@/hooks/queries/thread-queries";
import {
  ConfirmDialog,
  ConfirmDialogContent,
} from "@cloudroom/shared-ui/confirm-dialog";

export interface ProjectDeleteDialogTarget {
  id: string;
  name: string;
}

interface ProjectDeleteDialogProps {
  target: ProjectDeleteDialogTarget | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: (projectId: string) => void;
}

export function ProjectDeleteDialog({
  target,
  pending,
  onOpenChange,
  onDelete,
}: ProjectDeleteDialogProps) {
  return (
    <ConfirmDialog open={target !== null} onOpenChange={onOpenChange}>
      {target ? (
        <ProjectDeleteDialogContent
          target={target}
          pending={pending}
          onDelete={onDelete}
        />
      ) : null}
    </ConfirmDialog>
  );
}

interface ProjectDeleteDialogContentProps {
  target: ProjectDeleteDialogTarget;
  pending: boolean;
  onDelete: (projectId: string) => void;
}

export function ProjectDeleteDialogContent({
  target,
  pending,
  onDelete,
}: ProjectDeleteDialogContentProps) {
  // Every computer follows a Cloud thread (#237): deleting the project here archives its Cloud threads everywhere.
  // The warning is static so it shows even before (or without) the count, which skips hidden threads.
  const cloud =
    useThreads({ projectId: target.id, archived: false }).data?.filter(
      (thread) => thread.executionTarget === "cloud",
    ).length ?? 0;
  const everywhere = cloud
    ? ` Archives ${cloud} Cloud thread${cloud === 1 ? "" : "s"} on every computer and stops their running work.`
    : " Any Cloud threads in it are archived on every computer, and their running work stops.";
  return (
    <ConfirmDialogContent
      title={`Delete ${target.name}?`}
      description={`Its threads go too, even archived ones. Your folder on disk stays.${everywhere} You can't undo this.`}
      confirmLabel="Delete project"
      pending={pending}
      onConfirm={() => onDelete(target.id)}
    />
  );
}

interface ProjectHideDialogProps {
  target: ProjectDeleteDialogTarget | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onHide: (projectId: string) => void;
}

export function ProjectHideDialog({
  target,
  pending,
  onOpenChange,
  onHide,
}: ProjectHideDialogProps) {
  return (
    <ConfirmDialog open={target !== null} onOpenChange={onOpenChange}>
      {target ? (
        <ConfirmDialogContent
          title={`Hide ${target.name}?`}
          description="It leaves the sidebar, but its threads and loops keep running. To bring it back, add its folder again or use Settings → Projects."
          confirmLabel="Hide project"
          confirmVariant="default"
          pending={pending}
          onConfirm={() => onHide(target.id)}
        />
      ) : null}
    </ConfirmDialog>
  );
}
