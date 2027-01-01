import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ExperimentalPluginFileMenuProps } from "@cloudroom/plugin-sdk";
import { cn } from "@cloudroom/shared-ui/lib/utils";

interface FileBar {
  slot: HTMLElement | null;
  setSlot: (slot: HTMLElement | null) => void;
  /** The pane's own menu items, like Full Screen. They sit in the file's menu, so its name gets their room. */
  paneItems: ReactNode;
  /** The open file's state, like "Unsaved changes". Its tab shows a dot. */
  status: string | null;
  setStatus: (status: string | null) => void;
}

const FileBarContext = createContext<FileBar | null>(null);

/** Set while a plugin shows the file. Then our preview only fills the bar, with the plugin's items first. */
export const PluginFileMenuContext =
  createContext<ExperimentalPluginFileMenuProps | null>(null);

export function useFileBar(): FileBar | null {
  return useContext(FileBarContext);
}

/**
 * One row for the panel: an open file's buttons sit next to its tab (docs/scopes/file-previews.md#one-row). The top bar
 * gives them a slot, and the file, which knows what they do, fills it.
 */
export function FileBarProvider({
  children,
  paneItems = null,
}: {
  children: ReactNode;
  paneItems?: ReactNode;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const bar = useMemo(
    () => ({ slot, setSlot, paneItems, status, setStatus }),
    [slot, paneItems, status],
  );
  return (
    <FileBarContext.Provider value={bar}>{children}</FileBarContext.Provider>
  );
}

export function FileStatusDot() {
  const status = useFileBar()?.status;
  return status ? (
    <span
      role="status"
      aria-label={status}
      className="size-2 shrink-0 rounded-full bg-foreground"
    />
  ) : null;
}

/** Empty for a tab that isn't a file. */
export function FileBarSlot({ className }: { className?: string }) {
  return (
    <div
      ref={useFileBar()?.setSlot}
      data-file-bar=""
      className={cn("flex shrink-0 items-center gap-1 empty:hidden", className)}
    />
  );
}
