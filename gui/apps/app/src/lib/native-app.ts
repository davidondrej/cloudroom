// The native iOS and Android app's bridge (phone roadmap Phase 5, gui/apps/mobile). The app injects
// `window.cloudroomNative` into its WebView's top frame before the page runs; in a browser it doesn't exist.

type NativeBridge = {
  version: number;
  platform: string;
  haptic(kind: "light" | "medium" | "heavy" | "selection" | "success" | "warning" | "error"): void;
  share(data: { title?: string; text?: string; url?: string }): Promise<void>;
  openExternal(url: string): void;
  push: { state(): Promise<string>; enable(): Promise<string>; disable?(): Promise<string> };
};

export const nativeApp = (): NativeBridge | null =>
  (typeof window !== "undefined" && (window as { cloudroomNative?: NativeBridge }).cloudroomNative) || null;

/** Inside the native app. The stores' rules allow no purchase buttons or calls to action there (App Review 3.1.3(f)). */
export const inNativeApp = (): boolean => nativeApp() !== null;

/** The Android app doesn't offer Uncensored while Google reviews it. A thread already on it (`current`) keeps it. */
export const notOffered = (providerId: string, current?: string | null): boolean =>
  providerId === "uncensored" && current !== providerId && nativeApp()?.platform === "android";

/** A tap the phone feels, in the native app only. Never throws. */
export function nativeHaptic(kind: Parameters<NativeBridge["haptic"]>[0]): void {
  try {
    nativeApp()?.haptic(kind);
  } catch {}
}
