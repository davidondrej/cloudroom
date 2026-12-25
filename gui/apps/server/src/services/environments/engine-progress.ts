import {
  getEnvironment,
  updatePreparingEnvironment,
  type EnvironmentRow,
} from "@cloudroom/db";
import type { ProvisioningTranscriptEntry } from "@cloudroom/domain";
import type { PluginEnvironmentProviderProgress } from "@cloudroom/plugin-sdk/environment-provider";
import { requestEnvironmentProvisioningRecheck } from "../plugins/plugin-environment-provider-registry.js";
import { appendThreadProvisioningEventInTransaction } from "../threads/thread-events.js";
import { getThreadProvisionContext } from "../threads/thread-startup-store.js";
import type { EnvironmentEngineDeps } from "./engine-state.js";

const MAX_STEP_MESSAGE_CHARS = 200;
const MAX_PENDING_LOG_CHARS = 16_384;

type PreparingFieldPatch = Partial<
  Pick<
    EnvironmentRow,
    | "claimPath"
    | "hostId"
    | "mergeBaseBranch"
    | "path"
    | "pendingLog"
    | "providerOwnsPath"
    | "resource"
    | "status"
    | "statusMessage"
    | "teardownStatus"
  >
>;

interface ProgressCommitOutcome {
  notifyThreadId: string | null;
  recheckThreadId: string | null;
}

function fieldValueChanged(prev: unknown, next: unknown): boolean {
  if (Object.is(prev, next)) {
    return false;
  }
  if (
    prev !== null &&
    next !== null &&
    typeof prev === "object" &&
    typeof next === "object"
  ) {
    return JSON.stringify(prev) !== JSON.stringify(next);
  }
  return true;
}

function patchChangesRow(
  row: EnvironmentRow,
  patch: PreparingFieldPatch,
): boolean {
  for (const [key, nextVal] of Object.entries(patch)) {
    const field = key as keyof PreparingFieldPatch;
    if (fieldValueChanged(row[field], nextVal)) {
      return true;
    }
  }
  return false;
}

function rowMatchesProvisioningGuard(
  row: EnvironmentRow | null,
  guard: Pick<EnvironmentRow, "attempt" | "ownerThreadId">,
  allowedStatuses: readonly EnvironmentRow["status"][],
): row is EnvironmentRow {
  return (
    row !== null &&
    row.attempt === guard.attempt &&
    row.ownerThreadId === guard.ownerThreadId &&
    allowedStatuses.includes(row.status)
  );
}

/**
 * Guarded single-transaction update for preparing environment fields.
 * Compares only fields in the computed patch and notifies after commit.
 */
export function updatePreparingEnvironmentFields(
  deps: EnvironmentEngineDeps,
  guard: Pick<EnvironmentRow, "id" | "attempt" | "ownerThreadId">,
  allowedStatuses: readonly EnvironmentRow["status"][],
  buildPatch: (row: EnvironmentRow) => PreparingFieldPatch,
): boolean {
  const committed = deps.db.transaction(
    (tx) => {
      const current = getEnvironment(tx, guard.id);
      if (!rowMatchesProvisioningGuard(current, guard, allowedStatuses)) {
        return false;
      }
      const patch = buildPatch(current);
      if (!patchChangesRow(current, patch)) {
        return false;
      }
      return updatePreparingEnvironment(tx, { ...current, ...patch });
    },
    { behavior: "immediate" },
  );

  if (committed) {
    deps.hub.notifyEnvironment(guard.id, ["metadata-changed"]);
  }
  return committed;
}

/**
 * Single-transaction progress persistence for provider environment creation.
 * Reads the environment row once per update, compares only the affected field,
 * persists progress and transcript atomically, and publishes notifications
 * strictly after commit.
 */
export function createProvisioningProgressReporter(
  deps: EnvironmentEngineDeps,
  provisioning: Pick<EnvironmentRow, "id" | "attempt" | "ownerThreadId">,
): PluginEnvironmentProviderProgress {
  let outputSequence = 0;

  const persistUpdate = (
    update: { kind: "step"; text: string } | { kind: "log"; text: string },
  ): void => {
    const committed = deps.db.transaction(
      (tx): ProgressCommitOutcome | null => {
        const current = getEnvironment(tx, provisioning.id);
        if (
          !rowMatchesProvisioningGuard(current, provisioning, ["creating"]) ||
          current.teardownStatus !== null
        ) {
          return null;
        }

        let nextStatusMessage = current.statusMessage;
        let nextPendingLog = current.pendingLog;
        let stepText: string | null = null;

        if (update.kind === "step") {
          stepText = update.text.slice(0, MAX_STEP_MESSAGE_CHARS);
          if (stepText === current.statusMessage) {
            return null;
          }
          nextStatusMessage = stepText;
        } else {
          const appended = (current.pendingLog + update.text).slice(
            -MAX_PENDING_LOG_CHARS,
          );
          if (appended === current.pendingLog) {
            return null;
          }
          nextPendingLog = appended;
        }

        const ownerThreadId = provisioning.ownerThreadId;
        const threadContext =
          ownerThreadId !== null
            ? getThreadProvisionContext(tx, ownerThreadId)
            : null;

        if (threadContext === null) {
          const updated = updatePreparingEnvironment(tx, {
            ...current,
            statusMessage: nextStatusMessage,
            pendingLog: nextPendingLog,
          });
          if (!updated) {
            return null;
          }
          return {
            notifyThreadId: null,
            recheckThreadId: ownerThreadId,
          };
        }

        const entries: ProvisioningTranscriptEntry[] = [];
        if (stepText !== null) {
          if (current.statusMessage) {
            entries.push({
              type: "step",
              key: `provider-step-${current.attempt}-${current.statusMessage}`,
              text: current.statusMessage,
              status: "completed",
            });
          }
          entries.push({
            type: "step",
            key: `provider-step-${current.attempt}-${stepText}`,
            text: stepText,
            status: "started",
          });
        }

        if (nextPendingLog !== "") {
          outputSequence += 1;
          entries.push({
            type: "output",
            key: `provider-output-${current.attempt}-${Date.now()}-${outputSequence}`,
            text: nextPendingLog,
          });
        }

        const updated = updatePreparingEnvironment(tx, {
          ...current,
          statusMessage: nextStatusMessage,
          pendingLog: "",
        });
        if (!updated) {
          return null;
        }

        if (entries.length > 0 && ownerThreadId !== null) {
          appendThreadProvisioningEventInTransaction(tx, {
            threadId: ownerThreadId,
            environmentId: current.id,
            provisioningId: threadContext.state.provisioningId,
            status: "active",
            entries,
          });
        }

        return {
          notifyThreadId: ownerThreadId,
          recheckThreadId: ownerThreadId,
        };
      },
      { behavior: "immediate" },
    );

    if (committed === null) {
      return;
    }

    deps.hub.notifyEnvironment(provisioning.id, ["metadata-changed"]);
    if (committed.notifyThreadId !== null) {
      deps.hub.notifyThread(committed.notifyThreadId, ["events-appended"], {
        eventTypes: ["system/thread-provisioning"],
      });
    }
    if (committed.recheckThreadId !== null) {
      requestEnvironmentProvisioningRecheck(committed.recheckThreadId);
    }
  };

  return {
    step(text) {
      persistUpdate({ kind: "step", text });
    },
    log(text) {
      persistUpdate({ kind: "log", text });
    },
  };
}
