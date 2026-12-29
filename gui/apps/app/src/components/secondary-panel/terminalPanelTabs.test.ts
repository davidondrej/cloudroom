import { openSecondaryPanelTabInState } from "@/components/right-panel/store/tab-ops";
import { describe, expect, it } from "vitest";
import {
  createEmptyFixedPanelTabsState,
  createHostFilePreviewFixedPanelTab,
  createTerminalFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import {
  buildTerminalSyncedSecondaryFileTabs,
  pruneTerminalTabsForSessions,
  syncTerminalTabsInFixedPanelState,
} from "@/components/right-panel/store/tab-ops";
import { makeTerminalSession as terminalSession } from "@/test/fixtures/terminal-sessions";

interface TabIdentity {
  id: string;
}

function tabIds(tabs: readonly TabIdentity[]): string[] {
  return tabs.map((tab) => tab.id);
}

describe("terminalPanelTabs", () => {
  it("prunes the tabs of ended terminals, not of disconnected ones", () => {
    const infoTab = createHostFilePreviewFixedPanelTab({
      environmentId: "env_1",
      tab: {
        lineRange: null,
        path: "/workspace/file.ts",
      },
      threadId: "thr_1",
    });
    const disconnectedTerminal = createTerminalFixedPanelTab({
      terminalId: "term_disconnected",
    });
    const endedTerminal = createTerminalFixedPanelTab({
      terminalId: "term_ended",
    });
    const runningTerminal = createTerminalFixedPanelTab({
      terminalId: "term_running",
    });

    expect(
      pruneTerminalTabsForSessions({
        tabs: [infoTab, disconnectedTerminal, endedTerminal, runningTerminal],
        terminalSessions: [
          terminalSession({
            id: "term_disconnected",
            status: "disconnected",
          }),
          terminalSession({
            id: "term_ended",
            status: "exited",
          }),
          terminalSession({ id: "term_running" }),
        ],
      }),
    ).toEqual([infoTab, disconnectedTerminal, runningTerminal]);
  });

  it("adds server terminal sessions missing from local tabs", () => {
    const tabs = buildTerminalSyncedSecondaryFileTabs({
      orderedTabs: [],
      terminalSessions: [
        terminalSession({ id: "term_1" }),
        terminalSession({ id: "term_2" }),
      ],
    });

    expect(tabIds(tabs)).toEqual([
      "terminal:term_1:none",
      "terminal:term_2:none",
    ]);
  });

  it("preserves local terminal tab order when sessions still exist", () => {
    const localTerminal2 = createTerminalFixedPanelTab({
      terminalId: "term_2",
    });
    const localFile = createHostFilePreviewFixedPanelTab({
      environmentId: "env_1",
      tab: {
        lineRange: null,
        path: "/workspace/file.ts",
      },
      threadId: "thr_1",
    });
    const localTerminal1 = createTerminalFixedPanelTab({
      terminalId: "term_1",
    });
    const tabs = buildTerminalSyncedSecondaryFileTabs({
      orderedTabs: [localTerminal2, localFile, localTerminal1],
      terminalSessions: [
        terminalSession({ id: "term_1" }),
        terminalSession({ id: "term_2" }),
        terminalSession({ id: "term_3" }),
      ],
    });

    expect(tabIds(tabs)).toEqual([
      "terminal:term_2:none",
      "host-file-preview:%2Fworkspace%2Ffile.ts:thread%3Athr_1%3Aenvironment%3Aenv_1",
      "terminal:term_1:none",
      "terminal:term_3:none",
    ]);
  });

  it("drops stale local terminal tabs when sessions disappear elsewhere", () => {
    const tabs = buildTerminalSyncedSecondaryFileTabs({
      orderedTabs: [
        createTerminalFixedPanelTab({ terminalId: "term_stale" }),
        createTerminalFixedPanelTab({ terminalId: "term_1" }),
      ],
      terminalSessions: [terminalSession({ id: "term_1" })],
    });

    expect(tabIds(tabs)).toEqual(["terminal:term_1:none"]);
  });

  it("syncs missing server terminal sessions into fixed panel state", () => {
    const fileTab = createHostFilePreviewFixedPanelTab({
      environmentId: "env_1",
      tab: {
        lineRange: null,
        path: "/workspace/file.ts",
      },
      threadId: "thr_1",
    });
    const state = createEmptyFixedPanelTabsState({
      secondary: {
        activeTabId: fileTab.id,
        isOpen: true,
        tabs: [fileTab],
      },
    });
    const nextState = syncTerminalTabsInFixedPanelState({
      state,
      terminalSessions: [
        terminalSession({ id: "term_1" }),
        terminalSession({ id: "term_2" }),
      ],
    });

    expect(tabIds(nextState.secondary.tabs)).toEqual([
      "host-file-preview:%2Fworkspace%2Ffile.ts:thread%3Athr_1%3Aenvironment%3Aenv_1",
      "terminal:term_1:none",
      "terminal:term_2:none",
    ]);
    expect(nextState.secondary.activeTabId).toBe(fileTab.id);
  });

  it("removes stale fixed terminal tabs and selects the remaining neighbor", () => {
    const staleTerminalTab = createTerminalFixedPanelTab({
      terminalId: "term_stale",
    });
    const currentTerminalTab = createTerminalFixedPanelTab({
      terminalId: "term_1",
    });
    const state = createEmptyFixedPanelTabsState({
      secondary: {
        activeTabId: staleTerminalTab.id,
        isOpen: true,
        tabs: [staleTerminalTab, currentTerminalTab],
      },
    });
    const nextState = syncTerminalTabsInFixedPanelState({
      state,
      terminalSessions: [terminalSession({ id: "term_1" })],
    });

    expect(tabIds(nextState.secondary.tabs)).toEqual(["terminal:term_1:none"]);
    expect(nextState.secondary.activeTabId).toBe(currentTerminalTab.id);
  });

  it("removes an ended terminal without disturbing the active file tab", () => {
    const terminalTab = createTerminalFixedPanelTab({
      terminalId: "term_ended",
    });
    const activeFileTab = createHostFilePreviewFixedPanelTab({
      environmentId: "env_1",
      tab: {
        lineRange: null,
        path: "/workspace/proposal.md",
      },
      threadId: "thr_1",
    });
    const state = createEmptyFixedPanelTabsState({
      secondary: {
        activeTabId: activeFileTab.id,
        isOpen: true,
        tabs: [terminalTab, activeFileTab],
      },
    });

    const nextState = syncTerminalTabsInFixedPanelState({
      state,
      terminalSessions: [
        terminalSession({
          id: "term_ended",
          status: "exited",
          title: "zsh",
        }),
      ],
    });

    expect(nextState.secondary.tabs).toEqual([activeFileTab]);
    expect(nextState.secondary.activeTabId).toBe(activeFileTab.id);
  });

  it("keeps fixed panel state identity when terminal tabs already match", () => {
    const terminalTab = createTerminalFixedPanelTab({ terminalId: "term_1" });
    const state = createEmptyFixedPanelTabsState({
      secondary: {
        activeTabId: terminalTab.id,
        isOpen: true,
        tabs: [terminalTab],
      },
    });

    expect(
      syncTerminalTabsInFixedPanelState({
        state,
        terminalSessions: [terminalSession({ id: "term_1" })],
      }),
    ).toBe(state);
  });
});

it("returns to the source if session synchronization removes an active terminal before its close callback", () => {
  const source = createHostFilePreviewFixedPanelTab({
    environmentId: "env_1",
    threadId: "thr_1",
    tab: { path: "/source.txt", lineRange: null },
  });
  const neighbor = createHostFilePreviewFixedPanelTab({
    environmentId: "env_1",
    threadId: "thr_1",
    tab: { path: "/neighbor.txt", lineRange: null },
  });
  const terminal = createTerminalFixedPanelTab({ terminalId: "closing" });
  const state = openSecondaryPanelTabInState({
    state: createEmptyFixedPanelTabsState({
      secondary: {
        tabs: [source, neighbor],
        activeTabId: source.id,
        isOpen: true,
      },
    }),
    tab: terminal,
  });
  const next = syncTerminalTabsInFixedPanelState({
    state,
    terminalSessions: [],
  });
  expect(next.secondary.activeTabId).toBe(source.id);
});
