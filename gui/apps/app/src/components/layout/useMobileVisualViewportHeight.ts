import { useEffect, type RefObject } from "react";

type AppShellElement = HTMLDivElement;
type BrowserPlatform = Pick<
  Navigator,
  "maxTouchPoints" | "platform" | "userAgent"
>;

export function shouldRestoreIOSViewportOnKeyboardDismissal({
  maxTouchPoints,
  platform,
  userAgent,
}: BrowserPlatform): boolean {
  const isAppleWebKit = /\bAppleWebKit\//u.test(userAgent);
  const isIOSDevice =
    /\b(?:iPad|iPhone|iPod)\b/u.test(userAgent) ||
    (platform === "MacIntel" && maxTouchPoints > 1);
  return isAppleWebKit && isIOSDevice;
}

export function isFirefoxAndroid({
  maxTouchPoints,
  userAgent,
}: Pick<Navigator, "maxTouchPoints" | "userAgent">): boolean {
  if (!/\bFirefox\//u.test(userAgent)) return false;
  return (
    /\bAndroid\b/u.test(userAgent) ||
    (/\bX11; Linux\b/u.test(userAgent) && maxTouchPoints > 0)
  );
}

export const SHELL_SAFE_AREA_BOTTOM_PROPERTY = "--room-safe-area-bottom";

export const KEYBOARD_OPEN_MIN_SHRINK_PX = 80;

function getVisualViewportPageTop(visualViewport: VisualViewport) {
  return Math.round(window.scrollY + visualViewport.offsetTop);
}

export function isKeyboardFocusTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement)
  );
}

export function useMobileVisualViewportHeight(
  shellRef: RefObject<AppShellElement | null>,
  enabled: boolean,
  restoreIOSViewport: boolean,
) {
  useEffect(() => {
    const shell = shellRef.current;
    const visualViewport = window.visualViewport;
    if (!shell || !enabled || !visualViewport) return;
    const viewportStyleRoot = shell.ownerDocument.body;

    let animationFrame: number | null = null;
    let appliedOverride: { top: number; height: number } | null = null;
    let shellContainingBlockHeight = 0;
    let shellContainingBlockHeightStale = true;
    let viewportHeightBeforeKeyboard: number | null = null;
    let appliedKeyboardInset = false;
    const setKeyboardInset = (open: boolean) => {
      if (open === appliedKeyboardInset) return;
      appliedKeyboardInset = open;
      if (open) {
        viewportStyleRoot.style.setProperty(
          SHELL_SAFE_AREA_BOTTOM_PROPERTY,
          "0px",
        );
      } else {
        viewportStyleRoot.style.removeProperty(SHELL_SAFE_AREA_BOTTOM_PROPERTY);
      }
    };
    const updateKeyboardInset = () => {
      if (
        viewportHeightBeforeKeyboard === null ||
        !isKeyboardFocusTarget(document.activeElement)
      ) {
        setKeyboardInset(false);
        return;
      }
      setKeyboardInset(
        viewportHeightBeforeKeyboard - visualViewport.height >=
          KEYBOARD_OPEN_MIN_SHRINK_PX,
      );
    };
    const clearViewportOverride = () => {
      if (appliedOverride === null) return;
      appliedOverride = null;
      shell.style.removeProperty("top");
      shell.style.removeProperty("height");
      viewportStyleRoot.style.removeProperty("--room-shell-height");
    };
    const hasViewportPan = () =>
      visualViewport.offsetTop > 1 || window.scrollY > 0;
    const updateHeight = () => {
      animationFrame = null;
      updateKeyboardInset();
      if (visualViewport.scale !== 1) {
        clearViewportOverride();
        return;
      }

      const visualViewportHeight = Math.round(visualViewport.height);
      if (shellContainingBlockHeightStale) {
        shellContainingBlockHeight = document.body.clientHeight;
        shellContainingBlockHeightStale = false;
      }
      const panned = hasViewportPan();
      if (
        Math.abs(shellContainingBlockHeight - visualViewportHeight) <= 1 &&
        !panned
      ) {
        clearViewportOverride();
        return;
      }

      if (panned) {
        window.scrollTo(0, 0);
      }
      const shellTop = getVisualViewportPageTop(visualViewport);
      if (
        appliedOverride !== null &&
        appliedOverride.top === shellTop &&
        appliedOverride.height === visualViewportHeight
      ) {
        return;
      }
      appliedOverride = { top: shellTop, height: visualViewportHeight };
      shell.style.top = `${shellTop}px`;
      shell.style.height = `${visualViewportHeight}px`;
      viewportStyleRoot.style.setProperty(
        "--room-shell-height",
        `${visualViewportHeight}px`,
      );
    };
    const scheduleUpdate = () => {
      if (animationFrame !== null) {
        window.cancelAnimationFrame(animationFrame);
      }
      animationFrame = window.requestAnimationFrame(updateHeight);
    };
    const scheduleContainingBlockUpdate = () => {
      shellContainingBlockHeightStale = true;
      scheduleUpdate();
    };
    const handleViewportScroll = () => {
      // iOS can pan after focusout has already cleared the override.
      if (
        appliedOverride !== null ||
        isKeyboardFocusTarget(document.activeElement) ||
        (restoreIOSViewport && hasViewportPan())
      ) {
        scheduleUpdate();
      }
    };
    const handleVisibilityChange = () => {
      if (!document.hidden) scheduleContainingBlockUpdate();
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (!isKeyboardFocusTarget(event.target)) return;
      if (isKeyboardFocusTarget(event.relatedTarget)) return;
      viewportHeightBeforeKeyboard = null;
      if (!restoreIOSViewport) {
        setKeyboardInset(false);
        return;
      }
      // Focus can leave between a tap's mouse-down and click. Keep the
      // button in place until the next frame, including its safe-area inset.
      if (animationFrame !== null) {
        window.cancelAnimationFrame(animationFrame);
      }
      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = null;
        setKeyboardInset(false);
        // Safari can keep the page panned after the keyboard disappears.
        if (hasViewportPan()) updateHeight();
        else clearViewportOverride();
      });
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!isKeyboardFocusTarget(event.target)) return;
      viewportHeightBeforeKeyboard ??= visualViewport.height;
      scheduleContainingBlockUpdate();
    };

    updateHeight();
    visualViewport.addEventListener("resize", scheduleUpdate);
    visualViewport.addEventListener("scroll", handleViewportScroll);
    window.addEventListener("scroll", handleViewportScroll);
    window.addEventListener("pageshow", scheduleContainingBlockUpdate);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("resize", scheduleContainingBlockUpdate);
    window.addEventListener("orientationchange", scheduleContainingBlockUpdate);
    document.addEventListener("focusout", handleFocusOut);
    document.addEventListener("focusin", handleFocusIn);

    return () => {
      visualViewport.removeEventListener("resize", scheduleUpdate);
      visualViewport.removeEventListener("scroll", handleViewportScroll);
      window.removeEventListener("scroll", handleViewportScroll);
      window.removeEventListener("pageshow", scheduleContainingBlockUpdate);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("resize", scheduleContainingBlockUpdate);
      window.removeEventListener(
        "orientationchange",
        scheduleContainingBlockUpdate,
      );
      document.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("focusin", handleFocusIn);
      if (animationFrame !== null) {
        window.cancelAnimationFrame(animationFrame);
      }
      setKeyboardInset(false);
      clearViewportOverride();
    };
  }, [enabled, restoreIOSViewport, shellRef]);
}
