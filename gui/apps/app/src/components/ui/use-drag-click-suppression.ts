import { useEffect, useMemo, useRef } from "react";

const DRAG_CLICK_SUPPRESSION_MS = 350;

export type ConsumeDragClickSuppression = () => boolean;

interface UseDragClickSuppressionResult {
  beginDragClickSuppression: () => void;
  clearDragClickSuppressionSoon: () => void;
  consumeDragClickSuppression: ConsumeDragClickSuppression;
}

interface SuppressionState {
  active: boolean;
  timer: number | null;
}

function cancelTimer(state: SuppressionState): void {
  if (state.timer === null) return;
  window.clearTimeout(state.timer);
  state.timer = null;
}

export function useDragClickSuppression(): UseDragClickSuppressionResult {
  const stateRef = useRef<SuppressionState>({ active: false, timer: null });

  const controls = useMemo<UseDragClickSuppressionResult>(
    () => ({
      beginDragClickSuppression() {
        cancelTimer(stateRef.current);
        stateRef.current.active = true;
      },
      clearDragClickSuppressionSoon() {
        cancelTimer(stateRef.current);
        stateRef.current.timer = window.setTimeout(() => {
          stateRef.current.timer = null;
          stateRef.current.active = false;
        }, DRAG_CLICK_SUPPRESSION_MS);
      },
      consumeDragClickSuppression() {
        if (!stateRef.current.active) return false;
        cancelTimer(stateRef.current);
        stateRef.current.active = false;
        return true;
      },
    }),
    [],
  );

  useEffect(() => {
    const state = stateRef.current;
    const onDocumentClick = (event: MouseEvent) => {
      if (!controls.consumeDragClickSuppression()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    document.addEventListener("click", onDocumentClick, true);
    return () => {
      document.removeEventListener("click", onDocumentClick, true);
      cancelTimer(state);
      state.active = false;
    };
  }, [controls]);

  return controls;
}
