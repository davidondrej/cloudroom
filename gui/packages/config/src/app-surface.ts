export const APP_SURFACE_HEADER_NAME = "x-room-app-surface";
export const LEGACY_APP_SURFACE_HEADER_NAME = "x-bb-app-surface";
/** The native iOS or Android app (gui/apps/mobile). It sends `mobile` in the surface header too, so servers that
 *  predate these surfaces still count it as a phone. */
export const NATIVE_APP_SURFACE_HEADER_NAME = "x-room-native-app-surface";
export const APP_SURFACE_ENV_NAME = "ROOM_APP_SURFACE";
export const LEGACY_APP_SURFACE_ENV_NAME = "BB_APP_SURFACE";

export const APP_SURFACE_VALUES = ["desktop", "web"] as const;
export type AppSurface = (typeof APP_SURFACE_VALUES)[number];

const REQUEST_APP_SURFACE_VALUES = [
  ...APP_SURFACE_VALUES,
  "api",
  "mobile",
  "ios_app",
  "android_app",
] as const;
export type RequestAppSurface = (typeof REQUEST_APP_SURFACE_VALUES)[number];

export const APP_SURFACE_DESKTOP: AppSurface = "desktop";
export const APP_SURFACE_WEB: AppSurface = "web";
export const APP_SURFACE_API: RequestAppSurface = "api";
export const APP_SURFACE_MOBILE: RequestAppSurface = "mobile";
export const APP_SURFACE_IOS_APP: RequestAppSurface = "ios_app";
export const APP_SURFACE_ANDROID_APP: RequestAppSurface = "android_app";

/** `ios_app` or `android_app`; anything else is undefined. */
export function parseNativeAppSurface(
  value: string | null | undefined,
): RequestAppSurface | undefined {
  const surface = parseRequestAppSurface(value);
  return surface === APP_SURFACE_IOS_APP || surface === APP_SURFACE_ANDROID_APP
    ? surface
    : undefined;
}

export function parseAppSurface(
  value: string | null | undefined,
): AppSurface | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmedValue = value.trim();
  return APP_SURFACE_VALUES.find((surface) => surface === trimmedValue);
}

export function parseRequestAppSurface(
  value: string | null | undefined,
): RequestAppSurface | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmedValue = value.trim();
  return REQUEST_APP_SURFACE_VALUES.find((surface) => surface === trimmedValue);
}

export function formatAppSurfaceValues(): string {
  return APP_SURFACE_VALUES.join(", ");
}
