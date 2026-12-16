import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { HOST_DAEMON_EXIT_FILE } from "@cloudroom/config/child-process-exit";
import { localEngineForModel } from "@cloudroom/process-utils/local-models";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { firstAgentTag } from "./first-agent.js";
import { hasOutputAfter } from "./first-response-telemetry.js";
import { countThreads, events, getAppSettings, getLatestStoredThreadEventOfTypes, getThread, type DbConnection } from "@cloudroom/db";
import type { ServerLogger } from "../../types.js";
import { localLogins, reportCloudFailure, scrub } from "../cloudroom/setup-telemetry.js";
import { buildTurnFailedEvent, loadFailedTurn, turnFailureFacts, wasFailedTurnInputAccepted } from "../threads/turn-failed.js";
import { CORE_PLAN_LIMIT, notePlanLimit, notePlanLimitEnded } from "./plan-limit-telemetry.js";
import type { TelemetryService } from "./telemetry.js";
import turnOrigins from "./turn-origins.json" with { type: "json" };
import { WORKTREE_CHECKOUT_MISSING } from "../environments/environment-engine.js";

interface Deps {
  db: DbConnection;
  logger: ServerLogger;
  telemetry: TelemetryService;
  telemetryAllowed?: boolean;
}

let deps: Deps | null = null;

/** Why a Cloud turn failed when the harness left no error of its own: Core's failed state or the prompt's delivery state.
 *  `code`: Core's refusal code (`claude_auth_required`), or `http_409` when it sent none the app knows. */
export interface CloudFailure {
  category: string;
  code?: string | null;
  message?: string | null;
  turn?: ReturnType<typeof cloudTurnFailure>;
  step?: string;
}

function failureStage(db: DbConnection, threadId: string, after: number, accepted: boolean) {
  return !accepted ? "before_accept" : hasOutputAfter(db, threadId, after) ? "after_output" : "before_output";
}

// Snapshot before the next record in the same batch can start another request.
export function cloudTurnFailure(db: DbConnection, threadId: string, clientRequestId: string, provider?: string) {
  if (!deps || deps.telemetryAllowed === false || !getAppSettings(db).telemetryEnabled) return;
  const failed = loadFailedTurn(db, threadId);
  if (!failed || failed.request.requestId !== clientRequestId) return;
  const stage = failureStage(db, threadId, failed.requestSequence, wasFailedTurnInputAccepted(db, { threadId, failed }));
  const providerCode = provider === "codex" ? cloudProviderCode(db, threadId, failed.requestSequence) : null;
  return { clientRequestId, stage, providerCode } as const;
}

// Core can append an uncoded error after Codex's own error. Only forward known structured codes.
function cloudProviderCode(db: DbConnection, threadId: string, after: number) {
  const code = sql<string>`json_extract(${events.data}, '$.code')`;
  const row = db.select({ code }).from(events).where(and(
    eq(events.threadId, threadId), gt(events.sequence, after), eq(events.type, "system/error"), sql`${code} IS NOT NULL`,
  )).orderBy(desc(events.sequence)).limit(1).get();
  return row && Object.values(turnOrigins.provider_code).some(codes => codes.includes(row.code)) ? row.code : null;
}

/** room-runtime's note on how the host daemon it ran last died (room-runtime/src/processes.ts `noteDaemonExit`). */
const daemonExitSchema = z.object({
  hostId: z.string(),
  exitedAt: z.number(),
  code: z.number().int().nullable(),
  signal: z
    .string()
    .regex(/^SIG[A-Z0-9]{2,10}$/u)
    .nullable(),
  reason: z
    .string()
    .regex(/^[\w:.-]{1,40}$/u)
    .nullable(),
  uptimeS: z.number().int().nonnegative(),
  freeMb: z.number().int().nonnegative(),
  totalMb: z.number().int().nonnegative(),
});
type DaemonExit = z.infer<typeof daemonExitSchema>;
/** Why a new daemon instance replaced the host's previous one, as far as this server can tell (#2742). */
interface DaemonEnd {
  kind: "daemon_died" | "computer_restarted" | "app_restarted" | "daemon_replaced";
  goneS: number;
  closeCode?: number;
  exit?: DaemonExit;
}
const daemonEnd = new AsyncLocalStorage<DaemonEnd>();
/** When this server process started. Read once: `process.uptime()` stops counting while the computer sleeps. */
const serverStartedAt = Date.now() - process.uptime() * 1_000;

/**
 * Runs `interrupt`, the turns a new daemon instance ends, with how the host's previous daemon ended, so their
 * `turn_failed` says why (#2742). `daemon_died` needs a note room-runtime wrote for this host after `since`, the previous
 * daemon's last session start: an older note is an older daemon's, and another host's daemon runs on another computer.
 * Without one, `lastSeenAt` (that session's last heartbeat or close) tells a restart of the computer or of this server
 * from a daemon that was swapped while both stayed up. `closeCode` is its WebSocket close code, when this server saw it.
 */
export function withDaemonExit<T>(
  args: { dataDir: string; hostId: string; since: number; lastSeenAt: number; closeCode?: number },
  interrupt: () => T,
): T {
  if (!deps) return interrupt();
  let exit: DaemonExit | undefined;
  try {
    exit = daemonExitSchema.parse(
      JSON.parse(
        readFileSync(join(args.dataDir, "logs", HOST_DAEMON_EXIT_FILE), "utf8"),
      ),
    );
  } catch {}
  if (exit?.hostId !== args.hostId || exit.exitedAt < args.since) exit = undefined;
  const now = Date.now();
  const kind = exit
    ? "daemon_died"
    : args.lastSeenAt < now - uptime() * 1_000
      ? "computer_restarted"
      : args.lastSeenAt < serverStartedAt
        ? "app_restarted"
        : "daemon_replaced";
  const goneS = Math.max(0, Math.round((now - args.lastSeenAt) / 1_000));
  return daemonEnd.run({ kind, goneS, closeCode: args.closeCode, exit }, interrupt);
}

export function installAuthFailureTelemetry(next: Deps): () => void {
  deps = next;
  return () => {
    if (deps === next) deps = null;
  };
}

export function noteTurnFailed(threadId: string, cloud?: CloudFailure): void {
  const current = deps;
  if (!current) return;
  const end = daemonEnd.getStore();
  setImmediate(async () => {
    const thread = getThread(current.db, threadId);
    if (!thread || thread.deletedAt !== null) return;
    const execution = thread.executionTarget === "cloud" ? "cloud_sandbox" : "local";
    const latest = loadFailedTurn(current.db, threadId);
    const turn = execution === "local" || latest?.request.requestId === cloud?.turn?.clientRequestId ? latest : null;
    const failed = turn ? buildTurnFailedEvent(current.db, threadId) : null;
    // A Cloud prompt that never started: why Cloud refused it, and whether this computer could have run it instead. The
    // first one each app run also sends a snapshot with a network check.
    const refused = execution === "cloud_sandbox" && !failed?.errorInfo && cloud?.category.startsWith("prompt-") === true;
    if (refused) reportCloudFailure();
    const settings = getAppSettings(current.db);
    const sharing = current.telemetryAllowed !== false && settings.telemetryEnabled;
    // Core reports a Cloud plan limit only in its failure reason, so it counts as one with Local's category.
    const cloudCategory = cloud?.message?.includes(CORE_PLAN_LIMIT) ? "rate-limit" : cloud?.category;
    const category = failed?.errorInfo?.category ?? cloudCategory ?? "unknown";
    // Local waits; Cloud notes its own in saveStatus. A thread already running again (a queued message) never waited.
    if (execution === "local") {
      if (category !== "rate-limit") notePlanLimitEnded(threadId);
      else if (thread.status === "error") notePlanLimit(threadId, { provider: thread.providerId, execution, child: thread.parentThreadId !== null });
    }
    // A provider's "unknown" says less than Cloud's reason or our own code for where it failed (docs/scopes/analytics.md#failed-turns).
    const info = failed?.errorInfo;
    const providerCode = known(info?.providerCode) ?? cloud?.turn?.providerCode;
    const facts = turnFailureFacts(current.db, threadId, turn);
    const errorCategory = known(category) ?? known(cloudCategory) ?? facts.code ?? "unknown";
    const stage = execution === "local" && turn && failed && (sharing || thread.providerId === "acp-hermes-agent")
      ? failureStage(current.db, threadId, turn.requestSequence, failed.inputAccepted)
      : cloudCategory === "prompt-failed" ? "before_accept" : cloud?.turn?.stage;
    // Hermes can report only admitted_turn_failed. Keep the phase and timing even when it withholds the cause.
    const hermes = execution === "local" && thread.providerId === "acp-hermes-agent" && failed && turn
      ? {
          hermes_stage: stage,
          ms: Math.max(0, Date.now() - turn.requestedAt),
          attempt: failed.attemptNumber,
          local_engine: localEngineForModel(turn.request.execution.model),
        } as const
      : undefined;
    if (hermes) current.logger.warn({ threadId, ...hermes, errorCategory }, "Local Hermes turn failed");
    current.telemetry.capture({
      name: "turn_failed",
      properties: {
        execution,
        is_child_thread: thread.parentThreadId !== null,
        provider: thread.providerId,
        error_category: errorCategory,
        ...(stage ? { failure_stage: stage } : {}),
        error_message: !turn && execution === "cloud_sandbox" ? scrub(cloud?.message)
          : failureText(current.db, threadId, turn?.requestSequence ?? 0, failed?.interruptionReason, cloud?.message),
        ...(hermes ? { ...hermes, model: turn?.request.execution.model ?? null } : {}),
        ...(info?.httpStatusCode ? { http_status: info.httpStatusCode } : {}),
        ...(providerCode ? { provider_code: providerCode } : {}),
        ...(facts.startedBy ? { started_by: facts.startedBy } : {}),
        ...(end && facts.code === "host-disconnected"
          ? {
              disconnect_kind: end.kind,
              daemon_gone_s: end.goneS,
              ...(end.closeCode !== undefined ? { socket_close_code: end.closeCode } : {}),
              ...(end.exit
                ? {
                    daemon_exit_code: end.exit.code,
                    daemon_exit_signal: end.exit.signal,
                    daemon_exit_reason: end.exit.reason,
                    daemon_uptime_s: end.exit.uptimeS,
                    free_mem_mb: end.exit.freeMb,
                    total_mem_mb: end.exit.totalMb,
                  }
                : {}),
            }
          : {}),
        ...(cloud?.code ? { cloud_code: cloud.code } : {}),
        ...(cloud?.step ? { cloud_step: cloud.step } : {}),
        ...firstAgentTag(current.db, threadId),
        // Read the failed turn before yielding. A retry can start during the login check.
        ...(refused ? { default_agent: settings.defaultProviderId ?? "none" } : {}),
        ...(refused && sharing ? { local_logins: await localLogins() } : {}),
      },
    });
    if (failed?.errorInfo?.category !== "unauthorized") return;
    const running = countThreads(current.db, {
      status: "active",
      providerId: thread.providerId,
      includeHidden: true,
    }).total;
    current.logger.warn(
      {
        threadId,
        provider: thread.providerId,
        providerCode: failed.errorInfo.providerCode,
        execution,
        runningThreads: running,
      },
      "Provider login failed",
    );
    current.telemetry.capture({
      name: "provider_auth_failed",
      properties: {
        execution,
        provider: thread.providerId,
        provider_code: failed.errorInfo.providerCode,
        running_threads: running,
      },
    });
  });
}

export function noteCloudReceiptError(
  threadId: string,
  receipt: { requestId: string; command: string; state: string; message: string; turn: CloudFailure["turn"] },
  captureTurnFailed: boolean,
): void {
  const current = deps;
  if (!current) return;
  current.logger.warn(
    { threadId, requestId: receipt.requestId, command: receipt.command, receiptState: receipt.state, error: scrub(receipt.message) },
    "Cloud receipt error",
  );
  if (captureTurnFailed) {
    noteTurnFailed(threadId, {
      category: `receipt-${receipt.state.replaceAll("_", "-")}`,
      turn: receipt.turn,
      step: "core",
      code: receipt.command,
      message: receipt.message,
    });
  }
}

function known(value: string | null | undefined): string | null {
  return value && value !== "unknown" ? value : null;
}

function failureText(db: DbConnection, threadId: string, afterSequence: number, interruption: string | null | undefined, cloud: string | null | undefined): string | null {
  try {
    const row = getLatestStoredThreadEventOfTypes(db, { threadId, types: ["provider/error", "system/error"], afterSequence });
    const data = row ? (JSON.parse(row.data) as { cause?: unknown; message?: unknown; detail?: unknown }) : {};
    // Its detail names the folder and branch: only the code leaves the device (#2876).
    if (data.cause === WORKTREE_CHECKOUT_MISSING) return WORKTREE_CHECKOUT_MISSING;
    const parts = [data.message, data.detail !== data.message ? data.detail : null].map((part) => (typeof part === "string" ? scrub(part) : null));
    return parts.filter(Boolean).join(" | ") || (cloud ? scrub(cloud) : null) || (interruption ? `interrupted: ${interruption}` : null);
  } catch {
    return null;
  }
}
