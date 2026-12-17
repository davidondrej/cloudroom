// What the app lets the WebView show, and what the page may ask of it (phone roadmap Phase 5). Plain TypeScript with no
// React Native imports, so `node --test` runs it. No `new URL`: React Native's URL has been incomplete.

type Parsed = { scheme: string; origin: string; host: string; path: string; query: string };

/** scheme://host[:port]/path?query#hash, lowercased scheme and host. Null for anything else, and for user info or
 *  backslashes in the address, which browsers read differently (`https://app.cloudroom.run@evil.test/`). */
export function parse(url: string): Parsed | null {
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s]*)(\/[^?#\s]*)?(\?[^#\s]*)?(#\S*)?$/i.exec(url);
  if (!match || /[@\\]/.test(match[2]) || !/^[a-z0-9.-]*(?::\d+)?$/i.test(match[2])) return null;
  const scheme = match[1].toLowerCase(), authority = match[2].toLowerCase();
  const host = authority.replace(/:\d+$/, "");
  const port = /:(\d+)$/.exec(authority)?.[1];
  const usual = (scheme === "https" && port === "443") || (scheme === "http" && port === "80");
  return { scheme, origin: `${scheme}://${port && !usual ? `${host}:${port}` : host}`, host, path: match[3] || "/", query: match[4] ?? "" };
}

export const originOf = (url: string) => parse(url)?.origin ?? "";

/** The website pages that sign the app in. A signed-out WebView is sent to /m; the app answers with its own sign-in. */
const SIGN_IN = /^\/(?:m|login|invite|password|auth)(?:\/|$)/;
/** Buying happens on the website only (App Review 3.1.3(f)), never from the app. */
const BILLING = /^\/(?:billing|pricing|ultra|checkout)(?:\/|$)/;
const CLOUDROOM_SITES = new Set(["cloudroom.dev", "www.cloudroom.dev"]);
/** `/Bill%69ng` is `/billing` to the website too. */
const decoded = (path: string) => {
  try {
    return decodeURIComponent(path).toLowerCase();
  } catch {
    return path.toLowerCase();
  }
};

export type Decision = "allow" | "sign-in" | "external" | "refuse" | "return";

/**
 * What to do with a navigation. Only the app's exact address shows in the WebView's top frame: App-Bound Domains allow
 * all of `cloudroom.run`, any account's address included. Frames (previews) are not limited. `return` is the end of a
 * sign-in (`cloudroom://signin?…`), and `sign-in` a signed-out WebView sent to the website.
 */
export function decide(url: string, topFrame: boolean, app: string, site: string): Decision {
  if (/^cloudroom:\/\/signin(?:[/?]|$)/i.test(url)) return "return";
  if (/^(?:about:blank|about:srcdoc|data:|blob:)/i.test(url)) return topFrame && !/^about:/i.test(url) ? "refuse" : "allow";
  const target = parse(url);
  if (!target) return /^(?:mailto|tel|sms):/i.test(url) ? "external" : "refuse";
  if (!topFrame) return "allow";
  const sameSite = originOf(app) === originOf(site);
  // Staging serves the website on the app's own origin: its billing pages stay out there too.
  if (target.origin === originOf(app) && sameSite && BILLING.test(decoded(target.path))) return "refuse";
  if (target.origin === originOf(app)) return sameSite && SIGN_IN.test(target.path) ? "sign-in" : "allow";
  if (target.origin === originOf(site) && SIGN_IN.test(target.path)) return "sign-in";
  if ((target.origin === originOf(site) || CLOUDROOM_SITES.has(target.host)) && BILLING.test(decoded(target.path))) return "refuse";
  return target.scheme === "https" || target.scheme === "http" ? "external" : "refuse";
}

/** The end of a sign-in: `cloudroom://signin?code=<64 hex>` or `?error=<word>`. */
export function signInReturn(url: string): { code: string } | { error: string } | null {
  const match = /^cloudroom:\/\/signin\/?\?(.*)$/i.exec(url);
  if (!match) return null;
  const params = new Map(match[1].split("&").map((pair) => pair.split("=") as [string, string]));
  const code = params.get("code"), error = params.get("error");
  if (code && /^[a-f0-9]{64}$/.test(code)) return { code };
  if (error && /^[a-z-]{1,40}$/.test(error)) return { error };
  return null;
}

const ERRORS: Record<string, string> = {
  signin: "Sign in again to continue.",
  "no-access": "This Cloudroom account can't use the app yet.",
  unavailable: "Cloudroom could not check your sign-in. Try again soon.",
  expired: "That sign-in expired. Try again.",
};
export const signInError = (error: string) => ERRORS[error] ?? "Sign-in didn't finish. Try again.";

export const HAPTICS = ["light", "medium", "heavy", "selection", "success", "warning", "error"] as const;
export type Haptic = (typeof HAPTICS)[number];
export type BridgeMessage =
  | { type: "painted" }
  | { type: "haptic"; kind: Haptic }
  | { type: "share"; title?: string; text?: string; url?: string }
  | { type: "open"; url: string };

const text = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.length <= max);
const https = (value: unknown) => typeof value === "string" && value.length <= 2048 && parse(value)?.scheme === "https";

/**
 * A message from the page, or null. The page loads plugin code, so the app takes only these few messages, and only from
 * the app's own address in the top frame (App Review 2.5.2 and 4.7.2). `from` is the sending frame's URL. The WebView
 * reports a frame's request URL (iOS) or the top page's (Android), so frames on the app's address, such as sandboxed
 * previews, would pass that check: each message must also carry `secret`, which only the bridge's closure in the top
 * frame holds.
 */
export function bridgeMessage(raw: string, from: string, app: string, site: string, secret: string): BridgeMessage | null {
  if (originOf(from) !== originOf(app) || raw.length > 10_000) return null;
  let body: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    body = value as Record<string, unknown>;
  } catch {
    return null;
  }
  if (body.secret !== secret) return null;
  if (body.type === "painted") return { type: "painted" };
  if (body.type === "haptic" && HAPTICS.includes(body.kind as Haptic)) return { type: "haptic", kind: body.kind as Haptic };
  if (body.type === "share" && text(body.title, 200) && text(body.text, 4000) && (body.url === undefined || https(body.url)) && (body.text || body.url)) {
    return { type: "share", title: body.title as string | undefined, text: body.text as string | undefined, url: body.url as string | undefined };
  }
  if (body.type === "open" && https(body.url) && decide(body.url as string, true, app, site) === "external") {
    return { type: "open", url: body.url as string };
  }
  return null;
}

/** At most `limit` per second: a page can't buzz the phone without end. */
export function rateLimit(limit: number, now: () => number = Date.now) {
  let times: number[] = [];
  return () => {
    const at = now();
    times = times.filter((time) => at - time < 1000);
    if (times.length >= limit) return false;
    times.push(at);
    return true;
  };
}

/**
 * Runs before the page's own scripts, top frame only: the bridge (`window.cloudroomNative`), and `navigator.standalone`
 * so older Mac UIs hide their "Add to Home Screen" tip. Only these calls exist, and each posts one message the app checks.
 */
export function bridgeScript(platform: string, version: string, secret: string, appOrigin: string): string {
  return `(function () {
  try {
    if (window.cloudroomNative) return;
    // Only the app's own documents: a sandboxed page served from the app's address (an HTML preview opened in place)
    // has an opaque origin ("null") and gets no bridge.
    var origin = typeof window.origin === "string" ? window.origin : location.origin;
    if (origin !== ${JSON.stringify(appOrigin)}) return;
    var secret = ${JSON.stringify(secret)};
    var post = function (message) { try { message.secret = secret; window.ReactNativeWebView.postMessage(JSON.stringify(message)); } catch (e) {} };
    var bridge = {
      version: 1,
      app: ${JSON.stringify(version)},
      platform: ${JSON.stringify(platform)},
      haptic: function (kind) { post({ type: "haptic", kind: kind }); },
      // Only once the user has used the page: nothing opens a share sheet by itself on load.
      share: function (data) { var used = navigator.userActivation ? navigator.userActivation.hasBeenActive : true; if (!used) return Promise.reject(new Error("Share needs a tap first.")); data = data || {}; post({ type: "share", title: data.title, text: data.text, url: data.url }); return Promise.resolve(); },
      openExternal: function (url) { post({ type: "open", url: url }); },
      push: { state: function () { return Promise.resolve("unsupported"); }, enable: function () { return Promise.reject(new Error("Not available yet.")); } }
    };
    Object.freeze(bridge.push);
    Object.defineProperty(window, "cloudroomNative", { value: Object.freeze(bridge), enumerable: false });
    try { Object.defineProperty(navigator, "standalone", { get: function () { return true; } }); } catch (e) {}
    // Tells the app once the page has drawn something (the app's root has content, two frames later), so the launch
    // screen stays up until then instead of showing a blank page. Stops looking after 10 s.
    var started = Date.now();
    var painted = function () {
      var root = document.getElementById("root") || document.body;
      if (root && root.childElementCount > 0) {
        requestAnimationFrame(function () { requestAnimationFrame(function () { post({ type: "painted" }); }); });
      } else if (Date.now() - started < 10000) {
        setTimeout(painted, 50);
      }
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", painted); else painted();
  } catch (e) {}
})(); true;`;
}
