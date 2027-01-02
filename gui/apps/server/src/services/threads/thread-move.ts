import { eq } from "drizzle-orm";
import { COMPUTER_TITLE } from "@cloudroom/domain/computer-name";
import {
  createEventId,
  environmentHasLiveThreads,
  environments,
  findProjectEnvironmentByHostPath,
  getEnvironment,
  getPersonalProject,
  getProject,
  getProjectSourceByHost,
  getThread,
  listPublicProjects,
  listUnarchivedAssignedChildThreads,
  updateThread,
  type DbTransaction,
  type ProjectRow,
} from "@cloudroom/db";
import {
  PERSONAL_PROJECT_ID,
  THREAD_HARNESS_SWITCH_OPERATION,
  threadScope,
  type Thread,
} from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { macAccess } from "../cloudroom/previews.js";
import { teleportBlocked } from "../cloudroom/store.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import { assertEnvironmentPathAvailable } from "../environments/path-admission.js";
import { requirePrimaryHostId } from "../hosts/primary-host.js";
import { copyThreadAttachmentsToProject } from "../projects/attachments.js";
import { withThreadContextClearGuard } from "./thread-context-mutation-guard.js";
import {
  detachEnvironmentWithoutOpenThreads,
  provisionUnmanagedEnvironmentForPath,
  reuseEnvironmentForPath,
} from "./thread-environment-directory.js";
import {
  appendThreadEvent,
  appendThreadEventInTransaction,
} from "./thread-events.js";
import { setThreadReadyHook } from "./queued-message-dispatch.js";
import { historySeed } from "./thread-harness-switch.js";
import { stopThreadForCurrentState } from "./thread-lifecycle.js";
import {
  applyPendingThreadTeleport,
  installThreadTeleports,
} from "./thread-teleport.js";
import {
  applyPendingDirectorySwitchContinue,
  cancelDirectorySwitchContinue,
  applyPendingThreadWorktreeMove,
  watchFailedTurnsForWorktreeMoves,
} from "./thread-worktree-move.js";

export interface ThreadMoveResult {
  thread: Thread;
  moved: boolean;
  previousPath: string | null;
}

export type MoveRequester = "local" | "cloud-agent";

const AGENT_MOVE_REFUSED =
  `The agent asked to move this thread to another project. Cloudroom didn't move it because ${COMPUTER_TITLE} access isn't Full. Move it from the thread menu.`;
// A move copies the new project's `.env` files from this computer, so only a sandbox with every key in Default may ask.
const AGENT_MOVE_LIMITED = {
  guest: "The agent asked to move this thread to another project. Cloudroom didn't move it because a teammate can steer this thread's agent. Move it from the thread menu.",
  keys: "The agent asked to move this thread to another project. Cloudroom didn't move it because this sandbox has only the API keys picked for it. Move it from the thread menu.",
  environment:
    "The agent asked to move this thread to another project. Cloudroom didn't move it because this thread runs in a named Cloud environment, which keeps its API keys apart from this computer's `.env` files. Move it from the thread menu.",
  unchecked:
    "The agent asked to move this thread to another project. Cloudroom couldn't confirm this sandbox's API keys, so it didn't move it. Move it from the thread menu.",
};

const MOVE_BUSY =
  "This thread is moving to another project. Send again in a moment.";

const pendingMoves = new Map<
  string,
  { projectId: string; requestedBy: MoveRequester }
>();

export async function moveThreadToProject(
  deps: AppDeps,
  threadId: string,
  projectRef: string,
  requestedBy: MoveRequester,
): Promise<ThreadMoveResult> {
  const refusal =
    requestedBy === "local" ? null : await agentMoveRefusal(deps, threadId);
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.deletedAt !== null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  if (thread.archivedAt !== null) {
    throw new ApiError(
      409,
      "thread_not_writable",
      "Unarchive the thread, then move it.",
    );
  }
  // Any project move, run now or queued, drops a folder switch's continue (#2906).
  cancelDirectorySwitchContinue(thread.id);
  if (refusal) {
    appendMoveFailure(deps, thread, refusal);
    throw new ApiError(403, "mac_access", refusal);
  }
  const project = resolveProject(deps, projectRef);
  if (project.id === thread.projectId) {
    pendingMoves.delete(thread.id);
    return { thread, moved: true, previousPath: null };
  }
  const local = isCloudThread(thread)
    ? null
    : localDestination(deps, thread, project);
  const children = listUnarchivedAssignedChildThreads(deps.db, {
    parentThreadId: thread.id,
  });
  if (children.some((child) => !isSettled(child))) {
    throw new ApiError(
      409,
      "thread_busy",
      "Wait until this thread's subagents finish, then move it.",
    );
  }
  if (
    !isSettled(thread) ||
    deps.pendingInteractions.hasPendingThreadInteraction(thread.id) ||
    teleportBlocked(deps.db, thread.id)
  ) {
    pendingMoves.set(thread.id, { projectId: project.id, requestedBy });
    return { thread, moved: false, previousPath: null };
  }
  pendingMoves.delete(thread.id);
  const previousPath = await withThreadContextClearGuard(
    thread.id,
    () =>
      local
        ? moveLocalThread(deps, thread, project, local)
        : cloudroom(deps).moveProject(thread, project.id, (seeded) =>
            moveRecord(
              deps,
              thread,
              project,
              null,
              thread.environmentId,
              seeded,
            ),
          ),
    MOVE_BUSY,
  );
  return {
    thread: getThread(deps.db, thread.id) ?? thread,
    moved: true,
    previousPath,
  };
}

export function installThreadMoves(deps: AppDeps): void {
  setThreadReadyHook(deps.db, async (threadId) => {
    await applyPendingThreadMove(deps, threadId);
    await applyPendingThreadWorktreeMove(deps, threadId);
    await applyPendingDirectorySwitchContinue(deps, threadId);
    await applyPendingThreadTeleport(deps, threadId);
  });
  installThreadTeleports(deps);
  watchFailedTurnsForWorktreeMoves(deps);
  deps.hub.onThreadChanged((threadId, changes) => {
    if (!changes.includes("status-changed") || !pendingMoves.has(threadId))
      return;
    const thread = getThread(deps.db, threadId);
    if (thread && isCloudThread(thread) && isSettled(thread))
      setImmediate(() => void applyPendingThreadMove(deps, threadId));
  });
  cloudroom(deps).moveRequest = (threadId, project) =>
    void moveThreadToProject(deps, threadId, project, "cloud-agent").catch(
      (error: unknown) => {
        deps.logger.warn({ error, threadId }, "Cloud self-move failed");
        if (error instanceof ApiError && error.body.code === "thread_busy") {
          const thread = getThread(deps.db, threadId);
          if (thread && thread.deletedAt === null && thread.archivedAt === null)
            appendMoveFailure(deps, thread, error.body.message);
        }
      },
    );
}

async function agentMoveRefusal(
  deps: AppDeps,
  threadId: string,
): Promise<string | null> {
  if ((await macAccess(deps)) !== "full") return AGENT_MOVE_REFUSED;
  const limit = await cloudroom(deps)
    .macLimit(threadId)
    .catch(() => "unchecked" as const);
  return limit ? AGENT_MOVE_LIMITED[limit] : null;
}

function appendMoveFailure(
  deps: AppDeps,
  thread: Thread,
  message: string,
): void {
  appendThreadEvent(deps, {
    threadId: thread.id,
    environmentId: thread.environmentId,
    type: "system/operation",
    scope: threadScope(),
    data: {
      operation: "thread_move",
      operationId: createEventId(),
      status: "failed",
      message,
    },
  });
}

async function applyPendingThreadMove(
  deps: AppDeps,
  threadId: string,
): Promise<void> {
  const pending = pendingMoves.get(threadId);
  if (pending === undefined) return;
  pendingMoves.delete(threadId);
  try {
    await moveThreadToProject(
      deps,
      threadId,
      pending.projectId,
      pending.requestedBy,
    );
  } catch (error) {
    if (error instanceof ApiError && error.body.code === "thread_busy") {
      if (!pendingMoves.has(threadId)) pendingMoves.set(threadId, pending);
      return;
    }
    deps.logger.warn({ error, threadId }, "Thread move failed");
    const thread = getThread(deps.db, threadId);
    if (
      thread &&
      !(error instanceof ApiError && error.body.code === "mac_access")
    )
      appendMoveFailure(
        deps,
        thread,
        `Cloudroom couldn't move this thread. ${error instanceof Error ? error.message : String(error)}`,
      );
  }
}

function isSettled(thread: Pick<Thread, "status">): boolean {
  return thread.status === "idle" || thread.status === "error";
}

function resolveProject(deps: AppDeps, ref: string): ProjectRow {
  const byId = getProject(deps.db, ref);
  if (byId) return byId;
  const name = ref.trim().toLowerCase();
  const named = listPublicProjects(deps.db).filter(
    (project) => project.name.toLowerCase() === name,
  );
  if (named.length === 1) return named[0]!;
  const personal = getPersonalProject(deps.db);
  if (named.length === 0 && personal?.name.toLowerCase() === name)
    return personal;
  throw new ApiError(
    404,
    "project_not_found",
    named.length > 1
      ? `More than one project is named ${ref}. Use its ID from \`room-cli project list\`.`
      : `No project named ${ref}. See \`room-cli project list\`.`,
  );
}

// Checks that need no idle thread, so an impossible move is refused at once instead of queued.
function localDestination(deps: AppDeps, thread: Thread, project: ProjectRow) {
  if (project.id === PERSONAL_PROJECT_ID) {
    throw new ApiError(
      409,
      "project_not_on_machine",
      "Local threads can't be moved to Personal yet. Start a new thread there.",
    );
  }
  const current = thread.environmentId
    ? getEnvironment(deps.db, thread.environmentId)
    : null;
  const hostId = current?.hostId ?? requirePrimaryHostId(deps);
  const source = getProjectSourceByHost(deps.db, project.id, hostId);
  if (!source || source.type !== "local_path") {
    throw new ApiError(
      409,
      "project_not_on_machine",
      `${project.name} has no folder on this machine. Add one in its project settings, then move the thread.`,
    );
  }
  return { current, hostId, source };
}

async function moveLocalThread(
  deps: AppDeps,
  thread: Thread,
  project: ProjectRow,
  { current, hostId, source }: ReturnType<typeof localDestination>,
): Promise<string | null> {
  assertEnvironmentPathAvailable(deps, {
    hostId,
    path: source.path,
    threadId: thread.id,
  });
  const existing = findProjectEnvironmentByHostPath(
    deps.db,
    project.id,
    hostId,
    source.path,
  );
  const target = existing
    ? await reuseEnvironmentForPath(deps, existing)
    : await provisionUnmanagedEnvironmentForPath(deps, {
        hostId,
        path: source.path,
        projectId: project.id,
      });
  if ("failure" in target) {
    throw new ApiError(409, "environment_not_ready", target.failure);
  }
  await stopThreadForCurrentState(deps, thread, current);
  const record = await moveRecord(
    deps,
    thread,
    project,
    target.path,
    target.id,
  );
  deps.db.transaction((tx) => {
    updateThread(tx, deps.hub, thread.id, {
      projectId: project.id,
      environmentId: target.id,
    });
    record(tx);
    if (
      current?.environmentProviderId ===
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace
    )
      detachEnvironmentWithoutOpenThreads(tx, current.id);
  });
  if (
    current?.environmentProviderId &&
    !environmentHasLiveThreads(deps.db, current.id)
  ) {
    deps.db
      .update(environments)
      .set({ environmentProviderId: null, retireAt: null })
      .where(eq(environments.id, current.id))
      .run();
  }
  return current?.path ?? null;
}

async function moveRecord(
  deps: AppDeps,
  thread: Thread,
  project: ProjectRow,
  path: string | null,
  environmentId: string | null,
  seeded = true,
): Promise<(tx: DbTransaction) => void> {
  await copyThreadAttachmentsToProject(deps, {
    threadId: thread.id,
    sourceProjectId: thread.projectId,
    targetProjectId: project.id,
  });
  const from = getProject(deps.db, thread.projectId)?.name ?? "previous";
  const folder = path
    ? `Your working folder is now ${path}.`
    : "Your working folder is now this project's folder. Run `room-cli files wait` before you rely on its files.";
  const seed = !seeded ? [] : await historySeed(
    deps,
    thread,
    `[Cloudroom] This thread moved from the ${from} project to the ${project.name} project. ${folder} The old project's folder is unchanged.`,
    project.id,
  );
  return (tx) => {
    // Only the server can choose the stored row ID. Bind the move to that row for draft recovery.
    const eventId = createEventId();
    appendThreadEventInTransaction(tx, {
      eventId,
      threadId: thread.id,
      environmentId,
      type: "system/operation",
      scope: threadScope(),
      data: {
        operation: THREAD_HARNESS_SWITCH_OPERATION,
        operationId: eventId,
        status: "completed",
        message: `Moved from ${from} to ${project.name}.`,
        metadata: {
          from: thread.providerId,
          to: thread.providerId,
          fromProject: thread.projectId,
          toProject: project.id,
          seed,
        },
      },
    });
  };
}
