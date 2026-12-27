import type {
  RoomDesktopApi,
  RoomDesktopBrowserApi,
  RoomDesktopWindowState,
} from "@cloudroom/desktop-contract";

// Elements that read --room-desktop-zoom carry `room-zoom`. The zoom value is set
// only on them, so a zoom step restyles a few chrome rows, not the whole page.
export const MACOS_COLLAPSED_TOP_LEFT_RESERVE_CLASS =
  "room-zoom pl-[calc((206px+var(--room-back-chip-w,0px))/var(--room-desktop-zoom,1)-1rem)]";
export const MACOS_SIDEBAR_MIN_WIDTH =
  "calc(206px / var(--room-desktop-zoom, 1))";
export const MACOS_UNZOOMED_CHROME_CLASS =
  "room-zoom [zoom:calc(1/var(--room-desktop-zoom,1))]";

export const BROWSER_SIDEBAR_TRIGGER_INSET_CLASS = "pl-[12px]";
export const BROWSER_COLLAPSED_HEADER_RESERVE_CLASS =
  "pl-[calc(32px+var(--room-back-chip-w,0px))] max-md:pointer-coarse:pl-[40px]";
export const MACOS_WINDOW_DRAG_CLASS =
  "select-none [app-region:drag] [-webkit-app-region:drag]";
export const MACOS_APP_REGION_NO_DRAG_CLASS =
  "[app-region:no-drag] [-webkit-app-region:no-drag]";
export const MACOS_WINDOW_NO_DRAG_CLASS = `relative z-50 ${MACOS_APP_REGION_NO_DRAG_CLASS}`;

export const CHROME_ROW_HEIGHT_CLASS =
  "room-zoom h-[calc(var(--room-app-chrome-row-height)/var(--room-desktop-zoom,1))]";
export const CHROME_ROW_CLASS = `flex ${CHROME_ROW_HEIGHT_CLASS} items-center`;

export const MACOS_CHROME_CONTROL_AXIS_CLASS =
  "room-zoom [--room-macos-chrome-control-y:calc(2px/var(--room-desktop-zoom,1))] [transform:translateY(var(--room-macos-chrome-control-y))]";
export const MACOS_CHROME_CONTROL_NO_DRAG_CLASS = `${MACOS_WINDOW_NO_DRAG_CLASS} ${MACOS_CHROME_CONTROL_AXIS_CLASS}`;

type RoomDesktopInfoResult = RoomDesktopApi | null;
export const DEFAULT_DESKTOP_WINDOW_STATE: RoomDesktopWindowState = {
  isFullScreen: false,
};

export function getRoomDesktopInfo(): RoomDesktopInfoResult {
  if (typeof window === "undefined") {
    return null;
  }
  return window.roomDesktop ?? window.bbDesktop ?? null;
}

export function shouldUseMacosDesktopChrome(
  desktopInfo: RoomDesktopInfoResult,
): boolean {
  return desktopInfo?.platform === "macos";
}

export function shouldReserveMacosTrafficLights({
  desktopInfo,
  windowState,
}: {
  desktopInfo: RoomDesktopInfoResult;
  windowState: RoomDesktopWindowState;
}): boolean {
  return shouldUseMacosDesktopChrome(desktopInfo) && !windowState.isFullScreen;
}

export function watchMacosDesktopZoom(): () => void {
  const desktopApi = getRoomDesktopInfo();
  if (!shouldUseMacosDesktopChrome(desktopApi) || !desktopApi?.getZoomFactor) {
    return () => {};
  }
  const style = document.createElement("style");
  document.head.append(style);
  const sync = () => {
    const zoom = desktopApi.getZoomFactor?.() ?? 1;
    const rule = `.room-zoom{--room-desktop-zoom:${zoom}}`;
    if (style.textContent !== rule) style.textContent = rule;
  };
  sync();
  window.addEventListener("resize", sync);
  return () => {
    window.removeEventListener("resize", sync);
    style.remove();
  };
}

export function getDesktopBrowserApi(): RoomDesktopBrowserApi | null {
  return getRoomDesktopInfo()?.browser ?? null;
}

export function isDesktopBrowserAvailable(): boolean {
  return getDesktopBrowserApi() !== null;
}
