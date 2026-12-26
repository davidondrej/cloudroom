import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import type { MiniMapSlot } from "./paneContentSplitIndicator";

const CANVAS_PX = 14;
const MARGIN_PX = 1;
const VIEWPORT_SPAN = CANVAS_PX - MARGIN_PX * 2;
const STROKE_PX = 1;

interface MiniMapProps {
  slots: MiniMapSlot[];
  label: string;
  isWorking?: boolean;
}

function projectSlotBox(slot: MiniMapSlot) {
  const inset = slot.isMe ? 0 : STROKE_PX / 2;
  const x = MARGIN_PX + slot.rect.x * VIEWPORT_SPAN + inset;
  const y = MARGIN_PX + slot.rect.y * VIEWPORT_SPAN + inset;
  const width = Math.max(0, slot.rect.w * VIEWPORT_SPAN - inset * 2);
  const height = Math.max(0, slot.rect.h * VIEWPORT_SPAN - inset * 2);
  return { x, y, width, height };
}

function resolveSlotClass(slot: MiniMapSlot): string {
  if (!slot.isMe) {
    return "fill-none stroke-muted-foreground/30";
  }
  return slot.isFocused
    ? "fill-primary/70 stroke-none"
    : "fill-muted-foreground/45 stroke-none";
}

export function SplitPaneMiniMap(props: MiniMapProps) {
  const { slots, label, isWorking = false } = props;
  const hasFocusedMatch = slots.some((entry) => entry.isMe && entry.isFocused);

  return (
    <Shine active={isWorking}>
      <svg
        width={CANVAS_PX}
        height={CANVAS_PX}
        viewBox={`0 0 ${CANVAS_PX} ${CANVAS_PX}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label={label}
        className={cn(
          "pointer-events-none !size-3.5 shrink-0",
          !hasFocusedMatch && "opacity-60",
        )}
      >
        {slots.map((slot) => {
          const box = projectSlotBox(slot);
          return (
            <rect
              key={slot.paneId}
              x={box.x}
              y={box.y}
              width={box.width}
              height={box.height}
              strokeWidth={slot.isMe ? 0 : STROKE_PX}
              className={resolveSlotClass(slot)}
            />
          );
        })}
      </svg>
    </Shine>
  );
}
