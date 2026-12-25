import { useCallback, useMemo } from "react";
import { useAtom } from "jotai";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { createBooleanPreferenceAtom } from "@/lib/settings/storage";

export const NEW_THREAD_GUIDE_DISMISSED_KEY =
  "cloudroom.newThreadGuide.dismissed";

export const newThreadGuideDismissedAtom = createBooleanPreferenceAtom(
  NEW_THREAD_GUIDE_DISMISSED_KEY,
  false,
);

export function useNewThreadGuideDismissed() {
  return useAtom(newThreadGuideDismissedAtom);
}

export const STARTER_PROMPTS = [
  "Explain this codebase",
  "Find and fix the failing tests",
  "Review my last commit",
  "Add a small feature",
] as const;

export type StarterPrompt = (typeof STARTER_PROMPTS)[number];

export function hasAnyThreads(
  sidebarNavigation?: {
    personalProject?: { threads?: readonly unknown[] } | null;
    projects?: readonly { threads?: readonly unknown[] }[] | null;
  } | null,
): boolean {
  if (!sidebarNavigation) return false;
  if (
    sidebarNavigation.personalProject?.threads &&
    sidebarNavigation.personalProject.threads.length > 0
  ) {
    return true;
  }
  return Boolean(
    sidebarNavigation.projects?.some(
      (project) => project.threads && project.threads.length > 0,
    ),
  );
}

export function isPromptDraftEmpty(draft?: {
  text?: string;
  attachments?: readonly unknown[];
} | null): boolean {
  if (!draft) return true;
  const hasText = Boolean(draft.text && draft.text.trim().length > 0);
  const hasAttachments = Boolean(
    draft.attachments && draft.attachments.length > 0,
  );
  return !hasText && !hasAttachments;
}

export interface ShouldShowNewThreadGuideArgs {
  dismissed: boolean;
  hasThreads: boolean;
  isDraftEmpty: boolean;
  isForkActive: boolean;
  isSubmitting?: boolean;
  isStartingThread?: boolean;
  isNavigationReady?: boolean;
}

export function shouldShowNewThreadGuide({
  dismissed,
  hasThreads,
  isDraftEmpty,
  isForkActive,
  isSubmitting = false,
  isStartingThread = false,
  isNavigationReady = true,
}: ShouldShowNewThreadGuideArgs): boolean {
  if (!isNavigationReady) return false;
  if (dismissed) return false;
  if (hasThreads) return false;
  if (!isDraftEmpty) return false;
  if (isForkActive) return false;
  if (isSubmitting) return false;
  if (isStartingThread) return false;
  return true;
}

export interface RootComposeWelcomeProps {
  sidebarNavigation?: {
    personalProject?: { threads?: readonly unknown[] } | null;
    projects?: readonly { threads?: readonly unknown[] }[] | null;
  } | null;
  draft?: { text?: string; attachments?: readonly unknown[] } | null;
  isForkActive?: boolean;
  isSubmitting?: boolean;
  isStartingThread?: boolean;
  isNavigationReady?: boolean;
  dismissed?: boolean;
  currentProjectName?: string | null;
  selectedProviderName?: string | null;
  onSelectStarterPrompt: (promptText: string) => void;
  onDismiss?: () => void;
  className?: string;
}

export function RootComposeWelcome({
  sidebarNavigation,
  draft,
  isForkActive = false,
  isSubmitting = false,
  isStartingThread = false,
  isNavigationReady,
  dismissed: dismissedProp,
  currentProjectName,
  selectedProviderName,
  onSelectStarterPrompt,
  onDismiss,
  className,
}: RootComposeWelcomeProps) {
  const [persistedDismissed, setPersistedDismissed] =
    useNewThreadGuideDismissed();
  const dismissed = dismissedProp ?? persistedDismissed;

  const hasThreads = useMemo(
    () => (sidebarNavigation ? hasAnyThreads(sidebarNavigation) : false),
    [sidebarNavigation],
  );
  const isDraftEmpty = useMemo(
    () => (draft !== undefined ? isPromptDraftEmpty(draft) : true),
    [draft],
  );

  const navigationReady =
    isNavigationReady ?? (sidebarNavigation !== undefined);

  const shouldShow = shouldShowNewThreadGuide({
    dismissed,
    hasThreads,
    isDraftEmpty,
    isForkActive,
    isSubmitting,
    isStartingThread,
    isNavigationReady: navigationReady,
  });

  const handleDismiss = useCallback(() => {
    setPersistedDismissed(true);
    onDismiss?.();
  }, [onDismiss, setPersistedDismissed]);

  if (!shouldShow) {
    return null;
  }

  const projectName = currentProjectName || "Personal workspace";
  const providerName = selectedProviderName || "Choose a provider";

  return (
    <section
      data-testid="root-compose-welcome"
      aria-label="Start your first thread"
      className={cn(
        "mb-4 w-full rounded-xl border border-border/70 bg-card/75 p-4 text-card-foreground shadow-xs backdrop-blur-xs sm:p-5",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold tracking-tight text-foreground sm:text-base">
            Start your first thread
          </h2>
          <p className="mt-1 text-xs text-muted-foreground sm:text-sm">
            Cloudroom runs on this machine. Choose a project, pick an agent, then describe what you want to do.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleDismiss}
          className="shrink-0 h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
          aria-label="Don't show again"
        >
          Don't show again
        </Button>
      </div>

      <div className="mt-3.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="flex flex-col rounded-lg border border-border/60 bg-background/50 p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            <Icon name="Folder" className="size-3.5 shrink-0" aria-hidden />
            <span>Choose a project</span>
          </div>
          <span
            className="mt-1 text-sm font-medium text-foreground truncate"
            title={projectName}
          >
            {projectName}
          </span>
          <span className="mt-0.5 text-xs text-muted-foreground">
            A project gives your agent access to your files and Git.
          </span>
        </div>

        <div className="flex flex-col rounded-lg border border-border/60 bg-background/50 p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            <Icon name="Bot" className="size-3.5 shrink-0" aria-hidden />
            <span>Pick an agent</span>
          </div>
          <span
            className="mt-1 text-sm font-medium text-foreground truncate"
            title={providerName}
          >
            {providerName}
          </span>
          <span className="mt-0.5 text-xs text-muted-foreground">
            OpenCode is day-one tested and ready to run.
          </span>
        </div>

        <div className="flex flex-col rounded-lg border border-border/60 bg-background/50 p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            <Icon
              name="MessageSquare"
              className="size-3.5 shrink-0"
              aria-hidden
            />
            <span>Ask anything</span>
          </div>
          <span className="mt-1 text-sm font-medium text-foreground truncate">
            Describe what you want to do
          </span>
          <span className="mt-0.5 text-xs text-muted-foreground">
            Type @ for files and / for commands.
          </span>
        </div>
      </div>

      <div className="mt-3.5 pt-3 border-t border-border/50">
        <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground mb-2">
          Starter prompts
        </div>
        <div className="flex flex-wrap gap-1.5">
          {STARTER_PROMPTS.map((prompt) => (
            <Button
              key={prompt}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onSelectStarterPrompt(prompt)}
              className="h-7 text-xs font-normal border-border/70 bg-background/60 hover:bg-state-hover"
            >
              {prompt}
            </Button>
          ))}
        </div>
      </div>
    </section>
  );
}
