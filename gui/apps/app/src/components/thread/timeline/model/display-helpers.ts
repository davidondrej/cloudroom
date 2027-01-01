import { useEffect, type CSSProperties, type RefObject } from "react";
import { isPresentationTintColor } from "@cloudroom/domain";
import type { TimelineRowPresentation } from "@cloudroom/server-contract";
import type { IconName } from "@cloudroom/shared-ui/icon";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { supportsScrollAnchoring } from "@/lib/shell/dom";

export const NESTED_TIMELINE_GROUP_LINE_CLASS_NAME =
  "relative my-1 pl-3 pr-2 before:pointer-events-none before:absolute before:bottom-1 before:left-1.5 before:top-0 before:w-px before:bg-border-seam before:content-['']";

export const TOP_LEVEL_TIMELINE_ROW_INTRINSIC_SIZE_CLASS_NAME =
  "max-md:[contain-intrinsic-block-size:auto_1.25rem]";

const MOBILE_AUTO_VISIBILITY_CLASS = "max-md:[content-visibility:auto]";
const BASE_BLOCK_PX = 48;
const LINE_BLOCK_PX = 23;
const COMPACT_LINE_WIDTH = 44;
const BLOCK_QUANTUM_PX = 24;
const USER_LINE_LIMIT = 15;

export function presentationIconName(
  presentation: { icon: TimelineRowPresentation["icon"] } | undefined,
): IconName | undefined {
  return presentation?.icon.glyph;
}

export function presentationTintStyle(
  presentation:
    | { tint?: TimelineRowPresentation["tint"] | null | undefined }
    | undefined,
): CSSProperties | undefined {
  const tint = presentation?.tint;
  if (
    !tint ||
    !isPresentationTintColor(tint.light) ||
    !isPresentationTintColor(tint.dark)
  ) {
    return undefined;
  }
  return { color: `light-dark(${tint.light.trim()}, ${tint.dark.trim()})` };
}

export function useArmTopLevelTimelineRowContainment(
  targetRef: RefObject<HTMLElement | null>,
  active = true,
): void {
  useEffect(() => {
    const node = targetRef.current;
    if (!active || !node || !supportsScrollAnchoring()) return;
    let disposed = false;
    let raf2: number | null = null;
    const raf1 = requestAnimationFrame(() => {
      if (disposed) return;
      raf2 = requestAnimationFrame(() => {
        if (!disposed) node.classList.add(MOBILE_AUTO_VISIBILITY_CLASS);
      });
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [active, targetRef]);
}

export function estimateTimelineRowIntrinsicBlockSizePx(
  row: ThreadTimelineViewRow,
): number | null {
  if (row.kind !== "conversation") return null;
  const rawLines = Math.max(1, Math.ceil(row.text.length / COMPACT_LINE_WIDTH));
  const boundedLines =
    row.role === "user" ? Math.min(rawLines, USER_LINE_LIMIT) : rawLines;
  const estimatedPx = BASE_BLOCK_PX + boundedLines * LINE_BLOCK_PX;
  return Math.ceil(estimatedPx / BLOCK_QUANTUM_PX) * BLOCK_QUANTUM_PX;
}

export function timelineRowContainmentStyle(
  row: ThreadTimelineViewRow,
): CSSProperties | undefined {
  const px = estimateTimelineRowIntrinsicBlockSizePx(row);
  return px === null ? undefined : { containIntrinsicBlockSize: `auto ${px}px` };
}
