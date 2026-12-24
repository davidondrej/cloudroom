import { cn } from "@cloudroom/shared-ui/lib/utils";

let markPainted = () => {};
let painted: Promise<void>;

export function resetRouteContentPaintForTest(): void {
  painted = new Promise((resolve) => {
    markPainted = resolve;
  });
}
resetRouteContentPaintForTest();

/** Optional work (plugins, overlays) waits for the first page to show. */
export const whenRouteContentPainted = () => painted;
export const markRouteContentPainted = () => markPainted();

export function supportsScrollAnchoring(): boolean {
  const css: { supports?: typeof CSS.supports } | undefined = globalThis.CSS;
  return css?.supports?.("overflow-anchor", "none") ?? false;
}

/** Covers the window during a drag: an iframe would swallow the pointer. */
export function IframeDragGuardOverlay({
  active,
  cursor,
}: {
  active: boolean;
  cursor: "col-resize" | "row-resize";
}) {
  if (!active) return null;
  return (
    <div
      aria-hidden
      data-testid="iframe-drag-guard-overlay"
      className={cn(
        "fixed inset-0 z-50",
        cursor === "col-resize" ? "cursor-col-resize" : "cursor-row-resize",
      )}
    />
  );
}
