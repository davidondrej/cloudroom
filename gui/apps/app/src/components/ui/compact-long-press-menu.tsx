import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Slot } from "@cloudroom/shared-ui/slot";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "@cloudroom/shared-ui/dropdown-menu";

const LONG_PRESS_MS = 700;
const LONG_PRESS_MOVE_SLOP_PX = 10;
const POST_LONG_PRESS_CLICK_SUPPRESSION_MS = 1000;
const LONG_PRESS_TARGET_STYLE: CSSProperties = { WebkitTouchCallout: "none" };

// Shared across nested instances so only the innermost menu claims a bubbling
// touch/pen pointerdown event.
const claimedPressEvents = new WeakSet<Event>();

interface CompactLongPressMenuProps {
  children: ReactNode;
  disabled?: boolean;
  items: ReactNode;
  label: string;
  onOpenChange?: (open: boolean) => void;
}

interface GestureState {
  timer: number | null;
  press: { pointerId: number; x: number; y: number } | null;
  suppressClickUntil: number;
}

function cancelPress(state: GestureState): void {
  if (state.timer !== null) {
    window.clearTimeout(state.timer);
    state.timer = null;
  }
  state.press = null;
}

export function CompactLongPressMenu({
  children,
  disabled = false,
  items,
  label,
  onOpenChange,
}: CompactLongPressMenuProps) {
  const [menu, setMenu] = useState({ open: false, mounted: false });
  const gestureRef = useRef<GestureState>({
    timer: null,
    press: null,
    suppressClickUntil: 0,
  });
  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  useEffect(() => {
    const gesture = gestureRef.current;
    return () => cancelPress(gesture);
  }, []);

  // A drag can start during the press, or with the menu already open.
  useEffect(() => {
    if (!disabled) return;
    cancelPress(gestureRef.current);
    setMenu((prev) => ({ ...prev, open: false }));
    onOpenChangeRef.current?.(false);
  }, [disabled]);

  const openMenu = (suppressNextClick: boolean) => {
    const gesture = gestureRef.current;
    cancelPress(gesture);
    if (suppressNextClick) {
      gesture.suppressClickUntil =
        Date.now() + POST_LONG_PRESS_CLICK_SUPPRESSION_MS;
    }
    setMenu({ open: true, mounted: true });
    onOpenChangeRef.current?.(true);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setMenu((prev) => ({ ...prev, open: nextOpen }));
    onOpenChangeRef.current?.(nextOpen);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (
      disabled ||
      (event.pointerType !== "touch" && event.pointerType !== "pen") ||
      !event.isPrimary ||
      claimedPressEvents.has(event.nativeEvent)
    ) {
      return;
    }
    claimedPressEvents.add(event.nativeEvent);
    const gesture = gestureRef.current;
    cancelPress(gesture);
    gesture.press = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    gesture.timer = window.setTimeout(() => {
      gesture.timer = null;
      if (gesture.press !== null) openMenu(true);
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const press = gestureRef.current.press;
    if (press === null || press.pointerId !== event.pointerId) return;
    if (
      Math.abs(event.clientX - press.x) > LONG_PRESS_MOVE_SLOP_PX ||
      Math.abs(event.clientY - press.y) > LONG_PRESS_MOVE_SLOP_PX
    ) {
      cancelPress(gestureRef.current);
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
    if (gestureRef.current.press?.pointerId === event.pointerId) {
      cancelPress(gestureRef.current);
    }
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (disabled || event.defaultPrevented) return;
    event.preventDefault();
    openMenu(gestureRef.current.press !== null);
  };

  const handleClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (Date.now() >= gesture.suppressClickUntil) return;
    gesture.suppressClickUntil = 0;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <>
      <Slot
        style={LONG_PRESS_TARGET_STYLE}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onContextMenu={handleContextMenu}
        onClickCapture={handleClickCapture}
      >
        {children}
      </Slot>
      {menu.mounted ? (
        <DropdownMenu open={menu.open} onOpenChange={handleOpenChange}>
          <DropdownMenuContent mobileTitle={label} aria-label={label}>
            {items}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}
