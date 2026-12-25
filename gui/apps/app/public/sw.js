const SHELL = "cloudroom-shell";
const ASSETS = "cloudroom-assets";
const API = "cloudroom-api";
const PLUGINS = "cloudroom-plugins";
const PLUGIN_ASSET = /^\/api\/v1\/plugins\/[^/]+\/assets\//;
const LIVE_API =
  /^\/api\/v1\/(?:search|system\/voice-transcription\/jobs|threads\/[^/]+\/(?:timeline|host-files|events|search))/;
const OFFLINE_HEADERS = ["x-cloudroom-offline", "x-room-tunnel-offline", "x-bb-tunnel-offline"];
const MAC_HEADER = "x-cloudroom-mac";
const MAC_KEY = "/__cloudroom-mac";
const OLD_INSTALL = self.location.hostname !== "app.cloudroom.run";
// The desktop app showing another Mac keeps its page on screen and sends failed requests again.
// A saved copy would look like a fresh answer there, and stay on screen after the Mac is back.
const DESKTOP_APP = /\bElectron\//.test(self.navigator.userAgent);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(
    Promise.all([self.clients.claim(), moveOldCopies().catch(() => undefined)]),
  ),
);

// Claude's and Codex's limits come from the Mac as a POST. Saved like the Mac's GET answers, so a phone with the Mac off
// can show the last ones, with their age (phone roadmap Phase 5c).
const PROVIDER_USAGE = "/api/v1/plugins/provider-usage/rpc/getUsage";

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (
    request.method === "POST" &&
    !DESKTOP_APP &&
    new URL(request.url).pathname === PROVIDER_USAGE
  )
    return event.respondWith(providerUsage(request));
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") event.respondWith(page(request));
  else if (url.pathname.startsWith("/assets/"))
    event.respondWith(asset(request, ASSETS, event));
  else if (PLUGIN_ASSET.test(url.pathname) && url.searchParams.has("h"))
    event.respondWith(asset(request, PLUGINS, event));
  else if (url.pathname === "/api/v1/system/version")
    event.respondWith(probe(request));
  else if (url.pathname.startsWith("/api/v1/") && !LIVE_API.test(url.pathname))
    event.respondWith(api(request, event.clientId));
});

const pageMacs = new Map();
self.addEventListener("message", (event) => {
  if (event.data?.type === "page-mac" && event.source?.id)
    pageMacs.set(event.source.id, event.data.mac);
  if (pageMacs.size > 50) pageMacs.delete(pageMacs.keys().next().value);
});

const offline = (response) =>
  OFFLINE_HEADERS.some((name) => response.headers.get(name) === "1");

async function page(request) {
  const shell = await caches.open(SHELL);
  let response;
  try {
    response = await fetch(request);
  } catch {
    return (await shell.match("/")) ?? Response.error();
  }
  if (
    response.ok &&
    (response.headers.get("content-type") ?? "").startsWith("text/html")
  ) {
    if (!noStore(response)) await shell.put("/", response.clone());
    return response;
  }
  return offline(response) ? ((await shell.match("/")) ?? response) : response;
}

const noStore = (response) =>
  /no-store/i.test(response.headers.get("cache-control") ?? "");

async function storable(cache, request) {
  const saved = await cache.match(request);
  if (!saved || !noStore(saved)) return saved;
  await cache.delete(request).catch(() => undefined);
}

async function savedPlugin(request) {
  const saved = await caches.match(request);
  return saved && !noStore(saved) ? saved : undefined;
}

async function asset(request, name, event) {
  const assets = await caches.open(name);
  const saved = await storable(assets, request);
  if (saved) return saved;
  const response = await fetch(request).catch(() => Response.error());
  const unreachable = response.type === "error" || offline(response);
  if (!response.ok)
    return name === PLUGINS && unreachable
      ? ((await savedPlugin(request).catch(() => undefined)) ?? response)
      : response;
  if (noStore(response)) return response;
  // Saved as no-cache: a saved file that turns out not to fit the build gets dropped by the page (#4581), and then
  // WebKit's memory cache must ask here again rather than reuse it for a year, as the network's answer allows.
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-cache");
  headers.delete("content-encoding");
  headers.delete("content-length");
  const copy = new Response(response.clone().body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  const save = async () => {
    if (name === PLUGINS) {
      await assets.delete(request, { ignoreSearch: true });
    }
    await assets.put(request, copy);
  };
  event.waitUntil(save().catch(() => undefined));
  return response;
}

let markerMac;

async function knownMac() {
  if (markerMac === undefined) {
    const known = await (await caches.open(SHELL)).match(MAC_KEY);
    markerMac = known ? await known.text() : null;
  }
  return markerMac;
}

const macCache = (mac) => caches.open(`${API}:${mac}`);

const macOf = (response) =>
  response.headers.get(MAC_HEADER) ??
  (OLD_INSTALL ? self.location.hostname : null);

async function moveOldCopies() {
  if (!(await caches.has(API))) return;
  const old = await caches.open(API);
  const mac =
    (await knownMac()) || (OLD_INSTALL ? self.location.hostname : null);
  if (mac !== null) {
    const next = await macCache(mac);
    await Promise.all(
      (await old.keys()).map(async (request) => {
        const response = await old.match(request);
        if (response) await next.put(request, response);
      }),
    );
  }
  await caches.delete(API);
}

async function forgetAccount() {
  for (const name of await caches.keys())
    if (name.startsWith(`${API}:`) || name === PLUGINS)
      await caches.delete(name);
}

async function forMac(response) {
  const mac = macOf(response);
  if (mac === null || (await knownMac()) === mac) return;
  markerMac = mac;
  await (await caches.open(SHELL)).put(MAC_KEY, new Response(mac));
  for (const name of await caches.keys())
    if (name.startsWith(`${API}:`) && name !== `${API}:${mac}`)
      await caches.delete(name);
}

async function savedFor(request, mac) {
  return mac === null ? undefined : (await macCache(mac)).match(request);
}

async function probe(request) {
  const response = await fetch(request);
  await forMac(response).catch(() => undefined);
  return response;
}

async function api(request, clientId) {
  let response;
  try {
    response = await fetch(request);
  } catch {
    if (DESKTOP_APP) return Response.error();
    return (
      (await savedFor(
        request,
        pageMacs.get(clientId) ?? (await knownMac().catch(() => null)),
      ).catch(() => undefined)) ?? Response.error()
    );
  }
  if (
    response.status === 401 &&
    !OLD_INSTALL &&
    response.headers.get(MAC_HEADER) === null
  )
    await forgetAccount().catch(() => undefined);
  const mac = macOf(response);
  if (mac !== null && (await knownMac().catch(() => "")) === null)
    await forMac(response).catch(() => undefined);
  if (response.ok) {
    if (mac !== null)
      await (
        await macCache(mac)
      )
        .put(request, response.clone())
        .catch(() => undefined);
    return response;
  }
  if (!offline(response) || DESKTOP_APP) return response;
  void tellMacOffline();
  return (await savedFor(request, mac).catch(() => undefined)) ?? response;
}

async function providerUsage(request) {
  const response = await fetch(request);
  const mac = macOf(response);
  if (response.ok && mac !== null)
    await (await macCache(mac))
      .put(PROVIDER_USAGE, response.clone())
      .catch(() => undefined);
  return response;
}

async function tellMacOffline() {
  for (const client of await self.clients.matchAll())
    client.postMessage({ type: "mac-offline" });
}

// Phone push (ADR 20261119-190200): the website sends one when a thread finishes while the app is closed. Safari
// revokes push for a site whose pushes show nothing, so every push shows one. A repeat of the same turn has its tag,
// so it replaces the first without a new sound.
// A push can arrive an hour after it was sent: the text shows only while this phone is still signed in to the account
// it was for. Otherwise, or when the relay doesn't answer, a notice without thread text.
async function shownText(message) {
  if (!message.account) return false;
  const response = await fetch("/__session", {
    cache: "no-store",
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  const session = response?.ok ? await response.json().catch(() => null) : null;
  return session?.account === message.account;
}

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {}
  event.waitUntil(
    shownText(message).then((own) =>
      self.registration.showNotification(own ? message.title || "Cloudroom" : "Cloudroom", {
        body: own ? message.body || "" : "A thread has news. Open Cloudroom to see it.",
        tag: message.tag || undefined,
        icon: "/icon-192.png",
        badge: "/icon-monochrome-192.png",
        data: { thread: own ? (message.thread ?? null) : null },
      }),
    ),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const thread = event.notification.data?.thread;
  const path = thread ? `/threads/${encodeURIComponent(thread)}` : "/";
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      if (open) {
        if (thread) open.postMessage({ type: "open-thread", thread });
        try {
          return await open.focus();
        } catch {}
      }
      await self.clients.openWindow(path).catch(() => undefined);
    })(),
  );
});
