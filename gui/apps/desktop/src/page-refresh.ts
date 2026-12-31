// Shows the agent's changes on the user's own site without a reload by hand (docs/scopes/page-tools.md).
// It runs beside the page and compares the files the page loaded with what its server has now.
import { webFrame } from "electron";
import { isLoopbackHostname } from "./desktop-browser-policy.js";

/** Vite, webpack, Next.js and Bun swap new code into the open page. A refresh would only lose what the user did there. */
const UPDATES_ITSELF = `Object.keys(window).some((name) => /^(webpackHotUpdate|TURBOPACK_CHUNK_UPDATE)/.test(name)) ||
  performance.getEntriesByType("resource").some(({ name }) => name.startsWith(location.origin) && /\\/(@vite\\/client|_bun\\/)/.test(name))`;
/** What a page is made of. Never what its scripts asked for: asking again could do something. */
const PARTS = new Set(["script", "link", "css", "img"]);
/** By then a clock on the page has moved, and a build has finished its file. */
const SETTLE_MS = 1_100;

type LoadedFile = PerformanceResourceTiming & { deliveryType?: string };
/** Shown without asking the server, so it may be old. */
const isFromCache = (file?: LoadedFile) => file?.deliveryType === "cache";
/** Asked each time: the browser fills it in while the page loads. */
const visit = () =>
  (performance.getEntriesByType("navigation") as LoadedFile[])[0];
/** What the page loaded from. An app may change its address later. */
const address = location.href.replace(/#.*$/u, "");
/** What each file said when the page loaded it. Null when it failed. */
const loaded = new Map<string, Promise<string | null>>();
let typedIn: EventTarget | undefined;

const words = (text: string) => text.split(/([\s"'<>?&=]+)/u);

async function read(url: string, cache: RequestCache): Promise<string | null> {
  try {
    const answer = await fetch(url, {
      cache,
      headers: { accept: "text/html,*/*" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) return null;
    const file = await answer.blob();
    // A photo is new when its size is.
    return /^(image\/(?!svg)|font|audio|video)/u.test(file.type)
      ? String(file.size)
      : await file.text();
  } catch {
    return null;
  }
}

const partsOfPage = () =>
  (performance.getEntriesByType("resource") as LoadedFile[]).filter(
    ({ initiatorType, name }) =>
      PARTS.has(initiatorType) && name.startsWith(`${location.origin}/`),
  );

/** Keeps what the page loaded. Returns the files to compare: none for a bare answer like "Email sent". */
async function remember(): Promise<string[]> {
  if (
    !isLoopbackHostname(location.hostname) ||
    document.contentType !== "text/html" ||
    !document.querySelector("head > *, body > *") ||
    (await webFrame.executeJavaScript(UPDATES_ITSELF))
  )
    return [];
  const keep = (url: string, cache: RequestCache) => {
    if (!loaded.has(url)) loaded.set(url, read(url, cache));
  };
  // A server says "Saved!" only once, so what it says from now on is what counts.
  keep(address, isFromCache(visit()) ? "force-cache" : "no-cache");
  for (const { name } of partsOfPage()) keep(name, "force-cache");
  return [...loaded.keys()];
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

/** Whether the server has a newer page, and that page works. */
export async function isOutdated(): Promise<boolean> {
  const changes = await Promise.all((await remember()).map(isNew));
  return (
    changes.includes(true) && (await read(location.href, "no-cache")) !== null
  );
}

/** Whether the page still holds something the user typed. */
export function hasTyping(): boolean {
  const field = typedIn as HTMLInputElement | undefined;
  return field?.isConnected === true && !!(field.value ?? field.textContent);
}

/** Checks when the browser showed old copies, and for a minute when the server failed. The rest is up to the app. */
export function watchPage(check: () => void): void {
  const status = visit()?.responseStatus ?? 0;
  if (status >= 400) loaded.set(address, Promise.resolve(null));
  if (status >= 500)
    for (const seconds of [2, 4, 8, 16, 32]) setTimeout(check, seconds * 1000);
  window.addEventListener("load", async () => {
    await remember();
    if ([visit(), ...partsOfPage()].some(isFromCache)) setTimeout(check, 500);
  });
  window.addEventListener(
    "input",
    (event) => {
      if (event.isTrusted && event instanceof InputEvent)
        [typedIn] = event.composedPath();
    },
    true,
  );
}
