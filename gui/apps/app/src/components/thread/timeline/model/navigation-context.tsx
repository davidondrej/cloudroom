import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type {
  ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLinkHandler,
} from "./timeline-contracts.js";

export interface ThreadTimelineNavigationValue {
  environmentId: string | null;
  onOpenLink: ThreadTimelineLinkHandler;
  onOpenLocalFileLink: ThreadTimelineLocalFileLinkHandler;
  resolveMentionLink: PromptMentionLinkResolver;
  threadId?: string;
  workspaceRootPath: string | undefined;
}

const NavigationCtx = createContext<ThreadTimelineNavigationValue | null>(null);

export function ThreadTimelineNavigationProvider({
  children,
  environmentId,
  onOpenLink,
  onOpenLocalFileLink,
  resolveMentionLink,
  threadId,
  workspaceRootPath,
}: ThreadTimelineNavigationValue & { children: ReactNode }) {
  const value = useMemo<ThreadTimelineNavigationValue>(
    () => ({
      environmentId,
      onOpenLink,
      onOpenLocalFileLink,
      resolveMentionLink,
      threadId,
      workspaceRootPath,
    }),
    [
      environmentId,
      onOpenLink,
      onOpenLocalFileLink,
      resolveMentionLink,
      threadId,
      workspaceRootPath,
    ],
  );
  return <NavigationCtx.Provider value={value}>{children}</NavigationCtx.Provider>;
}

export function useThreadTimelineNavigation(): ThreadTimelineNavigationValue | null {
  return useContext(NavigationCtx);
}
