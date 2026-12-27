import { atom, useAtom, useSetAtom } from "jotai";
import {
  ConfirmDialog,
  ConfirmDialogContent,
} from "@cloudroom/shared-ui/confirm-dialog";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useBrowserDimmingModal } from "@/hooks/useBrowserDimmingModal";
import { useThisComputer } from "@/hooks/useHostDaemon";

// The thread menu unmounts as soon as the user picks Teleport.
const reviewAtom = atom<{ title: string; start: () => void } | null>(null);
export function useReviewTeleport() {
  return useSetAtom(reviewAtom);
}

export function TeleportReview() {
  const [review, setReview] = useAtom(reviewAtom);
  useBrowserDimmingModal(review !== null);
  if (!review) return null;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) setReview(null);
      }}
    >
      <ReviewContent
        title={review.title}
        confirm={() => {
          setReview(null);
          review.start();
        }}
      />
    </ConfirmDialog>
  );
}

function ReviewContent({
  title,
  confirm,
}: {
  title: string;
  confirm: () => void;
}) {
  const account = useCloudroomAccount();
  const here = useThisComputer();
  const status = account.data;
  const destination = status?.selfHosted ? "your Core" : "Cloud";
  return (
    <ConfirmDialogContent
      title={`Move this thread to ${destination}?`}
      description={
        <>
          <strong className="mb-2 block truncate text-foreground">
            {title}
          </strong>
          The conversation and project files, including local edits, will move
          to {destination}.
          {!status?.selfHosted &&
            " Running the agent there uses Cloud credits."}
          {status && (
            <span className="mt-3 block border-t pt-3">
              {status.macAccessSupported !== false && (
                <span className="block">
                  Access to {here}:{" "}
                  {status.macAccessLevel ?? (status.macAccess ? "full" : "off")}
                </span>
              )}
              Copy agent logins: {status.copyLogins ? "on" : "off"}. Change
              these permissions in Settings.
            </span>
          )}
        </>
      }
      pending={account.isPending}
      error={
        account.isError
          ? "Couldn’t check access. Check your connection and try again."
          : null
      }
      confirmLabel={
        account.isError ? "Check again" : `Teleport to ${destination}`
      }
      confirmVariant="default"
      onConfirm={account.isError ? () => void account.refetch() : confirm}
    />
  );
}
