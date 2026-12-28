import { emitPluginTerminalInput } from "../plugins/plugin-thread-events.js";
import { requireLiveThreadStoragePath } from "../threads/thread-storage.js";
import { resolveHostEnvironment } from "../hosts/host-environment.js";
import { randomUUID } from "node:crypto";
import {
  createTerminalSession,
  getHost,
  getSessionById,
  getTerminalSession,
  listTerminalSessions,
  updateTerminalSession,
  updateTerminalSessions,
  type TerminalSessionMutation,
  type TerminalSessionRow,
} from "@cloudroom/db";
import type { TerminalSessionCloseReason } from "@cloudroom/domain";
import type {
  HostDaemonDaemonWsMessage,
  HostDaemonServerWsMessage,
} from "@cloudroom/host-daemon-contract";
import type {
  CloseTerminalRequest,
  CreateTerminalRequest,
  TerminalClientMessage,
  TerminalInputRequest,
  TerminalCreateTarget,
  TerminalListQuery,
  TerminalOutputChunk,
  TerminalOutputQuery,
  TerminalOutputResponse,
  TerminalResizeRequest,
  TerminalSession,
  UpdateTerminalRequest,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps, ServerLogger } from "../../types.js";
import {
  assertUsableHostId,
  requireConnectedPrimaryHostId,
} from "../hosts/primary-host.js";
import {
  requireConnectedHostSession,
  requireEnvironment,
  requirePublicThread,
  requireReadyEnvironment,
} from "../lib/entity-lookup.js";
import {
  isSuspendedHostUnavailableError,
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../lib/lifecycle-api-errors.js";
import { requireWorkspaceCommandTarget } from "../environments/workspace-command-target.js";
import { restoreParkedWorktree } from "../environments/environment-engine.js";
import {
  type PendingRpcKey,
  PendingRpcRegistry,
} from "./pending-rpc-registry.js";

const DEFAULT_TERMINAL_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_TERMINAL_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_TERMINAL_START: NonNullable<CreateTerminalRequest["start"]> = {
  mode: "shell",
};
const HOST_HOME_INITIAL_CWD = "~";
const BROWSER_TERMINAL_REPLAY_MAX_BYTES = 512 * 1024;
const TERMINAL_SCROLLBACK_MAX_BYTES = 4 * 1024 * 1024;
const TERMINAL_ATTACH_CANCELLED = new Error("Terminal attach cancelled");
const DAEMON_OWNED_TERMINAL_STATUSES = ["starting", "running"] as const;
const NON_TERMINAL_SESSION_STATUSES = [
  ...DAEMON_OWNED_TERMINAL_STATUSES,
  "disconnected",
] as const;

type TerminalOpenedMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.opened" }
>;
type TerminalReplayMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.replay" }
>;
type TerminalOutputMessage = Extract<
  HostDaemonDaemonWsMessage,
  { type: "terminal.output" }
>;
type TerminalApiErrorStatus = ConstructorParameters<typeof ApiError>[0];
type RunningBrowserTerminalSession = TerminalSessionRow & {
  daemonSessionId: string;
  status: "running";
};

interface TerminalClientSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

interface PendingTerminalRpcKey extends PendingRpcKey {
  daemonSessionId: string;
  requestId: string;
  terminalId: string;
}

interface PendingTerminalCloseKey extends PendingRpcKey {
  closeReason: TerminalSessionCloseReason;
  daemonSessionId: string;
  terminalId: string;
}

interface PendingTerminalAttachKey extends PendingTerminalRpcKey {
  socket: TerminalClientSocket;
}

type TerminalDaemonOpenTarget = Extract<
  HostDaemonServerWsMessage,
  { type: "terminal.open" }
>["target"];
type TerminalLaunchTarget =
  | Exclude<TerminalCreateTarget, { kind: "thread" }>
  | { kind: "cloud"; threadId: string };
type CloudTerminalTarget = Omit<
  Extract<TerminalDaemonOpenTarget, { kind: "cloud" }>,
  "kind"
>;

interface ResolvedTerminalLaunchTarget {
  daemonTarget: TerminalDaemonOpenTarget;
  environmentId: string | null;
  hostId: string;
  initialCwd: string;
}

interface TerminalSessionLifecycleOptions {
  attachTimeoutMs?: number;
  closeTimeoutMs?: number;
  cloudTerminal?: (threadId: string) => Promise<CloudTerminalTarget>;
  config: AppDeps["config"];
  db: AppDeps["db"];
  hub: AppDeps["hub"];
  logger: ServerLogger;
  openTimeoutMs?: number;
}

interface TerminalCreatePayload {
  cols: number;
  rows: number;
  start?: NonNullable<CreateTerminalRequest["start"]>;
  title?: string;
}

function toTerminalOutputChunk(
  chunk: TerminalOutputMessage["chunk"],
): TerminalOutputChunk {
  return {
    seq: chunk.seq,
    dataBase64: chunk.dataBase64,
  };
}

function terminalRpcKey(
  daemonSessionId: string,
  terminalId: string,
  requestId: string,
): string {
  return `${daemonSessionId}\0${terminalId}\0${requestId}`;
}

function terminalResponseRpcKey(
  daemonSessionId: string,
  message: { requestId: string; terminalId: string },
): string {
  return terminalRpcKey(daemonSessionId, message.terminalId, message.requestId);
}

function terminalTimeoutError(code: string, message: string): () => ApiError {
  return () => new ApiError(504, code, message);
}

function titleFromCommand(command: string): string {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (normalized.length <= 80) {
    return normalized;
  }
  return `${normalized.slice(0, 77)}...`;
}

function initialTitleForTerminal(
  payload: TerminalCreatePayload,
  existingSessionCount: number,
): string {
  if (payload.title !== undefined) {
    return payload.title;
  }
  if (payload.start?.mode === "command") {
    return titleFromCommand(payload.start.command);
  }
  if (payload.start?.mode === "argv") {
    return titleFromCommand(payload.start.argv.join(" "));
  }
  return `Terminal ${existingSessionCount + 1}`;
}

interface BoundedTerminalOutput {
  chunks: TerminalOutputChunk[];
  truncated: boolean;
}

function applyTerminalOutputBounds(args: {
  chunks: readonly TerminalOutputChunk[];
  query: TerminalOutputQuery;
  replayNextSeq: number;
  requestedSinceSeq: number;
}): BoundedTerminalOutput {
  const { chunks, query, replayNextSeq, requestedSinceSeq } = args;
  const limitedByChunks =
    query.limitChunks === undefined ? chunks : chunks.slice(-query.limitChunks);
  let truncated =
    limitedByChunks.length < chunks.length ||
    (chunks[0]?.seq ?? replayNextSeq) > requestedSinceSeq;
  if (query.tailBytes === undefined) {
    return { chunks: [...limitedByChunks], truncated };
  }

  const bounded: TerminalOutputChunk[] = [];
  let byteLength = 0;
  for (let index = limitedByChunks.length - 1; index >= 0; index -= 1) {
    const chunk = limitedByChunks[index];
    const chunkByteLength = Buffer.byteLength(chunk.dataBase64, "base64");
    if (bounded.length > 0 && byteLength + chunkByteLength > query.tailBytes) {
      truncated = true;
      break;
    }
    bounded.unshift(chunk);
    byteLength += chunkByteLength;
    if (byteLength >= query.tailBytes) {
      truncated = truncated || index > 0;
      break;
    }
  }
  if (bounded.length < limitedByChunks.length) {
    truncated = true;
  }
  return { chunks: bounded, truncated };
}

function isRunningBrowserTerminalSession(
  row: TerminalSessionRow,
): row is RunningBrowserTerminalSession {
  return row.status === "running" && row.daemonSessionId !== null;
}

function terminalRestartTarget(row: TerminalSessionRow): TerminalCreateTarget {
  if (row.threadId !== null) {
    return { kind: "thread", threadId: row.threadId };
  }
  if (row.environmentId !== null) {
    return { kind: "environment", environmentId: row.environmentId };
  }
  return {
    kind: "host_path",
    hostId: row.hostId,
    cwd: row.initialCwd === HOST_HOME_INITIAL_CWD ? null : row.initialCwd,
  };
}

function getTerminalDaemonCloseTarget(
  row: TerminalSessionRow,
): { daemonSessionId: string; terminalId: string } | null {
  if (row.daemonSessionId === null) {
    return null;
  }
  if (row.status !== "starting" && row.status !== "running") {
    return null;
  }
  return {
    daemonSessionId: row.daemonSessionId,
    terminalId: row.id,
  };
}

function toTerminalSession(row: TerminalSessionRow): TerminalSession {
  return {
    id: row.id,
    threadId: row.threadId,
    environmentId: row.environmentId,
    hostId: row.hostId,
    title: row.title,
    initialCwd: row.initialCwd,
    cols: row.cols,
    rows: row.rows,
    status: row.status,
    exitCode: row.exitCode,
    closeReason: row.closeReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastUserInputAt: row.lastUserInputAt,
  };
}

function getTerminalById(
  db: AppDeps["db"],
  terminalId: string,
): TerminalSessionRow | null {
  return getTerminalSession(db, { kind: "terminal", terminalId });
}

function updateTerminalById(
  db: AppDeps["db"],
  terminalId: string,
  update: TerminalSessionMutation,
): TerminalSessionRow | null {
  return updateTerminalSession(db, {
    scope: { kind: "terminal", terminalId },
    update,
  });
}

export class TerminalSessionLifecycle {
  private readonly pendingAttaches: PendingRpcRegistry<
    PendingTerminalAttachKey,
    TerminalReplayMessage
  >;
  private readonly pendingCloses: PendingRpcRegistry<
    PendingTerminalCloseKey,
    TerminalSessionRow
  >;
  private readonly pendingOutputReads: PendingRpcRegistry<
    PendingTerminalRpcKey,
    TerminalReplayMessage
  >;
  private readonly pendingOpens: PendingRpcRegistry<
    PendingTerminalRpcKey,
    TerminalOpenedMessage
  >;
  private readonly pendingRestarts: PendingRpcRegistry<
    PendingRpcKey,
    TerminalSession
  >;

  constructor(private readonly options: TerminalSessionLifecycleOptions) {
    const attachTimeoutMs =
      options.attachTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS;
    const closeTimeoutMs =
      options.closeTimeoutMs ?? DEFAULT_TERMINAL_CLOSE_TIMEOUT_MS;
    const openTimeoutMs =
      options.openTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS;
    this.pendingAttaches = new PendingRpcRegistry<
      PendingTerminalAttachKey,
      TerminalReplayMessage
    >({
      onFail: (key, error) => this.failTerminalAttach(key, error),
      onSettle: (key, message) => this.completePendingAttach(key, message),
      timeoutMs: attachTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_attach_timeout",
        "Timed out attaching terminal session",
      ),
    });
    this.pendingCloses = new PendingRpcRegistry<
      PendingTerminalCloseKey,
      TerminalSessionRow
    >({
      onFail: (pending, error) =>
        this.finalizeTimedOutTerminalClose(pending, error),
      timeoutMs: closeTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_close_timeout",
        "Timed out waiting for terminal process to exit",
      ),
    });
    this.pendingOutputReads = new PendingRpcRegistry({
      timeoutMs: attachTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_output_timeout",
        "Timed out reading terminal output",
      ),
    });
    this.pendingOpens = new PendingRpcRegistry({
      timeoutMs: openTimeoutMs,
      timeoutError: terminalTimeoutError(
        "terminal_open_timeout",
        "Timed out opening terminal session",
      ),
    });
    this.pendingRestarts = new PendingRpcRegistry({
      timeoutMs: null,
    });
  }

  listTerminals(args: { query: TerminalListQuery }): TerminalSession[] {
    const { query } = args;
    if (query.threadId !== undefined) {
      requirePublicThread(this.options.db, query.threadId);
      return listTerminalSessions(this.options.db, {
        scope: { kind: "thread", threadId: query.threadId },
        visible: true,
      }).map(toTerminalSession);
    }
    if (query.environmentId !== undefined) {
      requireEnvironment(this.options.db, query.environmentId);
      return listTerminalSessions(this.options.db, {
        scope: {
          environmentId: query.environmentId,
          kind: "threadless-environment",
        },
        visible: true,
      }).map(toTerminalSession);
    }
    const hostId = query.hostId;
    if (hostId === undefined) {
      return [];
    }
    assertUsableHostId(this.options, { hostId });
    return this.listHostPathTerminals(hostId, query.cwd).map(toTerminalSession);
  }

  getTerminal(args: { terminalId: string }): TerminalSession {
    return toTerminalSession(this.requireTerminal(args.terminalId));
  }

  async createTerminal(args: {
    payload: CreateTerminalRequest;
  }): Promise<TerminalSession> {
    const { target } = args.payload;
    const existingSessionCount = this.countExistingSessionsForTarget(target);
    const launchTarget =
      target.kind === "thread"
        ? this.resolveThreadTerminalCreateTarget(target.threadId)
        : target;
    return this.createTerminalForTarget({
      payload: args.payload,
      target: launchTarget,
      threadId: target.kind === "thread" ? target.threadId : null,
      title: initialTitleForTerminal(args.payload, existingSessionCount),
    });
  }

  private listHostPathTerminals(
    hostId: string,
    cwd: string | null | undefined,
  ): TerminalSessionRow[] {
    return listTerminalSessions(this.options.db, {
      scope: { kind: "all" },
      visible: true,
    }).filter(
      (session) =>
        session.threadId === null &&
        session.environmentId === null &&
        session.hostId === hostId &&
        (cwd == null || session.initialCwd === cwd),
    );
  }

  private countExistingSessionsForTarget(target: TerminalCreateTarget): number {
    switch (target.kind) {
      case "thread": {
        const thread = requirePublicThread(this.options.db, target.threadId);
        return listTerminalSessions(this.options.db, {
          scope: { kind: "thread", threadId: thread.id },
          visible: false,
        }).length;
      }
      case "environment":
        return listTerminalSessions(this.options.db, {
          scope: {
            environmentId: target.environmentId,
            kind: "threadless-environment",
          },
          visible: false,
        }).length;
      case "host_path":
        return this.listHostPathTerminals(target.hostId, target.cwd).length;
    }
  }

  private resolveThreadTerminalCreateTarget(
    threadId: string,
  ): TerminalLaunchTarget {
    const thread = requirePublicThread(this.options.db, threadId);
    if (thread.executionTarget === "cloud") {
      return { kind: "cloud", threadId: thread.id };
    }
    if (!thread.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }
    return { kind: "environment", environmentId: thread.environmentId };
  }

  private async createTerminalForTarget(args: {
    payload: TerminalCreatePayload;
    target: TerminalLaunchTarget;
    threadId: string | null;
    title: string;
  }): Promise<TerminalSession> {
    if (args.threadId !== null && args.target.kind === "environment")
      await restoreParkedWorktree(
        this.options,
        args.threadId,
        args.target.environmentId,
      );
    const launchTarget = await this.resolveTerminalLaunchTarget(args.target);
    const daemonSession = this.requireTerminalHostSession(launchTarget.hostId);
    const start = args.payload.start ?? DEFAULT_TERMINAL_START;
    const startingSession = createTerminalSession(this.options.db, {
      cols: args.payload.cols,
      daemonSessionId: daemonSession.id,
      environmentId: launchTarget.environmentId,
      hostId: launchTarget.hostId,
      initialCwd: launchTarget.initialCwd,
      rows: args.payload.rows,
      status: "starting",
      threadId: args.threadId,
      title: args.title,
    });
    const requestId = randomUUID();
    const local = launchTarget.daemonTarget.kind !== "cloud";
    const openMessage: HostDaemonServerWsMessage = {
      type: "terminal.open",
      contributedEnv: local
        ? await resolveHostEnvironment(this.options, {
            hostId: launchTarget.hostId,
            projectId:
              launchTarget.environmentId === null
                ? null
                : requireEnvironment(
                    this.options.db,
                    launchTarget.environmentId,
                  ).projectId,
          })
        : [],
      requestId,
      terminalId: startingSession.id,
      ...(args.threadId !== null && local
        ? {
            threadId: args.threadId,
            projectId: requirePublicThread(this.options.db, args.threadId)
              .projectId,
            threadStoragePath: await requireLiveThreadStoragePath(
              this.options,
              {
                hostId: launchTarget.hostId,
                threadId: args.threadId,
              },
            ),
          }
        : {}),
      target: launchTarget.daemonTarget,
      cols: args.payload.cols,
      rows: args.payload.rows,
      start,
    };

    const silentS = await this.waitForSilentDaemon(daemonSession.id);
    if (silentS !== null) {
      this.exitStartingTerminal(startingSession.id, "daemon-disconnect");
      throw new ApiError(
        502,
        "host_disconnected",
        `${this.hostName(launchTarget.hostId)} has sent nothing for ${silentS} s, so its connection is stale. No terminal was opened. Check that it is awake and online, then try again.`,
      );
    }
    // Closed while waiting, for example by a thread archive: never send it.
    const current = getTerminalById(this.options.db, startingSession.id);
    if (!current || current.status === "exited") {
      throw new ApiError(
        409,
        "terminal_open_cancelled",
        "Terminal session was cancelled before it opened",
      );
    }
    const pendingOpenKey = terminalRpcKey(
      daemonSession.id,
      startingSession.id,
      requestId,
    );
    const pendingOpen = this.pendingOpens.claim({
      daemonSessionId: daemonSession.id,
      requestId,
      rpcKey: pendingOpenKey,
      terminalId: startingSession.id,
    }).promise;
    const sent = this.options.hub.sendDaemonSessionMessage(
      daemonSession.id,
      openMessage,
    );
    if (!sent) {
      this.pendingOpens.cancel(pendingOpenKey);
      const exited = this.exitStartingTerminal(
        startingSession.id,
        "daemon-disconnect",
      );
      throw new ApiError(
        502,
        "host_disconnected",
        `Host is not connected for terminal ${exited?.id ?? startingSession.id}`,
      );
    }

    let opened: TerminalOpenedMessage;
    try {
      opened = await pendingOpen;
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.body.code === "terminal_open_timeout"
      ) {
        this.exitStartingTerminal(startingSession.id, "open-timeout");
        this.options.hub.sendDaemonSessionMessage(daemonSession.id, {
          type: "terminal.close",
          terminalId: startingSession.id,
          reason: "open-timeout",
        });
        this.options.logger.warn(
          {
            hostId: launchTarget.hostId,
            requestId,
            terminalId: startingSession.id,
          },
          "Terminal open timed out",
        );
        if (local) {
          throw new ApiError(
            504,
            "terminal_open_timeout",
            `${this.hostName(launchTarget.hostId)} did not answer in time while opening the terminal. Check that it is awake and online, then try again.`,
          );
        }
      } else if (
        !(error instanceof ApiError) ||
        error.body.code !== "host_disconnected"
      ) {
        this.exitStartingTerminal(startingSession.id, "process-exit");
      }
      throw error;
    }

    const runningSession = updateTerminalSession(this.options.db, {
      scope: {
        daemonSessionId: daemonSession.id,
        kind: "daemon",
        statuses: ["starting"],
        terminalId: startingSession.id,
      },
      update: {
        cols: opened.cols,
        daemonSessionId: daemonSession.id,
        initialCwd: opened.initialCwd,
        kind: "running",
        rows: opened.rows,
        title: args.payload.title ?? opened.title,
      },
    });
    if (!runningSession) {
      this.closeStaleOpenedTerminal(daemonSession.id, startingSession.id);
      throw new ApiError(
        409,
        "terminal_open_cancelled",
        "Terminal session was cancelled before it opened",
      );
    }
    this.notifyTerminalSessionChanged(runningSession);
    return toTerminalSession(runningSession);
  }

  private exitStartingTerminal(
    terminalId: string,
    closeReason: TerminalSessionCloseReason,
  ): TerminalSessionRow | null {
    const exited = updateTerminalById(this.options.db, terminalId, {
      closeReason,
      exitCode: null,
      kind: "exit",
    });
    if (exited) {
      this.notifyTerminalSessionChanged(exited);
    }
    return exited;
  }

  // Names the machine, so the user knows which one is offline (#1277).
  private requireTerminalHostSession(hostId: string) {
    try {
      return requireConnectedHostSession(this.options, hostId);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.body.code === "host_unavailable" &&
        error.status === 502 &&
        !isSuspendedHostUnavailableError(error)
      ) {
        throw new ApiError(
          502,
          "host_unavailable",
          `${this.hostName(hostId)} is not connected`,
          { details: error.body.details },
        );
      }
      throw error;
    }
  }

  // Every daemon message renews its lease, and the daemon drops a socket after
  // the same silence. An open sent past it waits out its timeout with its
  // delivery unknown, so wait up to that timeout for the daemon to speak.
  // Returns the silence in seconds if it never does (#1631).
  private async waitForSilentDaemon(
    daemonSessionId: string,
  ): Promise<number | null> {
    const deadline =
      Date.now() +
      (this.options.openTimeoutMs ?? DEFAULT_TERMINAL_OPEN_TIMEOUT_MS);
    for (;;) {
      const session = getSessionById(this.options.db, {
        sessionId: daemonSessionId,
      });
      if (session?.status !== "active") {
        return null;
      }
      const leaseExpiresAt = this.options.hub.getEffectiveDaemonLeaseExpiresAt(
        session.id,
        session.leaseExpiresAt,
      );
      if (leaseExpiresAt > Date.now()) {
        return null;
      }
      if (Date.now() >= deadline) {
        return Math.round(
          (Date.now() - leaseExpiresAt + session.leaseTimeoutMs) / 1000,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private hostName(hostId: string): string {
    return getHost(this.options.db, hostId)?.name ?? "The machine";
  }

  private async resolveTerminalLaunchTarget(
    target: TerminalLaunchTarget,
  ): Promise<ResolvedTerminalLaunchTarget> {
    switch (target.kind) {
      case "cloud": {
        if (!this.options.cloudTerminal) {
          throw new ApiError(
            503,
            "cloud_terminal_unavailable",
            "Cloud terminals are unavailable in this app",
          );
        }
        const hostId = requireConnectedPrimaryHostId(this.options);
        const cloud = await this.options.cloudTerminal(target.threadId);
        return {
          daemonTarget: { kind: "cloud", ...cloud },
          environmentId: null,
          hostId,
          initialCwd: HOST_HOME_INITIAL_CWD,
        };
      }
      case "environment": {
        const environment = requireReadyEnvironment(
          this.options.db,
          target.environmentId,
        );
        const workspaceTarget = requireWorkspaceCommandTarget(environment);
        return {
          daemonTarget: {
            kind: "workspace",
            environmentId: workspaceTarget.environmentId,
            workspaceContext: workspaceTarget.workspaceContext,
          },
          environmentId: environment.id,
          hostId: workspaceTarget.hostId,
          initialCwd: workspaceTarget.workspaceContext.workspacePath,
        };
      }
      case "host_path":
        assertUsableHostId(this.options, { hostId: target.hostId });
        return {
          daemonTarget: {
            kind: "host_path",
            cwd: target.cwd,
          },
          environmentId: null,
          hostId: target.hostId,
          initialCwd: target.cwd ?? HOST_HOME_INITIAL_CWD,
        };
    }
  }

  renameTerminal(args: {
    payload: UpdateTerminalRequest;
    terminalId: string;
  }): TerminalSession {
    const renamed = updateTerminalById(this.options.db, args.terminalId, {
      kind: "title",
      title: args.payload.title,
    });
    if (!renamed) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    return this.publishTerminalSessionUpdated(renamed);
  }

  async restartTerminal(args: {
    terminalId: string;
  }): Promise<TerminalSession> {
    const pending = this.pendingRestarts.claim({ rpcKey: args.terminalId });
    if (pending.created) {
      void this.restartTerminalOnce(args.terminalId).then(
        (session) => this.pendingRestarts.settle(args.terminalId, session),
        (error) =>
          this.pendingRestarts.fail(
            args.terminalId,
            error instanceof Error ? error : new Error(String(error)),
          ),
      );
    }
    return pending.promise;
  }

  private async restartTerminalOnce(
    terminalId: string,
  ): Promise<TerminalSession> {
    const current = this.requireTerminal(terminalId);

    const replacement = await this.createTerminal({
      payload: {
        cols: current.cols,
        rows: current.rows,
        start: { mode: "shell" },
        target: terminalRestartTarget(current),
        title: current.title,
      },
    });
    if (current.status === "exited") {
      return replacement;
    }

    try {
      await this.closeTerminalSession(current, {
        mode: "force",
        reason: "user",
      });
    } catch (error) {
      const replacementRow = getTerminalById(this.options.db, replacement.id);
      if (replacementRow) {
        void this.closeTerminalSession(replacementRow, {
          mode: "force",
          reason: "user",
        }).catch((cleanupError) => {
          this.options.logger.warn(
            {
              err:
                cleanupError instanceof Error
                  ? cleanupError
                  : new Error(String(cleanupError)),
              terminalId: replacement.id,
            },
            "Failed to clean up replacement terminal after restart failure",
          );
        });
      }
      throw error;
    }
    return replacement;
  }

  async closeTerminal(args: {
    payload: CloseTerminalRequest;
    terminalId: string;
  }): Promise<TerminalSession> {
    return this.closeTerminalSession(
      this.requireTerminal(args.terminalId),
      args.payload,
    );
  }

  private async closeTerminalSession(
    current: TerminalSessionRow,
    payload: CloseTerminalRequest,
  ): Promise<TerminalSession> {
    if (current.status === "exited") {
      return toTerminalSession(current);
    }
    if (payload.mode === "if-clean" && current.lastUserInputAt !== null) {
      return toTerminalSession(current);
    }
    const closeTarget = getTerminalDaemonCloseTarget(current);
    if (!closeTarget) {
      const closed = updateTerminalById(this.options.db, current.id, {
        closeReason: payload.reason,
        exitCode: current.exitCode,
        kind: "exit",
      });
      const session = closed ?? current;
      this.notifyExitedTerminalSession(
        session,
        "terminal_closed",
        "Terminal session closed",
      );
      return toTerminalSession(session);
    }

    const pending = this.pendingCloses.claim({
      closeReason: payload.reason,
      daemonSessionId: closeTarget.daemonSessionId,
      rpcKey: terminalRpcKey(
        closeTarget.daemonSessionId,
        current.id,
        current.id,
      ),
      terminalId: current.id,
    });
    if (pending.created) {
      const sent = this.options.hub.sendDaemonSessionMessage(
        closeTarget.daemonSessionId,
        {
          type: "terminal.close",
          terminalId: current.id,
          reason: payload.reason,
        },
      );
      if (!sent) {
        this.disconnectDaemonSessionTerminals(closeTarget.daemonSessionId);
        this.rejectPendingForTerminal(
          this.pendingCloses,
          current.id,
          new ApiError(502, "host_disconnected", "Host is not connected"),
        );
      }
    }
    try {
      return toTerminalSession(await pending.promise);
    } catch (error) {
      const finalized = getTerminalById(this.options.db, current.id);
      if (
        finalized?.status === "exited" &&
        finalized.closeReason === payload.reason
      ) {
        return toTerminalSession(finalized);
      }
      throw error;
    }
  }

  sendTerminalInput(args: {
    payload: TerminalInputRequest;
    terminalId: string;
  }): TerminalSession {
    const current = this.requireRunningTerminal(args.terminalId);
    const updated = this.dispatchTerminalInput(
      current,
      args.payload.dataBase64,
    );
    if (!updated) {
      this.disconnectDaemonSessionTerminals(current.daemonSessionId);
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    }
    return toTerminalSession(updated);
  }

  resizeTerminal(args: {
    payload: TerminalResizeRequest;
    terminalId: string;
  }): TerminalSession {
    const current = this.requireRunningTerminal(args.terminalId);
    const updated = this.dispatchTerminalResize(
      current,
      args.payload.cols,
      args.payload.rows,
    );
    if (!updated) {
      this.disconnectDaemonSessionTerminals(current.daemonSessionId);
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    }
    return toTerminalSession(updated);
  }

  async readTerminalOutput(args: {
    query: TerminalOutputQuery;
    terminalId: string;
  }): Promise<TerminalOutputResponse> {
    const current = this.requireTerminal(args.terminalId);
    const daemonSessionId =
      current.status === "exited"
        ? this.options.hub.getDaemonSessionIdForHost(current.hostId)
        : isRunningBrowserTerminalSession(current)
          ? current.daemonSessionId
          : null;
    if (daemonSessionId === null) {
      throw new ApiError(
        409,
        "terminal_output_unavailable",
        "Terminal output is unavailable because the session is not running",
      );
    }

    const requestId = randomUUID();
    const pendingReplayKey = terminalRpcKey(
      daemonSessionId,
      current.id,
      requestId,
    );
    const pendingReplay = this.pendingOutputReads.claim({
      daemonSessionId,
      requestId,
      rpcKey: pendingReplayKey,
      terminalId: current.id,
    }).promise;
    const sent = this.options.hub.sendDaemonSessionMessage(daemonSessionId, {
      type: "terminal.attach",
      requestId,
      terminalId: current.id,
      sinceSeq: args.query.sinceSeq ?? 0,
      tailBytes: args.query.tailBytes ?? TERMINAL_SCROLLBACK_MAX_BYTES,
    });
    if (!sent) {
      this.pendingOutputReads.cancel(pendingReplayKey);
      this.disconnectDaemonSessionTerminals(daemonSessionId);
      throw new ApiError(502, "host_disconnected", "Host is not connected");
    }

    const requestedSinceSeq = args.query.sinceSeq ?? 0;
    const replay = await pendingReplay.catch((error: unknown) => {
      if (
        current.status === "exited" &&
        error instanceof ApiError &&
        error.body.code === "terminal_not_found"
      ) {
        throw new ApiError(
          409,
          "terminal_output_unavailable",
          "Terminal output is no longer available because the session exited",
        );
      }
      throw error;
    });
    const bounded = applyTerminalOutputBounds({
      chunks: replay.chunks.map(toTerminalOutputChunk),
      query: args.query,
      replayNextSeq: replay.nextSeq,
      requestedSinceSeq,
    });
    if (
      current.status !== "exited" &&
      getTerminalById(this.options.db, current.id)?.status === "exited"
    ) {
      return this.readTerminalOutput(args);
    }
    return {
      chunks: bounded.chunks,
      nextSeq: replay.nextSeq,
      truncated: bounded.truncated,
      ...(current.status === "exited" ? { exitCode: current.exitCode } : {}),
    };
  }

  closeDeletedThreadTerminals(args: { threadId: string }): void {
    this.closeScopedTerminalsForLifecycle(
      { kind: "thread", threadId: args.threadId },
      "thread-deleted",
      "Terminal session closed because the thread was deleted",
    );
  }

  closeArchivedThreadTerminals(args: { threadId: string }): void {
    this.closeScopedTerminalsForLifecycle(
      { kind: "thread", threadId: args.threadId },
      "thread-archived",
      "Terminal session closed because the thread was archived",
    );
  }

  closeDestroyedEnvironmentTerminals(args: { environmentId: string }): void {
    this.closeScopedTerminalsForLifecycle(
      { environmentId: args.environmentId, kind: "environment" },
      "environment-destroyed",
      "Terminal session closed because the environment was destroyed",
    );
  }

  expireDisconnectedHostTerminals(args: {
    daemonSessionId: string;
    hostId: string;
  }): void {
    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: {
        hostId: args.hostId,
        kind: "host",
        statuses: ["disconnected"],
      },
      update: { closeReason: "daemon-disconnect", kind: "exit" },
    });
    for (const session of exitedSessions) {
      this.options.hub.sendDaemonSessionMessage(args.daemonSessionId, {
        type: "terminal.close",
        terminalId: session.id,
        reason: "daemon-disconnect",
      });
      this.notifyExitedTerminalSession(
        session,
        "host_disconnected",
        "Host disconnected from terminal session",
      );
    }
  }

  attachBrowserTerminal(args: {
    socket: TerminalClientSocket;
    sinceSeq: number;
    terminalId: string;
  }): void {
    const current = this.requireTerminal(args.terminalId);

    const session = toTerminalSession(current);
    if (!isRunningBrowserTerminalSession(current)) {
      this.options.hub.sendTerminalSocketMessage(args.socket, {
        type: "attached",
        session,
        replayStartSeq: 0,
        nextSeq: 0,
      });
      if (current.status === "exited") {
        this.options.hub.sendTerminalSocketMessage(args.socket, {
          type: "exited",
          session,
        });
      } else {
        this.sendTerminalSocketError(
          args.socket,
          "terminal_not_running",
          "Terminal session is not running",
        );
      }
      return;
    }

    this.options.hub.claimTerminalResizeOwnership(current.id, args.socket);
    const requestId = randomUUID();
    const pendingAttach: PendingTerminalAttachKey = {
      daemonSessionId: current.daemonSessionId,
      requestId,
      rpcKey: terminalRpcKey(current.daemonSessionId, current.id, requestId),
      socket: args.socket,
      terminalId: current.id,
    };
    void this.pendingAttaches
      .claim(pendingAttach)
      .promise.catch(() => undefined);
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.attach",
        requestId,
        terminalId: current.id,
        sinceSeq: args.sinceSeq,
        tailBytes: BROWSER_TERMINAL_REPLAY_MAX_BYTES,
      },
    );
    if (!sent) {
      if (this.pendingAttaches.cancel(pendingAttach.rpcKey)) {
        this.options.hub.unregisterTerminalClient(current.id, args.socket);
      }
      this.reportHostDisconnectedSocket(args.socket, current.daemonSessionId);
    }
  }

  detachBrowserTerminal(args: {
    socket: TerminalClientSocket;
    terminalId: string;
  }): void {
    this.options.hub.unregisterTerminalClient(args.terminalId, args.socket);
    this.pendingAttaches.failAllMatching(
      (pending) =>
        pending.terminalId === args.terminalId &&
        pending.socket === args.socket,
      TERMINAL_ATTACH_CANCELLED,
    );
  }

  handleBrowserTerminalMessage(args: {
    message: TerminalClientMessage;
    socket: TerminalClientSocket;
    terminalId: string;
  }): void {
    switch (args.message.type) {
      case "ping":
        this.options.hub.sendTerminalSocketMessage(args.socket, {
          type: "pong",
        });
        return;
      case "input": {
        const current = this.getRunningBrowserTerminal(
          args.terminalId,
          args.socket,
        );
        if (
          current &&
          !this.dispatchTerminalInput(current, args.message.dataBase64)
        ) {
          this.reportHostDisconnectedSocket(
            args.socket,
            current.daemonSessionId,
          );
        }
        return;
      }
      case "resize": {
        if (
          !this.options.hub.isTerminalResizeOwner(args.terminalId, args.socket)
        ) {
          return;
        }
        const current = this.getRunningBrowserTerminal(
          args.terminalId,
          args.socket,
        );
        if (
          current &&
          !this.dispatchTerminalResize(
            current,
            args.message.cols,
            args.message.rows,
          )
        ) {
          this.reportHostDisconnectedSocket(
            args.socket,
            current.daemonSessionId,
          );
        }
        return;
      }
      case "close": {
        const current = this.getBrowserTerminalSession(
          args.terminalId,
          args.socket,
        );
        if (current) {
          void this.closeTerminalSession(current, {
            mode: "force",
            reason: args.message.reason,
          }).catch((error) => {
            this.sendTerminalSocketError(
              args.socket,
              "terminal_close_failed",
              error instanceof Error ? error.message : String(error),
            );
          });
        }
        return;
      }
    }
  }

  handleDaemonTerminalMessage(args: {
    hostId: string;
    message: HostDaemonDaemonWsMessage;
    sessionId: string;
  }): void {
    switch (args.message.type) {
      case "heartbeat":
        return;
      case "terminal.opened":
        this.pendingOpens.settle(
          terminalResponseRpcKey(args.sessionId, args.message),
          args.message,
        );
        return;
      case "terminal.error": {
        const rpcKey = terminalResponseRpcKey(args.sessionId, args.message);
        this.pendingOpens.fail(
          rpcKey,
          new ApiError(
            502,
            args.message.code,
            `Terminal failed to open: ${args.message.message}`,
          ),
        );
        this.pendingAttaches.fail(
          rpcKey,
          new ApiError(502, args.message.code, args.message.message),
        );
        this.pendingOutputReads.fail(
          rpcKey,
          new ApiError(
            502,
            args.message.code,
            `Terminal output read failed: ${args.message.message}`,
          ),
        );
        return;
      }
      case "terminal.exited": {
        const exited = updateTerminalSession(this.options.db, {
          scope: {
            daemonSessionId: args.sessionId,
            kind: "daemon",
            terminalId: args.message.terminalId,
          },
          update: {
            closeReason: args.message.closeReason,
            exitCode: args.message.exitCode,
            kind: "exit",
          },
        });
        if (exited) {
          this.pendingCloses.settle(
            terminalRpcKey(args.sessionId, exited.id, exited.id),
            exited,
          );
          this.notifyTerminalSessionChanged(exited);
          const session = toTerminalSession(exited);
          this.options.hub.sendTerminalClientMessage(exited.id, {
            type: "exited",
            session,
          });
          this.rejectPendingForTerminal(
            this.pendingAttaches,
            exited.id,
            new ApiError(409, "terminal_exited", "Terminal session exited"),
          );
        }
        return;
      }
      case "terminal.output": {
        const current = getTerminalById(
          this.options.db,
          args.message.terminalId,
        );
        if (
          current?.status !== "running" ||
          current.daemonSessionId !== args.sessionId
        ) {
          return;
        }
        this.options.hub.sendTerminalClientMessage(args.message.terminalId, {
          type: "output",
          chunk: toTerminalOutputChunk(args.message.chunk),
        });
        return;
      }
      case "terminal.replay": {
        const rpcKey = terminalResponseRpcKey(args.sessionId, args.message);
        this.pendingAttaches.settle(rpcKey, args.message);
        this.pendingOutputReads.settle(rpcKey, args.message);
        return;
      }
    }
  }

  handleDaemonSessionClosed(args: { sessionId: string }): void {
    this.disconnectDaemonSessionTerminals(args.sessionId);
  }

  private requireTerminal(terminalId: string): TerminalSessionRow {
    const current = getTerminalById(this.options.db, terminalId);
    if (!current) {
      throw new ApiError(
        404,
        "terminal_not_found",
        "Terminal session not found",
      );
    }
    return current;
  }

  private requireRunningTerminal(
    terminalId: string,
  ): RunningBrowserTerminalSession {
    const current = this.requireTerminal(terminalId);
    if (!isRunningBrowserTerminalSession(current)) {
      throw new ApiError(
        409,
        "terminal_not_running",
        "Terminal session is not running",
      );
    }
    return current;
  }

  private dispatchTerminalInput(
    current: RunningBrowserTerminalSession,
    dataBase64: string,
  ): TerminalSessionRow | null {
    const markedInput = updateTerminalById(this.options.db, current.id, {
      kind: "user-input",
    });
    if (markedInput) {
      this.publishTerminalSessionUpdated(markedInput);
    }
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.input",
        terminalId: current.id,
        dataBase64,
      },
    );
    if (!sent) {
      return null;
    }
    const updated = markedInput ?? current;
    if (dataBase64.length > 0) {
      emitPluginTerminalInput(toTerminalSession(updated));
    }
    return updated;
  }

  private dispatchTerminalResize(
    current: RunningBrowserTerminalSession,
    cols: number,
    rows: number,
  ): TerminalSessionRow | null {
    let updated: TerminalSessionRow = current;
    if (current.cols !== cols || current.rows !== rows) {
      const resized = updateTerminalById(this.options.db, current.id, {
        cols,
        kind: "size",
        rows,
      });
      if (resized) {
        updated = resized;
        this.publishTerminalSessionUpdated(resized);
      }
    }
    const sent = this.options.hub.sendDaemonSessionMessage(
      current.daemonSessionId,
      {
        type: "terminal.resize",
        terminalId: current.id,
        cols,
        rows,
      },
    );
    return sent ? updated : null;
  }

  private closeScopedTerminalsForLifecycle(
    scope:
      | { kind: "thread"; threadId: string }
      | { environmentId: string; kind: "environment" },
    closeReason: TerminalSessionCloseReason,
    message: string,
  ): void {
    const currentSessions = listTerminalSessions(this.options.db, {
      scope,
      visible: false,
    });
    for (const session of currentSessions) {
      const target = getTerminalDaemonCloseTarget(session);
      if (target) {
        this.options.hub.sendDaemonSessionMessage(target.daemonSessionId, {
          type: "terminal.close",
          terminalId: target.terminalId,
          reason: closeReason,
        });
      }
    }
    const exitedSessions = updateTerminalSessions(this.options.db, {
      scope: { ...scope, statuses: NON_TERMINAL_SESSION_STATUSES },
      update: { closeReason, kind: "exit" },
    });
    const previousSessionsById = new Map(
      currentSessions.map((session) => [session.id, session]),
    );
    for (const session of exitedSessions) {
      const previousSession = previousSessionsById.get(session.id);
      if (previousSession?.daemonSessionId) {
        this.rejectPendingOpenForTerminal(
          previousSession.daemonSessionId,
          session.id,
          409,
          "terminal_closed",
          message,
        );
      }
      this.notifyExitedTerminalSession(session, "terminal_closed", message);
    }
  }

  private closeStaleOpenedTerminal(
    daemonSessionId: string,
    terminalId: string,
  ): void {
    const current = getTerminalById(this.options.db, terminalId);
    this.options.hub.sendDaemonSessionMessage(daemonSessionId, {
      type: "terminal.close",
      terminalId,
      reason: current?.closeReason ?? "daemon-disconnect",
    });
  }

  private notifyExitedTerminalSession(
    session: TerminalSessionRow,
    code: string,
    message: string,
  ): void {
    this.notifyTerminalSessionChanged(session);
    this.options.hub.sendTerminalClientMessage(session.id, {
      type: "exited",
      session: toTerminalSession(session),
    });
    const error = new ApiError(409, code, message);
    this.rejectPendingForTerminal(this.pendingAttaches, session.id, error);
    this.rejectPendingForTerminal(this.pendingOutputReads, session.id, error);
  }

  private getRunningBrowserTerminal(
    terminalId: string,
    socket: TerminalClientSocket,
  ): RunningBrowserTerminalSession | null {
    const current = this.getBrowserTerminalSession(terminalId, socket);
    if (!current) {
      return null;
    }
    if (!isRunningBrowserTerminalSession(current)) {
      this.sendTerminalSocketError(
        socket,
        "terminal_not_running",
        "Terminal session is not running",
      );
      return null;
    }
    return current;
  }

  private getBrowserTerminalSession(
    terminalId: string,
    socket: TerminalClientSocket,
  ): TerminalSessionRow | null {
    const current = getTerminalById(this.options.db, terminalId);
    if (!current) {
      this.sendTerminalSocketError(
        socket,
        "terminal_not_found",
        "Terminal session not found",
      );
      return null;
    }
    return current;
  }

  private reportHostDisconnectedSocket(
    socket: TerminalClientSocket,
    daemonSessionId: string,
  ): void {
    this.sendTerminalSocketError(
      socket,
      "host_disconnected",
      "Host is not connected",
    );
    this.disconnectDaemonSessionTerminals(daemonSessionId);
  }

  private disconnectDaemonSessionTerminals(daemonSessionId: string): void {
    const disconnected = updateTerminalSessions(this.options.db, {
      scope: {
        daemonSessionId,
        kind: "daemon",
        statuses: DAEMON_OWNED_TERMINAL_STATUSES,
      },
      update: { kind: "disconnect" },
    });
    for (const session of disconnected) {
      this.rejectPendingForTerminal(
        this.pendingCloses,
        session.id,
        new ApiError(
          502,
          "host_disconnected",
          "Host disconnected while closing terminal session",
        ),
      );
      this.rejectPendingOpenForTerminal(
        daemonSessionId,
        session.id,
        502,
        "host_disconnected",
        "Host disconnected while opening terminal session",
      );
      const disconnectError = new ApiError(
        409,
        "host_disconnected",
        "Host disconnected from terminal session",
      );
      this.rejectPendingForTerminal(
        this.pendingAttaches,
        session.id,
        disconnectError,
      );
      this.rejectPendingForTerminal(
        this.pendingOutputReads,
        session.id,
        disconnectError,
      );
      this.options.logger.info(
        { terminalId: session.id, sessionId: daemonSessionId },
        "Terminal session disconnected with daemon session",
      );
      this.publishTerminalSessionUpdated(session);
    }
  }

  private finalizeTimedOutTerminalClose(
    pending: PendingTerminalCloseKey,
    error: Error,
  ): void {
    if (
      !(error instanceof ApiError) ||
      error.body.code !== "terminal_close_timeout"
    ) {
      return;
    }
    const exited = updateTerminalSession(this.options.db, {
      scope: {
        daemonSessionId: pending.daemonSessionId,
        kind: "daemon",
        statuses: DAEMON_OWNED_TERMINAL_STATUSES,
        terminalId: pending.terminalId,
      },
      update: {
        closeReason: pending.closeReason,
        exitCode: null,
        kind: "exit",
      },
    });
    if (!exited) {
      return;
    }

    this.options.logger.warn(
      {
        err: error,
        sessionId: pending.daemonSessionId,
        terminalId: pending.terminalId,
      },
      "Finalized terminal after close acknowledgement timed out",
    );
    this.notifyExitedTerminalSession(exited, error.body.code, error.body.message);
  }

  private completePendingAttach(
    pending: PendingTerminalAttachKey,
    message: TerminalReplayMessage,
  ): void {
    const current = getTerminalById(this.options.db, pending.terminalId);
    if (!current) {
      this.options.hub.unregisterTerminalClient(
        pending.terminalId,
        pending.socket,
      );
      this.sendTerminalSocketError(
        pending.socket,
        "terminal_not_found",
        "Terminal session not found",
      );
      return;
    }

    this.options.hub.registerTerminalClient(current.id, pending.socket);
    this.options.hub.sendTerminalSocketMessage(pending.socket, {
      type: "attached",
      session: toTerminalSession(current),
      replayStartSeq: message.replayStartSeq,
      nextSeq: message.nextSeq,
    });
    for (const chunk of message.chunks) {
      this.options.hub.sendTerminalSocketMessage(pending.socket, {
        type: "output",
        chunk: toTerminalOutputChunk(chunk),
      });
    }
  }

  private rejectPendingOpenForTerminal(
    daemonSessionId: string,
    terminalId: string,
    status: TerminalApiErrorStatus,
    code: string,
    message: string,
  ): void {
    this.pendingOpens.failAllMatching(
      (pending) =>
        pending.daemonSessionId === daemonSessionId &&
        pending.terminalId === terminalId,
      new ApiError(status, code, message),
    );
  }

  private rejectPendingForTerminal<
    TKey extends PendingRpcKey & { terminalId: string },
    TValue,
  >(
    registry: PendingRpcRegistry<TKey, TValue>,
    terminalId: string,
    error: Error,
  ): void {
    registry.failAllMatching(
      (pending) => pending.terminalId === terminalId,
      error,
    );
  }

  private failTerminalAttach(
    pending: PendingTerminalAttachKey,
    error: Error,
  ): void {
    if (error === TERMINAL_ATTACH_CANCELLED) {
      return;
    }
    this.options.hub.unregisterTerminalClient(
      pending.terminalId,
      pending.socket,
    );
    this.sendTerminalSocketError(
      pending.socket,
      error instanceof ApiError ? error.body.code : "terminal_attach_failed",
      error instanceof ApiError ? error.body.message : error.message,
    );
  }

  private sendTerminalSocketError(
    socket: TerminalClientSocket,
    code: string,
    message: string,
  ): void {
    this.options.hub.sendTerminalSocketMessage(socket, {
      type: "error",
      code,
      message,
    });
  }

  private publishTerminalSessionUpdated(
    row: TerminalSessionRow,
  ): TerminalSession {
    this.notifyTerminalSessionChanged(row);
    const session = toTerminalSession(row);
    this.options.hub.sendTerminalClientMessage(row.id, {
      type: "session-updated",
      session,
    });
    return session;
  }

  private notifyTerminalSessionChanged(
    session: Pick<TerminalSessionRow, "threadId">,
  ): void {
    if (session.threadId !== null) {
      this.options.hub.notifyThread(session.threadId, ["terminals-changed"]);
    }
  }
}
