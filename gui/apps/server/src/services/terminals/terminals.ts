import {
  findTerminals,
  getHost,
  insertTerminal,
  type TerminalFilter,
  type TerminalRow,
  updateTerminals,
} from "@cloudroom/db";
import type {
  TerminalSessionCloseReason,
  TerminalSessionStatus,
} from "@cloudroom/domain";
import type {
  CloseTerminalRequest,
  CreateTerminalRequest,
  TerminalListQuery,
  TerminalOutputQuery,
  TerminalOutputResponse,
  TerminalResizeRequest,
  TerminalSession,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { callHostOnlineRpc } from "../hosts/online-rpc.js";
import { assertUsableHostId } from "../hosts/primary-host.js";
import {
  requireEnvironment,
  requirePublicThread,
} from "../lib/entity-lookup.js";
import { emitPluginTerminalInput } from "../plugins/plugin-thread-events.js";
import { resolveStart } from "./start.js";
import { readFromComputer, tellViewers } from "./viewers.js";

/*
 * A terminal runs on a computer. The server keeps one row for it and passes messages along.
 *
 * - starting → running: its computer opened it.
 * - starting, running → disconnected: the connection to its computer dropped. It keeps running there.
 * - disconnected → running: the computer is back and still has it (reconnect.ts).
 * - any of these → exited: it ended, or was closed here. Nothing leaves this state.
 */

type TerminalDeps = Pick<AppDeps, "db" | "hub">;

export const LIVE: TerminalSessionStatus[] = [
  "starting",
  "running",
  "disconnected",
];
const OPEN_TIMEOUT_MS = 10_000;
/** All the output a computer keeps of a terminal. */
const ALL_BYTES = 4 * 1024 * 1024;

export function getTerminal(
  { db }: Pick<AppDeps, "db">,
  id: string,
): TerminalSession {
  const [terminal] = findTerminals(db, { id });
  if (!terminal)
    throw new ApiError(404, "terminal_not_found", "There is no such terminal");
  return terminal;
}

export function listTerminals(
  deps: WorkSessionDeps,
  { cwd, environmentId, hostId, threadId }: TerminalListQuery,
): TerminalSession[] {
  if (threadId !== undefined) requirePublicThread(deps.db, threadId);
  if (environmentId !== undefined) requireEnvironment(deps.db, environmentId);
  if (hostId !== undefined) assertUsableHostId(deps, { hostId });
  const scope: TerminalFilter =
    threadId !== undefined
      ? { threadId }
      : {
          environmentId: environmentId ?? null,
          hostId,
          initialCwd: cwd,
          threadId: null,
        };
  return findTerminals(deps.db, { ...scope, status: LIVE });
}

/** The one place that changes a terminal. Everyone who shows it hears of it. */
export function changeTerminals(
  { db, hub }: TerminalDeps,
  filter: TerminalFilter,
  patch: Partial<TerminalRow>,
): TerminalSession[] {
  const changed = updateTerminals(db, filter, patch);
  for (const terminal of changed) {
    if (terminal.threadId !== null)
      hub.notifyThread(terminal.threadId, ["terminals-changed"]);
    tellViewers(terminal);
  }
  return changed;
}

/** Ends them here at once. Their computer stops them now, or once it is connected again (reconnect.ts). */
export function endTerminals(
  deps: TerminalDeps,
  scope: TerminalFilter,
  closeReason: TerminalSessionCloseReason,
): TerminalSession[] {
  const ended = changeTerminals(
    deps,
    { ...scope, status: LIVE },
    { status: "exited", closeReason },
  );
  for (const terminal of ended) stopOnComputer(deps, terminal, closeReason);
  return ended;
}

export function stopOnComputer(
  { hub }: TerminalDeps,
  { hostId, id }: Pick<TerminalSession, "hostId" | "id">,
  reason: TerminalSessionCloseReason,
): void {
  hub.sendDaemonMessage(hostId, {
    type: "terminal.close",
    terminalId: id,
    reason,
  });
}

export async function openTerminal(
  deps: WorkSessionDeps,
  request: CreateTerminalRequest,
): Promise<TerminalSession> {
  const { cols, rows, start = { mode: "shell" }, target, title } = request;
  const { command, row } = await resolveStart(deps, target);
  const { hostId, id } = insertTerminal(deps.db, {
    ...row,
    cols,
    rows,
    status: "starting",
    title: title ?? "Terminal",
  });
  try {
    const opened = await callHostOnlineRpc(deps, {
      hostId,
      command: {
        ...command,
        type: "terminal.open",
        terminalId: id,
        cols,
        rows,
        start,
      },
      timeoutMs: OPEN_TIMEOUT_MS,
    });
    changeTerminals(
      deps,
      { id, status: ["starting"] },
      {
        status: "running",
        initialCwd: opened.initialCwd,
        title: title ?? opened.title,
      },
    );
    const terminal = getTerminal(deps, id);
    // A short command can end before we hear that it started.
    if (terminal.status !== "exited" || terminal.closeReason === "process-exit")
      return terminal;
    throw new ApiError(
      409,
      "terminal_open_cancelled",
      "The terminal was closed while it opened",
    );
  } catch (error) {
    // It may have opened there all the same, or still will.
    changeTerminals(
      deps,
      { id, status: LIVE },
      { status: "exited", closeReason: "open-timeout" },
    );
    stopOnComputer(deps, { hostId, id }, "open-timeout");
    if (!(error instanceof ApiError) || error.body.code !== "command_timeout")
      throw error;
    const computer =
      command.target.kind === "cloud"
        ? "The cloud sandbox"
        : getHost(deps.db, hostId)?.name;
    throw new ApiError(
      504,
      "terminal_open_timeout",
      `${computer ?? "The machine"} did not open the terminal in time. Check that it is awake and online, then try again.`,
    );
  }
}

const restarts = new Map<string, Promise<TerminalSession>>();

/** Opens a new shell in the same place, then ends the old one. Asked twice at once, it restarts once. */
export function restartTerminal(
  deps: WorkSessionDeps,
  id: string,
): Promise<TerminalSession> {
  const restart =
    restarts.get(id) ??
    replaceTerminal(deps, id).finally(() => restarts.delete(id));
  restarts.set(id, restart);
  return restart;
}

async function replaceTerminal(
  deps: WorkSessionDeps,
  id: string,
): Promise<TerminalSession> {
  const { cols, environmentId, hostId, initialCwd, rows, threadId, title } =
    getTerminal(deps, id);
  const replacement = await openTerminal(deps, {
    cols,
    rows,
    title,
    target:
      threadId !== null
        ? { kind: "thread", threadId }
        : environmentId !== null
          ? { kind: "environment", environmentId }
          : { kind: "host_path", hostId, cwd: initialCwd },
  });
  endTerminals(deps, { id }, "user");
  return replacement;
}

export function closeTerminal(
  deps: TerminalDeps,
  id: string,
  { mode, reason }: CloseTerminalRequest,
): TerminalSession {
  const terminal = getTerminal(deps, id);
  if (mode === "if-clean" && terminal.lastUserInputAt !== null) return terminal;
  return endTerminals(deps, { id }, reason)[0] ?? terminal;
}

export function renameTerminal(
  deps: TerminalDeps,
  id: string,
  title: string,
): TerminalSession {
  return changeTerminals(deps, { id }, { title })[0] ?? getTerminal(deps, id);
}

function requireLive(deps: TerminalDeps, id: string): TerminalSession {
  const terminal = getTerminal(deps, id);
  if (terminal.status !== "exited") return terminal;
  throw new ApiError(409, "terminal_not_running", "This terminal has ended");
}

export function typeInto(
  deps: TerminalDeps,
  id: string,
  dataBase64: string,
): TerminalSession {
  const live = requireLive(deps, id);
  const sent = deps.hub.sendDaemonMessage(live.hostId, {
    type: "terminal.input",
    terminalId: id,
    dataBase64,
  });
  if (!sent)
    throw new ApiError(
      502,
      "host_disconnected",
      "The computer of this terminal is not connected",
    );
  const [terminal = live] =
    live.lastUserInputAt === null
      ? changeTerminals(deps, { id }, { lastUserInputAt: Date.now() })
      : [];
  emitPluginTerminalInput(terminal);
  return terminal;
}

/** While the computer is away, its terminal gets the new size when it is back (reconnect.ts). */
export function resizeTerminal(
  deps: TerminalDeps,
  id: string,
  { cols, rows }: TerminalResizeRequest,
): TerminalSession {
  const terminal = requireLive(deps, id);
  if (terminal.cols === cols && terminal.rows === rows) return terminal;
  deps.hub.sendDaemonMessage(terminal.hostId, {
    type: "terminal.resize",
    terminalId: id,
    cols,
    rows,
  });
  return changeTerminals(deps, { id }, { cols, rows })[0] ?? terminal;
}

export async function readTerminal(
  deps: WorkSessionDeps,
  id: string,
  {
    limitChunks = Infinity,
    sinceSeq = 0,
    tailBytes = ALL_BYTES,
  }: TerminalOutputQuery,
): Promise<TerminalOutputResponse> {
  const terminal = getTerminal(deps, id);
  const { chunks, nextSeq } = await readFromComputer(
    deps,
    terminal,
    sinceSeq,
    tailBytes,
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.body.code === "terminal_not_found")
      throw new ApiError(
        409,
        "terminal_output_unavailable",
        "The output of this terminal is gone",
      );
    throw error;
  });
  const kept = chunks.slice(-limitChunks);
  return {
    chunks: kept,
    nextSeq,
    truncated: (kept[0]?.seq ?? nextSeq) > sinceSeq,
    // Only if it had ended before this read: then nothing more can come.
    ...(terminal.status === "exited" ? { exitCode: terminal.exitCode } : {}),
  };
}
