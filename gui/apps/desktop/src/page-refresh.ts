// Shows the agent's changes on the user's own site without a reload by hand (docs/scopes/page-tools.md).
// It runs beside the page and compares the files the page loaded with what its server has now.
import { webFrame } from "electron";
import { isLoopbackHostname } from "./desktop-browser-policy.js";

/** Vite, webpack, Next.js and Bun swap new code into the open page. A refresh would only lose what the user did there. */
const UPDATES_ITSELF = `Object.keys(window).some((name) => /^(webpackHotUpdate|TURBOPACK_CHUNK_UPDATE)/.test(name)) ||
  performance.getEntriesByType("resource").some(({ name }) => name.startsWith(location.origin) && /\\/(@vite\\/client|_bun\\/)/.test(name))`;
/** The page and what it is made of. Never what its scripts asked for: asking again could do something. */
const PARTS = new Set(["navigation", "script", "link", "css", "img"]);
/** By then a clock on the page has moved, and a build has finished its file. */
const SETTLE_MS = 1_100;

type LoadedFile = PerformanceResourceTiming & { deliveryType?: string };
const entriesOf = (type: string) =>
  performance.getEntriesByType(type) as LoadedFile[];
/** Shown without asking the server, so it may be old. */
const isFromCache = (file: LoadedFile) => file.deliveryType === "cache";
/** The request never reached the app, so asking again is safe. */
const isDown = /^50[234]$/u.test(
  String(entriesOf("navigation")[0]?.responseStatus),
);
/** What each file said when the page loaded it. Null when it failed. */
const loaded = new Map<string, Promise<string | null>>();
/** Fields the user changed. */
const edited = new Set<HTMLInputElement>();
let isChecking = false;
let showNewer = () => {};

const words = (text: string) => text.split(/([\s"'<>?&=]+)/u);

async function read(url: string, cache: RequestCache): Promise<string | null> {
  try {
    const answer = await fetch(url, {
      cache,
      headers: { accept: "text/html,*/*" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) return null;
    // Without a date it is no file but made on request. It can say "Saved!" just once, so what it says from now on counts.
    if (cache === "force-cache" && !answer.headers.has("last-modified"))
      return await read(url, "no-cache");
    const file = await answer.blob();
    // A photo is new when its size is.
    return /^(image\/(?!svg)|font|audio|video)/u.test(file.type)
      ? String(file.size)
      : await file.text();
  } catch {
    return null;
  }
}

/** Also keeps what they said: the browser still has it. None for a bare answer like "Email sent", which could send it again. */
async function filesOfPage(): Promise<LoadedFile[]> {
  const isPage =
    document.contentType === "text/html" && document.querySelector("head > *");
  if (
    !isLoopbackHostname(location.hostname) ||
    !(isPage || isDown) ||
    (await webFrame.executeJavaScript(UPDATES_ITSELF).catch(() => true))
  )
    return [];
  const files = [...entriesOf("navigation"), ...entriesOf("resource")].filter(
    ({ initiatorType, name }) =>
      PARTS.has(initiatorType) && name.startsWith(`${location.origin}/`),
  );
  for (const { name, responseStatus } of files)
    if (!loaded.has(name))
      loaded.set(
        name,
        responseStatus >= 400
          ? Promise.resolve(null)
          : read(name, "force-cache"),
      );
  return files;
}

async function isNew(url: string): Promise<boolean> {
  const before = await loaded.get(url);
  const now = await read(url, "no-cache");
  if (now === null || now === before) return false;
  await new Promise((settled) => setTimeout(settled, SETTLE_MS));
  // More than once: a random quote can be the same twice by luck.
  const later = await Promise.all([1, 2, 3].map(() => read(url, "no-cache")));
  if (later.includes(null)) return false;
  if (typeof before !== "string" || later.every((text) => text === now))
    return true;
  // Some words are never the same twice, like a token or the time. Only the others count.
  const old = words(before);
  const all = [now, ...later].map((text) => words(text ?? ""));
  return (
    all.every(({ length }) => length === all[0]?.length) &&
    (old.length !== all[0]?.length ||
      old.some((word, at) =>
        all.every((text) => text[at] === all[0]?.[at] && text[at] !== word),
      ))
  );
}

/** Shows a newer page, if it works. One check at a time: a slow server needs its connections for the page. */
export async function check(only = (_file: LoadedFile) => true): Promise<void> {
  if (isChecking) return;
  isChecking = true;
  const files = (await filesOfPage()).filter(only).map(({ name }) => name);
  // The first new file is enough. A slow picture holds up nothing.
  const hasNew = await Promise.any(
    [...new Set(files)].map(
      async (url) => (await isNew(url)) || Promise.reject(new Error("same")),
    ),
  ).catch(() => false);
  if (hasNew && (await read(location.href, "no-cache")) !== null) showNewer();
  isChecking = false;
}

/** Whether the page still holds something the user filled in. */
export const hasInput = (): boolean =>
  [...edited].some(
    (field) => field.isConnected && (field.value ?? field.textContent),
  );

/** Checks old copies from the browser's cache, and for a minute a server that is down. The rest is up to the app. */
export function watchPage(show: () => void): void {
  showNewer = show;
  if (isDown)
    for (const seconds of [2, 5, 10, 20, 40, 60])
      setTimeout(check, seconds * 1000);
  window.addEventListener("DOMContentLoaded", () => void filesOfPage());
  window.addEventListener("load", async () => {
    if ((await filesOfPage()).some(isFromCache))
      setTimeout(check, 500, isFromCache);
  });
  window.addEventListener(
    "input",
    (event) => {
      const field = event.composedPath()[0] as HTMLInputElement;
      // A switch or a filter outside a form is no work to lose.
      if (event.isTrusted && (event instanceof InputEvent || field.form))
        edited.add(field);
    },
    true,
  );
}
