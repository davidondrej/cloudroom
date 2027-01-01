// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_STORAGE_KEY } from "./hooks/useTheme";
import {
  APP_THEME_CSS_STORAGE_KEY,
  applyAppThemeCss,
  applyCachedAppThemeCss,
} from "@/lib/theme/app-theme";

const indexHtml = readFileSync(
  resolve(import.meta.dirname, "../index.html"),
  "utf8",
);

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const scriptRe = /<script(?![^>]*\btype="module")[^>]*>([\s\S]*?)<\/script>/g;
  for (const match of html.matchAll(scriptRe)) {
    scripts.push(match[1].replaceAll("%MODE%", "test"));
  }
  return scripts;
}

function installDocument(html: string): void {
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/g, "");
  const inner = withoutScripts
    .replace(/^[\s\S]*?<html[^>]*>/, "")
    .replace(/<\/html>[\s\S]*$/, "");
  document.documentElement.innerHTML = inner;
  document.documentElement.className = "room-app-shell-root";
}

function runInlineScripts(): void {
  for (const script of extractInlineScripts(indexHtml)) {
    new Function(script)();
  }
}

function stubPrefersDark(matches: boolean): void {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query === "(prefers-color-scheme: dark)" ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

describe("index.html pre-paint script", () => {
  beforeEach(() => {
    localStorage.clear();
    installDocument(indexHtml);
    stubPrefersDark(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = "";
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("extracts the four inline scripts from index.html", () => {
    expect(extractInlineScripts(indexHtml)).toHaveLength(4);
  });

  it("adds the dark class before paint when the stored preference is dark", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    runInlineScripts();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe("#101010");
  });

  it("follows the system scheme when no preference is stored", () => {
    stubPrefersDark(true);

    runInlineScripts();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("keeps the light palette when the stored preference is light on a dark system", () => {
    stubPrefersDark(true);
    localStorage.setItem(THEME_STORAGE_KEY, "light");

    runInlineScripts();

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe("#f4f4f4");
  });

  it("injects the palette CSS cached by applyAppThemeCss as the last head style", () => {
    const css = ":root { --canvas: oklch(0.3 0.02 250); }";
    applyAppThemeCss(css);
    document.getElementById("room-app-theme")?.remove();
    expect(localStorage.getItem(APP_THEME_CSS_STORAGE_KEY)).toBe(css);

    runInlineScripts();

    const style = document.getElementById("room-app-theme");
    expect(style).toBeInstanceOf(HTMLStyleElement);
    expect(style?.textContent).toBe(css);
    expect(document.head.lastElementChild).toBe(style);
  });

  it("does not inject a palette element when no palette is cached", () => {
    runInlineScripts();

    expect(document.getElementById("room-app-theme")).toBeNull();
  });

  it("lets applyCachedAppThemeCss adopt the pre-paint element and keep it last", () => {
    const css = ".dark { --canvas: oklch(0.2 0.02 250); }";
    localStorage.setItem(APP_THEME_CSS_STORAGE_KEY, css);
    runInlineScripts();
    const devStyle = document.createElement("style");
    devStyle.setAttribute("data-vite-dev-id", "app.css");
    document.head.appendChild(devStyle);

    applyCachedAppThemeCss();

    const styles = document.querySelectorAll("#room-app-theme");
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toBe(css);
    expect(document.head.lastElementChild).toBe(styles[0]);
  });

  it("migrates legacy bb.* and bb-tasks:* keys once, overwriting stale values and clearing old failed-messages", () => {
    localStorage.setItem("room.root-compose.project-id", "proj_stale");
    localStorage.setItem("bb.root-compose.project-id", "proj_fresh");
    localStorage.setItem("bb-tasks:view", "list");
    localStorage.setItem("room.theme", "dark");
    localStorage.setItem("room.failed-messages:zombie:1", '{"text":"old"}');
    localStorage.setItem("bb.failed-messages:live:2", '{"text":"fresh"}');

    runInlineScripts();

    expect(localStorage.getItem("room.root-compose.project-id")).toBe("proj_fresh");
    expect(localStorage.getItem("bb.root-compose.project-id")).toBeNull();
    expect(localStorage.getItem("room-tasks:view")).toBe("list");
    expect(localStorage.getItem("bb-tasks:view")).toBeNull();
    expect(localStorage.getItem("room.theme")).toBe("dark");
    expect(localStorage.getItem("room.failed-messages:zombie:1")).toBeNull();
    expect(localStorage.getItem("room.failed-messages:live:2")).toBe('{"text":"fresh"}');
    expect(localStorage.getItem("room.storageMigrated.v1")).toBe("1");

    // Second run is a no-op and preserves third-party bb.* keys.
    localStorage.setItem("bb.third-party.pref", "keep");
    runInlineScripts();
    expect(localStorage.getItem("bb.third-party.pref")).toBe("keep");
  });

  it("continues migrating remaining keys and sets the flag when one key hits quota", () => {
    localStorage.setItem("bb.big-cache", "x");
    localStorage.setItem("bb.root-compose.project-id", "proj_1");
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "room.big-cache") throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });

    runInlineScripts();

    expect(localStorage.getItem("bb.big-cache")).toBeNull();
    expect(localStorage.getItem("room.root-compose.project-id")).toBe("proj_1");
    expect(localStorage.getItem("room.storageMigrated.v1")).toBe("1");
  });

  it("drops the saved code and reloads once when a module doesn't fit before React mounts", async () => {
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
    sessionStorage.clear();
    runInlineScripts();
    const mismatch = () =>
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "SyntaxError: Importing binding name 'a' is not found.",
        }),
      );

    mismatch();
    await reloaded.promise;
    expect(dropped.sort()).toEqual([
      "cloudroom-assets",
      "cloudroom-plugins",
      "cloudroom-shell/",
    ]);
    // Within the minute it never starts again, and once React has mounted the boundary owns it.
    mismatch();
    sessionStorage.clear();
    document.getElementById("root")!.append(document.createElement("div"));
    mismatch();
    expect(dropped).toHaveLength(3);
    expect(reload).toHaveBeenCalledTimes(1);

    // On the relay's page for an asleep Mac only the app's files can come back: plugins and the saved page stay.
    dropped.length = 0;
    reloaded = Promise.withResolvers<void>();
    document.getElementById("root")!.replaceChildren();
    document.head.insertAdjacentHTML(
      "beforeend",
      '<meta name="cloudroom-mac-offline" content="1">',
    );
    mismatch();
    await reloaded.promise;
    expect(dropped).toEqual(["cloudroom-assets"]);
    vi.unstubAllGlobals();
  });

  it("catches failed asset script and stylesheet tags in capture phase", async () => {
    let reloaded = Promise.withResolvers<void>();
    const reload = vi.fn(() => reloaded.resolve());
    vi.stubGlobal("location", { ...window.location, reload });
    vi.stubGlobal("caches", undefined);
    sessionStorage.clear();
    runInlineScripts();

    // Deferred module script failure still recovers after DOMContentLoaded while #root is empty.
    document.dispatchEvent(new Event("DOMContentLoaded"));
    const script = document.createElement("script");
    script.src = `${window.location.origin}/assets/index-test.js`;
    document.head.appendChild(script);
    script.dispatchEvent(new Event("error", { bubbles: false }));
    await reloaded.promise;
    expect(reload).toHaveBeenCalledTimes(1);

    // Failed main stylesheet recovers even after React mounted into #root.
    sessionStorage.clear();
    document.getElementById("root")!.append(document.createElement("div"));
    reloaded = Promise.withResolvers<void>();
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `${window.location.origin}/assets/index-test.css`;
    document.head.appendChild(link);
    link.dispatchEvent(new Event("error", { bubbles: false }));
    await reloaded.promise;
    expect(reload).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});
