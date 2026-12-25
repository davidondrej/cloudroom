import { useSyncExternalStore, type ReactNode } from "react";
import type { AppToastTone } from "@/components/ui/app-toast";

export interface AppNotification {
  createdAt: number;
  description: ReactNode;
  id: string;
  title: ReactNode;
  toastId: string | number | null;
  tone: AppToastTone;
}

interface NotificationCenterState {
  focusedId: string | null;
  open: boolean;
}

const MAX_NOTIFICATIONS = 200;
const NOTHING: readonly AppNotification[] = [];
const CLOSED: NotificationCenterState = { open: false, focusedId: null };

let notifications = NOTHING;
let center = CLOSED;
let nextSequence = 0;
const listeners = new Set<() => void>();

function update(
  next: readonly AppNotification[],
  nextCenter: NotificationCenterState,
): void {
  if (next === notifications && nextCenter === center) return;
  notifications = next;
  center = nextCenter;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getNotifications = () => notifications;
export const getNotificationCenterState = () => center;
export const useNotifications = () =>
  useSyncExternalStore(subscribe, getNotifications, getNotifications);
export const useNotificationCenterState = () =>
  useSyncExternalStore(
    subscribe,
    getNotificationCenterState,
    getNotificationCenterState,
  );

/** Remembers a toast. The same toast id again updates its entry in place. */
export function recordNotification(toast: Omit<AppNotification, "id">): string {
  const known = notifications.find(
    ({ toastId }) => toastId !== null && toastId === toast.toastId,
  );
  const id = known?.id ?? `notification-${nextSequence++}`;
  const entry = { ...toast, id };
  update(
    known
      ? notifications.map((one) => (one === known ? entry : one))
      : [entry, ...notifications].slice(0, MAX_NOTIFICATIONS),
    center,
  );
  return id;
}

export function dismissNotification(id: string): void {
  if (!notifications.some((one) => one.id === id)) return;
  update(
    notifications.filter((one) => one.id !== id),
    center.focusedId === id ? { ...center, focusedId: null } : center,
  );
}

export function clearNotifications(): void {
  if (notifications.length > 0) update(NOTHING, { ...center, focusedId: null });
}

export function openNotificationCenter(focusedId: string | null = null): void {
  update(notifications, { open: true, focusedId });
}

export function closeNotificationCenter(): void {
  update(notifications, CLOSED);
}

export function toggleNotificationCenter(): void {
  if (center.open) closeNotificationCenter();
  else openNotificationCenter();
}

export function resetNotificationStore(): void {
  nextSequence = 0;
  update(NOTHING, CLOSED);
}

type ToastText = ReactNode | (() => ReactNode);
type ToastOptions = { description?: ToastText; id?: string | number };

const TONE_BY_METHOD: Record<string, AppToastTone> = {
  message: "message",
  info: "message",
  warning: "warning",
  success: "success",
  error: "error",
};

/** Wraps sonner's `toast`, so toasts from plugins reach the center too. */
export function createRecordingToast<T extends object>(baseToast: T): T {
  const recording =
    (method: unknown, tone: AppToastTone) =>
    (title: ToastText, options?: ToastOptions): unknown => {
      const description = options?.description;
      if (typeof title !== "function") {
        recordNotification({
          toastId: options?.id ?? null,
          tone,
          title,
          description:
            typeof description === "function" ? null : (description ?? null),
          createdAt: Date.now(),
        });
      }
      return typeof method === "function" ? method(title, options) : undefined;
    };
  const methods = Object.entries(TONE_BY_METHOD)
    .map(([name, tone]) => ({
      name,
      tone,
      method: Reflect.get(baseToast, name),
    }))
    .filter(({ method }) => typeof method === "function")
    .map(({ name, tone, method }) => [name, recording(method, tone)]);
  return Object.assign(
    recording(baseToast, "message") as unknown as T,
    baseToast,
    Object.fromEntries(methods),
  );
}
