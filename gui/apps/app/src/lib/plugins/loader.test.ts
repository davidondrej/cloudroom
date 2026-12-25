// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  PluginAppSetup,
  PluginContentScriptContext,
} from "@cloudroom/plugin-sdk";
import { definePluginApp } from "./definition";
import {
  createPluginFrontendReconcileState,
  reconcilePluginFrontends,
  refreshPluginFrontends,
  startPluginFrontends,
} from "./loader";
import { getPluginThreadRowStatus } from "./row-status";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A page whose plugin list is `show("notes@1", …)`. `bundles` says what each file does when it is imported. */
function createPage(
  bundles: Record<string, PluginAppSetup | Promise<PluginAppSetup>>,
) {
  const state = createPluginFrontendReconcileState();
  const shown = new Set<string>();
  const applyCss = vi.fn();
  return {
    shown,
    applyCss,
    detailsOf: (pluginId: string) => state.diagnostics.get(pluginId),
    show: (...files: string[]) =>
      reconcilePluginFrontends(state, {
        fetchCandidates: async () =>
          files.map((file) => ({
            pluginId: file.replace(/@.*/u, ""),
            bundle: {
              jsUrl: file,
              cssUrl: null,
              jsBytes: 1,
              hash: file,
              compatible: true,
              sdkMajor: 0,
              sdkVersion: "0.1.0",
            },
          })),
        importModule: async (file) => {
          const setup = await bundles[file];
          if (setup === undefined) throw new Error("404");
          return { default: definePluginApp(setup) };
        },
        setRegistrations: (pluginId) => shown.add(pluginId),
        removeRegistrations: (pluginId) => shown.delete(pluginId),
        applyCss,
        retainCss: () => () => {},
        resetCrashedSlots() {},
        beginSlotBatch: () => () => {},
        routePluginId: () => null,
        warn() {},
      }),
  };
}

it("keeps a broken plugin away from the others", async () => {
  const page = createPage({
    "typo@1": () => {
      throw new Error("oops");
    },
    "stuck@1": (app) =>
      app.contentScripts.register({
        id: "main",
        mount: () => Promise.reject(new Error("no page")),
      }),
    "notes@1": () => {},
  });
  await page.show("missing@1", "typo@1", "stuck@1", "notes@1");

  expect([...page.shown]).toEqual(["notes"]);
  const failure = (id: string) => page.detailsOf(id)?.lastFailure;
  expect(failure("missing")).toMatchObject({ phase: "load", message: "404" });
  expect(failure("typo")).toMatchObject({ phase: "setup", message: "oops" });
  expect(failure("stuck")).toMatchObject({ phase: "mount", scriptId: "main" });
});

it("never shows an old version that arrives after the new one", async () => {
  const mountOld = vi.fn();
  const late = Promise.withResolvers<PluginAppSetup>();
  const page = createPage({
    "notes@1": late.promise,
    "notes@2": () => {},
  });
  const slow = page.show("notes@1");
  await page.show("notes@2");
  late.resolve((app) =>
    app.contentScripts.register({ id: "main", mount: mountOld }),
  );
  await slow;

  expect(mountOld).not.toHaveBeenCalled();
  expect(page.detailsOf("notes")?.active?.hash).toBe("notes@2");
});

it("hands an unchanged plugin's stylesheet over again, in case it failed to load", async () => {
  const page = createPage({ "notes@1": () => {} });
  await page.show("notes@1");
  await page.show("notes@1");
  expect(page.applyCss).toHaveBeenCalledTimes(2);
});

it("cleans up scripts newest first before the next version starts, also when one never ends", async () => {
  const log: string[] = [];
  const mark = { icon: "Clock", label: "Waiting" } as const;
  const script = (id: string) => ({
    id,
    mount(context: PluginContentScriptContext) {
      log.push(`+${id}`);
      context.experimental_setThreadRowStatus?.(` row-${id} `, mark);
      return () => {
        log.push(`-${id}`);
        return id === "b" ? new Promise<void>(() => {}) : undefined;
      };
    },
  });
  const page = createPage({
    "notes@1": ({ contentScripts }) => {
      contentScripts.register(script("a"));
      contentScripts.register(script("b"));
    },
    "notes@2": ({ contentScripts }) => contentScripts.register(script("c")),
  });
  await page.show("notes@1");
  await page.show("notes@1");
  const updating = page.show("notes@2");
  await vi.advanceTimersByTimeAsync(10_000);
  await updating;
  expect(log).toEqual(["+a", "+b", "-b", "-a", "+c"]);
  expect(page.detailsOf("notes")).toMatchObject({
    status: "active",
    lastFailure: { phase: "dispose", scriptId: "b" },
  });
  expect(getPluginThreadRowStatus("row-a")).toBeNull();
  expect(getPluginThreadRowStatus("row-c")).toMatchObject(mark);

  await page.show();
  expect(log.at(-1)).toBe("-c");
  expect(page.shown.size).toBe(0);
});

it("gives up on a slow script, and still cleans up what it returns later", async () => {
  const cleanup = vi.fn();
  const mounting = Promise.withResolvers<() => void>();
  const page = createPage({
    "notes@1": (app) =>
      app.contentScripts.register({
        id: "main",
        mount: () => mounting.promise,
      }),
  });
  const showing = page.show("notes@1");
  await vi.advanceTimersByTimeAsync(10_000);
  await showing;
  expect(page.shown.size).toBe(0);
  expect(page.detailsOf("notes")?.lastFailure?.message).toBe(
    "mount timed out after 10000ms",
  );

  mounting.resolve(cleanup);
  await vi.advanceTimersByTimeAsync(0);
  expect(cleanup).toHaveBeenCalledOnce();
});

it("reads the list once more after the first load, however many changes came in", async () => {
  const first = Promise.withResolvers<Response>();
  const fetch = vi
    .fn(async () => Response.json({ plugins: [] }))
    .mockReturnValueOnce(first.promise);
  vi.stubGlobal("fetch", fetch);
  const firstLoad = startPluginFrontends();
  for (let change = 0; change < 5; change++) {
    void refreshPluginFrontends();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(fetch).toHaveBeenCalledTimes(1);

  first.resolve(Response.json({ plugins: [] }));
  await firstLoad;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});
