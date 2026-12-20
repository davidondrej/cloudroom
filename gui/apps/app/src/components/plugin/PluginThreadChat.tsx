import { useCallback, useContext, useMemo, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { formatEnvironmentDisplay } from "@cloudroom/core-ui";
import type {
  ThreadChatMessageAction,
  ThreadChatProps,
} from "@cloudroom/plugin-sdk";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import { ThreadEnvironmentSummary } from "@/components/promptbox/ThreadEnvironmentSummary";
import { EmbeddedThreadChat } from "@/components/thread/embedded-chat";
import { ThreadProviderContext } from "@/components/thread/thread-provider-context";
import {
  ThreadTimelinePanelContent,
  type ThreadTimelineConsumerMessageAction,
} from "@/components/thread/timeline";
import { useThreadTimelineNavigation } from "@/components/thread/timeline/ThreadTimelineNavigationContext";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemMachineProviders } from "@/hooks/queries/machine-provider-queries";
import { useSystemProviderInfo } from "@/hooks/queries/system-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import {
  findEnvironmentDisplayProvider,
  getEnvironmentSummaryChrome,
} from "@/lib/environment-workspace-display";
import {
  getProjectComposeRoutePath,
  getThreadRoutePath,
} from "@/lib/route-paths";
import { RoomHttpError } from "@/lib/sdk";
import { formatWorkspaceCheckoutDisplay } from "@/lib/workspace-checkout-display";
import { PluginContext } from "./plugin-context";

const SKELETON_WIDTHS = ["w-3/4", "w-2/3", "w-1/2"] as const;

function useThreadEnvironmentBadge(environmentId: string | null) {
  const { isLocalDaemonHost } = useHostDaemon();
  const environment = useEnvironment(environmentId).data ?? null;
  const { data: hosts } = useHosts({ enabled: environment !== null });
  const { providers: envProviders } = useSystemEnvironmentProviders();
  const { providers: machineProviders } = useSystemMachineProviders();

  const badge = useMemo(() => {
    if (environment === null) return null;

    const host = hosts?.find((item) => item.id === environment.hostId) ?? null;
    const providerLookup = findEnvironmentDisplayProvider(
      envProviders,
      environment.environmentProviderId,
    );
    const display = formatEnvironmentDisplay({
      environment,
      host: {
        identity: null,
        locality: isLocalDaemonHost(environment.hostId) ? "local" : "remote",
      },
      providerLookup,
    });
    const chrome = getEnvironmentSummaryChrome({
      display,
      environmentName: environment.name,
      hasMultipleMachines: (hosts?.length ?? 0) > 1,
      host,
      isWorktree: environment.isWorktree,
      machineProviders,
      providerLookup,
    });
    const checkout = environment.branchName
      ? formatWorkspaceCheckoutDisplay({
          checkout: {
            branchName: environment.branchName,
            headSha: null,
            kind: "branch",
          },
        })
      : undefined;

    return (
      <ThreadEnvironmentSummary
        environmentCheckout={checkout}
        environmentCompactLabel={chrome.environmentCompactLabel}
        environmentHost={chrome.environmentHost}
        environmentIcon={chrome.environmentIcon}
        environmentLabel={chrome.environmentLabel}
        environmentMachineProvider={chrome.environmentMachineProvider}
        environmentProviderName={chrome.environmentProviderName}
      />
    );
  }, [environment, envProviders, hosts, isLocalDaemonHost, machineProviders]);

  return { badge, environment };
}

function usePluginChatRouting({
  environmentId,
  environmentPath,
  projectId,
}: {
  environmentId: string | null | undefined;
  environmentPath: string | null | undefined;
  projectId: string | undefined;
}) {
  const navigate = useNavigate();
  const timelineNav = useThreadTimelineNavigation();
  const sameEnvironment =
    environmentId !== undefined &&
    timelineNav !== null &&
    environmentId === timelineNav.environmentId;

  const parentMentionResolver = sameEnvironment
    ? timelineNav.resolveMentionLink
    : undefined;

  const resolveMentionLink = useCallback<PromptMentionLinkResolver>(
    (target) => {
      switch (target.kind) {
        case "project":
          return () => navigate(getProjectComposeRoutePath(target.projectId));
        case "thread": {
          const targetProject = target.projectId ?? projectId;
          if (targetProject === undefined) return null;
          return () =>
            navigate(
              getThreadRoutePath({
                projectId: targetProject,
                threadId: target.threadId,
              }),
            );
        }
        case "path":
          if (target.entryKind === "file" && target.source === "workspace") {
            return parentMentionResolver?.(target) ?? null;
          }
          return null;
        default:
          return null;
      }
    },
    [navigate, parentMentionResolver, projectId],
  );

  return {
    onOpenLink: timelineNav?.onOpenLink,
    onOpenLocalFileLink: sameEnvironment
      ? timelineNav.onOpenLocalFileLink
      : undefined,
    resolveMentionLink,
    workspaceRootPath:
      environmentPath ??
      (sameEnvironment ? timelineNav.workspaceRootPath : undefined),
  };
}

function mapPluginMessageActions(
  actions: readonly ThreadChatMessageAction[] | undefined,
  pluginId: string | null,
): readonly ThreadTimelineConsumerMessageAction[] | undefined {
  if (!actions?.length) return undefined;
  return actions.map((item) => ({
    icon: item.icon ?? null,
    id: item.id,
    label: item.title,
    pluginId: item.icon === undefined ? pluginId : null,
    run: item.run,
    ...(item.roles === undefined ? {} : { roles: item.roles }),
  }));
}

function LoadedThreadChatBody({
  thread,
  variant,
  layout,
  focusRequest,
  permissionPolicy,
  leadingContent,
  consumerMessageActions,
  environmentBadge,
  environmentHostId,
  routing,
}: {
  thread: {
    id: string;
    projectId: string;
    providerId: string;
    environmentId: string | null;
  };
  variant: "full" | "compact" | "timeline";
  layout: "contained" | "document";
  focusRequest: number | undefined;
  permissionPolicy: "inherit" | "editable";
  leadingContent: ReactNode;
  consumerMessageActions:
    | readonly ThreadTimelineConsumerMessageAction[]
    | undefined;
  environmentBadge: ReactNode;
  environmentHostId: string | undefined;
  routing: ReturnType<typeof usePluginChatRouting>;
}) {
  const surfaceKey = `plugin-thread-chat:${thread.id}`;

  if (variant === "timeline") {
    return (
      <div
        className={cn(
          "bg-background px-2 pb-3 pt-3",
          layout === "contained" && "min-h-0 flex-1 overflow-y-auto",
        )}
      >
        <ThreadTimelinePanelContent
          consumerMessageActions={consumerMessageActions}
          includePluginMessageActions={false}
          leadingContent={leadingContent}
          onOpenLink={routing.onOpenLink}
          onOpenLocalFileLink={routing.onOpenLocalFileLink}
          projectId={thread.projectId}
          resolveMentionLink={routing.resolveMentionLink}
          surfaceKey={surfaceKey}
          threadId={thread.id}
          workspaceRootPath={routing.workspaceRootPath}
        />
      </div>
    );
  }

  return (
    <EmbeddedThreadChat
      consumerMessageActions={consumerMessageActions}
      includePluginMessageActions={false}
      layout={layout}
      leadingContent={leadingContent}
      measure={variant === "full" ? "page" : "panel"}
      onOpenLink={routing.onOpenLink}
      onOpenLocalFileLink={routing.onOpenLocalFileLink}
      projectId={thread.projectId}
      promptContextEnvironmentId={thread.environmentId}
      providerId={thread.providerId}
      resolveMentionLink={routing.resolveMentionLink}
      surfaceTone={variant === "compact" ? "sidebar" : "background"}
      threadId={thread.id}
      variant="compact"
      workspaceRootPath={routing.workspaceRootPath}
      composer={{
        composerIdentity: surfaceKey,
        draftScope: {
          kind: "thread",
          projectId: thread.projectId,
          threadId: thread.id,
        },
        environmentSummary: environmentBadge,
        executionDefaultsThreadId: thread.id,
        executionEnvironmentHostId: environmentHostId,
        executionEnvironmentId: thread.environmentId ?? undefined,
        executionResetKey: thread.id,
        focusRequestKey: focusRequest,
        permissionPolicy:
          permissionPolicy === "editable" ? "editable" : "snapshot",
        pluginComposerBottomScope: { kind: "thread", threadId: thread.id },
      }}
    />
  );
}

export function PluginThreadChat({
  threadId,
  variant = "full",
  layout = "contained",
  focusRequest,
  permissionPolicy = "inherit",
  className,
  leadingContent,
  messageActions,
}: ThreadChatProps) {
  const pluginId = useContext(PluginContext);
  const threadQuery = useThread(threadId, { enabled: threadId.length > 0 });
  const thread = threadQuery.data;

  const providerInfo = useSystemProviderInfo(
    thread?.environmentId
      ? {
          enabled: true,
          environmentId: thread.environmentId,
          providerId: thread.providerId,
        }
      : {
          enabled: thread !== undefined,
          providerId: thread?.providerId,
        },
  );
  const providerContext = useMemo(
    () => ({
      pluginId: providerInfo?.pluginId ?? null,
      providerId: thread?.providerId ?? null,
    }),
    [providerInfo?.pluginId, thread?.providerId],
  );

  const { badge: environmentBadge, environment } = useThreadEnvironmentBadge(
    thread?.environmentId ?? null,
  );
  const routing = usePluginChatRouting({
    environmentId: thread?.environmentId,
    environmentPath: environment?.path,
    projectId: thread?.projectId,
  });
  const consumerMessageActions = useMemo(
    () => mapPluginMessageActions(messageActions, pluginId),
    [messageActions, pluginId],
  );

  const isMissing =
    threadQuery.error instanceof RoomHttpError &&
    threadQuery.error.status === 404;

  let body: ReactNode;
  if (isMissing) {
    body = (
      <EmptyStatePanel className="m-2 rounded-lg">
        This thread is no longer available.
      </EmptyStatePanel>
    );
  } else if (thread === undefined) {
    body = (
      <div className="space-y-2 px-4 pt-4">
        {SKELETON_WIDTHS.map((width) => (
          <Skeleton key={width} className={cn("h-4 rounded-sm", width)} />
        ))}
      </div>
    );
  } else {
    body = (
      <ThreadProviderContext.Provider value={providerContext}>
        <LoadedThreadChatBody
          thread={thread}
          variant={variant}
          layout={layout}
          focusRequest={focusRequest}
          permissionPolicy={permissionPolicy}
          leadingContent={leadingContent}
          consumerMessageActions={consumerMessageActions}
          environmentBadge={environmentBadge}
          environmentHostId={environment?.hostId}
          routing={routing}
        />
      </ThreadProviderContext.Provider>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col",
        layout === "contained" && "h-full min-h-0",
        className,
      )}
    >
      {body}
    </div>
  );
}
