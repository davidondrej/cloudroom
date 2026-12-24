import { createContext, useContext } from "react";
import type { AppShortcutPresentation } from "@/lib/settings/shortcuts";

export const THREAD_SHORTCUT_TARGET_SELECTOR =
  "[data-sidebar-thread-shortcut-target]";

export const SIDEBAR_WINDOWED_NAV_ATTRIBUTE = "data-sidebar-windowed-nav";

/** Threads inside a collapsed section (Pinned) that remain addressable by Cmd+1–9. */
export const SIDEBAR_COLLAPSED_NAV_ATTRIBUTE = "data-sidebar-collapsed-nav";

const NUMERIC_SHORTCUT_CAP = 9;

export interface SidebarWindowedNavigationEntry {
  threadId: string;
  projectId: string;
  isChild?: boolean;
}

export interface SidebarThreadShortcutTarget {
  element: HTMLAnchorElement | null;
  key: string;
  threadId: string;
  projectId: string | null;
  isChild: boolean;
}

export type SidebarThreadShortcutPresentation = AppShortcutPresentation;

export const EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS: ReadonlyMap<
  string,
  SidebarThreadShortcutPresentation
> = new Map();

export const SidebarThreadShortcutKeysContext = createContext<
  ReadonlyMap<string, SidebarThreadShortcutPresentation>
>(EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS);

export function useSidebarThreadShortcut(
  threadId: string,
): SidebarThreadShortcutPresentation | undefined {
  return useContext(SidebarThreadShortcutKeysContext).get(threadId);
}

export function encodeSidebarWindowedNavigationEntries(
  entries: readonly SidebarWindowedNavigationEntry[],
): string {
  const parts: string[] = [];
  for (const entry of entries) {
    parts.push(
      entry.isChild
        ? `${entry.threadId}:${entry.projectId}:child`
        : `${entry.threadId}:${entry.projectId}`,
    );
  }
  return parts.join(" ");
}

function decodePlaceholderTokens(
  rawValue: string,
  remainingSlots: number,
  startingIndex: number,
): SidebarThreadShortcutTarget[] {
  const decoded: SidebarThreadShortcutTarget[] = [];
  for (const token of rawValue.split(" ")) {
    if (decoded.length >= remainingSlots) {
      break;
    }
    const segments = token.split(":");
    const threadId = segments[0];
    const projectId = segments[1];
    if (!threadId || !projectId) {
      continue;
    }
    decoded.push({
      element: null,
      key: String(startingIndex + decoded.length + 1),
      threadId,
      projectId,
      isChild: segments[2] === "child",
    });
  }
  return decoded;
}

function scanSidebarThreadTargets(
  root: HTMLElement | null,
  maxCount: number,
  placeholderAttr: string,
): SidebarThreadShortcutTarget[] {
  if (!root || maxCount <= 0) {
    return [];
  }

  const matchedNodes = root.querySelectorAll<HTMLElement>(
    `${THREAD_SHORTCUT_TARGET_SELECTOR}, [${placeholderAttr}]`,
  );
  const collected: SidebarThreadShortcutTarget[] = [];

  for (const node of matchedNodes) {
    if (collected.length >= maxCount) {
      break;
    }
    if (node instanceof HTMLAnchorElement) {
      const threadId = node.dataset.sidebarThreadId;
      if (!threadId) continue;
      collected.push({
        element: node,
        key: String(collected.length + 1),
        threadId,
        projectId: node.dataset.sidebarProjectId ?? null,
        isChild: node.dataset.sidebarThreadChild !== undefined,
      });
      continue;
    }

    const encoded = node.getAttribute(placeholderAttr);
    if (!encoded) continue;
    const decoded = decodePlaceholderTokens(
      encoded,
      maxCount - collected.length,
      collected.length,
    );
    for (const target of decoded) {
      collected.push(target);
    }
  }

  return collected;
}

export function getSidebarThreadShortcutTargets(
  root: HTMLElement | null,
): SidebarThreadShortcutTarget[] {
  return scanSidebarThreadTargets(
    root,
    NUMERIC_SHORTCUT_CAP,
    SIDEBAR_COLLAPSED_NAV_ATTRIBUTE,
  );
}

export function getSidebarThreadNavigationTargets(
  root: HTMLElement | null,
): SidebarThreadShortcutTarget[] {
  return scanSidebarThreadTargets(
    root,
    Number.POSITIVE_INFINITY,
    SIDEBAR_WINDOWED_NAV_ATTRIBUTE,
  );
}
