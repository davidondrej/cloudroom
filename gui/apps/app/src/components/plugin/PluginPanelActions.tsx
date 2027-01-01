import { useMemo, type ReactNode } from "react";
import type {
  ExperimentalPluginFileMenuProps,
  PluginPanelActionOpenOptions,
} from "@cloudroom/plugin-sdk";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { PluginFileMenuContext } from "@/components/right-panel/shell/file-bar";
import type { PluginPanelFixedPanelTab } from "@/components/right-panel/store/tab-model";
import {
  parsePersistedPluginPanelParams,
  serializePluginPanelParams,
} from "@/lib/plugins/panel-params";
import { deprecatedOriginalAlias } from "@/lib/plugins/old-names";
import { resolveReplacement } from "@/lib/plugins/resolvers";
import {
  usePluginSlots,
  type PluginNewThreadPanelActionSlot,
  type PluginThreadPanelActionSlot,
} from "@/lib/plugins/slots";
import {
  fileOpenerIdFromActionId,
  parseFileOpenerParams,
} from "./file-opener-tabs";
import {
  PluginReplacementSlot,
  RenderOriginalSlot,
} from "./PluginReplacementSlot";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  createPluginRemountKey,
  formatPluginError,
  invokePluginCallbackSafely,
} from "./plugin-runtime-helpers";

export interface OpenPluginPanelArgs {
  pluginId: string;
  actionId: string;
  title: string;
  paramsJson: string | null;
}

type OpenPluginPanelFn = (args: OpenPluginPanelArgs) => void;

export interface PluginPanelActionEntry {
  id: string;
  pluginId: string;
  icon: string | null;
  title: string;
  onSelect: () => void;
}

type PanelActionSurfaceContext =
  | { kind: "thread"; threadId: string }
  | { kind: "new-thread"; projectId: string | null };

function makeValidatedPanelOpener(args: {
  pluginId: string;
  actionId: string;
  defaultTitle: string;
  slotLabel: string;
  openPluginPanel: OpenPluginPanelFn;
}): (options?: PluginPanelActionOpenOptions) => boolean {
  return (options) => {
    let serialized: string | null;
    try {
      serialized = serializePluginPanelParams(options?.params);
    } catch (failure) {
      console.warn(
        `[plugin:${args.pluginId}] ${args.slotLabel} "${args.actionId}" openPanel declined: ${formatPluginError(failure)}`,
      );
      return false;
    }

    args.openPluginPanel({
      pluginId: args.pluginId,
      actionId: args.actionId,
      title: options?.title ?? args.defaultTitle,
      paramsJson: serialized,
    });
    return true;
  };
}

function executePanelAction(args: {
  pluginId: string;
  actionId: string;
  defaultTitle: string;
  slotLabel: string;
  openPluginPanel: OpenPluginPanelFn;
  run:
    | ((
        openPanel: (options?: PluginPanelActionOpenOptions) => boolean,
      ) => unknown)
    | undefined;
}): void {
  const openPanel = makeValidatedPanelOpener({
    pluginId: args.pluginId,
    actionId: args.actionId,
    defaultTitle: args.defaultTitle,
    slotLabel: args.slotLabel,
    openPluginPanel: args.openPluginPanel,
  });

  const runAction = args.run;
  invokePluginCallbackSafely({
    pluginId: args.pluginId,
    slotLabel: args.slotLabel,
    itemId: args.actionId,
    execute: () =>
      runAction === undefined ? openPanel() : runAction(openPanel),
  });
}

export function usePluginPanelActions({
  forkAvailable,
  openPluginPanel,
  threadId,
}: {
  forkAvailable: boolean;
  openPluginPanel: OpenPluginPanelFn;
  threadId: string | null | undefined;
}): readonly PluginPanelActionEntry[] {
  const { threadPanelActions } = usePluginSlots();

  return useMemo(() => {
    if (!threadId) return [];
    return threadPanelActions
      .filter((slot) => forkAvailable || !slot.experimental_requiresFork)
      .map((slot: PluginThreadPanelActionSlot) => ({
        id: `plugin-action:${slot.pluginId}:${slot.id}`,
        pluginId: slot.pluginId,
        icon: slot.icon ?? null,
        title: slot.title,
        onSelect: () =>
          executePanelAction({
            pluginId: slot.pluginId,
            actionId: slot.id,
            defaultTitle: slot.title,
            slotLabel: "threadPanelAction",
            openPluginPanel,
            run: slot.run
              ? (openPanel) => slot.run?.({ threadId, openPanel })
              : undefined,
          }),
      }));
  }, [forkAvailable, openPluginPanel, threadId, threadPanelActions]);
}

export function usePluginNewThreadPanelActions({
  openPluginPanel,
  projectId,
}: {
  openPluginPanel: OpenPluginPanelFn;
  projectId: string | null;
}): readonly PluginPanelActionEntry[] {
  const { newThreadPanelActions } = usePluginSlots();

  return useMemo(
    () =>
      newThreadPanelActions.map((slot: PluginNewThreadPanelActionSlot) => ({
        id: `plugin-new-thread-action:${slot.pluginId}:${slot.id}`,
        pluginId: slot.pluginId,
        icon: slot.icon ?? null,
        title: slot.title,
        onSelect: () =>
          executePanelAction({
            pluginId: slot.pluginId,
            actionId: slot.id,
            defaultTitle: slot.title,
            slotLabel: "experimental_newThreadPanelAction",
            openPluginPanel,
            run: slot.run
              ? (openPanel) => slot.run?.({ projectId, openPanel })
              : undefined,
          }),
      })),
    [newThreadPanelActions, openPluginPanel, projectId],
  );
}

function MissingTabNotice({ message }: { message: string }) {
  return (
    <div className="p-4">
      <EmptyStatePanel className="rounded-lg p-6 text-sm">
        {message}
      </EmptyStatePanel>
    </div>
  );
}

/**
 * Shared tab body renderer for both thread and new-thread plugin panel actions.
 */
function PluginActionTabContent({
  tab,
  context,
}: {
  tab: PluginPanelFixedPanelTab;
  context: PanelActionSurfaceContext;
}) {
  const { threadPanelActions, newThreadPanelActions } = usePluginSlots();
  const decodedParams = useMemo(
    () => parsePersistedPluginPanelParams(tab.paramsJson),
    [tab.paramsJson],
  );

  const isThread = context.kind === "thread";
  const matchedThreadSlot = isThread
    ? (threadPanelActions.find(
        (slot) => slot.pluginId === tab.pluginId && slot.id === tab.actionId,
      ) ?? null)
    : null;
  const matchedNewThreadSlot = isThread
    ? null
    : (newThreadPanelActions.find(
        (slot) => slot.pluginId === tab.pluginId && slot.id === tab.actionId,
      ) ?? null);
  const matchedSlot = matchedThreadSlot ?? matchedNewThreadSlot;

  if (matchedSlot === null) {
    return (
      <MissingTabNotice message="This plugin tab is not available. The plugin may still be loading, or it has been disabled or removed." />
    );
  }

  const slotKind = isThread ? "threadPanelAction" : "newThreadPanelAction";
  const testId = isThread
    ? "plugin-panel-tab-content"
    : "plugin-new-thread-panel-tab-content";
  const frameClass =
    matchedSlot.layout === "flush"
      ? "h-full min-h-0 flex-1 overflow-hidden"
      : "h-full min-h-0 flex-1 overflow-y-auto p-4";

  const body =
    matchedThreadSlot !== null && context.kind === "thread" ? (
      <matchedThreadSlot.component
        threadId={context.threadId}
        params={decodedParams}
      />
    ) : matchedNewThreadSlot !== null && context.kind === "new-thread" ? (
      <matchedNewThreadSlot.component
        projectId={context.projectId}
        params={decodedParams}
      />
    ) : null;

  return (
    <div className={frameClass} data-testid={testId}>
      <PluginSlotMount
        key={createPluginRemountKey(matchedSlot, { prefix: context.kind })}
        pluginId={matchedSlot.pluginId}
        slotKind={slotKind}
        slotId={matchedSlot.id}
      >
        {body}
      </PluginSlotMount>
    </div>
  );
}

/** Our preview knows what this file's buttons do. Here it only fills the top bar, and the plugin shows the file. */
function PluginFileMenu(props: ExperimentalPluginFileMenuProps) {
  return (
    <PluginFileMenuContext.Provider value={props}>
      <div hidden>
        <RenderOriginalSlot />
      </div>
    </PluginFileMenuContext.Provider>
  );
}

function FileOpenerTabBody({
  openerId,
  original,
  tab,
}: {
  openerId: string;
  original: ReactNode | undefined;
  tab: PluginPanelFixedPanelTab;
}) {
  const { fileOpeners } = usePluginSlots();
  const resolved = resolveReplacement(
    fileOpeners,
    (candidate) =>
      candidate.pluginId === tab.pluginId && candidate.id === openerId,
  );
  const file = useMemo(
    () => parseFileOpenerParams(tab.paramsJson),
    [tab.paramsJson],
  );
  const owner = tab.fileOpenerOwner;
  const lineRange = useMemo(() => {
    const raw = owner?.tab.lineRange;
    return raw == null ? null : { ...raw };
  }, [owner]);

  if (file === null || owner === undefined || original === undefined) {
    return (
      <MissingTabNotice message="This file opener is not available. The plugin may still be loading, or it has been disabled or removed — reopen the file to use the built-in preview." />
    );
  }

  return (
    <PluginReplacementSlot
      replacement={resolved}
      original={original}
      slotKind="fileOpener"
    >
      {(opener, NativePreview) => {
        const OpenerView = opener.component;
        return (
          <div
            className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
            data-testid="plugin-file-opener-tab-content"
          >
            <OpenerView
              path={file.path}
              source={file.source}
              experimental_lineRange={lineRange}
              Original={NativePreview}
              experimental_Original={deprecatedOriginalAlias(NativePreview)}
              experimental_FileMenu={PluginFileMenu}
            />
          </div>
        );
      }}
    </PluginReplacementSlot>
  );
}

export function PluginPanelTabContent({
  tab,
  context,
  fileOpenerOriginal,
}: {
  tab: PluginPanelFixedPanelTab;
  context: PanelActionSurfaceContext;
  fileOpenerOriginal?: ReactNode;
}) {
  const openerId = fileOpenerIdFromActionId(tab.actionId);
  if (openerId !== null) {
    return (
      <FileOpenerTabBody
        openerId={openerId}
        original={fileOpenerOriginal}
        tab={tab}
      />
    );
  }

  return <PluginActionTabContent tab={tab} context={context} />;
}
