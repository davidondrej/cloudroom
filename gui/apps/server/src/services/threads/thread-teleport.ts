import { and, desc, eq, sql } from "drizzle-orm";
import { COMPUTER_TITLE } from "@cloudroom/domain/computer-name";
import { createEventId, events, getProject, getThread } from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  DIRECTOR_TELEPORT_MESSAGE,
  THREAD_TELEPORT_LOCAL_OPERATION,
  threadScope,
  type TeleportProgress,
  type Thread,
} from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import {
  dismissHumanClickRequests,
  enqueueHumanClickRequest,
} from "../../human-click.js";
import type { AppDeps } from "../../types.js";
import { CloudroomError } from "../cloudroom/client.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { macAccess } from "../cloudroom/previews.js";
import { noAnswer } from "../cloudroom/protocol.js";
import { binding, teleportProgress } from "../cloudroom/store.js";
import { assertTeleportAllowed, teleports } from "../cloudroom/teleport.js";
import {
  TELEPORT_LOCAL_HARNESSES,
  teleportingToLocal,
  teleportsToLocal,
  teleportToLocal,
} from "../cloudroom/teleport-local.js";
import { appendThreadEvent } from "./thread-events.js";

export type TeleportModelChoice = { model: string; reasoning: string };

const CLOUD_LOOP_RUN = /^auto_[a-f0-9]{32}_[0-9]{1,16}$/;

type LocalTeleportEntry = {
  state: "waiting-local" | "waiting-agent" | "checking-agent";
  generation: number;
};
type LocalTeleportStore = {
  nextGeneration: number;
  entries: Map<string, LocalTeleportEntry>;
};

const pendingToCloud = new WeakMap<
  object,
  Map<string, { choice?: TeleportModelChoice }>
>();
const pendingToLocal = new WeakMap<object, LocalTeleportStore>();
/** Per-thread decline cooldown: stores the latest user-message sequence when the user declined. */
const declinedToLocal = new WeakMap<object, Map<string, number>>();

function toCloudMap(db: object) {
  let map = pendingToCloud.get(db);
  if (!map) {
    map = new Map();
    pendingToCloud.set(db, map);
  }
  return map;
}

function toLocalStore(db: object): LocalTeleportStore {
  let store = pendingToLocal.get(db);
  if (!store) {
    store = { nextGeneration: 0, entries: new Map() };
    pendingToLocal.set(db, store);
  }
  return store;
}

function declinedMap(db: object) {
  let map = declinedToLocal.get(db);
  if (!map) {
    map = new Map();
    declinedToLocal.set(db, map);
  }
  return map;
}

function teleportPath(threadId: string): string {
  return `/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`;
}

function isSettled(thread: Pick<Thread, "status">): boolean {
  return thread.status === "idle" || thread.status === "error";
}

function latestUserMessageSeq(db: AppDeps["db"], threadId: string): number {
  return (
    db
      .select({ sequence: events.sequence })
      .from(events)
      .where(
        and(
          eq(events.threadId, threadId),
          eq(events.type, "client/turn/requested"),
          sql`json_extract(${events.data}, '$.initiator') = 'user'`,
        ),
      )
      .orderBy(desc(events.sequence))
      .limit(1)
      .get()?.sequence ?? 0
  );
}

function appendTeleportOperation(
  deps: AppDeps,
  thread: Thread,
  operation: string,
  status: "failed" | "completed",
  message: string,
): void {
  appendThreadEvent(deps, {
    threadId: thread.id,
    environmentId: thread.environmentId,
    type: "system/operation",
    scope: threadScope(),
    data: {
      operation,
      operationId: createEventId(),
      status,
      message,
    },
  });
}

function launchTeleportToLocal(deps: AppDeps, threadId: string): void {
  if (teleportingToLocal(threadId)) return;
  void teleportToLocal(deps, threadId).catch((error: unknown) => {
    deps.logger.warn({ error, threadId }, "Deferred Teleport to Local failed");
    const thread = getThread(deps.db, threadId);
    if (thread && !thread.deletedAt) {
      appendTeleportOperation(
        deps,
        thread,
        THREAD_TELEPORT_LOCAL_OPERATION,
        "failed",
        `Teleport to Local failed. ${error instanceof ApiError || (error instanceof CloudroomError && !noAnswer(error)) ? error.message : "Try again, or check the app logs."}`,
      );
    }
  });
}

/** Runs preflight checks now, then starts Teleport to Cloud immediately if idle or queues it for turn end if busy. */
export async function requestDeferredTeleportToCloud(
  deps: AppDeps,
  threadId: string,
  choice?: TeleportModelChoice,
): Promise<TeleportProgress & { deferred?: boolean }> {
  // Retrying an errored transfer goes straight to begin()'s own preflight; check() only validates fresh starts.
  if (teleportProgress(deps.db, threadId)?.phase !== "error") {
    await teleports(deps).check(threadId, choice);
  }
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.deletedAt !== null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  assertTeleportAllowed(thread);
  if (isSettled(thread)) {
    toCloudMap(deps.db).delete(threadId);
    return teleports(deps).begin(threadId, choice);
  }
  toCloudMap(deps.db).set(threadId, { choice });
  return {
    id: "",
    owner: threadId,
    phase: "checking",
    completed: 0,
    total: 0,
    deferred: true,
  };
}

/** Starts Teleport to Local in the background if idle, or queues it for turn end if busy. */
export function scheduleDeferredTeleportToLocal(
  deps: AppDeps,
  threadId: string,
): { conflicts: number; deferred: boolean } {
  const thread = getThread(deps.db, threadId);
  if (!thread || thread.deletedAt !== null) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  assertTeleportAllowed(thread);
  if (thread.archivedAt !== null) {
    throw new ApiError(
      409,
      "teleport_unavailable",
      "Unarchive this thread before moving it to Local.",
    );
  }
  if (!isCloudThread(thread) || thread.parentThreadId !== null) {
    throw new ApiError(
      409,
      "teleport_unavailable",
      "Teleport to Local needs an open Cloud parent thread.",
    );
  }
  const store = toLocalStore(deps.db);
  if (isSettled(thread)) {
    store.entries.delete(threadId);
    launchTeleportToLocal(deps, threadId);
    return { conflicts: 0, deferred: false };
  }
  store.entries.set(threadId, {
    state: "waiting-local",
    generation: ++store.nextGeneration,
  });
  return { conflicts: 0, deferred: true };
}

/** Runs a queued Local -> Cloud teleport once the Local turn actually settles. */
export async function applyPendingThreadTeleport(
  deps: AppDeps,
  threadId: string,
): Promise<void> {
  const map = toCloudMap(deps.db);
  const pending = map.get(threadId);
  if (pending === undefined) return;
  const thread = getThread(deps.db, threadId);
  if (
    !thread ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    isCloudThread(thread)
  ) {
    map.delete(threadId);
    return;
  }
  // thread-ready can fire mid-turn (e.g. child notices or queue drops): keep waiting until settled.
  if (!isSettled(thread)) return;
  map.delete(threadId);
  try {
    await teleports(deps).begin(threadId, pending.choice);
  } catch (error) {
    deps.logger.warn({ error, threadId }, "Deferred Teleport to Cloud failed");
    const latest = getThread(deps.db, threadId);
    if (latest && !latest.deletedAt) {
      appendTeleportOperation(
        deps,
        latest,
        "teleport",
        "failed",
        `Cloudroom couldn't move this thread to Cloud. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function cancelPendingThreadTeleport(
  db: object,
  threadId: string,
): boolean {
  const removedCloud = toCloudMap(db).delete(threadId);
  const removedLocal = toLocalStore(db).entries.delete(threadId);
  const dismissedDialog = dismissHumanClickRequests(db, {
    action: "teleport-local",
    path: teleportPath(threadId),
  });
  return removedCloud || removedLocal || dismissedDialog;
}

// Why a Cloud agent's own Teleport to Local needs the user's click (approvalReason): a Local thread gets everything on
// this computer, so only a sandbox with every key in Default moves without one.
const TELEPORT_LIMITED = {
  guest: "A teammate can steer this thread's agent",
  keys: "This sandbox has only the API keys picked for it",
  environment: "This thread runs in a named Cloud environment",
  unchecked: "Cloudroom couldn't confirm this sandbox's API keys",
};

async function approvalReason(
  deps: AppDeps,
  threadId: string,
  fresh = false,
): Promise<string | null> {
  const limit = await cloudroom(deps)
    .macLimit(threadId, fresh)
    .catch(() => "unchecked" as const);
  // What matters most to the user at any level of computer access (#5871).
  if (limit === "guest") return TELEPORT_LIMITED.guest;
  const level = await macAccess(deps);
  if (level !== "full") {
    return `${COMPUTER_TITLE} access is ${level ?? "off"} (only Full allows automatic Teleport to Local)`;
  }
  return limit ? TELEPORT_LIMITED[limit] : null;
}

/** Handles a Cloud agent's `room-cli thread teleport --self` request from the session stream. */
export async function handleCloudAgentTeleportToLocal(
  deps: AppDeps,
  threadId: string,
  options?: { expired?: boolean },
): Promise<void> {
  return processCloudAgentTeleportToLocal(deps, threadId, options);
}

// A teammate may have typed or computer access may have dropped while the turn ran (#5871).
function recheckDeferredTeleportToLocal(
  deps: AppDeps,
  threadId: string,
  store: LocalTeleportStore,
): void {
  const generation = ++store.nextGeneration;
  store.entries.set(threadId, { state: "checking-agent", generation });
  setImmediate(() => {
    void processCloudAgentTeleportToLocal(deps, threadId, { generation }).catch(
      (error: unknown) =>
        deps.logger.warn(
          { error, threadId },
          "Deferred Cloud agent Teleport to Local recheck failed",
        ),
    );
  });
}

async function processCloudAgentTeleportToLocal(
  deps: AppDeps,
  threadId: string,
  options?: { expired?: boolean; generation?: number },
): Promise<void> {
  const store = toLocalStore(deps.db);
  const existing = store.entries.get(threadId);
  if (options?.generation !== undefined) {
    if (
      existing?.generation !== options.generation ||
      existing.state !== "checking-agent"
    ) {
      return;
    }
  } else if (existing || teleportingToLocal(threadId)) {
    return;
  }

  const checkEligible = (thread: Thread | null): thread is Thread => {
    if (
      !thread ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !isCloudThread(thread)
    ) {
      return false;
    }
    if (options?.expired) {
      appendTeleportOperation(
        deps,
        thread,
        THREAD_TELEPORT_LOCAL_OPERATION,
        "failed",
        "Skipped an older Teleport to Local request from while this computer was away. Move it from the thread menu if you still want it here.",
      );
      return false;
    }
    if (thread.parentThreadId !== null) {
      appendTeleportOperation(
        deps,
        thread,
        THREAD_TELEPORT_LOCAL_OPERATION,
        "failed",
        "Teleport to Local only works on a top-level Cloud thread, not a subagent.",
      );
      return false;
    }
    if (thread.originPluginId === DIRECTOR_PLUGIN_ID) {
      appendTeleportOperation(
        deps,
        thread,
        THREAD_TELEPORT_LOCAL_OPERATION,
        "failed",
        DIRECTOR_TELEPORT_MESSAGE,
      );
      return false;
    }
    // An older sandbox's Core still accepts any harness (#5521): fail now, not after a deferred move that can't run.
    if (!teleportsToLocal(thread.providerId)) {
      appendTeleportOperation(
        deps,
        thread,
        THREAD_TELEPORT_LOCAL_OPERATION,
        "failed",
        TELEPORT_LOCAL_HARNESSES,
      );
      return false;
    }
    return true;
  };

  const clearChecking = (generation: number): void => {
    const slot = store.entries.get(threadId);
    if (slot?.generation === generation && slot.state === "checking-agent") {
      store.entries.delete(threadId);
    }
  };

  const initial = getThread(deps.db, threadId);
  if (!checkEligible(initial)) {
    if (options?.generation !== undefined) clearChecking(options.generation);
    return;
  }

  const generation = options?.generation ?? ++store.nextGeneration;
  if (options?.generation === undefined) {
    store.entries.set(threadId, { state: "checking-agent", generation });
  }

  let thread: Thread | null = null;
  let checkedReason: string | null = null;
  try {
    checkedReason = await approvalReason(
      deps,
      threadId,
      options?.generation !== undefined,
    );
    const slot = store.entries.get(threadId);
    if (slot?.generation !== generation || slot.state !== "checking-agent") {
      return;
    }
    if (teleportingToLocal(threadId)) {
      return;
    }
    const latest = getThread(deps.db, threadId);
    if (!checkEligible(latest)) {
      return;
    }
    thread = latest;
    // Cursor can't come back to Cloud yet (ADR 0260), so its move always waits for a click that shows that note (#4395).
    const reason =
      checkedReason ??
      (thread.providerId === "acp-cursor"
        ? "Cursor threads always ask first"
        : null);
    if (reason === null) {
      assertTeleportAllowed(thread);
      if (!isSettled(thread)) {
        store.entries.set(threadId, { state: "waiting-agent", generation });
      } else if (!isSettled(initial)) {
        // The turn ended while approval was pending, so the status listener skipped it.
        recheckDeferredTeleportToLocal(deps, threadId, store);
      } else {
        store.entries.delete(threadId);
        launchTeleportToLocal(deps, threadId);
      }
      return;
    }
    store.entries.delete(threadId);
    checkedReason = reason;
  } finally {
    clearChecking(generation);
  }
  const reason = checkedReason;
  const declinedAt = declinedMap(deps.db).get(threadId);
  if (declinedAt !== undefined) {
    if (latestUserMessageSeq(deps.db, threadId) <= declinedAt) {
      deps.logger.info(
        { threadId },
        "Skipped repeated Teleport to Local dialog until next user message",
      );
      return;
    }
    declinedMap(deps.db).delete(threadId);
  }
  const project = getProject(deps.db, thread.projectId);
  const title = thread.title ?? thread.titleFallback ?? thread.id;
  const isLoopRun = CLOUD_LOOP_RUN.test(
    binding(deps.db, threadId)?.startRequestId ?? "",
  );
  const queued = enqueueHumanClickRequest(deps.db, {
    action: "teleport-local",
    title: "Move this thread to Local?",
    verb: "Teleport",
    askedBy: thread.title ?? thread.titleFallback ?? null,
    rows: [
      { label: "thread", value: title },
      { label: "project", value: project?.name ?? thread.projectId },
      ...(isLoopRun ? [{ label: "source", value: "Cloud loop run" }] : []),
      { label: "why asked", value: reason },
      // Cursor goes to Local but not back yet (ADR 0260): warn before the move, not after (#4395).
      ...(thread.providerId === "acp-cursor" ? [{ label: "note", value: "Cursor threads can't Teleport back to Cloud yet" }] : []),
    ],
    path: teleportPath(threadId),
    body: { action: "local", defer: true },
    onSettled: (outcome) => {
      const latest = getThread(deps.db, threadId);
      if (outcome === "declined") {
        declinedMap(deps.db).set(
          threadId,
          latestUserMessageSeq(deps.db, threadId),
        );
      }
      if (latest && !latest.deletedAt) {
        appendTeleportOperation(
          deps,
          latest,
          THREAD_TELEPORT_LOCAL_OPERATION,
          "failed",
          outcome === "declined"
            ? "Declined the agent's request to move this thread to Local."
            : "The agent's request to move this thread to Local expired.",
        );
      }
    },
  });
  if (queued === null) {
    appendTeleportOperation(
      deps,
      thread,
      THREAD_TELEPORT_LOCAL_OPERATION,
      "failed",
      `The agent asked to move this thread to Local (${reason}). Move it from the thread menu.`,
    );
  }
}

/** Wires Cloud -> Local stream requests and end-of-turn triggers for deferred teleports. */
export function installThreadTeleports(deps: AppDeps): void {
  cloudroom(deps).teleportLocalRequest = (threadId, options) =>
    void handleCloudAgentTeleportToLocal(deps, threadId, options).catch(
      (error: unknown) =>
        deps.logger.warn(
          { error, threadId },
          "Cloud agent Teleport to Local request failed",
        ),
    );
  deps.hub.onThreadChanged((threadId, changes) => {
    if (!changes.includes("status-changed")) return;
    const cloudMap = toCloudMap(deps.db);
    if (cloudMap.has(threadId)) {
      const thread = getThread(deps.db, threadId);
      if (
        !thread ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        isCloudThread(thread)
      ) {
        cloudMap.delete(threadId);
      } else if (thread.status === "error") {
        // A failed turn never fires thread-ready: drop the stale teleport instead of firing on a later turn.
        cloudMap.delete(threadId);
        appendTeleportOperation(
          deps,
          thread,
          "teleport",
          "failed",
          "Deferred Teleport to Cloud was cancelled because the turn ended with an error.",
        );
      }
    }
    const localStore = toLocalStore(deps.db);
    const pendingLocal = localStore.entries.get(threadId);
    if (pendingLocal !== undefined && pendingLocal.state !== "checking-agent") {
      const thread = getThread(deps.db, threadId);
      if (
        !thread ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        !isCloudThread(thread) ||
        teleportingToLocal(threadId)
      ) {
        localStore.entries.delete(threadId);
      } else if (isSettled(thread)) {
        if (pendingLocal.state === "waiting-local") {
          localStore.entries.delete(threadId);
          setImmediate(() => launchTeleportToLocal(deps, threadId));
        } else {
          recheckDeferredTeleportToLocal(deps, threadId, localStore);
        }
      }
    }
  });
}
