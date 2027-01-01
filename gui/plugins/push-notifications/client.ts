import {
  clientNotificationSchema,
  type ClientChannel,
  type ClientNotification,
} from "./contract.js";

const SEEN_LIMIT = 100;
const ICON_PATH = "/icon-192.png?v=room";

interface DesktopBridge {
  platform?: unknown;
  focusWindow?: unknown;
}

function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const win = window as { roomDesktop?: unknown; bbDesktop?: unknown };
  const bridge = win.roomDesktop ?? win.bbDesktop;
  return typeof bridge === "object" && bridge !== null
    ? (bridge as DesktopBridge)
    : null;
}

export function clientChannel(): ClientChannel {
  return getDesktopBridge() ? "desktop" : "web";
}

export function notificationPermission():
  | NotificationPermission
  | "unsupported" {
  return typeof window === "undefined" ||
    typeof Notification === "undefined" ||
    !window.isSecureContext
    ? "unsupported"
    : Notification.permission;
}

function readSeenList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

async function runExclusive(lockName: string, fn: () => Promise<void>) {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (typeof locks?.request !== "function") return fn();
  let entered = false;
  try {
    await locks.request(lockName, () => {
      entered = true;
      return fn();
    });
  } catch (error) {
    if (entered) throw error;
    return fn();
  }
}

// The system draws a notification, so Streamer mode can't mask one. While it is on, one only says what happened.
const HIDDEN_TITLES = {
  finished: "A chat finished",
  error: "A chat hit an error",
  question: "A chat needs you",
  loop: "A loop needs you",
};
const hideText = (message: ClientNotification): ClientNotification =>
  message.threadId !== null && document.documentElement.hasAttribute("data-streamer-mode")
    ? { ...message, title: HIDDEN_TITLES[message.kind ?? "question"], body: "" }
    : message;

function focusWindowsBridge(): void {
  const bridge = getDesktopBridge();
  if (
    bridge?.platform !== "windows" ||
    typeof bridge.focusWindow !== "function"
  ) {
    return;
  }
  // Windows blocks renderer focus from the background; native focus is best effort (#1488).
  try {
    void Promise.resolve(bridge.focusWindow()).catch(() => undefined);
  } catch {
    // Keep navigation and cleanup running if the bridge throws.
  }
}

/** `onQuiet` also runs after a click on a quiet customer's notification. */
export function createClientDelivery(
  navigate: (threadId: string) => void,
  onQuiet?: (threadId: string, say: string | null) => void,
) {
  const active = new Map<string, Notification>();
  const memorySeen = new Set<string>();
  let disposed = false;

  const canNotify = () => !disposed && notificationPermission() === "granted";
  const closeAll = () => {
    for (const notification of active.values()) notification.close();
    active.clear();
  };
  // A desktop reload leaves notifications whose clicks reach no page (#4036).
  // Browsers keep them (a click opens a new tab), and a cached page comes back.
  const onPageHide = (event: PageTransitionEvent) => {
    if (!event.persisted && clientChannel() === "desktop") closeAll();
  };
  window.addEventListener("pagehide", onPageHide);

  function openNotification(message: ClientNotification): void | Promise<boolean> {
    const tag = `room-${message.threadId ?? message.id}`;
    const options: NotificationOptions = { body: message.body };
    const platform = getDesktopBridge()?.platform;
    if (platform !== "macos") {
      options.icon = new URL(ICON_PATH, window.location.origin).href;
    }
    // Electron's same-tag replace sends the old notification's late close event
    // to the new one, which then ignores clicks (#4036), so Linux and macOS
    // replace it themselves. Windows keeps the tag: Action Center replaces by
    // it, and a tagless toast's ID-based tag can pass Windows' 64-char limit.
    if (clientChannel() === "desktop" && platform !== "windows") {
      active.get(tag)?.close();
    } else {
      options.tag = tag;
    }
    let notification: Notification;
    try {
      notification = new Notification(message.title, options);
    } catch (error) {
      // Android Chrome only allows notifications through a service worker.
      const worker = clientChannel() === "web" && navigator.serviceWorker;
      if (!(error instanceof TypeError) || !worker) throw error;
      return worker.getRegistration().then(async (registration) => {
        if (!registration) throw error;
        // A hidden tab can still receive the same turn as a phone push.
        if (message.threadId !== null && document.hidden) {
          const subscription = await registration.pushManager?.getSubscription();
          if (subscription && document.hidden) return false;
        }
        if (!canNotify()) return false;
        await registration.showNotification(message.title, {
          ...options,
          data: { thread: message.threadId },
        });
        return true;
      });
    }
    active.set(tag, notification);
    const forget = () => {
      if (active.get(tag) === notification) active.delete(tag);
    };
    notification.onclose = forget;
    notification.onerror = forget;
    notification.onclick = () => {
      if (disposed) return;
      window.focus();
      focusWindowsBridge();
      if (message.threadId !== null) {
        navigate(message.threadId);
        if (message.quiet) onQuiet?.(message.threadId, message.quiet.say);
      }
      notification.close();
      forget();
    };
  }

  return {
    async deliver(payload: unknown, enabled: boolean): Promise<void> {
      if (!enabled || !canNotify()) return;
      const parsed = clientNotificationSchema.safeParse(payload);
      const channel = clientChannel();
      if (!parsed.success || !parsed.data.channels.includes(channel)) return;

      const message = hideText(parsed.data);
      await runExclusive(`room-notifications-${channel}`, async () => {
        if (!canNotify()) return;
        const storageKey = `room.push-notifications.seen.${channel}`;
        const memoryKey = `${channel}:${message.id}`;
        const stored = readSeenList(storageKey);
        if (memorySeen.has(memoryKey) || stored.includes(message.id)) return;

        const pending = openNotification(message);
        if (pending && !(await pending)) return;
        memorySeen.add(memoryKey);
        if (memorySeen.size > SEEN_LIMIT) {
          const oldest = memorySeen.values().next().value;
          if (oldest !== undefined) memorySeen.delete(oldest);
        }
        try {
          localStorage.setItem(
            storageKey,
            JSON.stringify([...stored, message.id].slice(-SEEN_LIMIT)),
          );
        } catch {
          // Storage can be blocked or full; delivery still proceeds.
        }
      });
    },
    dispose() {
      disposed = true;
      window.removeEventListener("pagehide", onPageHide);
      closeAll();
    },
  };
}

// Phone notifications when the app is closed (ADR 20261119-190200): Web Push through the website, on the phone app
// only, since only its relay passes `/__cloud/*` to the website.
const PUSH_PATH = "/__cloud/push";
const FRONT_EVERY_MS = 90_000;

export type PhonePush = "unsupported" | "home-screen" | "off" | "on";

const onPhoneRelay = () => window.location.hostname.endsWith(".cloudroom.run");

async function pushRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (
    !onPhoneRelay() ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  )
    return null;
  return (await navigator.serviceWorker.getRegistration()) ?? null;
}

async function post(
  body: object,
  keepalive = false,
): Promise<{ known?: boolean }> {
  const response = await fetch(PUSH_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    keepalive,
  });
  if (!response.ok) {
    const answer = (await response.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    throw new Error(
      typeof answer?.error === "string"
        ? answer.error
        : "Cloudroom could not save that. Try again.",
    );
  }
  return ((await response.json().catch(() => null)) ?? {}) as {
    known?: boolean;
  };
}

/** The iOS app's push (phone roadmap 5b): the phone's own APNs token, which the app registers itself. */
type NativePush = {
  state(): Promise<string>;
  enable(): Promise<string>;
  disable?(): Promise<string>;
};
const nativePush = () =>
  (window as { cloudroomNative?: { push?: NativePush } }).cloudroomNative
    ?.push;

/** Whether this phone gets notifications with the app closed. iOS Safari outside the home-screen app can't. */
export async function phonePushState(): Promise<PhonePush> {
  // The iOS app has no Web Push, and the "add to the Home Screen" tip would be wrong there. Its switch shows once the
  // app can push (a store or TestFlight build) and the website has the APNs keys.
  if (!onPhoneRelay()) return "unsupported";
  if ("cloudroomNative" in window) {
    const native = nativePush();
    const state = native?.disable ? await native.state() : "unsupported";
    if (state === "unsupported") return "unsupported";
    const { apns } = (await (await fetch(PUSH_PATH)).json()) as {
      apns?: boolean;
    };
    return !apns ? "unsupported" : state === "on" ? "on" : "off";
  }
  const registration = await pushRegistration().catch(() => null);
  if (!registration)
    return "PushManager" in window ? "unsupported" : "home-screen";
  // No key: push isn't set up on the website yet, so no switch shows.
  const key = await websiteKey().catch(() => undefined);
  if (key === null) return "unsupported";
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return "off";
  // Off here too when the website dropped it (a newer phone pushed it out, or Sign out all phones), or when it was
  // made with a key the website no longer signs with.
  const { known } = await post({
    action: "check",
    endpoint: subscription.endpoint,
  }).catch(() => ({ known: true }));
  const ours = subscription.options.applicationServerKey;
  const rotated =
    key !== undefined &&
    ours !== null &&
    toBase64Url(ours) !== key.replace(/=+$/, "");
  if (known !== false && !rotated) return "on";
  await subscription.unsubscribe().catch(() => undefined);
  return "off";
}

const websiteKey = async () =>
  ((await (await fetch(PUSH_PATH)).json()) as { key: string | null }).key;
const toBase64Url = (key: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(key)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Asks permission, subscribes with the website's key, and saves the subscription there. */
export async function turnOnPhonePush(): Promise<void> {
  const native = nativePush();
  if ("cloudroomNative" in window && native) {
    // The app asks iOS, then saves its token with the website; a refusal rejects with what to do.
    if ((await native.enable()) !== "on") throw new Error(PERMISSION_DENIED);
    return;
  }
  // Permission is asked before anything else, while the tap still counts as one: Safari asks only from a tap.
  const asked = Notification.requestPermission();
  const registration = await pushRegistration();
  if (!registration)
    throw new Error("Notifications with the app closed aren't available here.");
  const key = await websiteKey();
  if ((await asked) !== "granted") throw new Error(PERMISSION_DENIED);
  if (!key)
    throw new Error("Phone notifications aren't turned on for Cloudroom yet.");
  // One made with an older key, or one the website forgot, can't be reused.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: Uint8Array.from(
      atob(key.replace(/-/g, "+").replace(/_/g, "/")),
      (c) => c.charCodeAt(0),
    ),
  });
  // A subscription the website refused would look on here while nothing arrives.
  await post({
    action: "subscribe",
    subscription: subscription.toJSON(),
  }).catch(async (error: unknown) => {
    await subscription.unsubscribe().catch(() => undefined);
    throw error;
  });
}

export async function turnOffPhonePush(): Promise<void> {
  if ("cloudroomNative" in window) {
    await nativePush()?.disable?.();
    return;
  }
  const subscription = await (
    await pushRegistration()
  )?.pushManager.getSubscription();
  if (!subscription) return;
  await post({ action: "unsubscribe", endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

const PERMISSION_DENIED =
  "Notifications are blocked. Allow them for Cloudroom in your phone's settings, then try again.";

/** While this phone is subscribed, tells the website when the app is on screen, so it doesn't buzz then. On screen
 *  counts for 2 minutes, renewed every 90 s. Leaving ends it at once, and its call starts with no wait first, so the
 *  phone sends it before it suspends the app. Returns the cleanup. */
export function reportPhoneFront(): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let endpoint: string | null = null;
  // The website no longer knows this phone (`known: false`): no pings until it next comes on screen, which asks once.
  let unknown = false;
  const tell = async (front: boolean) => {
    if (!front) {
      if (endpoint) await post({ action: "front", endpoint, front }, true);
      return;
    }
    const subscription = await (
      await pushRegistration().catch(() => null)
    )?.pushManager.getSubscription();
    endpoint = subscription?.endpoint ?? null;
    if (!endpoint || unknown) return;
    if ((await post({ action: "front", endpoint, front })).known === false) {
      unknown = true;
      clearInterval(timer);
    }
  };
  const changed = () => {
    clearInterval(timer);
    unknown = false;
    const front = document.visibilityState === "visible";
    void tell(front).catch(() => undefined);
    if (front)
      timer = setInterval(
        () => void tell(true).catch(() => undefined),
        FRONT_EVERY_MS,
      );
  };
  if (!onPhoneRelay()) return () => undefined;
  changed();
  document.addEventListener("visibilitychange", changed);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", changed);
  };
}

/** A tapped push names its thread; the service worker hands it to the open app. */
export function onPushOpen(open: (threadId: string) => void): () => void {
  const listen = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; thread?: unknown } | null;
    if (data?.type === "open-thread" && typeof data.thread === "string")
      open(data.thread);
  };
  navigator.serviceWorker?.addEventListener("message", listen);
  return () => navigator.serviceWorker?.removeEventListener("message", listen);
}
