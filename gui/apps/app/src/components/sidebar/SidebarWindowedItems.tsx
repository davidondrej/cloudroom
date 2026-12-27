import { useCallback, type ReactNode } from "react";
import {
  encodeSidebarWindowedNavigationEntries,
  SIDEBAR_WINDOWED_NAV_ATTRIBUTE,
  type SidebarWindowedNavigationEntry,
} from "./sidebarThreadShortcuts";
import {
  addItemKeyRange,
  SELECTED_NEIGHBORHOOD_RADIUS,
  useSidebarWindow,
  WindowOrderTokenContext,
} from "./windowing/use-sidebar-window";

export { addItemKeyRange, SELECTED_NEIGHBORHOOD_RADIUS };

const NO_PINNED_KEYS: ReadonlySet<string> = new Set();

function WindowedSlot({
  itemKey,
  registerNode,
  navAttrValue,
  placeholderPx,
  children,
}: {
  itemKey: string;
  registerNode: (key: string, node: HTMLDivElement | null) => void;
  navAttrValue: string | undefined;
  placeholderPx: number | undefined;
  children: ReactNode;
}) {
  const bindRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerNode(itemKey, node);
    },
    [itemKey, registerNode],
  );

  return (
    <div
      ref={bindRef}
      data-sidebar-windowed-item=""
      {...(navAttrValue !== undefined
        ? { [SIDEBAR_WINDOWED_NAV_ATTRIBUTE]: navAttrValue }
        : undefined)}
      style={
        placeholderPx === undefined ? undefined : { height: placeholderPx }
      }
    >
      {children}
    </div>
  );
}

export interface SidebarWindowedItemsProps {
  itemKeys: readonly string[];
  focusItemKey?: string;
  estimateRows: (index: number) => number;
  alwaysMountedKeys?: ReadonlySet<string>;
  getNavigationEntries?: (
    index: number,
  ) => readonly SidebarWindowedNavigationEntry[];
  renderItem: (index: number) => ReactNode;
}

export function SidebarWindowedItems({
  itemKeys,
  focusItemKey,
  estimateRows,
  alwaysMountedKeys = NO_PINNED_KEYS,
  getNavigationEntries,
  renderItem,
}: SidebarWindowedItemsProps) {
  const rowEstimates = itemKeys.map((_, idx) => Math.max(1, estimateRows(idx)));
  const { active, heightCache, mountedKeys, orderToken, registerSlotNode } =
    useSidebarWindow({ itemKeys, focusItemKey, rowEstimates });

  return (
    <WindowOrderTokenContext.Provider value={orderToken}>
      {itemKeys.map((key, index) => {
        const mounted =
          !active ||
          mountedKeys.has(key) ||
          alwaysMountedKeys.has(key) ||
          focusItemKey === key;

        const rows = rowEstimates[index] ?? 1;
        let placeholderPx: number | undefined;
        let navAttrValue: string | undefined;

        if (!mounted) {
          const cached = heightCache.byKey.get(key);
          placeholderPx =
            cached && cached.rows === rows
              ? cached.height
              : rows * heightCache.rowUnitPx;

          const entries = getNavigationEntries?.(index);
          if (entries && entries.length > 0) {
            navAttrValue = encodeSidebarWindowedNavigationEntries(entries);
          }
        }

        return (
          <WindowedSlot
            key={key}
            itemKey={key}
            registerNode={registerSlotNode}
            navAttrValue={navAttrValue}
            placeholderPx={placeholderPx}
          >
            {mounted ? renderItem(index) : null}
          </WindowedSlot>
        );
      })}
    </WindowOrderTokenContext.Provider>
  );
}
