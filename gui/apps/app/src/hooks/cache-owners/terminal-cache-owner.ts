import type { QueryClient } from "@tanstack/react-query";
import type {
  TerminalListResponse,
  TerminalSession,
} from "@cloudroom/server-contract";
import {
  allTerminalsQueryKeyPrefix,
  terminalsQueryKey,
  type TerminalQueryScope,
} from "../queries/query-keys";

function resolveScopes(session: TerminalSession): TerminalQueryScope[] {
  if (session.threadId !== null) {
    return [{ kind: "thread", threadId: session.threadId }];
  }
  if (session.environmentId !== null) {
    return [{ environmentId: session.environmentId, kind: "environment" }];
  }
  return [
    { hostId: session.hostId, kind: "host_path" },
    { cwd: session.initialCwd, hostId: session.hostId, kind: "host_path" },
  ];
}

function upsertSession(
  existing: TerminalListResponse | undefined,
  session: TerminalSession,
): TerminalListResponse {
  if (!existing) return { sessions: [session] };
  const idx = existing.sessions.findIndex((item) => item.id === session.id);
  if (idx === -1) return { sessions: [...existing.sessions, session] };
  const next = existing.sessions.slice();
  next[idx] = session;
  return { sessions: next };
}

function dropSession(
  existing: TerminalListResponse | undefined,
  terminalId: string,
): TerminalListResponse | undefined {
  if (!existing) return existing;
  const filtered = existing.sessions.filter((item) => item.id !== terminalId);
  return filtered.length === existing.sessions.length
    ? existing
    : { sessions: filtered };
}

export function applyTerminalSessionUpsert({
  queryClient,
  session,
}: {
  queryClient: QueryClient;
  session: TerminalSession;
}): void {
  for (const scope of resolveScopes(session)) {
    queryClient.setQueryData<TerminalListResponse>(
      terminalsQueryKey(scope),
      (current) => upsertSession(current, session),
    );
  }
  void queryClient.invalidateQueries({
    queryKey: allTerminalsQueryKeyPrefix(),
  });
}

export function applyTerminalSessionClose({
  queryClient,
  session,
  terminalId,
}: {
  queryClient: QueryClient;
  session: TerminalSession;
  terminalId: string;
}): void {
  for (const scope of resolveScopes(session)) {
    queryClient.setQueryData<TerminalListResponse>(
      terminalsQueryKey(scope),
      (current) =>
        session.status === "exited"
          ? dropSession(current, terminalId)
          : upsertSession(current, session),
    );
  }
  void queryClient.invalidateQueries({
    queryKey: allTerminalsQueryKeyPrefix(),
  });
}
