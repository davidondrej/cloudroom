import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { appToast } from "@/components/ui/app-toast";
import { SettingsSection } from "@/components/ui/settings-section";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/dialogs/ConfirmDeleteDialog";
import { clearCloudroomLocalData } from "@/lib/browser-local-data";
import { SIDEBAR_NAVIGATION_QUERY_KEY } from "@/hooks/queries/query-keys";

export function LocalDataSettingsSection() {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);

  async function clearLocalData(): Promise<void> {
    setPending(true);
    try {
      await clearCloudroomLocalData();
      queryClient.removeQueries({
        queryKey: [SIDEBAR_NAVIGATION_QUERY_KEY],
        exact: true,
      });
      appToast.success("Local data cleared", {
        description:
          "Drafts, voice recordings, and cached thread rows were removed from this browser. Server data was not changed.",
      });
      setConfirming(false);
    } catch (error) {
      appToast.error("Could not clear local data", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <SettingsSection
        title="Local data"
        description="Drafts, voice recordings, and cached thread rows live only in this browser. Clearing them does not delete anything from the server."
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setConfirming(true)}
          >
            Clear local data
          </Button>
        }
      >
        <p className="text-xs leading-relaxed text-subtle-foreground/75">
          Clears prompt drafts, failed-send copies, voice recordings, cached
          sidebar rows, and edited draft blocks stored in this browser. Theme,
          layout, and other UI preferences are kept. Server threads, files, and
          settings are not touched.
        </p>
      </SettingsSection>
      <ConfirmDeleteDialog
        open={confirming}
        onOpenChange={setConfirming}
      >
        {confirming ? (
          <ConfirmDeleteDialogContent
            title="Clear local data?"
            description="This removes drafts, voice recordings, and cached thread rows from this browser only. Server threads and files are not changed."
            confirmLabel="Clear local data"
            pending={pending}
            onConfirm={() => void clearLocalData()}
            onCancel={() => setConfirming(false)}
          />
        ) : null}
      </ConfirmDeleteDialog>
    </>
  );
}
