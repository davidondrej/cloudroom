import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TerminalCreateTarget, TerminalSession } from "@cloudroom/server-contract";
import { useActiveFixedRightTerminalId, useSetFixedRightTerminalActiveTerminal } from "@/components/right-panel/store/panel-atoms";
import { applyTerminalSessionClose, applyTerminalSessionUpsert } from "@/hooks/cache-owners/terminal-cache-owner";
import {
  useEnvironmentTerminals,
  useRenameEnvironmentTerminal,
  useRenameTerminal,
  useRenameThreadTerminal,
  useTerminals,
  useThreadTerminals,
} from "@/hooks/queries/thread-terminal-queries";
import { normalizeTerminalTitle } from "./emulator-helpers";

export const DEFAULT_TERMINAL_COLS = 100;
export const DEFAULT_TERMINAL_ROWS = 30;
const NO_SESSIONS: readonly TerminalSession[] = [];
const TITLE_DEBOUNCE_MS = 250;

export type ThreadTerminalTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "environment"; environmentId: string }
  | { kind: "host_path"; cwd: string | null; hostId: string };

export interface ThreadTerminalControllerArgs {
  isPanelOpen: boolean;
  isPanelPersistedOpen: boolean;
  panelStateId?: string;
  preferredTerminalId?: string;
  syncThreadId: string | null;
  fixedPanelTarget?: TerminalCreateTarget;
  fixedTerminalId?: string;
  target: ThreadTerminalTarget;
}

export interface ThreadTerminalController {
  activeSession: TerminalSession | null;
  handleActiveTerminalSessionChange: (session: TerminalSession) => void;
  handleActiveTerminalTitleChange: (title: string) => void;
  handleSelectTerminal: (terminalId: string) => void;
  hasTerminalQueryError: boolean;
  isPanelOpen: boolean;
  shouldMountTerminalView: boolean;
}

export function shouldMountTerminalViewForPanel({
  hasPanelOpened,
  isPanelOpen,
  isPanelPersistedOpen,
}: {
  hasPanelOpened: boolean;
  isPanelOpen: boolean;
  isPanelPersistedOpen: boolean;
}): boolean {
  return isPanelOpen || (isPanelPersistedOpen && hasPanelOpened);
}

export function pickActiveTerminalId(
  sessions: readonly TerminalSession[],
  preferredTerminalId: string | null,
  fixedTerminalId?: string,
): string | null {
  if (fixedTerminalId !== undefined) return sessions.some((s) => s.id === fixedTerminalId) ? fixedTerminalId : null;
  if (preferredTerminalId && sessions.some((s) => s.id === preferredTerminalId)) return preferredTerminalId;
  return sessions[0]?.id ?? null;
}

export function useThreadTerminalController({
  isPanelOpen,
  isPanelPersistedOpen,
  panelStateId,
  preferredTerminalId,
  syncThreadId,
  fixedPanelTarget,
  fixedTerminalId,
  target,
}: ThreadTerminalControllerArgs): ThreadTerminalController {
  const queryClient = useQueryClient();
  const scopeId = target.kind === "thread" ? target.threadId : target.kind === "environment" ? target.environmentId : `${target.hostId}:${target.cwd ?? "home"}`;
  const fixedStateId = panelStateId ?? scopeId;
  const storedId = useActiveFixedRightTerminalId(fixedStateId, syncThreadId);
  const setStoredId = useSetFixedRightTerminalActiveTerminal(fixedStateId, syncThreadId, fixedPanelTarget);

  const [openedOnce, setOpenedOnce] = useState(isPanelOpen);
  if (isPanelOpen && !openedOnce) setOpenedOnce(true);
  else if (!isPanelOpen && !isPanelPersistedOpen && openedOnce) setOpenedOnce(false);

  const shouldMountTerminalView = shouldMountTerminalViewForPanel({ hasPanelOpened: openedOnce, isPanelOpen, isPanelPersistedOpen });

  const threadQuery = useThreadTerminals(target.kind === "thread" ? target.threadId : "", { enabled: isPanelOpen && target.kind === "thread" });
  const envQuery = useEnvironmentTerminals(target.kind === "environment" ? target.environmentId : "", { enabled: isPanelOpen && target.kind === "environment" });
  const hostQuery = useTerminals(
    target.kind === "host_path" ? { kind: "host_path", hostId: target.hostId, ...(target.cwd === null ? {} : { cwd: target.cwd }) } : null,
    { enabled: isPanelOpen && target.kind === "host_path" },
  );
  const query = target.kind === "thread" ? threadQuery : target.kind === "environment" ? envQuery : hostQuery;

  const renameThread = useRenameThreadTerminal();
  const renameEnv = useRenameEnvironmentTerminal();
  const renameGlobal = useRenameTerminal();

  const visibleSessions = useMemo(() => {
    const raw = query.data?.sessions ?? NO_SESSIONS;
    const scoped =
      target.kind === "host_path"
        ? raw.filter((s) => s.threadId === null && s.environmentId === null && s.hostId === target.hostId && (target.cwd === null || s.initialCwd === target.cwd))
        : raw;
    return scoped.filter((s) => s.status !== "exited");
  }, [query.data?.sessions, target]);

  const activeId = useMemo(
    () => pickActiveTerminalId(visibleSessions, preferredTerminalId ?? storedId, fixedTerminalId),
    [fixedTerminalId, preferredTerminalId, storedId, visibleSessions],
  );
  const activeSession = visibleSessions.find((s) => s.id === activeId) ?? null;

  useEffect(() => {
    if (!isPanelOpen || query.isLoading || query.error || preferredTerminalId !== undefined || storedId === activeId) return;
    setStoredId(activeId);
  }, [activeId, isPanelOpen, preferredTerminalId, query.error, query.isLoading, setStoredId, storedId]);

  const pendingRenameRef = useRef<{ terminalId: string; title: string } | null>(null);
  const renameTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (renameTimerRef.current !== null) window.clearTimeout(renameTimerRef.current);
  }, []);

  const handleSelectTerminal = useCallback((id: string) => setStoredId(id), [setStoredId]);

  const handleActiveTerminalSessionChange = useCallback(
    (session: TerminalSession) => {
      if (session.status === "exited") applyTerminalSessionClose({ queryClient, session, terminalId: session.id });
      else applyTerminalSessionUpsert({ queryClient, session });
    },
    [queryClient],
  );

  const handleActiveTerminalTitleChange = useCallback(
    (rawTitle: string) => {
      if (!activeSession || activeSession.status !== "running") return;
      const next = normalizeTerminalTitle({ title: rawTitle });
      if (!next || next === activeSession.title) return;
      const last = pendingRenameRef.current;
      if (last?.terminalId === activeSession.id && last.title === next) return;

      const req = { terminalId: activeSession.id, title: next };
      pendingRenameRef.current = req;
      if (renameTimerRef.current !== null) window.clearTimeout(renameTimerRef.current);
      renameTimerRef.current = window.setTimeout(() => {
        renameTimerRef.current = null;
        const onSettled = () => {
          if (pendingRenameRef.current?.terminalId === req.terminalId && pendingRenameRef.current.title === req.title) {
            pendingRenameRef.current = null;
          }
        };
        if (target.kind === "thread") renameThread.mutate({ threadId: scopeId, ...req }, { onSettled });
        else if (target.kind === "environment") renameEnv.mutate({ environmentId: scopeId, ...req }, { onSettled });
        else renameGlobal.mutate(req, { onSettled });
      }, TITLE_DEBOUNCE_MS);
    },
    [activeSession, renameEnv, renameGlobal, renameThread, scopeId, target.kind],
  );

  return {
    activeSession,
    handleActiveTerminalSessionChange,
    handleActiveTerminalTitleChange,
    handleSelectTerminal,
    hasTerminalQueryError: query.error !== null,
    isPanelOpen,
    shouldMountTerminalView,
  };
}
