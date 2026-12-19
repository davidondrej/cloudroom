import {
  APP_SURFACE_ANDROID_APP,
  APP_SURFACE_DESKTOP,
  APP_SURFACE_HEADER_NAME,
  APP_SURFACE_IOS_APP,
  APP_SURFACE_MOBILE,
  APP_SURFACE_WEB,
  NATIVE_APP_SURFACE_HEADER_NAME,
  type RequestAppSurface,
} from "@cloudroom/config/app-surface";
import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { POINTER_COARSE_QUERY } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { nativeApp } from "./native-app";

/** `ios_app` or `android_app` inside the native app (gui/apps/mobile): its bridge's `platform`, or the `CloudroomApp/`
 *  tag its WebView adds to the user agent. The PWA in a phone's browser stays `mobile`. */
function nativeAppSurface(): RequestAppSurface | null {
  const platform = nativeApp()?.platform;
  if (platform === "ios") return APP_SURFACE_IOS_APP;
  if (platform === "android") return APP_SURFACE_ANDROID_APP;
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (!agent.includes("CloudroomApp/")) return null;
  return /Android/i.test(agent) ? APP_SURFACE_ANDROID_APP : APP_SURFACE_IOS_APP;
}

export function getAppSurface(): RequestAppSurface {
  const native = nativeAppSurface();
  if (native) return native;
  if (
    typeof window !== "undefined" &&
    (window.roomDesktop !== undefined || window.bbDesktop !== undefined)
  ) {
    return APP_SURFACE_DESKTOP;
  }
  // A phone is a touch screen that is narrow. Tablets and browsers on a computer stay "web".
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(POINTER_COARSE_QUERY).matches &&
    window.matchMedia(COMPACT_VIEWPORT_QUERY).matches
  ) {
    return APP_SURFACE_MOBILE;
  }
  return APP_SURFACE_WEB;
}

export function appSurfaceRequestInit(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  const surface = getAppSurface();
  if (surface === APP_SURFACE_IOS_APP || surface === APP_SURFACE_ANDROID_APP) {
    // Servers that predate the native surfaces read only the first header: there it stays a phone, not `api`.
    headers.set(APP_SURFACE_HEADER_NAME, APP_SURFACE_MOBILE);
    headers.set(NATIVE_APP_SURFACE_HEADER_NAME, surface);
  } else {
    headers.set(APP_SURFACE_HEADER_NAME, surface);
  }
  return {
    ...init,
    headers,
  };
}

export function fetchWithAppSurface(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): ReturnType<typeof fetch> {
  return fetch(input, appSurfaceRequestInit(init));
}
