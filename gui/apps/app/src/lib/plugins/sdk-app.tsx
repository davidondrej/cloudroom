// The object behind `@cloudroom/plugin-sdk/app`: every name here is one a plugin may import.
import { useCallback, useMemo } from "react";
import type { MarkdownProps, PluginSdkApp } from "@cloudroom/plugin-sdk";
import { Icon } from "@cloudroom/shared-ui/icon";
import { ExperimentalFileLink } from "@/components/plugin/ExperimentalFileLink";
import { PluginBranchPicker } from "@/components/plugin/PluginBranchPicker";
import { PluginDiff } from "@/components/plugin/PluginDiff";
import { PluginNewThreadComposer } from "@/components/plugin/PluginNewThreadComposer";
import { PluginPermissionModePicker } from "@/components/plugin/PluginPermissionModePicker";
import { PluginProviderModelPicker } from "@/components/plugin/PluginProviderModelPicker";
import { PluginSourceCode } from "@/components/plugin/PluginSourceCode";
import {
  PluginThreadActionsContextMenu,
  PluginThreadActionsMenu,
} from "@/components/plugin/PluginThreadActionsMenu";
import {
  usePluginThreadActionRegistrations,
  usePluginThreadActions,
} from "@/components/plugin/plugin-thread-actions";
import { PluginThreadChat } from "@/components/plugin/PluginThreadChat";
import { PluginUrlLink } from "@/components/plugin/PluginUrlLink";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";
import {
  usePluginBranches,
  usePluginCheckoutState,
} from "@/components/plugin/usePluginBranchPickerState";
import { usePluginThreadVoice } from "@/components/plugin/usePluginThreadVoice";
import { useThreadTimelineNavigation } from "@/components/thread/timeline/ThreadTimelineNavigationContext";
import { buildMarkdownDocumentLinkRouting } from "@/components/ui/markdown-document-link-routing";
import { buildMarkdownMessageLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { MarkdownPreview } from "@/components/ui/markdown-preview";
import { pluginSdkCompat } from "@/lib/plugin-sdk-compat";
import { useAppNavigationHost } from "@/lib/shell/navigation";
import { useCodeTheme } from "./code-theme";
import { useComposer, useComposerView } from "./composer";
import { definePluginApp } from "./definition";
import { deprecatedComponentAlias } from "./old-names";
import * as hooks from "./sdk-hooks";
import * as sidebar from "./sidebar";

/** The app's own message text, so links and files open the way they do in a chat. */
function PluginMarkdown({
  content,
  className,
  experimental_document: document,
}: MarkdownProps) {
  const { openUrl, openFilePreview } = useAppNavigationHost();
  const thread = useThreadTimelineNavigation();
  const onOpenLink = useCallback(
    ({ href }: { href: string }) => openUrl({ url: href }),
    [openUrl],
  );
  const linkRouting = useMemo(() => {
    const messageRouting =
      buildMarkdownMessageLinkRouting({
        onOpenLink,
        onOpenLocalFileLink: thread?.onOpenLocalFileLink,
        threadId: thread?.threadId,
        workspaceRootPath: thread?.workspaceRootPath,
      }) ?? {};
    if (document === undefined) return messageRouting;
    return buildMarkdownDocumentLinkRouting({
      document,
      messageRouting,
      openFilePreview,
    });
  }, [document, onOpenLink, openFilePreview, thread]);
  return (
    <MarkdownPreview
      content={content}
      className={className}
      linkRouting={linkRouting}
    />
  );
}

export const pluginSdkAppImplementation = {
  ...pluginSdkCompat,
  definePluginApp,

  Markdown: PluginMarkdown,
  ThreadChat: PluginThreadChat,
  UrlLink: PluginUrlLink,
  experimental_BranchPicker: PluginBranchPicker,
  experimental_Diff: PluginDiff,
  experimental_FileLink: ExperimentalFileLink,
  experimental_Icon: Icon,
  experimental_NewThreadComposer: PluginNewThreadComposer,
  experimental_PermissionModePicker: PluginPermissionModePicker,
  experimental_ProviderIcon: ProviderIcon,
  experimental_ProviderModelPicker: PluginProviderModelPicker,
  experimental_SourceCode: PluginSourceCode,
  experimental_ThreadActionsContextMenu: PluginThreadActionsContextMenu,
  experimental_ThreadActionsMenu: PluginThreadActionsMenu,

  useComposer,
  useComposerView,
  useRealtime: hooks.useRealtime,
  useRealtimeConnectionState: hooks.useRealtimeConnectionState,
  useRoomContext: hooks.useRoomContext,
  useRoomNavigate: hooks.useRoomNavigate,
  useRpc: hooks.useRpc,
  useSdk: hooks.useSdk,
  useSettings: hooks.useSettings,
  experimental_useAppPanel: hooks.experimental_useAppPanel,
  experimental_useBranches: usePluginBranches,
  experimental_useCheckoutState: usePluginCheckoutState,
  experimental_useCodeTheme: useCodeTheme,
  experimental_useFixedTabTarget: hooks.experimental_useFixedTabTarget,
  experimental_useProviders: hooks.useProviders,
  experimental_useSidebarThreadActions: sidebar.useSidebarThreadActions,
  experimental_useSidebarThreadIds: sidebar.useSidebarThreadIds,
  experimental_useSidebarThreadPullRequest: sidebar.useSidebarThreadPullRequest,
  experimental_useSidebarThreadSplit: sidebar.useSidebarThreadSplit,
  experimental_useSidebarThreads: sidebar.useSidebarThreads,
  experimental_useThreadActionRegistrations: usePluginThreadActionRegistrations,
  experimental_useThreadActions: usePluginThreadActions,
  experimental_useThreadVoice: usePluginThreadVoice,

  // BB's names. Plugins made for BB must keep working (ADR 0183).
  useBbContext: hooks.useRoomContext,
  useBbNavigate: hooks.useRoomNavigate,
} satisfies PluginSdkApp;

// Old name, hidden from lists of what the SDK has.
Object.defineProperty(pluginSdkAppImplementation, "experimental_UrlLink", {
  configurable: true,
  value: deprecatedComponentAlias(
    "experimental_UrlLink",
    "UrlLink",
    PluginUrlLink,
  ),
});
