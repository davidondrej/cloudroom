import { findTerminals, type TerminalFilter } from "@cloudroom/db";
import type { HostDaemonDaemonWsMessage } from "@cloudroom/host-daemon-contract";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { callHostOnlineRpc } from "../hosts/online-rpc.js";
import { changeTerminals, LIVE, stopOnComputer } from "./terminals.js";
import { catchUpViewers, showOutput } from "./viewers.js";

type TerminalDeps = Pick<AppDeps, "db" | "hub">;
type TerminalReport = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.exited" | "terminal.output" }
>;

const LIST_TIMEOUT_MS = 60_000;

export function receiveTerminalReport(
  deps: TerminalDeps,
  hostId: string,
  report: TerminalReport,
): void {
  const { terminalId } = report;
  if (report.type === "terminal.output") {
    showOutput(hostId, terminalId, report.chunk);
    return;
  }
  const { closeReason, exitCode } = report;
  changeTerminals(
    deps,
    { hostId, id: terminalId, status: LIVE },
    { status: "exited", closeReason, exitCode },
  );
}

/** The connection to a computer dropped. Its terminals keep running there. */
export function disconnectTerminals(deps: TerminalDeps, hostId: string): void {
  changeTerminals(
    deps,
    { hostId, status: ["starting", "running"] },
    { status: "disconnected" },
  );
}

/** The computer is connected again and says what it still has, so each terminal goes on, or ends the way it did there. */
export async function reconnectTerminals(
  deps: WorkSessionDeps,
  hostId: string,
): Promise<void> {
  // Also when nobody saw the drop, as after a crash of this server.
  disconnectTerminals(deps, hostId);
  const waiting: TerminalFilter = { hostId, status: ["disconnected"] };
  for (const { id } of findTerminals(deps.db, waiting))
    catchUpViewers(deps, id);
  const { terminals } = await callHostOnlineRpc(deps, {
    hostId,
    command: { type: "terminal.list" },
    timeoutMs: LIST_TIMEOUT_MS,
  });

  const kept = new Map(terminals.map((found) => [found.terminalId, found]));
  for (const { cols, id, rows } of findTerminals(deps.db, waiting)) {
    const found = kept.get(id);
    if (found && found.exitCode === undefined) {
      changeTerminals(deps, { id }, { status: "running" });
      // Its window may have a new size by now.
      deps.hub.sendDaemonMessage(hostId, {
        type: "terminal.resize",
        terminalId: id,
        cols,
        rows,
      });
    } else {
      const closeReason = found ? "process-exit" : "daemon-disconnect";
      const exitCode = found?.exitCode ?? null;
      changeTerminals(
        deps,
        { id },
        { status: "exited", closeReason, exitCode },
      );
    }
  }

  // Closed here while the computer was away.
  const live = findTerminals(deps.db, { hostId, status: LIVE });
  const wanted = new Set(live.map(({ id }) => id));
  for (const { exitCode, terminalId: id } of terminals)
    if (exitCode === undefined && !wanted.has(id))
      stopOnComputer(deps, { hostId, id }, "user");
}
