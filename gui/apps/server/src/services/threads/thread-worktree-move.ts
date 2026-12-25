import { execFile } from "node:child_process";
import { lstat, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { and, asc, desc, eq, gt, sql, type SQL } from "drizzle-orm";
import { GIT_NO_FETCH_ENV, gitSafetyArgs, repoConfigSafety } from "@cloudroom/host-workspace";
import { copyWithoutLinks, type CopySkipReason } from "@cloudroom/process-utils";
import {
  countClaimedQueuedThreadMessages,
  createEventId,
  events,
  findLastRootStoredTurnStarted,
  findStoredEventRow,
  getLastStoredTurnRequestEvent,
  getLatestThreadSequence,
  getEnvironment,
  getThread,
  isThreadQueueAutoSendPaused,
  listLatestThreadStateEventRowsByThreadIds,
  listQueuedThreadMessages,
  updateThread,
  type DbQueryConnection,
  type EnvironmentRow,
} from "@cloudroom/db";
import {
  LEGACY_CODEX_GOAL_EXTENSION_KIND,
  PERSONAL_PROJECT_ID,
  THREAD_HARNESS_SWITCH_OPERATION,
  threadScope,
  type PromptInput,
  type Thread,
} from "@cloudroom/domain";
import { extractThreadTimelineGoal } from "@cloudroom/thread-view";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { prepareLocalForkWorktree } from "../cloudroom/fork.js";
import {
  cancelProviderEnvironmentCreation,
  markProviderEnvironmentAttached,
  staleWorkspaceMessage,
} from "../environments/environment-engine.js";
import { ENVIRONMENT_HOOK_TIMEOUT_MS } from "../environments/environment-hooks.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import { requireWorkspaceCommandTarget } from "../environments/workspace-command-target.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import { callHostRetryableOnlineRpcForWork } from "../hosts/online-rpc.js";
import { resolvePrimaryHostId } from "../hosts/primary-host.js";
import { getEnvironmentProvider } from "../plugins/plugin-environment-provider-registry.js";
import type { DeferredFirstTurnContext } from "./deferred-first-turn-context.js";
import { attemptDispatch } from "./dispatch-attempt.js";
import { requestQueuedMessageDispatch } from "./queued-message-dispatch.js";
import { createAutomaticQueuedMessageEligibility } from "./queued-messages.js";
import { setThreadGoal } from "./thread-commands.js";
import { withThreadContextClearGuard } from "./thread-context-mutation-guard.js";
import { buildEnvironmentProvisionCommand } from "./thread-create-helpers.js";
import {
  prepareProviderEnvironment,
  resolveNewWorktreeOperationContext,
} from "./thread-environment-placement.js";
import {
  appendThreadEvent,
  getActiveTurnId,
  appendThreadEventInTransaction,
} from "./thread-events.js";
import { historySeed } from "./thread-harness-switch.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import { latestOperationSeed } from "./thread-transcript.js";
import { toThreadEventWithMeta } from "./timeline.js";

// `room-cli thread worktree` moves a Local thread into a new Cloudroom-managed worktree. It keeps its ID and chat,
// like a project move. The worktree starts from the thread's current commit when its turn ends. Other agents may
// share the old checkout, so only the uncommitted files the agent names come along (David, 2026-11-07).
// It works for every agent and names none: each provider declares `resumesInNewFolder`. One that can't resume its
// session in another folder starts a fresh one there with the chat as hidden context, like a project move.

const exec = promisify(execFile);
const OPERATION = "thread_worktree_move";
const SETUP_TIMEOUT_MS = 20 * 60_000;
const BUSY = "This thread is moving to a new worktree. Try again in a moment.";
const TURN_STARTED = "turn_started_during_move";

/** Threads waiting for their turn to end: the paths they carry, relative to their folder, and the move's timeline entry. */
interface Request {
  autoContinue: boolean;
  carry: string[];
  from: string;
  /** The sequence of the active Goal's latest row when the move paused it, or null without one. */
  goalSince: number | null;
  /** Settles once the move's Goal pause reached the provider, so the move never runs ahead of it. */
  goalPause: Promise<void>;
  operationId: string;
}
interface MoveResult {
  from: string;
  to: string;
  resumesNative: boolean;
}
const pending = new Map<string, Request>();
const moving = new Set<string>();
/** Moved threads whose paused Goal goes on once their next turn, which carries the move's note, starts. */
const heldGoals = new Map<string, number>();
/** Threads that switched to an existing checkout mid-turn, and the last event before the switch; they resume once
 *  that turn ends, unless a turn started since (#2906). While its continue is on its way, Stop or a project move
 *  cancels it. */
interface DirectorySwitch {
  since: number;
  cancelled: boolean;
}
const directorySwitches = new Map<string, DirectorySwitch>();

const note = (
  deps: AppDeps,
  threadId: string,
  request: Request,
  status: "started" | "completed" | "failed",
  message: string,
  agentNote?: string,
) =>
  appendThreadEvent(deps, {
    threadId,
    environmentId: getThread(deps.db, threadId)?.environmentId ?? null,
    type: "system/operation",
    scope: threadScope(),
    data: {
      operation: OPERATION,
      operationId: request.operationId,
      status,
      message,
      // The agent never sees timeline events, so its next turn starts with this note (#1282).
      ...(agentNote === undefined
        ? {}
        : {
            metadata: {
              seed: [
                {
                  type: "text",
                  text: agentNote,
                  mentions: [],
                  visibility: "agent-only",
                } satisfies PromptInput,
              ],
            },
          }),
    },
  });

export function requestThreadWorktreeMove(
  deps: AppDeps,
  threadId: string,
  carry: readonly string[],
  options: { self?: boolean } = {},
): { previousPath: string; deferred: boolean } {
  const { thread, folder } = movable(deps, threadId, carry);
  for (const path of carry) carriedPath(folder.path, path);
  if (pending.has(thread.id) || moving.has(thread.id))
    throw new ApiError(
      409,
      "thread_busy",
      "This thread is already moving to a new worktree.",
    );
  const now = settled(deps, thread);
  const self = options.self ?? true;
  const goalSince = activeGoalSequence(deps, thread);
  const request: Request = {
    autoContinue: !now && self,
    carry: [...carry],
    from: folder.path,
    goalSince,
    // An active Goal starts its next turn as soon as one ends, so the move would never find the thread settled (#2549).
    goalPause:
      goalSince === null
        ? Promise.resolve()
        : setThreadGoal(deps, thread, { status: "paused" }).catch(() => {}),
    operationId: createEventId(),
  };
  pending.set(thread.id, request);
  // Saved now, so a restart that clears `pending` still tells the agent its move never ran.
  note(
    deps,
    thread.id,
    request,
    "started",
    now
      ? "Moving this thread to a new worktree"
      : "Moves to a new worktree when this turn ends",
    `Cloudroom restarted before this thread's move to a new worktree finished, so it still runs in ${folder.path}. Run \`room-cli thread worktree\` again.`,
  );
  if (now) void applyPendingThreadWorktreeMove(deps, thread.id);
  return { previousPath: folder.path, deferred: !now };
}

/** True while a running thread has a self-move queued that will auto-resume right after this turn ends. */
export function hasPendingWorktreeAutoContinue(threadId: string): boolean {
  return pending.get(threadId)?.autoContinue === true;
}

/** `update_environment_directory` switched this thread's folder during `turnId`: resume it when that turn ends. */
export function continueAfterDirectorySwitch(
  deps: AppDeps,
  threadId: string,
  turnId: string,
): void {
  // Folder setup can outlast the turn that asked for it; only that turn, still running, is resumed.
  if (
    getThread(deps.db, threadId)?.status !== "active" ||
    getActiveTurnId(deps, threadId) !== turnId
  )
    return;
  const since = getLatestThreadSequence(deps.db, { threadId });
  directorySwitches.set(threadId, { since, cancelled: false });
}

export function hasPendingDirectorySwitch(threadId: string): boolean {
  return directorySwitches.has(threadId);
}

/** The user's Stop or any project move: the thread doesn't resume by itself in the folder it switched to. */
export function cancelDirectorySwitchContinue(threadId: string): void {
  const entry = directorySwitches.get(threadId);
  if (entry) entry.cancelled = true;
  directorySwitches.delete(threadId);
}

/** Runs from the thread-ready hook. A Stop, a queued message or a worktree move's resume wins. */
export async function applyPendingDirectorySwitchContinue(
  deps: AppDeps,
  threadId: string,
): Promise<void> {
  const entry = directorySwitches.get(threadId);
  // A wake while the switching turn still runs keeps the continue for that turn's end.
  if (entry === undefined || getThread(deps.db, threadId)?.status === "active")
    return;
  try {
    await continueAfterWorktreeMove(deps, threadId, entry);
  } finally {
    if (directorySwitches.get(threadId) === entry)
      directorySwitches.delete(threadId);
  }
}

function turnCreatedSince(deps: AppDeps, threadId: string, since: number): boolean {
  return (
    (getLastStoredTurnRequestEvent(deps.db, threadId)?.sequence ?? 0) > since ||
    (findLastRootStoredTurnStarted(deps.db, { threadId })?.sequence ?? 0) > since
  );
}

/** The note the agent's next turn must carry when its last move failed or never ran. */
export function pendingWorktreeMoveNote(
  db: DbQueryConnection,
  threadId: string,
  clearedSequence: number,
): DeferredFirstTurnContext | null {
  if (pending.has(threadId) || moving.has(threadId)) return null;
  return pendingOperationNote(db, threadId, clearedSequence, OPERATION);
}

/** The note saved on this operation's newest event, until a turn delivers it. Only a turn whose request carried the
 *  note uses it up: one that started while a move hid it, or that the harness started itself, never saw it. A
 *  context clear after the note drops it before any search, since no request will carry it. */
export function pendingOperationNote(
  db: DbQueryConnection,
  threadId: string,
  clearedSequence: number,
  operation: string,
): DeferredFirstTurnContext | null {
  const note = latestOperationSeed(db, threadId, [operation]);
  const text = note?.input[0]?.type === "text" ? note.input[0].text : null;
  if (!note || text === null || note.requestSequence <= clearedSequence)
    return null;
  const carrier = (order: SQL) =>
    db
      .select({
        sequence: events.sequence,
        chain: sql<string>`coalesce(json_extract(${events.data}, '$.retryOfRequestId'), json_extract(${events.data}, '$.requestId'))`,
      })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "client/turn/requested"),
          gt(events.sequence, note.requestSequence),
          sql`EXISTS (SELECT 1 FROM json_each(${events.data}, '$.input') WHERE json_extract(value, '$.text') = ${text})`,
        ),
      )
      .orderBy(order)
      .limit(1)
      .get();
  // The first carrier is normally the first request after the note, so a delivered note costs one parsed row.
  const first = carrier(asc(events.sequence));
  if (!first) return note;
  if (
    findStoredEventRow(db, {
      threadId,
      type: "turn/started",
      afterSequence: first.sequence,
    })
  )
    return null;
  // Not delivered yet: every carrier since failed, and the newest one's retry chain already holds the note.
  return {
    ...note,
    retryChainRequestId: (carrier(desc(events.sequence)) ?? first).chain,
  };
}

/** Runs from the thread-ready hook, before queued messages, so they start in the new worktree. */
export async function applyPendingThreadWorktreeMove(
  deps: AppDeps,
  threadId: string,
): Promise<void> {
  const request = pending.get(threadId);
  const thread = getThread(deps.db, threadId);
  if (request === undefined || !thread || !settled(deps, thread)) return;
  pending.delete(threadId);
  moving.add(threadId);
  let moved: MoveResult | null = null;
  try {
    // Sends wait until the move ends, so no turn starts in the old folder; queued messages stay queued.
    moved = await withThreadContextClearGuard(
      threadId,
      async () => {
        await request.goalPause;
        return moveToNewWorktree(deps, threadId, request.carry);
      },
      BUSY,
    );
    // Always save the path note for native-resuming providers so whichever turn runs first (auto-resume, queued, or user) carries it.
    note(
      deps,
      threadId,
      request,
      "completed",
      `Moved from ${moved.from} to a new worktree at ${moved.to}.`,
      moved.resumesNative
        ? `[Cloudroom] This thread moved to a new worktree at ${moved.to}. Work only there; never edit ${moved.from}.`
        : undefined,
    );
  } catch (error) {
    // Removes the new worktree if the thread never switched to it.
    await cancelProviderEnvironmentCreation(deps, threadId).catch(
      (cleanup: unknown) =>
        deps.logger.warn(
          { threadId, error: cleanup },
          "New worktree cleanup failed",
        ),
    );
    // A turn the agent started itself during setup, e.g. when a background task ended: move when that turn ends.
    if (error instanceof ApiError && error.body.code === TURN_STARTED)
      pending.set(threadId, request);
    else {
      const reason = error instanceof Error ? error.message : String(error);
      note(
        deps,
        threadId,
        request,
        "failed",
        `Could not move to a new worktree: ${reason}`,
        `Cloudroom could not move this thread to a new worktree, so it still runs in ${request.from}: ${reason.replace(/\.?$/u, ".")} Fix the cause and run \`room-cli thread worktree\` again, or tell the user.`,
      );
    }
  } finally {
    moving.delete(threadId);
  }
  // A moved thread's Goal goes on once a turn that tells the agent the new folder starts: the hidden one below, a
  // queued message, or the user's next. A failed move lets it go on at once; a retry or a Stop keeps it paused.
  if (
    request.goalSince !== null &&
    pending.get(threadId) !== request &&
    !isThreadQueueAutoSendPaused(deps.db, threadId)
  ) {
    if (moved) heldGoals.set(threadId, request.goalSince);
    else resumeHeldGoal(deps, threadId, request.goalSince);
  }
  const continued =
    request.autoContinue && moved !== null
      ? await continueAfterWorktreeMove(deps, threadId)
      : false;
  if (!continued) {
    requestQueuedMessageDispatch(deps, { kind: "thread-ready", threadId });
  }
}

/** The latest Goal row's sequence while the Goal is active, on a provider with Goals. */
function activeGoalSequence(deps: AppDeps, thread: Thread): number | null {
  const goals = deps.providerRegistry
    .get(thread.providerId)
    ?.info.composerActions?.some((action) => action.kind === "goal");
  if (!goals) return null;
  const goal = extractThreadTimelineGoal(
    listLatestThreadStateEventRowsByThreadIds(deps.db, {
      threadIds: [thread.id],
      kind: LEGACY_CODEX_GOAL_EXTENSION_KIND,
    }).map(toThreadEventWithMeta),
  );
  return goal?.status === "active" ? goal.sourceSeq : null;
}

/** Resumes the Goal on an open thread only if it stayed active until the move paused it and paused since: never after
 *  the user resumed or paused it again, or after it completed or was cleared. */
function resumeHeldGoal(deps: AppDeps, threadId: string, since: number): void {
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.archivedAt !== null || thread.deletedAt !== null)
    return;
  const statuses = deps.db
    .select({
      status: sql<
        string | null
      >`coalesce(json_extract(${events.data}, '$.payload.status'), json_extract(${events.data}, '$.status'))`,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        gt(events.sequence, since),
        sql`${events.type} IN ('thread/goal/updated', 'thread/goal/cleared', 'thread/extensionState/updated')`,
        sql`(${events.type} <> 'thread/extensionState/updated' OR json_extract(${events.data}, '$.kind') = ${LEGACY_CODEX_GOAL_EXTENSION_KIND})`,
      ),
    )
    .orderBy(asc(events.sequence))
    .all()
    .map((row) => row.status);
  const paused = statuses.indexOf("paused");
  if (
    paused !== -1 &&
    statuses.slice(0, paused).every((status) => status === "active") &&
    statuses.slice(paused).every((status) => status === "paused")
  )
    void setThreadGoal(deps, thread, { status: "active" }).catch(() => {});
}

function canAutoContinueAfterMove(deps: AppDeps, threadId: string): Thread | null {
  const thread = getThread(deps.db, threadId);
  if (
    !thread ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.status !== "idle" ||
    deps.pendingInteractions.hasPendingThreadInteraction(threadId) ||
    isThreadQueueAutoSendPaused(deps.db, threadId) ||
    countClaimedQueuedThreadMessages(deps.db, threadId) > 0
  ) {
    return null;
  }
  const isEligible = createAutomaticQueuedMessageEligibility(deps, {
    now: Date.now(),
    thread,
  });
  const rows = listQueuedThreadMessages(deps.db, threadId);
  return rows.some((row) => isEligible(row, rows)) ? null : thread;
}

/** Wakes a thread that moved itself mid-turn so it finishes the user's request without waiting for "go". */
async function continueAfterWorktreeMove(
  deps: AppDeps,
  threadId: string,
  directorySwitch?: DirectorySwitch,
): Promise<boolean> {
  const thread = canAutoContinueAfterMove(deps, threadId);
  if (!thread) return false;
  try {
    const outcome = await attemptDispatch(deps, {
      thread,
      payload: {
        input: [
          {
            type: "text",
            text: `[Cloudroom] Continue the user's request in the new ${directorySwitch ? "folder" : "worktree"}. If moving was the entire request, confirm the new folder briefly and stop.`,
            mentions: [],
            visibility: "agent-only",
          },
        ],
        mode: "start",
      },
      source: { kind: "inline" },
      queuePayload: { kind: "inline" },
      pluginSubmission: null,
      origin: null,
      originPluginId: null,
      startedOnBehalfOf: null,
      trigger: "auto-dispatch",
      ...(directorySwitch && {
        // Never parked in the queue, where Stop and project moves can't reach it: the thread stays idle instead.
        dropIfDeferred: true,
        beforeDispatch: () => {
          if (
            directorySwitch.cancelled ||
            turnCreatedSince(deps, threadId, directorySwitch.since)
          )
            throw new Error("A Stop, a project move or a newer turn came first");
        },
      }),
    });
    return outcome.kind === "dispatched";
  } catch (error) {
    if (directorySwitch) return false;
    deps.logger.warn(
      { threadId, error },
      "Could not resume thread after worktree move",
    );
    return false;
  }
}

/** A turn that ends in an error never fires the thread-ready hook, so its pending move starts here. A held Goal goes
 *  on here once the moved thread's next turn starts: its command already went to the computer. */
export function watchFailedTurnsForWorktreeMoves(deps: AppDeps): void {
  deps.hub.onThreadChanged((threadId, changes) => {
    if (!changes.includes("status-changed")) return;
    // A failed turn never fires the thread-ready hook, so its folder switch must not resume a later turn.
    if (
      directorySwitches.has(threadId) &&
      getThread(deps.db, threadId)?.status === "error"
    )
      directorySwitches.delete(threadId);
    const since = heldGoals.get(threadId);
    if (
      since !== undefined &&
      getThread(deps.db, threadId)?.status === "active"
    ) {
      heldGoals.delete(threadId);
      resumeHeldGoal(deps, threadId, since);
    }
    if (
      pending.has(threadId) &&
      getThread(deps.db, threadId)?.status === "error"
    )
      setImmediate(() => void applyPendingThreadWorktreeMove(deps, threadId));
  });
}

async function moveToNewWorktree(deps: AppDeps, threadId: string, carry: readonly string[]): Promise<MoveResult> {
  const { thread, folder, local } = movable(deps, threadId, carry);
  const record = getEnvironmentProvider(DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree);
  if (!record) throw new ApiError(409, "worktree_plugin_off", "Turn on the Worktree plugin in Settings → Plugins.");
  const head = await (local ? localHead(folder.path) : remoteHead(deps, folder));
  if (!head) throw new ApiError(409, "not_a_git_checkout", `${folder.path} is not a Git checkout with commits.`);
  // Resolved once, before Git lists anything: a folder swapped for a link later fails the copy's checks.
  const source = local && carry.length > 0 ? await realpath(folder.path) : folder.path;
  const files = local ? await carriedFiles(source, carry) : [];
  // The fork's rule picks the source repo, so a thread in a nested repo gets a worktree of that repo (#971). This
  // process can't read another computer's folders, so there the host picks it, from the thread's folder (#2893).
  const requested = {
    type: "provider" as const,
    environmentProviderId: DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
    machine: { type: "existing" as const, hostId: folder.hostId },
    inputs: { branch: { kind: "named", name: head }, ...(local ? {} : { threadCheckout: folder.path }) },
  };
  const { environment } = await prepareLocalForkWorktree(deps, thread, thread.projectId, requested, "cli");
  const inputs = environment.type === "provider" ? environment.inputs ?? requested.inputs : requested.inputs;
  const context = await resolveNewWorktreeOperationContext(deps, thread, folder.hostId, inputs, record);
  const created = await createWorktree(deps, record, context);
  // Carried files land before setup, so `.bb-env-setup.sh` sees them, like `.worktreeinclude` files.
  await carryFiles(source, created.path!, files);
  if (created.status !== "ready") {
    const attached = await runLiveHostCommand(deps, {
      hostId: folder.hostId,
      command: buildEnvironmentProvisionCommand({
        environmentId: created.id,
        hostId: folder.hostId,
        initiator: null,
        path: created.path!,
        setupScriptTimeoutMs: ENVIRONMENT_HOOK_TIMEOUT_MS,
        // Hooks come from where the source branched off its base: the new worktree starts from the thread's own
        // commit, which an agent may have made, and its carried files are uncommitted.
        hookBaseBranch: folder.mergeBaseBranch,
      }),
      timeoutMs: SETUP_TIMEOUT_MS,
    });
    // Settling already refused that folder; this says why, and the thread stays where it is (#2216).
    if (attached.path !== created.path)
      throw new Error(staleWorkspaceMessage(attached.path));
  }
  const ready = getEnvironment(deps.db, created.id);
  if (ready?.status !== "ready" || !ready.path) throw new Error(ready?.statusMessage ?? "The worktree setup did not finish.");
  const seed = deps.providerRegistry.resumesInNewFolder(thread.providerId)
    ? null
    : await historySeed(
        deps,
        thread,
        `[Cloudroom] This thread moved into its own worktree. Your working folder is now ${ready.path}. Work only there; never edit the old folder ${folder.path}.`,
      );
  const current = getThread(deps.db, threadId);
  if (!current || !settled(deps, current))
    throw new ApiError(
      409,
      TURN_STARTED,
      "A new turn started before the worktree was ready.",
    );
  // The agent restarts in the new folder on its next turn.
  await stopThreadForCurrentState(deps, current, folder);
  deps.db.transaction((tx) => {
    updateThread(tx, deps.hub, threadId, { environmentId: ready.id });
    markProviderEnvironmentAttached(tx, threadId, ready.id);
    // This event drops the old native session, so the next turn starts a fresh one that reads the seed.
    if (seed)
      appendThreadEventInTransaction(tx, {
        threadId,
        environmentId: ready.id,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_HARNESS_SWITCH_OPERATION,
          operationId: createEventId(),
          status: "completed",
          message: "Continues in a fresh session in the new worktree.",
          metadata: { from: thread.providerId, to: thread.providerId, seed },
        },
      });
  });
  return { from: folder.path, to: ready.path, resumesNative: seed === null };
}

/** Drives the worktree provider until the folder exists, the same way a new thread's first start does. */
export async function createWorktree(
  deps: AppDeps,
  record: NonNullable<ReturnType<typeof getEnvironmentProvider>>,
  context: Awaited<ReturnType<typeof resolveNewWorktreeOperationContext>>,
  pathKey?: string,
): Promise<EnvironmentRow> {
  const deadline = Date.now() + SETUP_TIMEOUT_MS;
  for (;;) {
    const decision = prepareProviderEnvironment(
      deps,
      record,
      context,
      pathKey === undefined ? {} : { pathKey },
    );
    if (decision.action === "reject") throw new ApiError(409, "worktree_failed", decision.message);
    if (decision.action === "ready") return decision.environment;
    if (Date.now() > deadline) throw new Error("The worktree took too long to create.");
    await delay(Math.min(1000, Math.max(250, decision.sendAt - Date.now())));
  }
}

const localHead = (path: string) =>
  exec("git", [...gitSafetyArgs(), "-C", path, "rev-parse", "HEAD"], { windowsHide: true }).then(({ stdout }) => stdout.trim(), (error: Error) => {
    // Says which Git call failed and why, not "no commits" (#3137).
    throw new ApiError(409, "not_a_git_checkout", `Git could not read HEAD in ${path}: ${error.message.trim()}`);
  });

/** Another computer's HEAD comes from its own host daemon; this process can't read its folders. Plain Git there, not
 *  the Git panel's reader: a joined computer on another OS or CPU has none (#3625). */
async function remoteHead(
  deps: AppDeps,
  folder: EnvironmentRow & { path: string },
): Promise<string | null> {
  const { checkout } = await callHostRetryableOnlineRpcForWork(deps, {
    hostId: requireWorkspaceCommandTarget(folder).hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
    command: {
      type: "host.inspect_git_source",
      path: folder.path,
      remoteRefresh: "background",
    },
  });
  if (checkout.kind === "unknown")
    throw new ApiError(
      409,
      "not_a_git_checkout",
      `Git could not read HEAD in ${folder.path}: ${checkout.reason}`,
    );
  return checkout.kind === "unborn" ? null : checkout.headSha;
}

function movable(
  deps: AppDeps,
  threadId: string,
  carry: readonly string[],
): { thread: Thread; folder: EnvironmentRow & { path: string }; local: boolean } {
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.deletedAt !== null) throw new ApiError(404, "thread_not_found", "Thread not found");
  if (thread.archivedAt !== null) throw new ApiError(409, "thread_not_writable", "Unarchive the thread, then move it.");
  if (thread.executionTarget === "cloud")
    throw new ApiError(409, "cloud_thread", "Cloud threads already run in their own sandbox.");
  if (thread.projectId === PERSONAL_PROJECT_ID)
    throw new ApiError(409, "personal_thread", "Only project threads can move into a worktree.");
  const folder = thread.environmentId ? getEnvironment(deps.db, thread.environmentId) : null;
  if (!folder?.path) throw new ApiError(409, "no_folder", "This thread has no folder yet.");
  // Another computer's thread moves without carried files: copying them would need its own file access.
  const local = folder.hostId === resolvePrimaryHostId(deps);
  if (!local && carry.length > 0)
    throw new ApiError(409, "other_machine", "This thread runs on another computer, so it can move only without --carry. Commit the files first.");
  if (folder.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree)
    throw new ApiError(409, "already_worktree", "This thread already has its own worktree.");
  return { thread, folder: { ...folder, path: folder.path }, local };
}

function settled(deps: AppDeps, thread: Thread): boolean {
  return (thread.status === "idle" || thread.status === "error") &&
    !deps.pendingInteractions.hasPendingThreadInteraction(thread.id);
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** A carried path must stay inside the folder. */
function carriedPath(root: string, path: string): string {
  const full = resolve(root, path);
  if (isAbsolute(path) || full === resolve(root) || !inside(root, full))
    throw new ApiError(400, "invalid_request", `Carry paths must be inside ${root}: ${path}`);
  return relative(root, full);
}

/** The changed, new, and deleted files under the carried paths, relative to the folder. A rename counts as a delete
 *  plus a new file, so both sides move. Ignored files stay behind. */
async function carriedFiles(folder: string, carry: readonly string[]): Promise<string[]> {
  if (carry.length === 0) return [];
  const paths = ["--", ...carry.map((path) => carriedPath(folder, path))];
  // `git diff` can rewrite the index or run checkout filters/fetches; guard checkout config and skip submodule Git calls.
  const { env } = await repoConfigSafety(folder, { env: { ...process.env, ...GIT_NO_FETCH_ENV } });
  const git = async (args: string[]) =>
    (await exec("git", [...gitSafetyArgs(), "--literal-pathspecs", "-C", folder, ...args], { env, maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
  const [tracked, untracked] = await Promise.all([
    git(["diff", "--name-only", "--no-renames", "--relative", "--ignore-submodules=dirty", "-z", "HEAD", ...paths]),
    git(["ls-files", "--others", "--exclude-standard", "-z", ...paths]),
  ]);
  return [...new Set(`${tracked}${untracked}`.split("\0").filter(Boolean))];
}

const NOT_CARRIED: Record<CopySkipReason, string> = {
  link: "it is a symlink",
  link_in_path: "a folder in its path is a symlink, or it changed while it was copied",
  many_names: "it has more than one name (a hard link). Replace it with a plain copy",
  not_a_file: "it is not a regular file, folder or symlink",
  exists: "something else is in its place in the new worktree",
  outside: "it would land outside the new worktree",
  missing: "it changed while it was copied",
};

/** Copies each file to the same place in the new worktree, uncommitted, and deletes the ones deleted here. A folder
 *  inside the repo keeps its place, so `gui/package.json` never lands on the root one. The old folder is untouched.
 *  The agent can write that folder, so each file is read once, from a handle no link led to, and only if it has one
 *  name (docs/scopes/security.md). A symlink is carried as the same symlink. `from` is the folder's real path, resolved
 *  before its files were listed; the new worktree is a fresh folder no agent writes yet. */
export async function carryFiles(from: string, worktree: string, files: readonly string[]): Promise<void> {
  if (files.length === 0) return;
  const prefix = (await exec("git", [...gitSafetyArgs(), "-C", from, "rev-parse", "--show-prefix"], { windowsHide: true })).stdout.trim();
  const root = await realpath(worktree);
  for (const file of files) {
    if ((await lstat(join(from, file)).catch(() => null)) === null) {
      const target = resolve(root, prefix, file);
      const parent = await realpath(dirname(target)).catch(() => null);
      if (parent === null) continue;
      // A symlinked folder in the new worktree must not lead the delete outside it.
      if (!inside(root, parent)) throw new Error(`${file} would land outside the new worktree.`);
      await rm(target, { force: true });
      continue;
    }
    const { skipped } = await copyWithoutLinks({
      sourceRoot: from,
      sourcePath: file,
      targetRoot: root,
      targetPath: join(prefix, file),
      mode: "mirror",
    });
    if (skipped[0]) throw new Error(`${skipped[0].path} can't be carried: ${NOT_CARRIED[skipped[0].reason]}.`);
  }
}
