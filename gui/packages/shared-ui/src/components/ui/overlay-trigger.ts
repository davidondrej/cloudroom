import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type ForwardedRef,
  type MouseEvent,
} from "react";
import { cn } from "../../lib/utils";

const OVERLAY_TRIGGER_CLASS_NAME = "select-none";

type OverlayTriggerClassNameResolver = (className?: string) => string;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export const getOverlayTriggerClassName: OverlayTriggerClassNameResolver = (
  className,
) => cn(OVERLAY_TRIGGER_CLASS_NAME, className);

function isKeyboardInputElement(element: Element): element is HTMLElement {
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLInputElement) {
    return (
      !element.disabled &&
      !element.readOnly &&
      !NON_TEXT_INPUT_TYPES.has(element.type)
    );
  }
  if (!(element instanceof HTMLElement)) return false;

  return (
    element.isContentEditable ||
    element.closest("[contenteditable='true']") !== null
  );
}

export function blurActiveKeyboardInputWithin(container: Element | null): void {
  if (typeof document === "undefined") return;

  const activeElement = document.activeElement;
  if (!activeElement || !isKeyboardInputElement(activeElement)) return;
  if (container !== null && !container.contains(activeElement)) return;

  activeElement.blur();
}

export function blurActiveKeyboardInputBeforeOverlayOpen(): void {
  blurActiveKeyboardInputWithin(null);
}

export function blurActiveKeyboardInputBeforeOverlayClose(): void {
  blurActiveKeyboardInputWithin(null);
}

export function preventOverlayTriggerSelection(event: MouseEvent): void {
  event.preventDefault();
}

let lastInputModality: "pointer" | "keyboard" = "pointer";

if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    () => {
      lastInputModality = "keyboard";
    },
    { capture: true },
  );
  document.addEventListener(
    "pointerdown",
    () => {
      lastInputModality = "pointer";
    },
    { capture: true },
  );
}

export function isLastInputKeyboard(): boolean {
  return lastInputModality === "keyboard";
}

/**
 * Where focus goes when a popover or menu in this subtree closes, instead of
 * its trigger. The composer sets it so picking a model or project returns the
 * caret to the editor.
 */
export const OverlayCloseFocusContext = createContext<(() => void) | null>(
  null,
);

export function useOverlayCloseFocus(): (event: Event) => void {
  const returnFocus = useContext(OverlayCloseFocusContext);
  return (event) => {
    if (returnFocus === null || event.defaultPrevented) return;
    // Focus already moved somewhere real (a dialog, a clicked input): keep it.
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    event.preventDefault();
    returnFocus();
  };
}

/**
 * True inside a subtree hidden with display: none but kept mounted, such as the
 * composer while a question waits. An overlay there loses its trigger and jumps
 * to the window's top-left corner, so popovers and menus close and tooltips
 * render nothing.
 */
export const OverlayTriggerHiddenContext = createContext(false);

/**
 * React <Activity mode="hidden"> (hidden threads) hides the trigger but not the
 * portaled content, which then sticks at the window's top-left. Hide Radix's
 * popper wrapper (callers never style it) in the same commit, and show it again
 * when the ref re-attaches or the effect re-runs on reveal. Pass the returned
 * ref to the Radix Content.
 */
export function usePopperHiddenWithActivity<T extends HTMLElement>(
  ref: ForwardedRef<T>,
) {
  const wrapperRef = useRef<HTMLElement | null>(null);
  const setRefs = useCallback(
    (node: T | null) => {
      const wrapper = node?.closest<HTMLElement>(
        "[data-radix-popper-content-wrapper]",
      );
      wrapper?.style.removeProperty("display");
      wrapperRef.current = wrapper ?? null;
      // Radix's composeRefs, including React 19 ref cleanups.
      let cleanup: unknown;
      if (typeof ref === "function") cleanup = ref(node);
      else if (ref) ref.current = node;
      return () => {
        wrapperRef.current = null;
        if (typeof cleanup === "function") cleanup();
        else if (typeof ref === "function") ref(null);
        else if (ref) ref.current = null;
      };
    },
    [ref],
  );
  useLayoutEffect(() => {
    wrapperRef.current?.style.removeProperty("display");
    return () => wrapperRef.current?.style.setProperty("display", "none");
  }, []);
  return setRefs;
}
