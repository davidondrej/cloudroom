import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEventHandler,
} from "react";
import {
  closestCenter,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DndContextProps,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  type MeasuringConfiguration,
  type Modifier,
  type Sensor,
  type TouchSensorOptions,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@/lib/sortable";
import {
  useDragClickSuppression,
  type ConsumeDragClickSuppression,
} from "@/components/ui/use-drag-click-suppression";

const VERTICAL_MODIFIERS: Modifier[] = [
  ({ transform }) => ({ ...transform, x: 0 }),
];
const POINTER_RELEASE_EVENTS = ["mouseup", "touchend", "touchcancel"] as const;

export const reorderCollisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCenter(args);
};

export interface UseReorderDndArgs {
  onDragEnd: (event: DragEndEvent) => void;
  onDragStart?: (event: DragStartEvent) => void;
  onDragMove?: (event: DragMoveEvent) => void;
  onDragOver?: (event: DragOverEvent) => void;
  onDragCancel?: () => void;
  collisionDetection?: CollisionDetection;
  touchSensor?: Sensor<TouchSensorOptions>;
  axis?: "vertical" | "free";
  measuring?: MeasuringConfiguration;
}

export type ReorderDndContextProps = Pick<
  DndContextProps,
  | "sensors"
  | "collisionDetection"
  | "onDragStart"
  | "onDragMove"
  | "onDragOver"
  | "onDragCancel"
  | "onDragEnd"
  | "modifiers"
  | "measuring"
>;

export interface UseReorderDndResult {
  dndContextProps: ReorderDndContextProps;
  consumeClickSuppression: ConsumeDragClickSuppression;
  onClickCapture: MouseEventHandler<HTMLElement>;
}

function matchesDragPointerRelease(
  activator: Event | null | undefined,
  release: Event,
): boolean {
  if (!activator) return false;
  if (release.type === "mouseup") return activator.type === "mousedown";
  if (activator.type !== "touchstart") return false;
  const activeTouch = (activator as TouchEvent).touches[0];
  if (!activeTouch) return false;
  // Another finger lifting must not cancel the live drag finger.
  const remaining = (release as TouchEvent).touches;
  for (let i = 0; i < remaining.length; i += 1) {
    if (remaining[i]?.identifier === activeTouch.identifier) return false;
  }
  return true;
}

// dnd-kit pointer sensors miss a release arriving before React commits drag
// start (quick flick or busy main thread); listening on window catches those
// orphaned releases after sensor handlers run (#2329).
function subscribeDragRecovery(
  activator: Event | null | undefined,
  onCancel: () => void,
): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.code === "Escape") onCancel();
  };
  const onRelease = (event: Event) => {
    if (matchesDragPointerRelease(activator, event)) onCancel();
  };
  document.addEventListener("keydown", onKeyDown);
  for (const type of POINTER_RELEASE_EVENTS) {
    window.addEventListener(type, onRelease);
  }
  return () => {
    document.removeEventListener("keydown", onKeyDown);
    for (const type of POINTER_RELEASE_EVENTS) {
      window.removeEventListener(type, onRelease);
    }
  };
}

export function useReorderDnd({
  onDragEnd,
  onDragStart,
  onDragMove,
  onDragOver,
  onDragCancel,
  collisionDetection = reorderCollisionDetection,
  touchSensor = TouchSensor,
  axis = "vertical",
  measuring,
}: UseReorderDndArgs): UseReorderDndResult {
  const clickSuppression = useDragClickSuppression();

  const callbacksRef = useRef({ onDragStart, onDragCancel, onDragEnd });
  useLayoutEffect(() => {
    callbacksRef.current = { onDragStart, onDragCancel, onDragEnd };
  }, [onDragStart, onDragCancel, onDragEnd]);

  const detachRecoveryRef = useRef<(() => void) | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(touchSensor, {
      activationConstraint: { delay: 200, tolerance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handlers = useMemo(() => {
    const detachRecovery = (): boolean => {
      const detach = detachRecoveryRef.current;
      if (detach === null) return false;
      detachRecoveryRef.current = null;
      detach();
      return true;
    };
    const onCancel = () => {
      if (!detachRecovery()) return;
      clickSuppression.clearDragClickSuppressionSoon();
      callbacksRef.current.onDragCancel?.();
    };
    const onClickCapture: MouseEventHandler<HTMLElement> = (event) => {
      if (!clickSuppression.consumeDragClickSuppression()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    return {
      detachRecovery,
      onClickCapture,
      onDragStart(event: DragStartEvent) {
        detachRecovery();
        detachRecoveryRef.current = subscribeDragRecovery(
          event.activatorEvent,
          onCancel,
        );
        clickSuppression.beginDragClickSuppression();
        callbacksRef.current.onDragStart?.(event);
      },
      onDragCancel: onCancel,
      onDragEnd(event: DragEndEvent) {
        detachRecovery();
        clickSuppression.clearDragClickSuppressionSoon();
        callbacksRef.current.onDragEnd(event);
      },
    };
  }, [clickSuppression]);

  useEffect(() => () => void handlers.detachRecovery(), [handlers]);

  const dndContextProps = useMemo<ReorderDndContextProps>(
    () => ({
      sensors,
      collisionDetection,
      measuring,
      modifiers: axis === "vertical" ? VERTICAL_MODIFIERS : [],
      onDragStart: handlers.onDragStart,
      onDragMove,
      onDragOver,
      onDragCancel: handlers.onDragCancel,
      onDragEnd: handlers.onDragEnd,
    }),
    [
      axis,
      collisionDetection,
      handlers,
      measuring,
      onDragMove,
      onDragOver,
      sensors,
    ],
  );

  return {
    dndContextProps,
    consumeClickSuppression: clickSuppression.consumeDragClickSuppression,
    onClickCapture: handlers.onClickCapture,
  };
}
