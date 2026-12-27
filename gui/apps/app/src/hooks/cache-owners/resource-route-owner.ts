import { useCallback } from "react";
import { useSetAtom } from "jotai";
import { useNavigate } from "react-router";
import type { ChangedMessage } from "@cloudroom/domain";
import {
  destroyPersistedBrowserViewsForEnvironment,
  destroyPersistedBrowserViewsForThread,
} from "@/components/right-panel/tabs/browser-visibility";
import { collapsedProjectIdsAtom } from "@/components/sidebar/sidebarCollapsedAtoms";
import { getDesktopBrowserApi } from "@/lib/room-desktop";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import { useRouteState } from "../useRouteState";

export function useDeletedResourceRouteOwner(): (
  message: ChangedMessage,
) => void {
  const navigate = useNavigate();
  const setCollapsedProjects = useSetAtom(collapsedProjectIdsAtom);
  const { projectId: activeProjectId, threadId: activeThreadId } =
    useRouteState();

  return useCallback(
    (message: ChangedMessage) => {
      if (
        message.entity === "project" &&
        message.id !== undefined &&
        message.changes.includes("project-deleted")
      ) {
        const deletedId = message.id;
        setCollapsedProjects((ids) => ids.filter((id) => id !== deletedId));
        if (activeProjectId === deletedId) {
          navigate(getRootComposeRoutePath(), { replace: true });
        }
        return;
      }

      if (
        message.entity === "environment" &&
        message.id !== undefined &&
        message.changes.includes("environment-deleted")
      ) {
        destroyPersistedBrowserViewsForEnvironment({
          desktopBrowser: getDesktopBrowserApi(),
          environmentId: message.id,
        });
        return;
      }

      if (
        message.entity === "thread" &&
        message.id !== undefined &&
        message.changes.includes("thread-deleted")
      ) {
        destroyPersistedBrowserViewsForThread({
          desktopBrowser: getDesktopBrowserApi(),
          threadId: message.id,
        });
        if (activeThreadId === message.id) {
          navigate(getRootComposeRoutePath());
        }
      }
    },
    [activeProjectId, activeThreadId, navigate, setCollapsedProjects],
  );
}
