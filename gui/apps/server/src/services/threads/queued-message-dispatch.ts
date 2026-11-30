import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import { isMachineWaitingForExecution } from "../machines/lifecycle.js";
import { waitForMachineMaintenance } from "../machines/provider-orchestration.js";
import {
  getQueuedThreadMessage,
  getThread,
  keepQueuedThreadNoticeForUser,
  listDueScheduledQueuedThreadMessages,
  listIdleThreadsWithQueuedMessages,
  listQueuedThreadMessages,
  listQueuedThreadMessagePluginWaitRefs,
  listQueuedThreadMessagesByWaitHolder,
  listQueuedThreadMessagesWaitingOnKind,
  listThreadIdsWithHostOfflineQueueWaits,
} from "@cloudroom/db";
import {
  QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX,
  queuedMessageSystemNoticeSchema,
  type QueuedMessageWaitingOnKind,
} from "@cloudroom/domain";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { runSerialized } from "../lib/async-deduper.js";
import { deferAfterResponse } from "../lib/response-deferral.js";
import {
  isCommandTimeoutError,
  runtimeErrorLogFields,
} from "../lib/error-log-fields.js";
import { isDispatchRequeuedRecently } from "./dispatch-hooks.js";
import { hasChildMovedOn } from "./child-thread-notifications.js";
import {
  recordQueuedMessageDrainFailure,
  tellSendersOfArchivedThreadQueue,
} from "./queue-drain-failure.js";
import { parseStoredQueuedThreadMessageWaitingOn } from "./thread-queued-messages.js";
import {
  clearQueuedMessageWait,
  isQueuedMessageNotDeliveredError,
} from "./queue-waits.js";
import {
  createAutomaticQueuedMessageEligibility,
  isQueuedMessageAutoSendCandidate,
  releaseStaleQueuedMessageDispatchClaims,
  sendNextQueuedMessageIfPresent,
  sendQueuedMessage,
} from "./queued-messages.js";

export interface QueueWaitPluginDirectory {
  isPluginLoaded(pluginId: string): boolean;
}

export type QueuedMessageDispatchWake =
  | { kind: "thread-ready"; threadId: string }
  | { kind: "turn-started"; threadId: string }
  | { kind: "workspace-ready"; threadId: string }
  | { kind: "provisioning-ended"; threadId: string }
  | { kind: "interaction-settled"; threadId: string }
  | { kind: "notice-wake"; threadId: string }
  | { kind: "host-connected"; hostId: string }
  | { kind: "time-reached"; now: number }
  | { kind: "plugin-recheck" }
  | { kind: "plugin-unregistered"; pluginId: string }
  | { kind: "idle-recovery"; now: number }
  | {
      kind: "orphaned-plugin-recovery";
      plugins: QueueWaitPluginDirectory;
    };

type QueueDispatchDeps = LoggedPendingInteractionWorkSessionDeps;

const threadReadyHooks = new WeakMap<object, (threadId: string) => Promise<void>>();

export function setThreadReadyHook(
  db: object,
  hook: (threadId: string) => Promise<void>,
): void {
  threadReadyHooks.set(db, hook);
}

interface QueuedMessageDispatchRef {
  id: string;
  threadId: string;
}

type PreparedQueuedMessageDispatchWake = Exclude<
  QueuedMessageDispatchWake,
  { kind: "provisioning-ended" }
>;

const pendingPluginRechecks = new WeakSet<
  QueueDispatchDeps["lifecycleDedupers"]
>();

function clearThreadQueueWaitsOfKind(
  deps: Pick<QueueDispatchDeps, "db" | "hub">,
  args: { threadId: string; kind: QueuedMessageWaitingOnKind },
): QueuedMessageDispatchRef[] {
  const rows = listQueuedThreadMessagesWaitingOnKind(deps.db, args);
  for (const row of rows) {
    clearQueuedMessageWait(deps, {
      queuedMessageId: row.id,
      threadId: args.threadId,
    });
  }
  return rows;
}

function prepareQueuedMessageDispatchWake(
  deps: Pick<QueueDispatchDeps, "db" | "hub" | "logger">,
  wake: QueuedMessageDispatchWake,
): PreparedQueuedMessageDispatchWake[] {
  switch (wake.kind) {
    case "workspace-ready":
      return [wake];
    case "provisioning-ended":
      clearThreadQueueWaitsOfKind(deps, {
        threadId: wake.threadId,
        kind: "provisioning",
      });
      return [];
    case "host-connected": {
      if (isMachineWaitingForExecution(deps, wake.hostId)) return [];
      return [wake];
    }
    default:
      return [wake];
  }
}

function dispatchWakeContext(
  wake: PreparedQueuedMessageDispatchWake,
): Record<string, number | string | undefined> {
  switch (wake.kind) {
    case "host-connected":
      return { hostId: wake.hostId, wake: wake.kind };
    case "workspace-ready":
    case "thread-ready":
    case "turn-started":
    case "interaction-settled":
    case "notice-wake":
      return { threadId: wake.threadId, wake: wake.kind };
    case "idle-recovery":
      return { now: wake.now, wake: wake.kind };
    case "orphaned-plugin-recovery":
      return { wake: wake.kind };
    case "time-reached":
      return { now: wake.now, wake: wake.kind };
    case "plugin-recheck":
      return { wake: wake.kind };
    case "plugin-unregistered":
      return { pluginId: wake.pluginId, wake: wake.kind };
  }
}

function schedulePreparedQueuedMessageDispatch(
  deps: QueueDispatchDeps,
  wake: PreparedQueuedMessageDispatchWake,
): void {
  if (wake.kind === "plugin-recheck") {
    if (pendingPluginRechecks.has(deps.lifecycleDedupers)) return;
    pendingPluginRechecks.add(deps.lifecycleDedupers);
  }
  const run = preparedDispatch(deps, wake);
  deferAfterResponse({
    config: deps.config,
    context: dispatchWakeContext(wake),
    logger: deps.logger,
    name: "Queued message dispatch",
    work: async () => {
      if (wake.kind === "plugin-recheck") {
        pendingPluginRechecks.delete(deps.lifecycleDedupers);
      }
      await run();
    },
  });
}

const queuedMachineReadiness = new WeakMap<
  QueueDispatchDeps["db"],
  Set<string>
>();

export function requestQueuedMachineReadiness(
  deps: QueueDispatchDeps,
  hostId: string,
): void {
  const pending = queuedMachineReadiness.get(deps.db) ?? new Set<string>();
  queuedMachineReadiness.set(deps.db, pending);
  if (pending.has(hostId)) return;
  pending.add(hostId);
  void waitForMachineMaintenance(deps, hostId)
    .then(() => {
      return ensureHostSessionReadyForWork(deps, { hostId });
    })
    .then(() => {
      requestQueuedMessageDispatch(deps, { kind: "host-connected", hostId });
    })
    .catch((error) => {
      deps.logger.warn(
        { hostId, error },
        "Could not prepare machine for queued messages",
      );
    })
    .finally(() => pending.delete(hostId));
}

export function requestQueuedMessageDispatch(
  deps: QueueDispatchDeps,
  wake: QueuedMessageDispatchWake,
): void {
  if (
    wake.kind === "host-connected" &&
    isMachineWaitingForExecution(deps, wake.hostId)
  ) {
    if (
      listThreadIdsWithHostOfflineQueueWaits(deps.db, wake.hostId).length > 0
    ) {
      requestQueuedMachineReadiness(deps, wake.hostId);
    }
    return;
  }
  for (const prepared of prepareQueuedMessageDispatchWake(deps, wake)) {
    schedulePreparedQueuedMessageDispatch(deps, prepared);
  }
}

export async function runQueuedMessageDispatch(
  deps: QueueDispatchDeps,
  wake: QueuedMessageDispatchWake,
): Promise<void> {
  for (const prepared of prepareQueuedMessageDispatchWake(deps, wake)) {
    await preparedDispatch(deps, prepared)();
  }
}

function preparedDispatch(
  deps: QueueDispatchDeps,
  wake: PreparedQueuedMessageDispatchWake,
): () => Promise<void> {
  const run = () => executePreparedQueuedMessageDispatch(deps, wake);
  return wake.kind === "interaction-settled"
    ? chainHeldMessageRelease(wake.threadId, run)
    : run;
}

const heldMessageReleases = new Map<string, Promise<void>>();

/**
 * Registers a release of a thread's interaction-held messages as soon as the
 * interaction settles, and runs it after that thread's earlier releases. So
 * releases send in order, and a child notice waits for all of them (#851).
 */
function chainHeldMessageRelease(
  threadId: string,
  release: () => Promise<void>,
): () => Promise<void> {
  const previous = heldMessageReleases.get(threadId);
  let start = (): void => {};
  const run = new Promise<void>((resolve) => {
    start = resolve;
  })
    .then(() => previous)
    .then(release);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  heldMessageReleases.set(threadId, settled);
  void settled.then(() => {
    if (heldMessageReleases.get(threadId) === settled) {
      heldMessageReleases.delete(threadId);
    }
  });
  return () => {
    start();
    return run;
  };
}

/** Resolves once every pending release of the thread's held messages is done. */
export async function waitForHeldMessageDrain(threadId: string): Promise<void> {
  for (
    let release = heldMessageReleases.get(threadId);
    release !== undefined;
    release = heldMessageReleases.get(threadId)
  ) {
    await release;
  }
}

async function executePreparedQueuedMessageDispatch(
  deps: QueueDispatchDeps,
  wake: PreparedQueuedMessageDispatchWake,
): Promise<void> {
  switch (wake.kind) {
    case "host-connected":
      for (const threadId of listThreadIdsWithHostOfflineQueueWaits(
        deps.db,
        wake.hostId,
      )) {
        for (const row of listQueuedThreadMessagesWaitingOnKind(deps.db, {
          kind: "host-offline",
          threadId,
        })) {
          await attemptAutomaticQueuedMessage(deps, row, {
            now: Date.now(),
            respectRequeuePacing: false,
          });
        }
      }
      return;
    case "workspace-ready":
      await runWorkspaceReadyDispatch(deps, wake.threadId);
      return;
    case "thread-ready":
      await runThreadReadyDispatch(deps, wake.threadId);
      return;
    case "turn-started":
      await runTurnStartedDispatch(deps, wake.threadId);
      return;
    case "interaction-settled":
      await runInteractionSettledDispatch(deps, wake.threadId);
      return;
    case "notice-wake":
      await runNoticeWakeDispatch(deps, wake.threadId);
      return;
    case "plugin-recheck":
      await runPluginRecheckDispatch(deps);
      return;
    case "plugin-unregistered":
      await runPluginUnregisteredDispatch(deps, wake.pluginId);
      return;
    case "time-reached":
      await runDueScheduledDispatch(deps, wake.now);
      return;
    case "idle-recovery":
      releaseStaleQueuedMessageDispatchClaims(deps, wake.now);
      await runIdleThreadRecovery(deps);
      return;
    case "orphaned-plugin-recovery":
      await runOrphanedPluginWaitRecovery(deps, wake.plugins);
      return;
  }
}

/**
 * Per thread, a drain and a fresh notice's wake (#2253) run one after the
 * other, so neither passes the other's notice and neither is dropped.
 */
const threadDrains = new Map<string, Promise<unknown>>();

async function runThreadReadyDispatch(
  deps: QueueDispatchDeps,
  threadId: string,
): Promise<void> {
  try {
    await deps.lifecycleDedupers.queuedMessageDispatch.run(threadId, () =>
      runSerialized(threadDrains, threadId, async () => {
        await threadReadyHooks.get(deps.db)?.(threadId);
        await sendNextQueuedMessageIfPresent(deps, { threadId });
      }),
    );
  } catch (error) {
    const log = isCommandTimeoutError(error)
      ? deps.logger.debug.bind(deps.logger)
      : deps.logger.warn.bind(deps.logger);
    log(
      { threadId, ...runtimeErrorLogFields(deps.config, error) },
      "Queued message dispatch failed",
    );
  }
}

async function runNoticeWakeDispatch(
  deps: QueueDispatchDeps,
  threadId: string,
): Promise<void> {
  await runSerialized(threadDrains, threadId, () =>
    sendNextQueuedMessageIfPresent(deps, { threadId, notices: true }),
  );
}

async function runTurnStartedDispatch(
  deps: QueueDispatchDeps,
  threadId: string,
): Promise<void> {
  const turnStartingRows = listQueuedThreadMessagesWaitingOnKind(deps.db, {
    kind: "turn-starting",
    threadId,
  });
  const provisioningRows = listQueuedThreadMessagesWaitingOnKind(deps.db, {
    kind: "provisioning",
    threadId,
  });
  for (const row of provisioningRows) {
    clearQueuedMessageWait(deps, {
      queuedMessageId: row.id,
      threadId,
    });
  }
  const rows = [...turnStartingRows, ...provisioningRows].sort(
    (left, right) => {
      if (left.sortKey !== right.sortKey) {
        return left.sortKey < right.sortKey ? -1 : 1;
      }
      if (left.id === right.id) return 0;
      return left.id < right.id ? -1 : 1;
    },
  );
  for (const row of rows) {
    await attemptAutomaticQueuedMessage(deps, row, {
      now: Date.now(),
      respectRequeuePacing: false,
    });
  }
}

async function runWorkspaceReadyDispatch(
  deps: QueueDispatchDeps,
  threadId: string,
): Promise<void> {
  const thread = getThread(deps.db, threadId);
  if (thread?.status === "starting") return;
  const rows = listQueuedThreadMessagesWaitingOnKind(deps.db, {
    kind: "provisioning",
    threadId,
  });
  for (const row of rows) {
    clearQueuedMessageWait(deps, {
      queuedMessageId: row.id,
      threadId,
    });
  }
  for (const row of rows) {
    await attemptAutomaticQueuedMessage(deps, row, {
      now: Date.now(),
      respectRequeuePacing: false,
    });
  }
}

async function runInteractionSettledDispatch(
  deps: QueueDispatchDeps,
  threadId: string,
): Promise<void> {
  if (deps.pendingInteractions.hasPendingThreadInteraction(threadId)) return;
  const rows = clearThreadQueueWaitsOfKind(deps, {
    threadId,
    kind: "interaction",
  });
  if (rows.length > 0 && getThread(deps.db, threadId)?.status !== "active") {
    await runThreadReadyDispatch(deps, threadId);
    return;
  }
  await releaseHeldMessagesNow(
    deps,
    threadId,
    new Set(rows.map((row) => row.id)),
  );
}

/**
 * Reports a parent's running turn holds as repeats of a tell (#2671) go into
 * that turn once their child had new input since, as without the hold. An
 * approval-held parent sends them once it clears, among its messages (#851).
 */
export function releaseMovedOnChildNotices(
  deps: QueueDispatchDeps,
  parentThreadId: string | null,
): Promise<void> {
  if (parentThreadId === null) return Promise.resolve();
  return chainHeldMessageRelease(parentThreadId, () =>
    releaseHeldMessagesNow(deps, parentThreadId, new Set()),
  )();
}

/**
 * Every row an approval held (`released`) was on its way into the running
 * turn. Send them all now, in order, not one per later turn, so a child's
 * completion notice can't pass its own progress messages (#851). A report held
 * as a repeat of a tell goes among them in queue order once its child moved
 * on, so it never comes after that child's next task (#2671).
 */
async function releaseHeldMessagesNow(
  deps: QueueDispatchDeps,
  threadId: string,
  released: ReadonlySet<string>,
): Promise<void> {
  if (deps.pendingInteractions.hasPendingThreadInteraction(threadId)) return;
  // No report goes past an older one that waits for the turn end (#2253). A
  // held repeat isn't one: the parent already has its words.
  let behind = false;
  for (const row of listQueuedThreadMessages(deps.db, threadId)) {
    const wait = parseStoredQueuedThreadMessageWaitingOn(row)?.kind;
    if (!released.has(row.id)) {
      const notice = queuedMessageSystemNoticeSchema.safeParse(
        JSON.parse(row.systemNotice ?? "null"),
      ).data;
      if (
        notice?.toldRequest === undefined ||
        wait !== "thread-busy" ||
        // Only a running turn takes it now; any other parent drains in order.
        getThread(deps.db, threadId)?.status !== "active" ||
        !hasChildMovedOn(deps.db, notice)
      ) {
        behind ||=
          notice !== undefined &&
          notice.toldRequest === undefined &&
          row.failureReason === null &&
          (wait === undefined || wait === "thread-busy" || wait === "stopping");
        continue;
      }
      // Its child moved on, so behind an older report it waits as a report
      // of its own, not as a repeat the turn end would drop.
      if (behind) {
        keepQueuedThreadNoticeForUser(deps.db, row.id);
        continue;
      }
      clearQueuedMessageWait(deps, { queuedMessageId: row.id, threadId });
    } else if (behind && row.systemNotice !== null) continue;
    await attemptAutomaticQueuedMessage(deps, row, {
      now: Date.now(),
      respectRequeuePacing: false,
    });
    const status = getThread(deps.db, threadId)?.status;
    if (status === "active") continue;
    // A Stop cancels the release. A row it caught mid-send waits behind the
    // manual-stop pause like the rest, not on the stop, which would send it.
    const caught = getQueuedThreadMessage(deps.db, row.id);
    if (
      caught !== null &&
      parseStoredQueuedThreadMessageWaitingOn(caught)?.kind === "stopping"
    ) {
      clearQueuedMessageWait(deps, { queuedMessageId: row.id, threadId });
      return;
    }
    if (status === "stopping") return;
  }
}

async function attemptAutomaticQueuedMessage(
  deps: QueueDispatchDeps,
  row: QueuedMessageDispatchRef,
  args: { now: number; respectRequeuePacing: boolean },
): Promise<void> {
  if (args.respectRequeuePacing && isDispatchRequeuedRecently(row.threadId))
    return;
  if (getQueuedThreadMessage(deps.db, row.id) === null) return;
  const thread = getThread(deps.db, row.threadId);
  if (!thread || thread.deletedAt !== null) return;
  try {
    await sendQueuedMessage(deps, {
      claimPolicy: {
        kind: "automatic",
        isEligible: createAutomaticQueuedMessageEligibility(deps, {
          now: args.now,
          thread,
        }),
      },
      mode: "auto",
      queuedMessageId: row.id,
      threadId: row.threadId,
    });
  } catch (error) {
    if (isQueuedMessageNotDeliveredError(error)) {
      clearQueuedMessageWait(deps, {
        queuedMessageId: row.id,
        threadId: row.threadId,
      });
      return;
    }
    const currentThread = getThread(deps.db, row.threadId);
    if (currentThread?.archivedAt) tellSendersOfArchivedThreadQueue(deps, currentThread);
    if (!isQueuedMessageAutoSendCandidate(currentThread)) {
      deps.logger.debug(
        {
          queuedMessageId: row.id,
          threadId: row.threadId,
          threadStatus: currentThread?.status,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Queued message auto-send interrupted",
      );
      return;
    }
    if (isCommandTimeoutError(error)) {
      deps.logger.debug(
        {
          queuedMessageId: row.id,
          threadId: row.threadId,
          ...runtimeErrorLogFields(deps.config, error),
        },
        "Queued message dispatch deferred by host timeout",
      );
      return;
    }
    recordQueuedMessageDrainFailure(deps, { error, row, thread });
    deps.logger.warn(
      {
        queuedMessageId: row.id,
        threadId: row.threadId,
        ...runtimeErrorLogFields(deps.config, error),
      },
      "Queued message dispatch failed",
    );
  }
}

async function runPluginRecheckDispatch(
  deps: QueueDispatchDeps,
): Promise<void> {
  const now = Date.now();
  for (const row of listQueuedThreadMessagePluginWaitRefs(deps.db)) {
    await attemptAutomaticQueuedMessage(deps, row, {
      now,
      respectRequeuePacing: true,
    });
  }
}

async function runPluginUnregisteredDispatch(
  deps: QueueDispatchDeps,
  pluginId: string,
): Promise<void> {
  const holder =
    `${QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX}${pluginId}` as const;
  const threadIds = new Set<string>();
  for (const row of listQueuedThreadMessagesByWaitHolder(deps.db, holder)) {
    deps.logger.info(
      { queuedMessageId: row.id, pluginId, threadId: row.threadId },
      "Clearing a queue wait: its holding plugin was unregistered",
    );
    clearQueuedMessageWait(deps, {
      queuedMessageId: row.id,
      threadId: row.threadId,
    });
    threadIds.add(row.threadId);
  }
  await runThreadReadyDispatches(deps, threadIds);
}

async function runDueScheduledDispatch(
  deps: QueueDispatchDeps,
  now: number,
): Promise<void> {
  for (const row of listDueScheduledQueuedThreadMessages(deps.db, now)) {
    await attemptAutomaticQueuedMessage(deps, row, {
      now,
      respectRequeuePacing: true,
    });
  }
}

async function runIdleThreadRecovery(deps: QueueDispatchDeps): Promise<void> {
  for (const candidate of listIdleThreadsWithQueuedMessages(deps.db)) {
    await runThreadReadyDispatch(deps, candidate.threadId);
  }
}

async function runOrphanedPluginWaitRecovery(
  deps: QueueDispatchDeps,
  plugins: QueueWaitPluginDirectory,
): Promise<void> {
  const threadIds = new Set<string>();
  for (const row of listQueuedThreadMessagePluginWaitRefs(deps.db)) {
    const pluginId = row.waitHolder.slice(
      QUEUED_MESSAGE_PLUGIN_WAIT_HOLDER_PREFIX.length,
    );
    if (plugins.isPluginLoaded(pluginId)) continue;
    deps.logger.info(
      { queuedMessageId: row.id, pluginId, threadId: row.threadId },
      "Clearing a queue wait: its holding plugin is no longer running",
    );
    clearQueuedMessageWait(deps, {
      queuedMessageId: row.id,
      threadId: row.threadId,
    });
    threadIds.add(row.threadId);
  }
  await runThreadReadyDispatches(deps, threadIds);
}

async function runThreadReadyDispatches(
  deps: QueueDispatchDeps,
  threadIds: Iterable<string>,
): Promise<void> {
  for (const threadId of threadIds) {
    await runThreadReadyDispatch(deps, threadId);
  }
}
