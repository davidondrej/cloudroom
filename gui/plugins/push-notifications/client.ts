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

async function runExclusive(lockName: string, fn: () => void): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (typeof locks?.request !== "function") return fn();
  let entered = false;
  try {
    await locks.request(lockName, () => {
      entered = true;
      fn();
    });
  } catch (error) {
    if (entered) throw error;
    fn();
  }
}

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

export function createClientDelivery(navigate: (threadId: string) => void) {
  const active = new Set<Notification>();
  const memorySeen = new Set<string>();
  let disposed = false;

  const canNotify = () => !disposed && notificationPermission() === "granted";

  function openNotification(message: ClientNotification): void {
    const options: NotificationOptions = {
      body: message.body,
      tag: `room-${message.threadId ?? message.id}`,
    };
    if (getDesktopBridge()?.platform !== "macos") {
      options.icon = new URL(ICON_PATH, window.location.origin).href;
    }
    const notification = new Notification(message.title, options);
    active.add(notification);
    notification.onclose = () => active.delete(notification);
    notification.onclick = () => {
      if (disposed) return;
      window.focus();
      focusWindowsBridge();
      if (message.threadId !== null) navigate(message.threadId);
      notification.close();
      active.delete(notification);
    };
  }

  return {
    async deliver(payload: unknown, enabled: boolean): Promise<void> {
      if (!enabled || !canNotify()) return;
      const parsed = clientNotificationSchema.safeParse(payload);
      const channel = clientChannel();
      if (!parsed.success || !parsed.data.channels.includes(channel)) return;

      const message = parsed.data;
      await runExclusive(`room-notifications-${channel}`, () => {
        if (!canNotify()) return;
        const storageKey = `room.push-notifications.seen.${channel}`;
        const memoryKey = `${channel}:${message.id}`;
        const stored = readSeenList(storageKey);
        if (memorySeen.has(memoryKey) || stored.includes(message.id)) return;

        openNotification(message);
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
      for (const notification of active) notification.close();
      active.clear();
    },
  };
}
