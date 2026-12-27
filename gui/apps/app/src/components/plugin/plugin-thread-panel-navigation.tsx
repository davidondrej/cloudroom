import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { RoomNavigate } from "@cloudroom/plugin-sdk";

export type PluginThreadPanelOpenHandler = (
  options: Parameters<RoomNavigate["openThreadPanel"]>[0] & {
    pluginId: string;
  },
) => boolean;

const ThreadPanelOpenHandlerContext =
  createContext<PluginThreadPanelOpenHandler | null>(null);

const activeOpenerStack = new Map<symbol, PluginThreadPanelOpenHandler>();

export function PluginThreadPanelNavigationProvider({
  children,
  openThreadPanel,
}: {
  children: ReactNode;
  openThreadPanel: PluginThreadPanelOpenHandler | null;
}) {
  return (
    <ThreadPanelOpenHandlerContext.Provider value={openThreadPanel}>
      {children}
    </ThreadPanelOpenHandlerContext.Provider>
  );
}

export function usePluginThreadPanelOpenHandler(): PluginThreadPanelOpenHandler | null {
  return useContext(ThreadPanelOpenHandlerContext);
}

export function usePublishThreadPanelOpener(
  openThreadPanel: PluginThreadPanelOpenHandler,
  isActive: boolean,
): void {
  const latestHandlerRef = useRef(openThreadPanel);
  useLayoutEffect(() => {
    latestHandlerRef.current = openThreadPanel;
  }, [openThreadPanel]);

  const [registrationToken] = useState(() => Symbol("thread-panel-opener"));

  useEffect(() => {
    if (!isActive) return;
    activeOpenerStack.set(registrationToken, (options) =>
      latestHandlerRef.current(options),
    );
    return () => {
      activeOpenerStack.delete(registrationToken);
    };
  }, [isActive, registrationToken]);
}

export function getActiveThreadPanelOpener(): PluginThreadPanelOpenHandler | null {
  const registered = Array.from(activeOpenerStack.values());
  return registered.length > 0 ? registered[registered.length - 1] : null;
}

export function resetActiveThreadPanelOpenerForTest(): void {
  activeOpenerStack.clear();
}
