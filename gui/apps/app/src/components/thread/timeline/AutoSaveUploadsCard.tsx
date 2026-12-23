import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  clearAutoSaveOffers,
  dismissAutoSaveOffer,
  runAttachmentCloudSave,
  useSentAttachmentSave,
} from "@/lib/autosave-uploads";
import { splitBillingLink } from "@/lib/stored-uploads";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

const BENEFITS = [
  "They stay after you delete a thread",
  "Any thread can use them",
  "Up to 5 GB a file",
  "Private to you. 60 credits per GB a month",
] as const;

export function AutoSaveUploadsCard({
  projectId,
  paths,
}: {
  projectId: string | undefined;
  paths: readonly string[];
}) {
  const state = useSentAttachmentSave(projectId, paths);
  const systemConfigQuery = useSystemConfig({ enabled: state?.kind === "offer" });
  const updateGeneralSettings = useUpdateGeneralSettings();

  if (!state || state.kind === "saving" || state.kind === "saved") return null;

  if (state.kind === "offer") {
    const currentSettings = systemConfigQuery.data?.generalSettings;
    const turnOn = () => {
      if (!currentSettings) return;
      updateGeneralSettings.mutate({
        ...currentSettings,
        autoSaveUploadsToCloud: true,
      });
      clearAutoSaveOffers();
      void runAttachmentCloudSave(state.signature, state.projectId, state.paths);
    };

    return (
      <div
        data-autosave-uploads-card=""
        className="mt-2 w-[306px] max-w-full rounded-xl border border-menu-border bg-menu-surface p-4 text-left shadow-menu motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200"
      >
        <p className="text-[13.5px] font-medium leading-snug text-foreground">
          Auto-save uploads to cloud storage?
        </p>
        <ul className="mt-2.5 grid gap-1.5">
          {BENEFITS.map((item) => (
            <li
              key={item}
              className="flex items-start gap-2 text-xs text-muted-foreground"
            >
              <Icon
                name="Check"
                className="mt-0.5 size-3 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span>{item}</span>
            </li>
          ))}
        </ul>
        <div className="mt-3.5 flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!currentSettings}
            className={cn(
              "h-8 rounded-lg px-3.5 text-xs font-medium focus-visible:ring-foreground/50",
              WHITE_BUTTON_CLASS,
            )}
            onClick={turnOn}
          >
            Turn on
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 rounded-lg px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground focus-visible:ring-foreground/50"
            onClick={() => dismissAutoSaveOffer(state.signature)}
          >
            Not now
          </Button>
        </div>
      </div>
    );
  }

  const { text, url } = splitBillingLink(state.error);
  return (
    <div
      role="alert"
      data-autosave-uploads-status="error"
      className="mt-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-muted-foreground"
    >
      <span>{text}</span>
      {url ? (
        <button
          type="button"
          className="cursor-pointer text-foreground underline underline-offset-2"
          onClick={() => void openUrlInExternalBrowser(url)}
        >
          Get credits
        </button>
      ) : null}
      <button
        type="button"
        className="cursor-pointer text-foreground underline underline-offset-2"
        onClick={() =>
          void runAttachmentCloudSave(state.signature, state.projectId, state.paths)
        }
      >
        Try again
      </button>
    </div>
  );
}
