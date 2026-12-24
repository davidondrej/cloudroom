import {
  APP_SURFACE_ANDROID_APP,
  APP_SURFACE_DESKTOP,
  APP_SURFACE_HEADER_NAME,
  APP_SURFACE_IOS_APP,
  APP_SURFACE_MOBILE,
  APP_SURFACE_WEB,
  NATIVE_APP_SURFACE_HEADER_NAME,
  parseNativeAppSurface,
  type RequestAppSurface,
} from "@cloudroom/config/app-surface";
import { COMPACT_VIEWPORT_QUERY } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { POINTER_COARSE_QUERY } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { nativeApp } from "@/lib/native-app";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

function getNativeSurface(): RequestAppSurface | undefined {
  const bridged = parseNativeAppSurface(`${nativeApp()?.platform}_app`);
  if (bridged) return bridged;
  const userAgent = globalThis.navigator?.userAgent ?? "";
  if (!userAgent.includes("CloudroomApp/")) return undefined;
  return userAgent.includes("Android")
    ? APP_SURFACE_ANDROID_APP
    : APP_SURFACE_IOS_APP;
}

const matches = (query: string): boolean =>
  typeof window !== "undefined" && window.matchMedia?.(query).matches === true;

export function getAppSurface(): RequestAppSurface {
  const native = getNativeSurface();
  if (native) return native;
  if (getRoomDesktopInfo() !== null) return APP_SURFACE_DESKTOP;
  // Touch and narrow is a phone. Tablets and computer browsers stay "web".
  return matches(POINTER_COARSE_QUERY) && matches(COMPACT_VIEWPORT_QUERY)
    ? APP_SURFACE_MOBILE
    : APP_SURFACE_WEB;
}

export function appSurfaceRequestInit(init?: RequestInit): RequestInit {
  const surface = getAppSurface();
  const native = parseNativeAppSurface(surface);
  const headers = new Headers(init?.headers);
  // Servers from before the native apps only read this header, so they still
  // count these apps as phones.
  headers.set(APP_SURFACE_HEADER_NAME, native ? APP_SURFACE_MOBILE : surface);
  if (native) headers.set(NATIVE_APP_SURFACE_HEADER_NAME, native);
  return { ...init, headers };
}

export function fetchWithAppSurface(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): ReturnType<typeof fetch> {
  return fetch(input, appSurfaceRequestInit(init));
}
