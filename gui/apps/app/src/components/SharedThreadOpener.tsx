import { COMPUTER } from "@cloudroom/domain";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import { useEffect } from "react";
import { useNavigate } from "react-router";
import { appToast } from "@/components/ui/app-toast";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { sdk } from "@/lib/net/sdk";

export function SharedThreadOpener() {
  const navigate = useNavigate();
  const { ask, popup } = useConfirm();
  useEffect(() => {
    const desktop = getRoomDesktopInfo();
    if (!desktop?.onOpenLink) return;
    return desktop.onOpenLink(async (url) => {
      if (!url.startsWith("cloudroom://share/")) return;
      if (!(await ask({
        title: "Continue a shared thread?",
        description: `Someone else wrote it. An agent on this ${COMPUTER} will read their messages. Only continue links from people you trust.`,
        confirmLabel: "Continue",
        confirmVariant: "default",
      }))) return;
      const toast = appToast.loading("Copying the shared thread…");
      void sdk.cloudroom.continueShare(url).then(
        (thread) => {
          appToast.dismiss(toast);
          void navigate(getThreadRoutePath(thread));
        },
        (error: unknown) => {
          appToast.dismiss(toast);
          appToast.error("Couldn't copy the shared thread", { description: error instanceof Error ? error.message : String(error) });
        },
      );
    });
  }, [ask, navigate]);
  return popup;
}
