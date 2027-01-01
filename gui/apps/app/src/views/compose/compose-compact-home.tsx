import { createContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { MOBILE_RECENT_LABEL_HEIGHT_PX, MOBILE_RECENT_ROW_HEIGHT_PX } from "./compose-mobile-recents";

const CHROME_TOP_PX = 56;
const COLUMN_CLASS = "mx-auto w-full max-w-[760px] px-4";
const SCROLLED_BAND_PX = 5.5 * MOBILE_RECENT_ROW_HEIGHT_PX + MOBILE_RECENT_LABEL_HEIGHT_PX;
const REST_OFFSET_PX = MOBILE_RECENT_ROW_HEIGHT_PX;
// Minimum room for recents before hiding the plugin row above it (e.g. while typing a long prompt).
const MIN_RECENTS_PX = 1.5 * MOBILE_RECENT_ROW_HEIGHT_PX + MOBILE_RECENT_LABEL_HEIGHT_PX;

export function getCompactHomeScrollViewportTop({
  regionHeight,
  composerHeight,
  topRowHeight = 0,
}: {
  regionHeight: number;
  composerHeight: number;
  topRowHeight?: number;
}): number {
  return Math.max(
    CHROME_TOP_PX + topRowHeight,
    regionHeight - composerHeight - SCROLLED_BAND_PX + (topRowHeight > 0 ? REST_OFFSET_PX : 0),
  );
}

/** True inside the phone home's composer: it rests as one slim row until tapped (Doop vwxL6aQxdm feedback). */
export const CompactHomeComposerContext = createContext(false);

export function RootComposeCompactHome({ children, composer }: { children: ReactNode; composer: ReactNode }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const offsetRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const [host, dock, scroller, tail, offset, slot] = [
      hostRef.current,
      dockRef.current,
      scrollerRef.current,
      tailRef.current,
      offsetRef.current,
      slotRef.current,
    ];
    if (!host || !dock || !scroller || !tail || !offset || !slot) return;

    const layout = () => {
      const regionHeight = host.offsetHeight;
      const composerHeight = dock.offsetHeight;
      const slotH = slot.offsetHeight;
      const showSlot = slotH > 0 && regionHeight - composerHeight - slotH >= CHROME_TOP_PX + MIN_RECENTS_PX;
      const topRowHeight = showSlot ? slotH : 0;
      const top = getCompactHomeScrollViewportTop({ regionHeight, composerHeight, topRowHeight });

      scroller.style.top = `${top}px`;
      tail.style.height = `${composerHeight}px`;
      offset.style.height = `${showSlot ? 0 : REST_OFFSET_PX}px`;
      slot.style.top = `${top - topRowHeight}px`;
      slot.style.visibility = showSlot ? "" : "hidden";
      slot.style.setProperty("--room-phone-home-room-above", `${top - topRowHeight - CHROME_TOP_PX}px`);
    };

    layout();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(layout);
    for (const node of [host, dock, slot]) ro.observe(node);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={hostRef} data-testid="root-compose-compact-home" className="relative min-h-0 flex-1">
      <div
        ref={scrollerRef}
        data-testid="root-compose-compact-scroll-viewport"
        className="absolute inset-x-0 bottom-0 overflow-y-auto overscroll-contain"
        style={{ top: CHROME_TOP_PX }}
      >
        <div ref={offsetRef} aria-hidden data-testid="root-compose-compact-recents-offset" style={{ height: REST_OFFSET_PX }} />
        <div className={COLUMN_CLASS}>{children}</div>
        <div ref={tailRef} aria-hidden />
      </div>

      {/* Plugin slot pinned above Recent (Director renders here; grows upward via --room-phone-home-room-above). */}
      <div ref={slotRef} className={`absolute inset-x-0 z-10 [body[data-phone-search]_&]:hidden ${COLUMN_CLASS}`}>
        <div data-phone-home-top-slot="" />
      </div>

      <div ref={dockRef} data-testid="root-compose-compact-composer" className="absolute inset-x-0 bottom-0 z-10 [body[data-phone-search]_&]:hidden">
        <OverflowFade placement="above" tone="background" size="lg" />
        <div className="bg-background pb-4">
          <div className={COLUMN_CLASS}>
            <CompactHomeComposerContext.Provider value>{composer}</CompactHomeComposerContext.Provider>
          </div>
        </div>
      </div>
    </div>
  );
}
