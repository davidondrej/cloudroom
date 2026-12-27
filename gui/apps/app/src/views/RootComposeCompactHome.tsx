import { createContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { OverflowFade } from "@/components/ui/overflow-fade";
import {
  MOBILE_RECENT_LABEL_HEIGHT_PX,
  MOBILE_RECENT_ROW_HEIGHT_PX,
} from "./RootComposeMobileRecents";

const COMPACT_HOME_CHROME_OFFSET_PX = 56;
const COMPACT_HOME_COLUMN_CLASS = "mx-auto w-full max-w-[760px] px-4";
const COMPACT_HOME_REST_VISIBLE_ROWS = 4.5;
const COMPACT_HOME_SCROLLED_VISIBLE_ROWS = 5.5;
const COMPACT_HOME_SCROLLED_BAND_PX =
  COMPACT_HOME_SCROLLED_VISIBLE_ROWS * MOBILE_RECENT_ROW_HEIGHT_PX +
  MOBILE_RECENT_LABEL_HEIGHT_PX;
const COMPACT_HOME_REST_OFFSET_PX =
  (COMPACT_HOME_SCROLLED_VISIBLE_ROWS - COMPACT_HOME_REST_VISIBLE_ROWS) *
  MOBILE_RECENT_ROW_HEIGHT_PX;

/** Below this, the list keeps the room and the row above it hides, e.g. while a long prompt is typed. */
const COMPACT_HOME_MIN_LIST_PX =
  1.5 * MOBILE_RECENT_ROW_HEIGHT_PX + MOBILE_RECENT_LABEL_HEIGHT_PX;

/** With a row above it (`topRowHeight`), the list always starts where it rests, right under that row. */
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
    COMPACT_HOME_CHROME_OFFSET_PX + topRowHeight,
    regionHeight -
      composerHeight -
      COMPACT_HOME_SCROLLED_BAND_PX +
      (topRowHeight > 0 ? COMPACT_HOME_REST_OFFSET_PX : 0),
  );
}

/** True inside the phone home's composer: it rests as one slim row until tapped (Doop vwxL6aQxdm feedback). */
export const CompactHomeComposerContext = createContext(false);

interface RootComposeCompactHomeProps {
  children: ReactNode;
  composer: ReactNode;
}

function useCompactHomeMetrics() {
  const regionRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const bottomSpacerRef = useRef<HTMLDivElement>(null);
  const restOffsetRef = useRef<HTMLDivElement>(null);
  const topRowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const region = regionRef.current;
    const composer = composerRef.current;
    const scrollViewport = scrollViewportRef.current;
    const bottomSpacer = bottomSpacerRef.current;
    const restOffset = restOffsetRef.current;
    const topRow = topRowRef.current;
    if (!region || !composer || !scrollViewport || !bottomSpacer) return;
    if (!restOffset || !topRow) return;
    const measure = () => {
      const regionHeight = region.offsetHeight;
      const composerHeight = composer.offsetHeight;
      const rowHeight = topRow.offsetHeight;
      const isRowShown =
        rowHeight > 0 &&
        regionHeight - composerHeight - rowHeight >=
          COMPACT_HOME_CHROME_OFFSET_PX + COMPACT_HOME_MIN_LIST_PX;
      const topRowHeight = isRowShown ? rowHeight : 0;
      const top = getCompactHomeScrollViewportTop({
        regionHeight,
        composerHeight,
        topRowHeight,
      });
      scrollViewport.style.top = `${top}px`;
      bottomSpacer.style.height = `${composerHeight}px`;
      restOffset.style.height = `${isRowShown ? 0 : COMPACT_HOME_REST_OFFSET_PX}px`;
      topRow.style.top = `${top - topRowHeight}px`;
      topRow.style.visibility = isRowShown ? "" : "hidden";
      topRow.style.setProperty(
        "--room-phone-home-room-above",
        `${top - topRowHeight - COMPACT_HOME_CHROME_OFFSET_PX}px`,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    observer.observe(composer);
    observer.observe(topRow);
    return () => observer.disconnect();
  }, []);

  return {
    regionRef,
    composerRef,
    scrollViewportRef,
    bottomSpacerRef,
    restOffsetRef,
    topRowRef,
  };
}

export function RootComposeCompactHome({
  children,
  composer,
}: RootComposeCompactHomeProps) {
  const {
    regionRef,
    composerRef,
    scrollViewportRef,
    bottomSpacerRef,
    restOffsetRef,
    topRowRef,
  } = useCompactHomeMetrics();

  return (
    <div
      ref={regionRef}
      data-testid="root-compose-compact-home"
      className="relative min-h-0 flex-1"
    >
      <div
        ref={scrollViewportRef}
        data-testid="root-compose-compact-scroll-viewport"
        className="absolute inset-x-0 bottom-0 overflow-y-auto overscroll-contain"
        style={{ top: COMPACT_HOME_CHROME_OFFSET_PX }}
      >
        <div
          ref={restOffsetRef}
          aria-hidden
          data-testid="root-compose-compact-recents-offset"
          style={{ height: COMPACT_HOME_REST_OFFSET_PX }}
        />
        <div className={COMPACT_HOME_COLUMN_CLASS}>{children}</div>
        <div ref={bottomSpacerRef} aria-hidden />
      </div>
      {/* A plugin's own row above Recent (the Director draws into it). It stays while the list scrolls. What it draws
          may grow upward, over the empty space: `--room-phone-home-room-above` is how far. */}
      <div
        ref={topRowRef}
        className={`absolute inset-x-0 z-10 [body[data-phone-search]_&]:hidden ${COMPACT_HOME_COLUMN_CLASS}`}
      >
        <div data-phone-home-top-slot="" />
      </div>
      <div
        ref={composerRef}
        data-testid="root-compose-compact-composer"
        className="absolute inset-x-0 bottom-0 z-10 [body[data-phone-search]_&]:hidden"
      >
        <OverflowFade placement="above" tone="background" size="lg" />
        <div className="bg-background pb-4">
          <div className={COMPACT_HOME_COLUMN_CLASS}>
            <CompactHomeComposerContext.Provider value>{composer}</CompactHomeComposerContext.Provider>
          </div>
        </div>
      </div>
    </div>
  );
}
