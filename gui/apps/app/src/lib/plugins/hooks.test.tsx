// @vitest-environment jsdom

import { useEffect, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { PluginComposerApi } from "@cloudroom/plugin-sdk";
import { useSetAtom } from "jotai";
import { useNavigate } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import {
  PluginComposerHostProvider,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { PluginContext } from "@/components/plugin/plugin-context";
import { ThreadActionsProvider } from "@/components/thread/ThreadActionsProvider";
import {
  AppBrowserRouter,
  RouteNavigationProvider,
} from "@/components/ui/app-route-anchor";
import { pendingArchiveFamiliesAtom } from "@/hooks/cache-owners/thread-archive-cache";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { QuickCreateProjectProvider } from "@/hooks/useQuickCreateProject";
import { sdk as serverSdk } from "@/lib/net/sdk";
import { writeCachedSidebarBootstrap } from "@/lib/settings/sidebar-cache";
import { AppFixedTabTargetProvider } from "@/lib/shell/navigation";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { makeThreadResponse } from "@/test/fixtures/thread-responses";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  markPluginFrontendsSettled,
  resetPluginFrontendBootStateForTest,
  setPluginFrontendReconcilePending,
} from "./boot-state";
import {
  usePluginNavPanelChrome,
  writeLastKnownPluginNavPanelChrome,
} from "./nav-panels";
import { pluginSdkAppImplementation as sdk } from "./sdk-app";
import {
  getPluginSlotSnapshot,
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "./slots";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  resetPluginSlotStoreForTest();
});

const openTab = {
  ownerId: "plugin:notes:side",
  tabId: "list",
  sequence: 1,
  target: { note: 7 },
  clear() {},
};

/** The plugin "notes" on the page of thread t1. */
function renderInPlugin<Result>(
  hook: () => Result,
  {
    host = null,
    isLoaded = true,
  }: { host?: PluginComposerHost | null; isLoaded?: boolean } = {},
) {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  window.history.replaceState(null, "", "/projects/p1/threads/t1");
  const { queryClient, wrapper: Data } = createQueryClientTestHarness();
  const thread = makeThreadListEntry({ id: "t1", projectId: "p1" });
  const sidebar = makeSidebarBootstrapResponse({
    projects: [makeProjectWithThreadsResponse({ id: "p1", threads: [thread] })],
  });
  if (isLoaded) queryClient.setQueryData(sidebarNavigationQueryKey(), sidebar);
  else writeCachedSidebarBootstrap(sidebar);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Data>
      <AppBrowserRouter>
        <RouteNavigationProvider>
          <QuickCreateProjectProvider>
            <AppFixedTabTargetProvider state={openTab}>
              <ThreadActionsProvider>
                <PluginComposerHostProvider value={host}>
                  <PluginContext value="notes">{children}</PluginContext>
                </PluginComposerHostProvider>
              </ThreadActionsProvider>
            </AppFixedTabTargetProvider>
          </QuickCreateProjectProvider>
        </RouteNavigationProvider>
      </AppBrowserRouter>
    </Data>
  );
  return renderHook(hook, { wrapper });
}

// Plugins put these in their effect deps, and here no React Compiler helps.
it("hands plugins the same objects when nothing changed", () => {
  const { result, rerender } = renderInPlugin(() => ({
    composer: sdk.useComposer(),
    composerView: sdk.useComposerView(),
    context: sdk.useRoomContext(),
    navigate: sdk.useRoomNavigate(),
    panel: sdk.experimental_useAppPanel(),
    providers: sdk.experimental_useProviders(),
    pullRequest: sdk.experimental_useSidebarThreadPullRequest("t1"),
    rpc: sdk.useRpc(),
    split: sdk.experimental_useSidebarThreadSplit("t1"),
    tabTarget: sdk.experimental_useFixedTabTarget({
      panelId: "side",
      id: "list",
      experimental_target: {
        validate: (target): target is { note: number } => target !== null,
      },
    }),
    threadActions: sdk.experimental_useSidebarThreadActions(),
    threadIds: sdk.experimental_useSidebarThreadIds(),
    threads: sdk.experimental_useSidebarThreads(),
  }));
  const before = result.current;
  expect(before.threadIds).toEqual(["t1"]);
  expect(before.tabTarget?.target).toEqual({ note: 7 });

  rerender();
  expect(result.current).not.toBe(before);
  for (const [name, value] of Object.entries(result.current)) {
    expect(value, name).toBe(Reflect.get(before, name));
  }
});

it("opens a late thread only while the user still waits for it", async () => {
  const { result } = renderInPlugin(() => ({
    navigate: sdk.useRoomNavigate(),
    navigateApp: useNavigate(),
    page: sdk.useRoomContext(),
  }));
  const ask = (threadId: string, split = false) => {
    const answer =
      Promise.withResolvers<ReturnType<typeof makeThreadResponse>>();
    vi.spyOn(serverSdk.threads, "get").mockReturnValueOnce(answer.promise);
    act(() => result.current.navigate.toThread(threadId, { split }));
    return answer;
  };
  const late = ask("late");
  act(() => result.current.navigate.toThread("t1"));
  await act(async () =>
    late.resolve(makeThreadResponse({ id: "late", projectId: "p2" })),
  );
  expect(result.current.page.threadId).toBe("t1");

  const failed = ask("failed");
  const beside = ask("beside", true);
  const newest = ask("newest");
  act(() => result.current.navigate.toThread("t1", { split: true }));
  await act(async () => failed.reject(new Error("gone")));
  expect(result.current.page.threadId).toBe("t1");
  await act(async () =>
    newest.resolve(makeThreadResponse({ id: "newest", projectId: "p2" })),
  );
  expect(result.current.page.threadId).toBe("newest");
  await act(async () =>
    beside.resolve(makeThreadResponse({ id: "beside", projectId: "p2" })),
  );
  expect(result.current.page.threadId).toBe("beside");

  const left = ask("left");
  act(() => void result.current.navigateApp("/threads/clicked"));
  await act(async () =>
    left.resolve(makeThreadResponse({ id: "left", projectId: "p2" })),
  );
  expect(result.current.page.threadId).toBe("clicked");
  const tidied = ask("tidied");
  act(() => void result.current.navigateApp("/", { replace: true }));
  await act(async () =>
    tidied.resolve(makeThreadResponse({ id: "tidied", projectId: "p2" })),
  );
  expect(result.current.page.threadId).toBe("tidied");
});

it("lists threads from the last start, without those being archived", () => {
  const { result } = renderInPlugin(
    () => ({
      ids: sdk.experimental_useSidebarThreadIds(),
      setArchiving: useSetAtom(pendingArchiveFamiliesAtom),
    }),
    { isLoaded: false },
  );
  expect(result.current.ids).toEqual(["t1"]);
  act(() => result.current.setArchiving([new Set(["t1"])]));
  expect(result.current.ids).toEqual([]);
});

const threadDraft = getPromptDraftAccessor({
  kind: "thread",
  projectId: "p1",
  threadId: "t1",
});

it("keeps mentions when a plugin edits the draft around them", () => {
  const file = {
    kind: "path",
    path: "src/a.ts",
    label: "a.ts",
    source: "workspace",
    entryKind: "file",
  } as const;
  const { result } = renderInPlugin(() => sdk.useComposer());
  act(() =>
    threadDraft.setDraft({
      ...threadDraft.getCurrent(),
      text: "fix a.ts now",
      mentions: [{ start: 4, end: 8, resource: file }],
    }),
  );
  act(() => result.current.updateText((text) => `please ${text}`));
  expect(threadDraft.getCurrent()).toMatchObject({
    text: "please fix a.ts now",
    mentions: [{ start: 11, end: 15, resource: file }],
  });

  act(() =>
    result.current.insertMention({ provider: "todo", id: "9", label: "Milk" }),
  );
  expect(result.current.text).toBe("please fix a.ts now Milk ");
  expect(result.current.draft.mentions).toMatchObject([
    { kind: "path", path: "src/a.ts" },
    { from: 20, to: 24, kind: "plugin", pluginId: "notes", id: "9" },
  ]);
});

it("lets a plugin keep a draft's own file, but not another owner's", () => {
  const file = { type: "localFile", path: "a.txt", name: "a.txt" } as const;
  const { result } = renderInPlugin(() => sdk.useComposer());
  const attachments = [{ ...file, sizeBytes: 0 }];
  act(() => threadDraft.setDraft({ text: "", mentions: [], attachments }));
  expect(result.current.draft.attachments).toEqual([file]);

  const replace = (owner: { hostId?: string }) =>
    result.current.replace({
      text: "see file",
      mentions: [],
      attachments: [{ ...file, ...owner }],
    });
  expect(() => replace({ hostId: "h2" })).toThrow("already in this draft");
  act(() => replace({}));
  expect(threadDraft.getCurrent().attachments).toEqual(attachments);
});

it("hands out one live composer handle per message box", () => {
  threadDraft.setDraft({ text: "Hi", mentions: [], attachments: [] });
  const sign = vi.fn((composer: PluginComposerApi) =>
    composer.updateText((text) => `${text} Ada`),
  );
  const { result } = renderInPlugin(() => {
    const composer = sdk.useComposer();
    useEffect(() => sign(composer), [composer]);
    return { composer, text: composer.text, navigate: sdk.useRoomNavigate() };
  });
  const kept = result.current.composer;
  expect(sign).toHaveBeenCalledTimes(1);
  expect(result.current.text).toBe("Hi Ada");

  act(() => result.current.navigate.toCompose());
  expect(result.current.composer).not.toBe(kept);
  expect(result.current.text).toBe(" Ada");
  act(() => kept.setText("late"));
  expect(threadDraft.getCurrent().text).toBe("late");
  expect(kept.text).toBe("late");
  expect(result.current.text).toBe(" Ada");
});

it("tells a plugin that its editor has closed", () => {
  let isOpen = true;
  const setDraft = vi.fn();
  const host: PluginComposerHost = {
    scope: { kind: "queued-message", threadId: "t1", queuedMessageId: "q1" },
    textEffectKey: "q1",
    getCurrent: () => threadDraft.getCurrent(),
    subscribeDraft: () => () => {},
    setDraft,
    isOpen: () => isOpen,
    focus() {},
  };
  threadDraft.setDraft({ text: "old", mentions: [], attachments: [] });
  const { current } = renderInPlugin(sdk.useComposer, { host }).result;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const replace = () => current.replace({ text: "new", mentions: [] });
  const writeOldWay = () => {
    current.setText("new");
    current.updateText(() => "new");
    current.clear();
    current.insertMention({ provider: "todo", id: "9", label: "Milk" });
    current.addQuote("quote");
  };
  replace();
  writeOldWay();
  expect(setDraft).toHaveBeenCalledTimes(6);
  expect(warn).not.toHaveBeenCalled();

  isOpen = false;
  expect(replace).toThrow("This composer is no longer available.");
  writeOldWay();
  expect(setDraft).toHaveBeenCalledTimes(6);
  expect(warn.mock.calls).toEqual(
    Array(5).fill(["[plugin:notes] This composer is no longer available."]),
  );
});

it("holds the place of saved plugin rows only while plugins load", () => {
  const save = (id: string) =>
    writeLastKnownPluginNavPanelChrome([
      { pluginId: id, id, path: id, title: id, icon: "Puzzle" },
    ]);
  resetPluginFrontendBootStateForTest();
  save("gone");
  const { result } = renderHook(() =>
    usePluginNavPanelChrome().map(({ chrome }) => chrome.id),
  );
  expect(result.current).toEqual(["gone"]);
  act(() => markPluginFrontendsSettled());
  expect(result.current).toEqual([]);

  save("kept");
  act(() => setPluginFrontendReconcilePending(true));
  expect(result.current).toEqual(["kept"]);
});

it("keeps the list of slots when a change doesn't touch it", () => {
  const component = () => null;
  const register = (pluginId: string, ids: string[]) =>
    setPluginSlotRegistrations(pluginId, {
      homepageSections: ids.map((id) => ({ id, title: id, component })),
      settingsSections: [],
      navPanels: [],
      threadPanelActions: [],
      sidebarFooterActions: [],
      fileOpeners: [],
      messageDirectives: [],
    });
  register("notes", ["recent"]);
  const before = getPluginSlotSnapshot();
  register("empty", []);
  expect(getPluginSlotSnapshot()).toBe(before);

  register("clock", ["now"]);
  const after = getPluginSlotSnapshot();
  expect(after.homepageSections.map(({ id }) => id)).toEqual(["now", "recent"]);
  expect(after.homepageSections[1]).toBe(before.homepageSections[0]);
  expect(after.navPanels).toBe(before.navPanels);
});
