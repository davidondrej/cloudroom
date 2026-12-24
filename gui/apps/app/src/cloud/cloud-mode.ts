import { COMPUTER } from "@cloudroom/domain";
import { isVoiceInputBusy } from "@/lib/voice-recording-backup";
import { wsManager } from "@/lib/net/socket";

import { isPhoneApp } from "./phone-relay";

export { isPhoneApp, isPhoneRelay } from "./phone-relay";

export async function openMacOnPhone(handle: string): Promise<void> {
  const response = await fetch("/__mac", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle }),
  });
  if (!response.ok) throw new Error(`Couldn't open that ${COMPUTER}.`);
  window.location.reload();
}

/**
 * A phone's own Sign out, with its Mac on or off: the relay ends this phone's sign-in and its port shares and closes
 * their connections. Never the Mac's desktop sign-out, which would sign the Mac out. Then the page goes to sign-in.
 */
export async function signOutPhone(): Promise<void> {
  // This phone's push subscriptions go first, while the sign-in they're bound to still holds (best effort, 3 s at most:
  // a push to a signed-out phone deletes its row anyway).
  await fetch("/__cloud/push", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "signout" }), signal: AbortSignal.timeout(3000) }).catch(() => undefined);
  const response = await fetch("/__signout", { method: "POST" });
  if (!response.ok) throw new Error("Couldn't sign out. Try again.");
  // The account's saved answers and plugins go now, as the service worker's 401 purge does, so none stay readable
  // offline after sign-out. So do the saved sidebar and drafts in this page's storage.
  try {
    localStorage.clear();
  } catch {
    // Storage denied: nothing was saved.
  }
  try {
    for (const name of await caches.keys())
      if (name.startsWith(`${SAVED_API}:`) || name === "cloudroom-plugins") await caches.delete(name);
    await (await caches.open(SHELL)).delete(MAC_KEY);
  } catch {
    // No cache storage here: nothing was saved.
  }
  setTimeout(() => window.location.replace("/"), 100);
}

export const SAVED_API = "cloudroom-api";
const SHELL = "cloudroom-shell";
const MAC_KEY = "/__cloudroom-mac";
// Above the relay's 8 s GAP_HOLD_MS so a brief tunnel reconnect doesn't falsely flip to Mac-off mode.
const PROBE_TIMEOUT_MS = 9_500;
const SAVE_AFTER_MS = 5000;
const CONFIRM_OFFLINE_MS = 5000;
const EXPLICIT_OFFLINE_CONFIRM_MS = 1_500;
const ASSETS = "cloudroom-assets";

let macOff = false;

export const macIsOff = () => macOff;
export const markMacOff = () => {
  macOff = true;
};

export const tunnelOffline = (response: Response) =>
  response.status === 503 &&
  (response.headers.get("x-room-tunnel-offline") === "1" ||
    response.headers.get("x-bb-tunnel-offline") === "1");

export const tunnelTimedOut = (response: Response) =>
  response.status === 504 &&
  response.headers.get("x-cloudroom-tunnel-error") === "1";

let bootMac: string | null | undefined;
const nativeFetch = globalThis.fetch.bind(globalThis);

type EarlyProbe = {
  promise: Promise<Response>;
  abort?: (() => void) | null;
};

type EarlyBootGlobals = typeof window & {
  __roomEarlyProbe?: EarlyProbe;
  __roomEarlyCloudBoot?: Promise<Response>;
};

export function takeEarlyFetch(key: "__roomEarlyProbe"): EarlyProbe | null;
export function takeEarlyFetch(
  key: "__roomEarlyCloudBoot",
): Promise<Response> | null;
export function takeEarlyFetch(
  key: "__roomEarlyProbe" | "__roomEarlyCloudBoot",
): EarlyProbe | Promise<Response> | null {
  if (typeof window === "undefined") return null;
  const globals = window as EarlyBootGlobals;
  const value = globals[key] ?? null;
  delete globals[key];
  return value;
}

export const currentBootMac = (): string | null => bootMac ?? null;

export async function startupMac(): Promise<string | null> {
  if (bootMac) return bootMac;
  if (!isPhoneApp()) return window.location.hostname;
  if (typeof caches === "undefined") return null;
  const known = await caches
    .open(SHELL)
    .then((shell) => shell.match(MAC_KEY))
    .catch(() => undefined);
  const mac = (await known?.text().catch(() => ""))?.trim();
  return mac || null;
}

type ProbeResult =
  | { kind: "response"; response: Response }
  | { kind: "timeout" }
  | { kind: "error" };

const probeMac = async (
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> => {
  const early = takeEarlyFetch("__roomEarlyProbe");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = early
      ? await Promise.race([
          early.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              early.abort?.();
              reject(new DOMException("Timed out", "TimeoutError"));
            }, timeoutMs);
          }),
        ])
      : await nativeFetch("/api/v1/system/version", {
          cache: "no-store",
          signal: AbortSignal.timeout(timeoutMs),
        });
    if (bootMac === undefined) {
      bootMac =
        response.headers.get("x-cloudroom-mac") ??
        (isPhoneApp() ? null : window.location.hostname);
      tellWorkerMac();
      navigator.serviceWorker?.addEventListener(
        "controllerchange",
        tellWorkerMac,
      );
    }
    return { kind: "response", response };
  } catch (error) {
    return error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError")
      ? { kind: "timeout" }
      : { kind: "error" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const tellWorkerMac = () =>
  navigator.serviceWorker?.controller?.postMessage({
    type: "page-mac",
    mac: bootMac ?? null,
  });

function readMeta(name: string): string | null {
  if (typeof document === "undefined") return null;
  const value = document
    .querySelector(`meta[name="${name}"]`)
    ?.getAttribute("content")
    ?.trim();
  return value || null;
}

/** True when the relay served this shell from Cloudflare edge because the Mac was already offline.
 *  Lets startup enter Mac-off mode in 0 ms without a blocking `/api/v1/system/version` probe. */
export function edgeFallbackOffline(): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false)
    return false;
  if (readMeta("cloudroom-mac-offline") !== "1") return false;
  if (bootMac === undefined) {
    bootMac =
      readMeta("cloudroom-mac") ??
      (isPhoneApp() ? null : window.location.hostname);
    tellWorkerMac();
    navigator.serviceWorker?.addEventListener(
      "controllerchange",
      tellWorkerMac,
    );
  }
  return true;
}

type OfflineState = "online" | "offline" | "timeout";

const probeMacOfflineState = async (): Promise<OfflineState> => {
  const result = await probeMac();
  if (result.kind === "timeout") return "timeout";
  if (result.kind !== "response") return "online";
  if (tunnelOffline(result.response)) return "offline";
  return tunnelTimedOut(result.response) ? "timeout" : "online";
};

export const macOffline = async () =>
  (await probeMacOfflineState()) !== "online";

export const macOnline = async () => {
  const result = await probeMac();
  return result.kind === "response" && result.response.ok;
};

export function registerPhoneWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

export function keepOfflineCopy(): void {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker
    .register("/sw.js")
    .then(() => navigator.serviceWorker.ready)
    .then(async () => {
      await (await caches.open(SHELL)).add("/").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, SAVE_AFTER_MS));
      const listed = await fetch("/app-files.json", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : []))
        .catch(() => []);
      const loaded = performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name))
        .filter(
          (url) =>
            url.origin === window.location.origin &&
            url.pathname.startsWith("/assets/"),
        )
        .map((url) => url.pathname);
      const files = [
        ...new Set([
          ...loaded,
          ...(Array.isArray(listed)
            ? listed.filter(
                (file): file is string =>
                  typeof file === "string" && file.startsWith("/assets/"),
              )
            : []),
        ]),
      ];
      const assets = await caches.open(ASSETS);
      const keys = await assets.keys();
      const current = new Set(files);
      const sameBuild =
        Array.isArray(listed) &&
        listed.length > 0 &&
        loaded.every((file) => listed.includes(file));
      if (sameBuild)
        for (const key of keys)
          if (!current.has(new URL(key.url).pathname))
            await assets.delete(key).catch(() => undefined);
      const saved = new Set(
        keys.map((request) => new URL(request.url).pathname),
      );
      const connection = (
        navigator as Navigator & { connection?: { saveData?: boolean } }
      ).connection;
      if (connection?.saveData) return;
      const missing = files.filter((file) => !saved.has(file));
      let workers = 0;
      const save = async () => {
        if (workers >= 2) return;
        workers++;
        while (missing.length && document.visibilityState === "visible") {
          const file = missing.shift()!;
          await (
            navigator.serviceWorker.controller
              ? fetch(file).then((response) => response.body?.cancel())
              : assets.add(file)
          ).catch(() => undefined);
        }
        workers--;
      };
      await Promise.all([save(), save()]);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && missing.length)
          void Promise.all([save(), save()]);
      });
    })
    .catch(() => undefined);
}

const OFFLINE_RELOAD_KEY = "cloudroom:offline-reload";

export function reloadWhenMacGoesOffline(): void {
  let checking = false;
  let writes = 0;
  const reloadWhenIdle = (): void => {
    if (writes === 0 && !isVoiceInputBusy()) {
      window.location.reload();
      return;
    }
    setTimeout(reloadWhenIdle, 1000);
  };
  const check = () => {
    if (checking || document.visibilityState !== "visible") return;
    checking = true;
    void probeMacOfflineState()
      .then(async (state) => {
        if (state === "online") return false;
        // Short re-probe on explicit offline filters transient DO restarts/deploys while staying faster than 5 s.
        const delay =
          state === "offline"
            ? EXPLICIT_OFFLINE_CONFIRM_MS
            : CONFIRM_OFFLINE_MS;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return macOffline();
      })
      .then((offline) => {
        if (!offline) return;
        const last = Number(sessionStorage.getItem(OFFLINE_RELOAD_KEY));
        if (Date.now() - last < 60_000) return;
        sessionStorage.setItem(OFFLINE_RELOAD_KEY, String(Date.now()));
        reloadWhenIdle();
      })
      .finally(() => {
        checking = false;
      });
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") check();
  });
  let lost: ReturnType<typeof setTimeout> | undefined;
  const checkWhileLost = (delay: number) => {
    lost = setTimeout(() => {
      check();
      checkWhileLost(Math.min(delay * 2, 5 * 60_000));
    }, delay);
  };
  const watchSocket = () => {
    clearTimeout(lost);
    if (wsManager.getConnectionState() !== "connected") checkWhileLost(60_000);
  };
  wsManager.onConnectionStateChange(watchSocket);
  watchSocket();
  navigator.serviceWorker?.addEventListener("message", (event) => {
    if ((event.data as { type?: unknown } | null)?.type === "mac-offline")
      check();
  });
  const network = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    const write = !["GET", "HEAD"].includes(method.toUpperCase());
    if (write) writes++;
    try {
      const response = await network(input, init);
      if (tunnelOffline(response) || tunnelTimedOut(response)) check();
      return response;
    } finally {
      if (write) writes--;
    }
  };
}
