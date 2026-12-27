import * as React from "react";

const MENU_NAV_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "Home",
  "End",
  "PageDown",
  "PageUp",
]);

export const MENU_ITEM_LAST_HOVERED_CLASS =
  "data-[last-hovered]:bg-state-hover data-[last-hovered]:text-foreground";

interface HoverStore {
  get: () => string | null;
  set: (id: string | null) => void;
  subscribe: (listener: () => void) => () => void;
}

function createHoverStore(): HoverStore {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next) {
      if (current === next) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const MenuHoverContext = React.createContext<HoverStore | null>(null);
const noopSubscribe = () => () => {};
const getServerSnapshot = () => false;

export function MenuHoverProvider({ children }: { children: React.ReactNode }) {
  const [store] = React.useState(createHoverStore);
  return <MenuHoverContext value={store}>{children}</MenuHoverContext>;
}

export interface MenuItemHoverProps {
  "data-last-hovered": "" | undefined;
  onPointerEnter: React.PointerEventHandler;
  onKeyDown: React.KeyboardEventHandler;
}

interface MenuItemHoverHandlers {
  onPointerEnter?: React.PointerEventHandler;
  onKeyDown?: React.KeyboardEventHandler;
}

export function useMenuItemHover(handlers?: MenuItemHoverHandlers): {
  isLastHovered: boolean;
  hoverProps: MenuItemHoverProps;
} {
  const id = React.useId();
  const store = React.useContext(MenuHoverContext);
  const isLastHovered = React.useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? store.get() === id : false),
    getServerSnapshot,
  );

  const handlersRef = React.useRef(handlers);
  React.useInsertionEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  const onPointerEnter = React.useCallback<React.PointerEventHandler>(
    (event) => {
      handlersRef.current?.onPointerEnter?.(event);
      store?.set(id);
    },
    [id, store],
  );

  const onKeyDown = React.useCallback<React.KeyboardEventHandler>(
    (event) => {
      handlersRef.current?.onKeyDown?.(event);
      if (MENU_NAV_KEYS.has(event.key)) store?.set(null);
    },
    [store],
  );

  return {
    isLastHovered,
    hoverProps: {
      "data-last-hovered": isLastHovered ? "" : undefined,
      onPointerEnter,
      onKeyDown,
    },
  };
}
