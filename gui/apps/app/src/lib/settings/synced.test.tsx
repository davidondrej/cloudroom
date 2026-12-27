// @vitest-environment jsdom
import { defaultUiPreferences, type UiPreferenceEntries } from "@cloudroom/domain";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appToast } from "@/components/ui/app-toast";
import { invalidateCachedUiPreferences } from "@/hooks/cache-owners/ui-preferences-cache-owner";
import { RoomHttpError, sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { createSyncedPreferenceAtom, UiPreferencesSync } from "./synced";

const KEY = "sidebar.collapsedProjects";
let entries: UiPreferenceEntries;
let send: ReturnType<typeof vi.fn<(value: unknown) => Promise<void>>>;

/** Another device saves first. */
function saveElsewhere(value: string[]) {
  entries[KEY] = { value, revision: entries[KEY].revision + 1 };
}

beforeEach(() => {
  localStorage.clear();
  entries = Object.fromEntries(
    Object.entries(defaultUiPreferences).map(([key, value]) => [key, { value, revision: 0 }]),
  ) as UiPreferenceEntries;
  send = vi.fn(async () => {});
  const api = sdk.system.uiPreferences;
  vi.spyOn(api, "list").mockImplementation(async () => ({ preferences: structuredClone(entries) }));
  vi.spyOn(api, "set").mockImplementation(async ({ key, value, expectedRevision }) => {
    await send(value);
    const { revision } = entries[key];
    if (revision !== expectedRevision)
      throw new RoomHttpError({ status: 409, code: null, message: "Conflict", body: null });
    Object.assign(entries, { [key]: { value, revision: revision + 1 } });
    return { key, value, revision: revision + 1 };
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openApp() {
  const preference = createSyncedPreferenceAtom(KEY);
  const sorting = createSyncedPreferenceAtom("sidebar.sortDirection");
  const store = createStore();
  const { queryClient, wrapper: Wrapper } = createQueryClientTestHarness();
  render(<Wrapper><Provider store={store}><UiPreferencesSync /></Provider></Wrapper>);
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  return {
    refresh: () => invalidateCachedUiPreferences(queryClient),
    shown: () => store.get(preference),
    sort: () => act(async () => store.set(sorting, "ascending")),
    collapse: (id: string) => act(async () => store.set(preference, (ids) => [...ids, id])),
  };
}

it("shows a change at once and sends changes made during a save together", async () => {
  const app = await openApp();
  let finishSave = () => {};
  send.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
  await app.collapse("a");
  await app.collapse("b");
  await app.collapse("c");
  expect(app.shown()).toEqual(["a", "b", "c"]);
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => finishSave());
  await waitFor(() => expect(entries[KEY]).toEqual({ value: ["a", "b", "c"], revision: 2 }));
  expect(app.shown()).toEqual(["a", "b", "c"]);
});

it("keeps the changes of both devices when they save at the same time", async () => {
  const app = await openApp();
  saveElsewhere(["laptop"]);
  await app.collapse("phone");
  await waitFor(() => expect(app.shown()).toEqual(["laptop", "phone"]));
  expect(entries[KEY].value).toEqual(["laptop", "phone"]);
});

it("keeps both changes when a refresh from before the other device's save is still running", async () => {
  const app = await openApp();
  vi.mocked(sdk.system.uiPreferences.list).mockImplementationOnce(() => new Promise(() => {}));
  app.refresh();
  saveElsewhere(["laptop"]);
  await app.collapse("phone");
  await waitFor(() => expect(entries[KEY].value).toEqual(["laptop", "phone"]));
  expect(app.shown()).toEqual(["laptop", "phone"]);
});

it("takes the server's value after losing twice", async () => {
  const app = await openApp();
  send.mockImplementation(async () => saveElsewhere(["laptop"]));
  await app.collapse("phone");
  await waitFor(() => expect(app.shown()).toEqual(["laptop"]));
  expect(send).toHaveBeenCalledTimes(2);
});

it("keeps the user's value when saving fails, and says so only once", async () => {
  const toast = vi.spyOn(appToast, "error");
  const app = await openApp();
  send.mockRejectedValue(new Error("Offline"));
  await app.collapse("a");
  await app.collapse("b");
  expect(app.shown()).toEqual(["a", "b"]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(toast.mock.calls).toEqual([["Couldn’t sync preferences", { description: "Offline" }]]);
});

it("sends a change whose save failed again once another setting is saved", async () => {
  const app = await openApp();
  send.mockRejectedValueOnce(new Error("Offline"));
  await app.collapse("a");
  await app.sort();
  await waitFor(() => expect(entries[KEY]).toEqual({ value: ["a"], revision: 1 }));
  expect(app.shown()).toEqual(["a"]);
});

it("keeps a saved change when a read from before it answers late", async () => {
  const app = await openApp();
  const old = { preferences: structuredClone(entries) };
  let answer = () => {};
  vi.mocked(sdk.system.uiPreferences.list).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(old))));
  app.refresh();
  await app.collapse("a");
  await act(async () => answer());
  await app.collapse("b");
  await waitFor(() => expect(entries[KEY]).toEqual({ value: ["a", "b"], revision: 2 }));
  expect(app.shown()).toEqual(["a", "b"]);
  // No third try: the next save knew the newest revision.
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  { server: "nobody saved yet", saved: false, result: ["old"] },
  { server: "another device saved", saved: true, result: ["laptop"] },
])("moves an old value on this device up only if $server", async ({ saved, result }) => {
  localStorage.setItem(`bb.${KEY}`, '["old"]');
  if (saved) saveElsewhere(["laptop"]);
  const app = await openApp();
  await waitFor(() => expect(entries[KEY]).toEqual({ value: result, revision: 1 }));
  expect(app.shown()).toEqual(result);
  await waitFor(() => expect(localStorage.getItem(`bb.${KEY}`)).toBeNull());
});
