import type { Thread } from "@cloudroom/domain";
import type { TerminalSession, TimelineRow } from "@cloudroom/server-contract";
import { atom } from "jotai";
import { atomFamily } from "@/lib/atom-family";

export interface ThreadStorageFileListOptions {
  limit: number;
  query: string | null;
}

export interface PathListOptions extends ThreadStorageFileListOptions {
  includeDirectories: boolean;
  includeFiles: boolean;
}

export const DEFAULT_THREAD_STORAGE_FILE_LIST_OPTIONS: ThreadStorageFileListOptions =
  { limit: 1000, query: null };

export const DEFAULT_FILE_ONLY_PATH_LIST_OPTIONS: PathListOptions = {
  limit: 1000,
  query: null,
  includeFiles: true,
  includeDirectories: false,
};

export function hasThreadId(
  threadId: string | null | undefined,
): threadId is string {
  return Boolean(threadId);
}

export function getThreadDisplayTitle({
  id,
  title,
  titleFallback,
}: Pick<Thread, "id" | "title" | "titleFallback">): string {
  const text =
    [title, titleFallback].find((candidate) => candidate?.trim()) ??
    `Thread ${id.slice(0, 8)}`;
  return text.replace(/[\r\n\u2028\u2029]+/gu, " ");
}

export function hasThreadProvisioningFailure(
  rows: readonly TimelineRow[],
): boolean {
  return rows.some((row) =>
    row.kind === "turn"
      ? hasThreadProvisioningFailure(row.children ?? [])
      : row.kind === "system" &&
        row.systemKind === "error" &&
        row.title === "Provisioning thread failed",
  );
}

interface RetainedTerminalSessionArgs {
  retainedTerminalId: string | null;
  session: TerminalSession;
}

export function shouldShowRetainedTerminalSession({
  retainedTerminalId,
  session,
}: RetainedTerminalSessionArgs): boolean {
  switch (session.status) {
    case "starting":
    case "running":
      return true;
    case "disconnected":
      return session.id === retainedTerminalId;
    case "exited":
      return false;
  }
}

export function shouldCloseUnretainedDisconnectedTerminalSession({
  retainedTerminalId,
  session,
}: RetainedTerminalSessionArgs): boolean {
  return session.status === "disconnected" && session.id !== retainedTerminalId;
}

export interface ScrollAnchor {
  atBottom: boolean;
  offsetWithinRow: number;
  rowId: string;
}

export const threadTimelineScrollAnchorAtomFamily = atomFamily(
  (_threadId: string) => atom<ScrollAnchor | null>(null),
);
