import { useInsertionEffect } from "react";

const SHEET_MARKER = "data-room-plugin-css";
const PRELOAD_MARKER = "data-room-plugin-css-preload";
/** Going to another page of the plugin must not flash unstyled. */
const RELEASE_GRACE_MS = 1_500;

interface PluginCss {
  url: string | null;
  users: number;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  /** The sheet that styles the plugin now. */
  sheet: HTMLLinkElement | null;
  /** The sheet of a new URL. It replaces `sheet` once it has loaded. */
  incoming: HTMLLinkElement | null;
  preload: HTMLLinkElement | null;
  /** The browser has this URL's sheet by now: no need to preload it again. */
  loaded: boolean;
}

const cssByPlugin = new Map<string, PluginCss>();

function cssOf(pluginId: string): PluginCss {
  const known = cssByPlugin.get(pluginId);
  if (known !== undefined) return known;
  const css: PluginCss = {
    url: null,
    users: 0,
    graceTimer: undefined,
    sheet: null,
    incoming: null,
    preload: null,
    loaded: false,
  };
  cssByPlugin.set(pluginId, css);
  return css;
}

function drop(
  css: PluginCss,
  ...parts: ("sheet" | "incoming" | "preload")[]
): void {
  for (const part of parts) {
    css[part]?.remove();
    css[part] = null;
  }
}

/** Adds a link for the current URL. Only a link that is still in use counts. */
function request(
  pluginId: string,
  css: PluginCss,
  part: "incoming" | "preload",
  url: string,
): void {
  const link = document.createElement("link");
  if (part === "incoming") {
    link.rel = "stylesheet";
    link.setAttribute(SHEET_MARKER, pluginId);
  } else {
    link.rel = "preload";
    link.as = "style";
    link.fetchPriority = "low";
    link.setAttribute(PRELOAD_MARKER, pluginId);
  }
  link.href = url;
  css[part] = link;
  link.addEventListener("load", () => {
    if (css[part] !== link) return;
    css.loaded = true;
    if (part === "preload") return drop(css, "preload");
    drop(css, "sheet");
    css.sheet = link;
    css.incoming = null;
  });
  link.addEventListener("error", () => {
    if (css[part] !== link) return;
    drop(css, part);
    css.loaded = false;
    console.warn(
      `Cloudroom plugin "${pluginId}": failed to load stylesheet ${url}`,
    );
  });
  document.head.append(link);
}

function switchOn(pluginId: string, css: PluginCss, url: string): void {
  drop(css, "preload");
  if (css.incoming?.getAttribute("href") === url) return;
  drop(css, "incoming");
  if (css.sheet?.getAttribute("href") !== url) {
    request(pluginId, css, "incoming", url);
  }
}

function switchOff(pluginId: string, css: PluginCss): void {
  clearTimeout(css.graceTimer);
  css.graceTimer = undefined;
  drop(css, "sheet", "incoming", "preload");
  if (css.url !== null && !css.loaded) {
    request(pluginId, css, "preload", css.url);
  }
}

export function applyPluginCss(pluginId: string, url: string | null): void {
  const css = cssOf(pluginId);
  // Applying the same URL again retries a load that failed.
  if (css.url === url && (css.loaded || css.incoming || css.preload)) return;
  css.url = url;
  css.loaded = false;
  if (url !== null && css.users > 0) switchOn(pluginId, css, url);
  else switchOff(pluginId, css);
}

/** Switches the plugin's stylesheet on until the returned release is called. */
export function retainPluginCss(pluginId: string): () => void {
  const css = cssOf(pluginId);
  css.users += 1;
  clearTimeout(css.graceTimer);
  css.graceTimer = undefined;
  if (css.url !== null) switchOn(pluginId, css, css.url);
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    css.users -= 1;
    if (css.users > 0) return;
    css.graceTimer = setTimeout(
      () => switchOff(pluginId, css),
      RELEASE_GRACE_MS,
    );
  };
}

/** An insertion effect, so the sheet is in the page before the first paint. */
export function usePluginCss(pluginId: string | null): void {
  useInsertionEffect(
    () => (pluginId === null ? undefined : retainPluginCss(pluginId)),
    [pluginId],
  );
}

export function resetPluginCssForTest(): void {
  for (const css of cssByPlugin.values()) clearTimeout(css.graceTimer);
  cssByPlugin.clear();
  for (const link of document.querySelectorAll(
    `link[${SHEET_MARKER}], link[${PRELOAD_MARKER}]`,
  )) {
    link.remove();
  }
}
