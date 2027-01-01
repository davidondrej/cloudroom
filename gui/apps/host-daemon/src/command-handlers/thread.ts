import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentRuntimeTurnBusyError,
  type AgentRuntimeBridgeLaunch,
} from "@cloudroom/agent-runtime";
import { deleteChatFileCopies } from "@cloudroom/config/chat-file-copies";
import { CLAUDE_UNSAVED_SESSIONS_DIR_NAME } from "@cloudroom/process-utils";
import {
  flattenPromptInputGroups,
  isStandaloneBuiltinCompactCommand,
} from "@cloudroom/domain";
import type { HostDaemonCommandResult } from "@cloudroom/host-daemon-contract";
import type { ProviderInstallationStatus } from "@cloudroom/provider-bridge-protocol";
import type { RuntimeEntry } from "../runtime-manager.js";
import {
  CommandDispatchError,
  ExpectedCommandDispatchError,
  getErrorCode,
  probeProviderInstallationStatus,
  resolveRuntimeBridgeLaunch,
  type CommandDispatchOptions,
  type CommandOf,
} from "../command-dispatch-support.js";
import {
  ensureContainedRealDirectory,
  requireContainedPath,
  stagePromptAttachmentGroups,
  stagePromptAttachments,
} from "./prompt-attachments.js";
import { teleportStagingPath } from "./teleport.js";
import {
  providerInstallationGateKey,
  untilAborted,
} from "../provider-installation-gate.js";
import { stopStaleThreadAgents } from "../thread-processes.js";
import { requireResolvedWorkspaceForCommand } from "../workspace-resolution.js";

type TurnSubmitCommand = CommandOf<"turn.submit">;
type ExistingThreadRuntimeCommand =
  | TurnSubmitCommand
  | CommandOf<"thread.goal.clear">
  | CommandOf<"thread.goal.set">;

const TURN_SUBMIT_ACTIVE_TURN_WAIT_MS = 5_000;
const TURN_SUBMIT_STEER_ATTEMPTS = 2;
// The check fetches the bridge, creates the runtime, starts the bridge, and
// asks provider/installation/status (each up to 30 s), again after a timeout
// or a shell env change. A slow first check after an app update still fits.
const PROVIDER_CLI_CHECK_TIMEOUT_MS = 120_000;

interface ResumeThreadRuntimeIfMissingArgs {
  command: ExistingThreadRuntimeCommand;
  entry: RuntimeEntry;
  options: CommandDispatchOptions;
}

interface StageThreadCommandInputArgs {
  command: Pick<
    TurnSubmitCommand,
    "input" | "inputGroups" | "requestId" | "threadId"
  >;
  fetchProjectAttachment: CommandDispatchOptions["fetchProjectAttachment"];
  projectId: string;
  sessionSignal: CommandDispatchOptions["sessionSignal"];
  threadStorageRootPath: string;
}

interface StagedThreadCommandInput {
  cleanup: () => Promise<void>;
  input: TurnSubmitCommand["input"];
}

export async function deleteThreadStorage(
  command: CommandOf<"thread.storage.delete">,
  options: CommandDispatchOptions,
): Promise<void> {
  const storagePath = requireContainedPath(
    options.threadStorageRootPath,
    path.join(options.threadStorageRootPath, command.threadId),
    "Thread storage path escapes the storage root",
  );
  await fs.rm(storagePath, { recursive: true, force: true });
  await deleteChatFileCopies(options.dataDir, command.threadId);
  if (/^[a-zA-Z0-9_-]+$/.test(command.threadId)) {
    await fs.rm(teleportStagingPath(options.dataDir, command.threadId), {
      recursive: true,
      force: true,
    });
    await fs.rm(
      path.join(
        options.dataDir,
        CLAUDE_UNSAVED_SESSIONS_DIR_NAME,
        `${command.threadId}.json`,
      ),
      { force: true },
    );
  }
}

type ThreadStartRuntimeCommand =
  | CommandOf<"thread.start">
  | CommandOf<"thread.rewind.prepare">;

interface RequireSupportedProviderCliArgs {
  command: ThreadStartRuntimeCommand;
  options: CommandDispatchOptions;
}

interface ThreadStartRuntime {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  entry: RuntimeEntry;
}

// Only a refusal by the host daemon itself proves the turn never got the
// files. A runtime error, like a turn/start timeout, can still run the turn
// late, so its staged files stay with the thread's storage (#1047).
async function cleanupAfterPostStagingFailure(
  cleanup: () => Promise<void>,
  error: unknown,
): Promise<void> {
  if (!(error instanceof CommandDispatchError)) return;
  try {
    await cleanup();
  } catch {}
}

async function requireSupportedProviderCliForThreadStart({
  command,
  options,
}: RequireSupportedProviderCliArgs): Promise<void> {
  if (!command.bridgeLaunch.capabilities.providerInstallation) {
    return;
  }

  const requirement =
    command.type === "thread.rewind.prepare"
      ? ("thread_rewind" as const)
      : undefined;
  // One deadline for the whole check, so a stalled probe can't hold a start
  // for minutes (#1048). The error names the stage that ran out.
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(PROVIDER_CLI_CHECK_TIMEOUT_MS);
  let stage = "refreshing the shell environment";
  let status: ProviderInstallationStatus;
  try {
    await untilAborted(options.refreshShellEnv(), signal);
    stage = "checking the installed CLI (provider/installation/status)";
    status = await options.runtimeManager.providerInstallationGate.run(
      providerInstallationGateKey({
        providerId: command.providerId,
        bridgeLaunch: command.bridgeLaunch,
        requirement,
      }),
      () =>
        probeProviderInstallationStatus(options, {
          providerId: command.providerId,
          bridgeLaunch: command.bridgeLaunch,
          requirement,
        }),
      signal,
      (error) => {
        options.logger.warn(
          {
            providerId: command.providerId,
            stage,
            elapsedMs: Date.now() - startedAt,
            err: error,
          },
          "Provider startup check used a saved answer",
        );
      },
    );
  } catch (error) {
    throw new CommandDispatchError(
      "provider_cli_check_failed",
      signal.aborted
        ? `Provider "${command.providerId}" startup check did not finish within ${PROVIDER_CLI_CHECK_TIMEOUT_MS / 1000}s while ${stage}.`
        : `Provider "${command.providerId}" startup check failed while ${stage}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!status.versionUnsupported) {
    return;
  }

  const currentVersion = status.currentVersion
    ? ` ${status.currentVersion}`
    : "";
  // Name the file: a Mac can hold several copies, and "update it" must reach this one.
  const home = homedir() + path.sep;
  const file = status.executablePath?.startsWith(home)
    ? `~${path.sep}${status.executablePath.slice(home.length)}`
    : status.executablePath;
  const location = file ? ` at ${file}` : "";
  const requiredVersion = status.minimumSupportedVersion ?? "a newer version";
  throw new ExpectedCommandDispatchError(
    "provider_cli_unsupported_version",
    `Provider "${command.providerId}"${currentVersion}${location} is too old for this operation. Update it to ${requiredVersion} or newer.`,
  );
}

async function stageThreadCommandInput(
  args: StageThreadCommandInputArgs,
): Promise<StagedThreadCommandInput> {
  // Fetch retries stop once the session that sent the command closes (#2858).
  const { sessionSignal } = args;
  const fetchProjectAttachment: CommandDispatchOptions["fetchProjectAttachment"] =
    (attachment) =>
      args.fetchProjectAttachment({
        ...attachment,
        ...(sessionSignal ? { signal: sessionSignal } : {}),
      });
  if (args.command.inputGroups !== undefined) {
    const stagedGroups = await stagePromptAttachmentGroups({
      fetchProjectAttachment,
      inputGroups: args.command.inputGroups,
      projectId: args.projectId,
      requestId: args.command.requestId,
      threadStorageRootPath: args.threadStorageRootPath,
      threadId: args.command.threadId,
    });
    return {
      cleanup: stagedGroups.cleanup,
      input: flattenPromptInputGroups(stagedGroups.inputGroups),
    };
  }

  return stagePromptAttachments({
    fetchProjectAttachment,
    input: args.command.input,
    projectId: args.projectId,
    requestId: args.command.requestId,
    threadStorageRootPath: args.threadStorageRootPath,
    threadId: args.command.threadId,
  });
}

async function resolveThreadStartRuntime(
  command: ThreadStartRuntimeCommand,
  options: CommandDispatchOptions,
): Promise<ThreadStartRuntime> {
  const bridgeLaunch = await resolveRuntimeBridgeLaunch(
    command.bridgeLaunch,
    options,
  );
  const entry = await requireResolvedWorkspaceForCommand({
    environmentId: command.environmentId,
    injectedSkillSources: command.injectedSkillSources,
    providerId: command.providerId,
    runtimeManager: options.runtimeManager,
    targetThreadId: command.threadId,
    workspaceContext: command.workspaceContext,
  });
  return { bridgeLaunch, entry };
}

/** Returns whether it reopened the thread's agent. */
async function resumeThreadRuntimeIfMissing(
  args: ResumeThreadRuntimeIfMissingArgs,
): Promise<boolean> {
  const { command, entry, options } = args;
  const { resumeContext } = command;
  if (entry.runtime.hasThread(command.threadId)) {
    return false;
  }
  const providerThreadId = resumeContext.providerThreadId;
  if (!providerThreadId) {
    throw new CommandDispatchError(
      "unknown_thread_runtime",
      `No provider thread id available for thread ${command.threadId}`,
    );
  }
  const bridgeLaunch = await resolveRuntimeBridgeLaunch(
    command.resumeContext.bridgeLaunch ?? command.bridgeLaunch,
    options,
  );
  const resume = () =>
    entry.runtime.resumeThread({
      bridgeLaunch,
      environmentId: command.environmentId,
      threadId: command.threadId,
      projectId: resumeContext.projectId,
      providerThreadId,
      providerId: resumeContext.providerId,
      contributedEnv: resumeContext.contributedEnv,
      options: command.options,
      instructions: resumeContext.instructions,
      dynamicTools: resumeContext.dynamicTools,
      disallowedTools: resumeContext.disallowedTools,
      instructionMode: resumeContext.instructionMode,
    });
  try {
    await resume();
  } catch (error) {
    if (!(await endStaleCodexWriter(error, command.threadId, options))) {
      throw error;
    }
    await resume();
  }
  return true;
}

// These agent CLIs never retry their servers: cut off, they hang (`rpc_timeout`) or give up (`agent_unreachable`).
const OFFLINE_RETRY_AGENTS = new Map([
  ["acp-cursor", "Cursor"],
  ["acp-antigravity", "Antigravity"],
]);
const OUTAGE_CODES = new Set(["rpc_timeout", "agent_unreachable"]);
const RESUME_RETRY_FOR_MS = 3 * 60_000;
const RESUME_RETRY_DELAY_MS = 5_000;
const STOP_CHECK_MS = 500;

function assertSessionOpenBeforeSend(options: CommandDispatchOptions): void {
  if (options.sessionSignal?.aborted === true) {
    throw new ExpectedCommandDispatchError(
      "session_closed",
      "Server session closed before message was sent.",
    );
  }
}

/**
 * Windows waits up to 2 minutes for a slow agent, and a Stop waits behind it.
 * So a Stop ends the agent being reopened, which fails the reopen at once.
 */
async function endReopenOnStop<T>(
  { command: { threadId }, entry, options }: ResumeThreadRuntimeIfMissingArgs,
  stopped: () => boolean,
  reopen: Promise<T>,
): Promise<T> {
  if (process.platform !== "win32") return reopen;
  let ending: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (options.sessionSignal?.aborted || !stopped()) return;
    if (!entry.runtime.hasThread(threadId)) return;
    clearInterval(timer);
    ending = entry.runtime.stopThread({ threadId }).catch(() => undefined);
  }, STOP_CHECK_MS);
  try {
    return await reopen;
  } finally {
    clearInterval(timer);
    await ending;
  }
}

/**
 * Reopens a thread for a message, waiting out an agent's outage. A failed
 * resume ends that agent and the message is sent only after one succeeds, so a
 * retry can't send it twice. A Stop during the reopen means it is never sent.
 */
async function resumeBeforeTurn(
  args: ResumeThreadRuntimeIfMissingArgs,
): Promise<void> {
  const { command, options } = args;
  const { threadId } = command;
  const agent = OFFLINE_RETRY_AGENTS.get(command.resumeContext.providerId);
  const retryUntil = Date.now() + RESUME_RETRY_FOR_MS;
  const stopped = () =>
    options.isThreadStopPending?.(threadId) === true ||
    (command.resumeContext.providerId === "pi" &&
      options.isThreadEnded?.(threadId)) ||
    options.sessionSignal?.aborted === true;
  const stoppedBeforeSend = (cause?: unknown) =>
    options.sessionSignal?.aborted === true
      ? new ExpectedCommandDispatchError(
          "session_closed",
          "Server session closed before message was sent.",
        )
      : new CommandDispatchError(
          "stopped_before_send",
          `Stopped before ${agent ?? "the agent"} started. Your message was not sent.`,
          { cause },
        );
  if (stopped()) throw stoppedBeforeSend();
  for (;;) {
    try {
      const reopened = await endReopenOnStop(
        args,
        stopped,
        resumeThreadRuntimeIfMissing(args),
      );
      if (reopened && stopped()) throw stoppedBeforeSend();
      return;
    } catch (error) {
      if (
        getErrorCode(error) === "stopped_before_send" ||
        getErrorCode(error) === "session_closed"
      ) {
        throw error;
      }
      if (stopped()) throw stoppedBeforeSend(error);
      const code = getErrorCode(error);
      if (agent === undefined) {
        if (code !== "rpc_timeout") throw error;
        throw new CommandDispatchError(
          code,
          "The agent didn't start in time. Your message was not sent; send it again to retry.",
          { cause: error },
        );
      }
      if (!OUTAGE_CODES.has(code)) throw error;
      if (Date.now() >= retryUntil) {
        throw new CommandDispatchError(
          code,
          `${agent} couldn't reach its servers for 3 minutes. Check your internet connection. Your message was not sent; send it again to retry.`,
          { cause: error },
        );
      }
      options.logger.warn(
        { err: error, threadId },
        `${agent} didn't answer; reopening the thread`,
      );
      const nextTryAt = Date.now() + RESUME_RETRY_DELAY_MS;
      while (!stopped() && Date.now() < nextTryAt) await delay(STOP_CHECK_MS);
      if (stopped()) throw stoppedBeforeSend(error);
    }
  }
}

// Codex lets one app-server write a thread (see the Codex bridge).
const CODEX_ACTIVE_WRITER_PATTERN = /\balready has an active writer\b/i;

/**
 * Codex refused the thread for another writer while no runtime holds it, so
 * its holder may be a Codex Cloudroom lost track of, e.g. on a replaced
 * bridge. Ends that one, found by its thread tags under a provider bridge, so
 * a retry recovers. Another app's Codex is neither (#1717).
 */
async function endStaleCodexWriter(
  error: unknown,
  threadId: string,
  options: CommandDispatchOptions,
): Promise<boolean> {
  if (
    !(error instanceof Error) ||
    !CODEX_ACTIVE_WRITER_PATTERN.test(error.message) ||
    options.runtimeManager.holdsThreadAgent(threadId)
  ) {
    return false;
  }
  const serverUrl = options.runtimeManager.getShellEnv().ROOM_SERVER_URL;
  const stopped = await stopStaleThreadAgents(threadId, serverUrl).catch(
    () => 0,
  );
  if (stopped > 0) {
    options.logger.warn(
      { threadId, stopped },
      "Ended a stale Codex that held the thread's writer lock; retrying",
    );
  }
  return stopped > 0;
}

export async function startThread(
  command: CommandOf<"thread.start">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"thread.start">> {
  await requireSupportedProviderCliForThreadStart({ command, options });
  if (command.threadStoragePath) {
    await ensureContainedRealDirectory(
      options.threadStorageRootPath,
      command.threadStoragePath,
      "Thread storage path escapes the storage root",
    );
  }
  const staged = await stageThreadCommandInput({
    command,
    fetchProjectAttachment: options.fetchProjectAttachment,
    sessionSignal: options.sessionSignal,
    projectId: command.projectId,
    threadStorageRootPath: options.threadStorageRootPath,
  });
  try {
    const { bridgeLaunch, entry } = await resolveThreadStartRuntime(
      command,
      options,
    );
    const start = (input: typeof staged.input | undefined) =>
      entry.runtime.startThread({
        bridgeLaunch,
        environmentId: command.environmentId,
        threadId: command.threadId,
        projectId: command.projectId,
        providerId: command.providerId,
        contributedEnv: command.contributedEnv,
        clientRequestId: command.requestId,
        input,
        options: command.options,
        instructions: command.instructions,
        dynamicTools: command.dynamicTools,
        disallowedTools: command.disallowedTools,
        instructionMode: command.instructionMode,
        ...(command.fork ? { fork: command.fork } : {}),
        ...(command.replacesProviderThreadId
          ? { replacesProviderThreadId: command.replacesProviderThreadId }
          : {}),
      });
    const agent = OFFLINE_RETRY_AGENTS.get(command.providerId);
    if (agent === undefined) return await start(staged.input);
    // Only a refused session, which sent nothing, is retried: the start also runs
    // the first turn (#3282). A retry opens the session alone, then sends.
    const retryUntil = Date.now() + RESUME_RETRY_FOR_MS;
    const notSent = () =>
      options.isThreadEnded?.(command.threadId) ||
      options.sessionSignal?.aborted
        ? new CommandDispatchError(
            "stopped_before_send",
            `Stopped before ${agent} started. Your message was not sent.`,
          )
        : Date.now() >= retryUntil
          ? new CommandDispatchError(
              "agent_unreachable",
              `${agent} couldn't reach its servers for 3 minutes. Check your internet connection. Your message was not sent; send it again to retry.`,
            )
          : null;
    let retried = false;
    const result = await (async () => {
      for (;;) {
        try {
          return await start(retried ? undefined : staged.input);
        } catch (error) {
          if (getErrorCode(error) !== "agent_unreachable") throw error;
          options.logger.warn(
            { err: error, threadId: command.threadId },
            `${agent} didn't answer; starting the thread again`,
          );
          const nextTryAt = Date.now() + RESUME_RETRY_DELAY_MS;
          while (notSent() === null && Date.now() < nextTryAt)
            await delay(STOP_CHECK_MS);
          const reason = notSent();
          if (reason !== null) throw reason;
          retried = true;
        }
      }
    })();
    if (!retried || !staged.input?.length) return result;
    const reason = notSent();
    if (reason !== null) {
      await entry.runtime
        .stopThread({ threadId: command.threadId })
        .catch(() => {});
      throw reason;
    }
    await entry.runtime.runTurn({
      threadId: command.threadId,
      input: staged.input,
      clientRequestId: command.requestId,
      options: command.options,
      contributedEnv: command.contributedEnv,
      instructions: command.instructions,
    });
    return result;
  } catch (error) {
    await cleanupAfterPostStagingFailure(staged.cleanup, error);
    throw error;
  }
}

export async function prepareThreadRewind(
  command: CommandOf<"thread.rewind.prepare">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"thread.rewind.prepare">> {
  await requireSupportedProviderCliForThreadStart({ command, options });
  const { bridgeLaunch, entry } = await resolveThreadStartRuntime(
    command,
    options,
  );
  return entry.runtime.prepareThreadRewind({
    bridgeLaunch,
    environmentId: command.environmentId,
    threadId: command.threadId,
    leaseId: command.leaseId,
    projectId: command.projectId,
    providerId: command.providerId,
    contributedEnv: command.contributedEnv,
    sourceProviderThreadId: command.sourceProviderThreadId,
    retainThroughProviderCheckpoint: command.retainThroughProviderCheckpoint,
    options: command.options,
    instructions: command.instructions,
    dynamicTools: command.dynamicTools,
    disallowedTools: command.disallowedTools,
    instructionMode: command.instructionMode,
  });
}

export async function discardThreadRewind(
  command: CommandOf<"thread.rewind.discard">,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"thread.rewind.discard">> {
  const entry = await options.runtimeManager.getOrAwait(command.environmentId);
  if (!entry) {
    return {};
  }
  await entry.runtime.discardThreadRewind({ leaseId: command.leaseId });
  return {};
}

export async function ensureThreadRuntime(
  command: ExistingThreadRuntimeCommand,
  options: CommandDispatchOptions,
): Promise<RuntimeEntry> {
  const { resumeContext } = command;
  const entry = await requireResolvedWorkspaceForCommand({
    environmentId: command.environmentId,
    injectedSkillSources: resumeContext.injectedSkillSources,
    providerId: resumeContext.providerId,
    runtimeManager: options.runtimeManager,
    targetThreadId: command.threadId,
    workspaceContext: resumeContext.workspaceContext,
  });

  const released =
    await options.runtimeManager.releaseThreadFromOtherEnvironments({
      activeTurn: command.type === "turn.submit" ? "interrupt" : "keep",
      environmentId: command.environmentId,
      threadId: command.threadId,
    });
  const [busyEnvironmentId] = released.activeTurnEnvironmentIds;
  if (busyEnvironmentId !== undefined) {
    throw new ExpectedCommandDispatchError(
      "thread_busy_in_other_environment",
      `Thread ${command.threadId} still runs a turn in environment ${busyEnvironmentId}`,
    );
  }
  if (command.type === "turn.submit") {
    await resumeBeforeTurn({ command, entry, options });
  } else {
    await resumeThreadRuntimeIfMissing({ command, entry, options });
  }
  return entry;
}

async function runSubmittedTurn(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"turn.submit">> {
  const runTurn = () => {
    assertSessionOpenBeforeSend(options);
    return entry.runtime.runTurn({
      threadId: command.threadId,
      input: command.input,
      clientRequestId: command.requestId,
      options: command.options,
      contributedEnv: command.resumeContext.contributedEnv,
      instructions: command.resumeContext.instructions,
    });
  };
  try {
    await runTurn();
  } catch (error) {
    // The runtime still lists a thread its agent already let go of, e.g. after
    // a Stop whose answer came too late (#3192). Nothing was sent: end it once,
    // which waits out a stop still closing it, and reopen its saved session.
    if (getErrorCode(error) !== "no_active_session") throw error;
    await entry.runtime.stopThread({ threadId: command.threadId });
    await resumeBeforeTurn({ command, entry, options });
    await runTurn();
  }
  return { appliedAs: "new-turn" };
}

/**
 * A provider can start a turn on its own, like Claude Code waking up when a
 * background task ends. The server cannot see that turn yet, so a message sent
 * at that moment arrives as "start" and loses the race. It joins the running
 * turn instead of failing. Compaction is not a message, so it still fails.
 */
async function startOrJoinSubmittedTurn(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"turn.submit">> {
  try {
    return await runSubmittedTurn(command, entry, options);
  } catch (error) {
    if (
      !(error instanceof AgentRuntimeTurnBusyError) ||
      isStandaloneBuiltinCompactCommand(command.input)
    ) {
      throw error;
    }
    // A turn that is still starting has no ID yet: wait for it rather than
    // failing the submit, which marked the parent "failed" (feedback #308).
    const activeTurnId =
      entry.runtime.getActiveTurnId(command.threadId) ??
      (await resolveLiveSubmittedTurnTarget(command, entry, options));
    if (activeTurnId === null) {
      return await runSubmittedTurn(command, entry, options);
    }
    return await steerSubmittedTurn(command, entry, activeTurnId, options);
  }
}

async function steerSubmittedTurn(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  expectedTurnId: string,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"turn.submit">> {
  let targetTurnId = expectedTurnId;
  let activeTurnId: string | null = null;
  for (let attempt = 0; attempt < TURN_SUBMIT_STEER_ATTEMPTS; attempt += 1) {
    assertSessionOpenBeforeSend(options);
    const result = await entry.runtime.steerTurn({
      threadId: command.threadId,
      expectedTurnId: targetTurnId,
      input: command.input,
      clientRequestId: command.requestId,
      options: command.options,
      contributedEnv: command.resumeContext.contributedEnv,
      instructions: command.resumeContext.instructions,
      ...(command.target.mode !== "start" && command.target.interrupt
        ? { interrupt: true }
        : {}),
    });

    if (result.status === "steered") {
      return { appliedAs: "steer" };
    }
    activeTurnId = result.activeTurnId;
    if (attempt === TURN_SUBMIT_STEER_ATTEMPTS - 1) {
      break;
    }
    const liveTurnId = await resolveLiveSubmittedTurnTarget(
      command,
      entry,
      options,
    );
    if (liveTurnId === null) {
      return runSubmittedTurn(command, entry, options);
    }
    if (liveTurnId === targetTurnId) {
      break;
    }
    targetTurnId = liveTurnId;
  }

  throw new CommandDispatchError(
    "stale_turn",
    `Expected active turn ${targetTurnId} for thread ${command.threadId}, but active turn is ${activeTurnId ?? "none"}`,
  );
}

async function resolveLiveSubmittedTurnTarget(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  options: CommandDispatchOptions,
): Promise<string | null> {
  const activeTurnId = entry.runtime.getActiveTurnId(command.threadId);
  if (activeTurnId !== null) {
    return activeTurnId;
  }
  if (!entry.runtime.getLiveThreadIds().includes(command.threadId)) {
    return null;
  }
  const awaitedTurnId = await entry.runtime.waitForActiveTurn(
    command.threadId,
    {
      timeoutMs: TURN_SUBMIT_ACTIVE_TURN_WAIT_MS,
    },
  );
  if (awaitedTurnId !== null) {
    return awaitedTurnId;
  }
  const refreshedTurnId = entry.runtime.getActiveTurnId(command.threadId);
  if (refreshedTurnId !== null) {
    return refreshedTurnId;
  }
  if (entry.runtime.getLiveThreadIds().includes(command.threadId)) {
    const providerThreadId =
      command.resumeContext.providerThreadId ??
      entry.runtime.getProviderSession(command.threadId)?.providerThreadId ??
      null;
    if (
      command.target.mode === "steer" &&
      (providerThreadId !== null ||
        entry.runtime.stopsUnopenedTurns?.(command.threadId))
    ) {
      assertSessionOpenBeforeSend(options);
      await entry.runtime.stopThread({
        threadId: command.threadId,
        keepSession: true,
      });
      await resumeBeforeTurn({
        command: {
          ...command,
          resumeContext: { ...command.resumeContext, providerThreadId },
        },
        entry,
        options,
      });
      return null;
    }
    throw new CommandDispatchError(
      "turn_busy",
      `Refusing to start a competing turn while ${command.threadId} is still starting`,
    );
  }
  return null;
}

async function resolveSubmittedTurnTarget(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  options: CommandDispatchOptions,
): Promise<string | null> {
  if (command.target.mode === "start") {
    return null;
  }
  if (
    command.target.mode === "steer" &&
    command.target.expectedTurnId !== null
  ) {
    return command.target.expectedTurnId;
  }
  return (
    (await resolveLiveSubmittedTurnTarget(command, entry, options)) ??
    command.target.expectedTurnId
  );
}

export async function submitTurn(
  command: TurnSubmitCommand,
  entry: RuntimeEntry,
  options: CommandDispatchOptions,
): Promise<HostDaemonCommandResult<"turn.submit">> {
  const assertNotStoppedBeforeSend = () => {
    assertSessionOpenBeforeSend(options);
    if (
      command.target.mode !== "start" &&
      options.isThreadEnded?.(command.threadId)
    ) {
      throw new CommandDispatchError(
        "stopped_before_send",
        "Stopped before message was sent.",
      );
    }
  };
  assertNotStoppedBeforeSend();
  const staged = await stageThreadCommandInput({
    command,
    fetchProjectAttachment: options.fetchProjectAttachment,
    sessionSignal: options.sessionSignal,
    projectId: command.resumeContext.projectId,
    threadStorageRootPath: options.threadStorageRootPath,
  });
  const stagedCommand = {
    ...command,
    input: staged.input,
  };
  try {
    await resumeBeforeTurn({
      command: stagedCommand,
      entry,
      options,
    });
    // A Stop that arrived while the agent was still starting had no bridge to tell.
    if (options.isThreadStopPending?.(command.threadId)) {
      entry.runtime.notifyThreadStopRequested?.(command.threadId, true);
    }
    const resolvedTurnId = await resolveSubmittedTurnTarget(
      stagedCommand,
      entry,
      options,
    );
    assertNotStoppedBeforeSend();
    switch (command.target.mode) {
      case "start":
        return await startOrJoinSubmittedTurn(stagedCommand, entry, options);
      case "auto":
        return resolvedTurnId
          ? await steerSubmittedTurn(
              stagedCommand,
              entry,
              resolvedTurnId,
              options,
            )
          : await runSubmittedTurn(stagedCommand, entry, options);
      case "steer":
        if (!resolvedTurnId) {
          return await runSubmittedTurn(stagedCommand, entry, options);
        }
        return await steerSubmittedTurn(
          stagedCommand,
          entry,
          resolvedTurnId,
          options,
        );
    }
  } catch (error) {
    await cleanupAfterPostStagingFailure(staged.cleanup, error);
    throw error;
  }
}
