import { afterEach, describe, expect, it, vi } from "vitest";
import * as react from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as clsx from "@cloudroom/shared-ui/lib/clsx";
import { cva, cx } from "@cloudroom/shared-ui/lib/cva";
import * as radixAlertDialog from "@cloudroom/shared-ui/lib/alert-dialog-primitive";
import * as radixTooltip from "@cloudroom/shared-ui/lib/tooltip-primitive";
import * as sonner from "@cloudroom/shared-ui/lib/sonner";
import * as tailwindMerge from "@cloudroom/shared-ui/lib/tailwind-merge";
import * as vaul from "@cloudroom/shared-ui/lib/vaul";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  createPluginFrontendPageLifecycle,
  installPluginRuntime,
  loadPluginFrontends,
  type PluginFrontendCandidate,
} from "./plugin-frontend";
import { pluginSdkAppImplementation } from "./plugin-sdk-app-impl";

function candidate(
  pluginId: string,
  overrides: Partial<PluginFrontendCandidate["bundle"]> = {},
): PluginFrontendCandidate {
  return {
    pluginId,
    bundle: {
      jsUrl: `/api/v1/plugins/${pluginId}/assets/app.js?h=abc123`,
      cssUrl: `/api/v1/plugins/${pluginId}/assets/app.css?h=abc123`,
      jsBytes: 1_000,
      hash: "abc123",
      sdkMajor: 0,
      sdkVersion: "0.1.0",
      compatible: true,
      ...overrides,
    },
  };
}

describe("loadPluginFrontends", () => {
  it("imports each compatible bundle, links its CSS, and keeps the module namespace", async () => {
    const moduleA = { default: { kind: "plugin-app" } };
    const moduleB = { default: { kind: "other-app" } };
    const importModule = vi
      .fn()
      .mockImplementation(async (url: string) =>
        url.includes("/plugins/a/") ? moduleA : moduleB,
      );
    const injectCss = vi.fn();

    const records = await loadPluginFrontends(
      [candidate("a"), candidate("b", { cssUrl: null })],
      { importModule, injectCss, warn: vi.fn() },
    );

    expect(records.get("a")).toEqual({
      pluginId: "a",
      status: "loaded",
      module: moduleA,
    });
    expect(records.get("b")).toEqual({
      pluginId: "b",
      status: "loaded",
      module: moduleB,
    });
    expect(importModule).toHaveBeenCalledWith(
      "/api/v1/plugins/a/assets/app.js?h=abc123",
    );
    expect(injectCss).toHaveBeenCalledTimes(1);
    expect(injectCss).toHaveBeenCalledWith(
      "a",
      "/api/v1/plugins/a/assets/app.css?h=abc123",
    );
  });

  it("contains an import failure to its own plugin", async () => {
    const good = { default: {} };
    const importModule = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/plugins/broken/")) {
        throw new Error("SyntaxError: unexpected token");
      }
      return good;
    });
    const warn = vi.fn();

    const records = await loadPluginFrontends(
      [candidate("broken"), candidate("fine", { cssUrl: null })],
      { importModule, injectCss: vi.fn(), warn },
    );

    expect(records.get("broken")).toEqual({
      pluginId: "broken",
      status: "failed",
      error: "SyntaxError: unexpected token",
    });
    expect(records.get("fine")).toEqual({
      pluginId: "fine",
      status: "loaded",
      module: good,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[plugin:broken] frontend bundle failed to load"),
    );
  });

  it("records a bundle that evaluates to a non-module as failed", async () => {
    const records = await loadPluginFrontends(
      [candidate("odd", { cssUrl: null })],
      {
        importModule: async () => undefined,
        injectCss: vi.fn(),
        warn: vi.fn(),
      },
    );
    expect(records.get("odd")).toMatchObject({
      status: "failed",
      error: expect.stringContaining("module namespace"),
    });
  });

  it("skips incompatible bundles with a needs-update record and a warning", async () => {
    const importModule = vi.fn();
    const warn = vi.fn();

    const records = await loadPluginFrontends(
      [
        candidate("stale", {
          compatible: false,
          sdkMajor: 9,
          sdkVersion: "9.2.0",
        }),
      ],
      { importModule, injectCss: vi.fn(), warn },
    );

    expect(records.get("stale")).toEqual({
      pluginId: "stale",
      status: "needs-update",
      sdkMajor: 9,
      sdkVersion: "9.2.0",
    });
    expect(importModule).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("[plugin:stale]"),
    );
  });
});

describe("installPluginRuntime", () => {
  type RuntimeHost = typeof globalThis & { __bbPluginRuntime?: unknown };

  afterEach(() => {
    delete (globalThis as RuntimeHost).__bbPluginRuntime;
  });

  it("exposes the app's own runtime modules on every shim slot, exactly once", () => {
    installPluginRuntime();
    const runtime = (globalThis as RuntimeHost).__bbPluginRuntime as Record<
      string,
      unknown
    >;
    expect(Object.keys(runtime).sort()).toEqual([
      "browserDimming",
      "classVarianceAuthority",
      "clsx",
      "jsxDevRuntime",
      "jsxRuntime",
      "pierreDiffs",
      "pierreDiffsReact",
      "pluginSdkApp",
      "questionFormHost",
      "radixAlertDialog",
      "radixContextMenu",
      "radixDialog",
      "radixDropdownMenu",
      "radixHoverCard",
      "radixMenubar",
      "radixNavigationMenu",
      "radixPopover",
      "radixSelect",
      "radixTooltip",
      "react",
      "reactDom",
      "reactDomClient",
      "sharedUiIcon",
      "sonner",
      "tailwindMerge",
      "vaul",
    ]);
    expect(runtime.clsx).toBe(clsx);
    expect(Object.keys(runtime.clsx as Record<string, unknown>).sort()).toEqual(
      ["clsx", "default"],
    );
    expect((runtime.clsx as { default: unknown }).default).toBe(clsx.clsx);
    expect((runtime.clsx as { clsx: unknown }).clsx).toBe(clsx.clsx);
    expect(
      runtime.classVarianceAuthority as { cva: unknown; cx: unknown },
    ).toMatchObject({ cva, cx });
    expect((runtime.classVarianceAuthority as { cx: unknown }).cx).toBe(
      clsx.clsx,
    );
    expect(runtime.radixAlertDialog).toBe(radixAlertDialog);
    expect(
      Object.keys(runtime.radixAlertDialog as Record<string, unknown>).sort(),
    ).toEqual([
      "Action",
      "AlertDialog",
      "AlertDialogAction",
      "AlertDialogCancel",
      "AlertDialogContent",
      "AlertDialogDescription",
      "AlertDialogOverlay",
      "AlertDialogPortal",
      "AlertDialogTitle",
      "AlertDialogTrigger",
      "Cancel",
      "Content",
      "Description",
      "Overlay",
      "Portal",
      "Root",
      "Title",
      "Trigger",
      "createAlertDialogScope",
    ]);
    expect(runtime.radixTooltip).toBe(radixTooltip);
    expect(
      Object.keys(runtime.radixTooltip as Record<string, unknown>).sort(),
    ).toEqual([
      "Arrow",
      "Content",
      "Portal",
      "Provider",
      "Root",
      "Tooltip",
      "TooltipArrow",
      "TooltipContent",
      "TooltipPortal",
      "TooltipProvider",
      "TooltipTrigger",
      "Trigger",
      "createTooltipScope",
    ]);
    expect(runtime.vaul).toBe(vaul);
    expect(Object.keys(runtime.vaul as Record<string, unknown>).sort()).toEqual(
      [
        "Content",
        "Drawer",
        "Handle",
        "NestedRoot",
        "Overlay",
        "Portal",
        "Root",
      ],
    );
    expect(
      Object.keys(
        (runtime.vaul as { Drawer: Record<string, unknown> }).Drawer,
      ).sort(),
    ).toEqual([
      "Close",
      "Content",
      "Description",
      "Handle",
      "NestedRoot",
      "Overlay",
      "Portal",
      "Root",
      "Title",
      "Trigger",
    ]);
    const sonnerSlot = runtime.sonner as Record<string, unknown>;
    expect(Object.keys(sonnerSlot).sort()).toEqual([
      "Toaster",
      "toast",
      "useSonner",
    ]);
    expect(sonnerSlot.Toaster).toBe(sonner.Toaster);
    expect(sonnerSlot.useSonner).toBe(sonner.useSonner);
    expect(
      Object.keys(sonnerSlot.toast as Record<string, unknown>).sort(),
    ).toEqual(Object.keys(sonner.toast).sort());
    expect(runtime.tailwindMerge).toBe(tailwindMerge);
    expect(
      Object.keys(runtime.tailwindMerge as Record<string, unknown>).sort(),
    ).toEqual([
      "createTailwindMerge",
      "extendTailwindMerge",
      "fromTheme",
      "getDefaultConfig",
      "mergeConfigs",
      "twJoin",
      "twMerge",
      "validators",
    ]);
    expect(
      (
        runtime.tailwindMerge as { twMerge: (...args: string[]) => string }
      ).twMerge("px-2 py-1 px-4"),
    ).toBe("py-1 px-4");
    expect((runtime.sharedUiIcon as { Icon: unknown }).Icon).toBe(Icon);
    expect((runtime.react as { useState: unknown }).useState).toBe(
      react.useState,
    );
    expect((runtime.jsxRuntime as { jsx: unknown }).jsx).toBe(jsxRuntime.jsx);
    expect(runtime.pluginSdkApp).toBe(pluginSdkAppImplementation);

    installPluginRuntime();
    expect((globalThis as RuntimeHost).__bbPluginRuntime).toBe(runtime);
  });

  it("hands plugins every @pierre/diffs/react export, with the diff components gated", async () => {
    installPluginRuntime();
    const runtime = (globalThis as RuntimeHost).__bbPluginRuntime as Record<
      string,
      unknown
    >;
    const pierreDiffsReact = await import("@pierre/diffs/react");
    const slot = runtime.pierreDiffsReact as Record<string, unknown>;
    expect(Object.keys(slot).sort()).toEqual(
      Object.keys(pierreDiffsReact).sort(),
    );
    expect(slot.useVirtualizer).toBe(pierreDiffsReact.useVirtualizer);
    expect(slot.WorkerPoolContext).toBe(pierreDiffsReact.WorkerPoolContext);
    expect(slot.FileDiff).not.toBe(pierreDiffsReact.FileDiff);
    expect(slot.File).not.toBe(pierreDiffsReact.File);
  });
});

describe("createPluginFrontendPageLifecycle", () => {
  function createDeps() {
    return {
      restore: vi.fn(),
      teardown: vi.fn(),
    };
  }

  it("keeps frontends mounted when the page enters the back/forward cache", () => {
    const deps = createDeps();
    const lifecycle = createPluginFrontendPageLifecycle(deps);
    lifecycle.onPageHide({ persisted: true });
    expect(deps.teardown).not.toHaveBeenCalled();

    lifecycle.onPageShow({ persisted: true });
    expect(deps.restore).toHaveBeenCalledTimes(1);
  });

  it("tears down on a real unload and delegates a later persisted restore", () => {
    const deps = createDeps();
    const lifecycle = createPluginFrontendPageLifecycle(deps);
    lifecycle.onPageHide({ persisted: false });
    expect(deps.teardown).toHaveBeenCalledTimes(1);

    lifecycle.onPageShow({ persisted: true });
    expect(deps.restore).toHaveBeenCalledTimes(1);
  });

  it("ignores the initial (non-persisted) pageshow", () => {
    const deps = createDeps();
    createPluginFrontendPageLifecycle(deps).onPageShow({ persisted: false });
    expect(deps.restore).not.toHaveBeenCalled();
  });
});
