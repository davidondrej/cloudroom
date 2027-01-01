// @vitest-environment jsdom
import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markMacOff } from "@/cloud/cloud-mode";
import { AppErrorBoundary, reloadForMissingCode } from "./AppErrorBoundary";

afterEach(() => {
  vi.restoreAllMocks();
});

function mountRoot(): {
  container: HTMLDivElement;
  render: (node: React.ReactNode) => void;
  dispose: () => void;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container, {
    onUncaughtError: (error) => {
      throw error;
    },
  });
  return {
    container,
    render: (node) => act(() => root.render(node)),
    dispose: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("AppErrorBoundary", () => {
  it("replaces a crashed tree with a recovery screen", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { container, render, dispose } = mountRoot();

    function Boom(): never {
      throw new Error("render exploded");
    }
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );

    expect(container.textContent).toContain("Cloudroom hit an error and stopped");
    expect(container.querySelector("button")?.textContent).toBe("Reload Cloudroom");
    expect(container.textContent).toContain("render exploded");
    dispose();
  });

  it("catches the commit-phase removeChild failure instead of blanking the root", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { container, render, dispose } = mountRoot();

    function Tree({ mounted }: { mounted: boolean }) {
      return <div>{mounted ? <p data-moved="">body</p> : null}</div>;
    }
    render(
      <AppErrorBoundary>
        <Tree mounted />
      </AppErrorBoundary>,
    );
    const moved = container.querySelector("[data-moved]");
    expect(moved).not.toBeNull();
    document.createElement("section").appendChild(moved!);

    render(
      <AppErrorBoundary>
        <Tree mounted={false} />
      </AppErrorBoundary>,
    );

    expect(container.textContent).toContain("Cloudroom hit an error and stopped");
    dispose();
  });

  it("reloads a desktop screen whose chunk is missing, within the preload handler's limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reload = vi.fn();
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, reload });
    sessionStorage.clear();
    const container = document.createElement("div");
    const Screen = lazy(() =>
      Promise.reject(
        new TypeError(
          "Failed to fetch dynamically imported module: http://localhost:4100/assets/SettingsView-old.js",
        ),
      ),
    );
    const show = async () => {
      const root = createRoot(container);
      await act(async () =>
        root.render(
          <AppErrorBoundary>
            <Suspense fallback={null}>
              <Screen />
            </Suspense>
          </AppErrorBoundary>,
        ),
      );
      return root;
    };

    // The preload handler just reloaded (after its short backoff), so the boundary must not reload again.
    vi.useFakeTimers();
    try {
      reloadForMissingCode();
      expect(reload).not.toHaveBeenCalled();
      vi.advanceTimersByTime(600);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    let root = await show();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Couldn't load this screen");
    expect(container.textContent).not.toContain("Error details");
    expect(
      container.querySelector('[data-app-error-boundary="true"]'),
    ).not.toBeNull();

    // Back to threads reloads immediately at "/" so the desktop navigation guard allows it.
    window.history.pushState(null, "", "/settings");
    const back = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Back to threads",
    );
    act(() => back?.click());
    expect(document.location.pathname).toBe("/");
    expect(reload).toHaveBeenCalledTimes(2);
    expect(assign).not.toHaveBeenCalled();
    act(() => root.unmount());

    // A minute later, an import error that reaches React reloads by itself after the short delay.
    vi.useFakeTimers();
    try {
      sessionStorage.setItem(
        "cloudroom:chunk-reload",
        String(Date.now() - 60_000),
      );
      root = await show();
      vi.advanceTimersByTime(600);
      expect(reload).toHaveBeenCalledTimes(3);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
    vi.unstubAllGlobals();
  });

  it("drops the saved code before reloading when a saved chunk doesn't fit the build, but never offline", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let reloaded = Promise.withResolvers<void>();
    const reload = vi.fn(() => reloaded.resolve());
    vi.stubGlobal("location", { ...window.location, reload });
    const dropped: string[] = [];
    vi.stubGlobal("caches", {
      delete: async (name: string) => dropped.push(name),
      open: async (name: string) => ({
        delete: async (key: string) => dropped.push(`${name}${key}`),
      }),
    });
    const update = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: { getRegistration: async () => ({ update }) },
    });
    sessionStorage.clear();
    const container = document.createElement("div");
    const Screen = lazy(() =>
      Promise.reject(
        new SyntaxError("Importing binding name 'a' is not found."),
      ),
    );
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <AppErrorBoundary>
          <Suspense fallback={null}>
            <Screen />
          </Suspense>
        </AppErrorBoundary>,
      ),
    );
    await reloaded.promise;
    expect(reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Couldn't load this screen");
    // Only the app's files, plugin bundles and saved page: saved answers and the Mac marker stay.
    expect(dropped.sort()).toEqual([
      "cloudroom-assets",
      "cloudroom-plugins",
      "cloudroom-shell/",
    ]);
    expect(update).toHaveBeenCalledTimes(1);

    // The Reload button drops them again without the limit; offline it only reloads.
    dropped.length = 0;
    reloaded = Promise.withResolvers<void>();
    const button = () =>
      [...container.querySelectorAll("button")].find(
        (b) => b.textContent === "Reload Cloudroom",
      );
    act(() => button()?.click());
    await reloaded.promise;
    expect(reload).toHaveBeenCalledTimes(2);
    expect(dropped).toHaveLength(3);
    dropped.length = 0;
    vi.stubGlobal("navigator", { onLine: false });
    act(() => button()?.click());
    expect(reload).toHaveBeenCalledTimes(3);
    expect(dropped).toEqual([]);
    // With the Mac off only the app's files can come back: plugin bundles and the saved page stay.
    vi.stubGlobal("navigator", { onLine: true });
    markMacOff();
    reloaded = Promise.withResolvers<void>();
    act(() => button()?.click());
    await reloaded.promise;
    expect(dropped).toEqual(["cloudroom-assets"]);
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
});
