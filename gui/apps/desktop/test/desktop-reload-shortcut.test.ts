import { describe, expect, it, vi } from "vitest";
import {
  reloadWhenRendererGone,
  resolveDesktopReloadShortcut,
} from "../src/desktop-reload-shortcut.js";

function input(
  overrides: Partial<Parameters<typeof resolveDesktopReloadShortcut>[0]> = {},
): Parameters<typeof resolveDesktopReloadShortcut>[0] {
  return {
    alt: false,
    control: false,
    isAutoRepeat: false,
    isComposing: false,
    key: "r",
    meta: true,
    shift: false,
    type: "keyDown",
    ...overrides,
  };
}

describe("resolveDesktopReloadShortcut", () => {
  it("maps Cmd+R and Cmd+Shift+R to reload actions", () => {
    expect(resolveDesktopReloadShortcut(input())).toBe("reload");
    expect(resolveDesktopReloadShortcut(input({ shift: true }))).toBe(
      "force-reload",
    );
  });

  it("ignores unrelated, repeated, and composing input", () => {
    expect(resolveDesktopReloadShortcut(input({ key: "x" }))).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ meta: false }))).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ alt: true }))).toBeNull();
    expect(
      resolveDesktopReloadShortcut(input({ isAutoRepeat: true })),
    ).toBeNull();
    expect(
      resolveDesktopReloadShortcut(input({ isComposing: true })),
    ).toBeNull();
    expect(resolveDesktopReloadShortcut(input({ type: "keyUp" }))).toBeNull();
  });
});

describe("reloadWhenRendererGone", () => {
  it("reloads a loaded page at most once a minute, never over a pending load", () => {
    const on: Record<string, (...args: never[]) => void> = {};
    const reload = vi.fn();
    let now = 0;
    let loading = false;
    reloadWhenRendererGone(
      {
        isDestroyed: () => false,
        webContents: {
          on: (name: string, listener: (...args: never[]) => void) =>
            (on[name] = listener),
          isLoading: () => loading,
          reload,
        },
      },
      { isQuitting: () => false, beforeReload: () => {}, now: () => now },
    );
    const load = () => on["did-finish-load"]!();
    const gone = (reason: string) =>
      (on["render-process-gone"] as (e: null, d: { reason: string }) => void)(
        null,
        { reason },
      );
    gone("crashed"); // never loaded
    load();
    on["did-navigate"]!();
    gone("oom"); // the next page hasn't finished loading
    load();
    gone("clean-exit");
    load();
    loading = true;
    gone("oom"); // a navigation is pending
    expect(reload).not.toHaveBeenCalled();
    loading = false;
    load();
    now = 30_000;
    gone("oom"); // the first crash reloads right away
    expect(reload).toHaveBeenCalledTimes(1);
    load();
    now = 80_000;
    gone("killed"); // within a minute of that recovery
    expect(reload).toHaveBeenCalledTimes(1);
    load();
    now = 100_000;
    gone("crashed");
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
