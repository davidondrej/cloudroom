import { useCallback, useEffect, useMemo, useState } from "react";
import type { Host } from "@cloudroom/domain";
import type { TerminalCreateTarget } from "@cloudroom/server-contract";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import {
  createTerminalFixedPanelTab,
  type FixedPanelTabsState,
  type SecondaryFixedPanelTab,
  type TerminalFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import { resolveTerminalHost } from "@/components/right-panel/tabs/tab-primitives";
import { useHosts } from "@/hooks/queries/host-queries";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  useCloseTerminal,
  useCreateTerminal,
  useTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  normalizeTerminalQueryScope,
} from "./state";

const NO_HOSTS: readonly Host[] = [];

function insertTerminalTab(
  state: FixedPanelTabsState,
  newTab: TerminalFixedPanelTab,
  replaceNewTabId: string | undefined,
  isCompactViewport: boolean,
): FixedPanelTabsState {
  const targetIdToReplace = replaceNewTabId ?? state.secondary.activeTabId;
  const keptTabs = state.secondary.tabs.filter(
    (candidate) =>
      candidate.id !== targetIdToReplace || candidate.kind !== "new-tab",
  );
  return {
    ...state,
    secondary: {
      ...state.secondary,
      tabs: [...keptTabs, newTab],
      activeTabId: newTab.id,
      isOpen: isCompactViewport ? state.secondary.isOpen : true,
    },
  };
}

export function usePluginPanelTerminals({
  activeTab,
  isOpen,
  isCompactViewport,
  isFocused,
  panelRegistered,
  closeTab,
  updatePanelState,
  revealPanel,
}: {
  activeTab: SecondaryFixedPanelTab | null;
  isOpen: boolean;
  isCompactViewport: boolean;
  isFocused: boolean;
  panelRegistered: boolean;
  closeTab: (tabId: string) => void;
  updatePanelState: (
    updater: (state: FixedPanelTabsState) => FixedPanelTabsState,
  ) => void;
  revealPanel: () => void;
}) {
  const activeTerminalTab: TerminalFixedPanelTab | null =
    activeTab?.kind === "terminal" && activeTab.target !== undefined
      ? activeTab
      : null;

  const terminalQuery = useTerminals(
    normalizeTerminalQueryScope(activeTerminalTab?.target ?? null),
    { enabled: isOpen && activeTerminalTab !== null },
  );
  const sessions = terminalQuery.data?.sessions;
  const terminalsById = useMemo(
    () => new Map((sessions ?? []).map((session) => [session.id, session])),
    [sessions],
  );

  const createTerminal = useCreateTerminal();
  const { mutateAsync: closeTerminalMutation } = useCloseTerminal();
  const hostsQuery = useHosts();
  const primaryHostId = useSystemConfig().data?.primaryHostId ?? null;
  const [preferredHostId, setPreferredHostId] = useState<string | null>(null);

  const terminalHosts = hostsQuery.data ?? NO_HOSTS;
  const selectedHost = useMemo(
    () =>
      resolveTerminalHost({
        hosts: terminalHosts,
        preferredHostId,
        primaryHostId,
      }),
    [preferredHostId, primaryHostId, terminalHosts],
  );

  useEffect(() => {
    if (
      activeTerminalTab === null ||
      terminalQuery.isLoading ||
      terminalQuery.error !== null ||
      sessions === undefined ||
      terminalsById.has(activeTerminalTab.terminalId)
    ) {
      return;
    }
    closeTab(activeTerminalTab.id);
  }, [
    activeTerminalTab,
    closeTab,
    sessions,
    terminalQuery.error,
    terminalQuery.isLoading,
    terminalsById,
  ]);

  const startTerminal = useCallback(
    (target: TerminalCreateTarget, replaceNewTabId?: string) => {
      if (createTerminal.isPending) return;
      void createTerminal
        .mutateAsync({
          cols: DEFAULT_TERMINAL_COLS,
          rows: DEFAULT_TERMINAL_ROWS,
          target,
        })
        .then((session) => {
          const newTab = createTerminalFixedPanelTab({
            terminalId: session.id,
            target,
          });
          updatePanelState((state) =>
            insertTerminalTab(
              state,
              newTab,
              replaceNewTabId,
              isCompactViewport,
            ),
          );
          revealPanel();
        })
        .catch(() => undefined);
    },
    [createTerminal, isCompactViewport, revealPanel, updatePanelState],
  );

  const startSelectedTerminal = useCallback(
    (replaceNewTabId?: string) => {
      if (selectedHost?.status !== "connected") return;
      startTerminal(
        { kind: "host_path", hostId: selectedHost.id, cwd: null },
        replaceNewTabId,
      );
    },
    [selectedHost, startTerminal],
  );

  const closeTerminalTab = useCallback(
    (tab: TerminalFixedPanelTab) => {
      void closeTerminalMutation({ mode: "force", terminalId: tab.terminalId })
        .then(() => closeTab(tab.id))
        .catch(() => undefined);
    },
    [closeTab, closeTerminalMutation],
  );

  useAppCommandHandler("terminal.open", () => {
    if (
      !isFocused ||
      !panelRegistered ||
      createTerminal.isPending ||
      selectedHost?.status !== "connected"
    ) {
      return false;
    }
    startSelectedTerminal();
    return true;
  });

  return {
    terminalsById,
    terminalHosts,
    hostsLoading: hostsQuery.isLoading,
    selectedHost,
    setPreferredHostId,
    creatingTerminal: createTerminal.isPending,
    startSelectedTerminal,
    closeTerminalTab,
  };
}
