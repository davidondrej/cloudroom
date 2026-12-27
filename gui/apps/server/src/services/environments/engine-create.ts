import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  bindEnvironmentPath,
  claimEnvironmentPath,
  environments,
  findProjectEnvironmentByHostPath,
  getEnvironment,
  getPreparingEnvironment,
  type DbConnection,
  type DbTransaction,
  type EnvironmentRow,
} from "@cloudroom/db";
import { canonicalizeHostPath, isAbsoluteHostPath } from "@cloudroom/domain";
import type { PluginEnvironmentProviderCreateResult } from "@cloudroom/plugin-sdk/environment-provider";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getHostPathFlavorForHost,
  invalidHostPathMessage,
} from "../lib/host-path.js";
import {
  requestEnvironmentProvisioningRecheck,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import { noteWorkspaceCreated } from "../system/first-response-telemetry.js";
import { appendThreadProvisioningEvent } from "../threads/thread-events.js";
import { getThreadProvisionContext } from "../threads/thread-startup-store.js";
import { foreignProviderOwnedPathRefusal } from "../threads/workspace-path-claims.js";
import {
  createProvisioningProgressReporter,
  updatePreparingEnvironmentFields,
} from "./engine-progress.js";
import {
  invokeEnvironmentProviderCreate,
  type EnvironmentEngineDeps,
  type ProviderOperationContext,
} from "./engine-state.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";
import { toEnvironmentResponse } from "./environment-response.js";

class ProviderEnvironmentCreateRunner {
  private row: EnvironmentRow;
  private readonly pathFlavor: ReturnType<typeof getHostPathFlavorForHost>;
  private readonly releaseFailedClaim: boolean;

  constructor(
    private readonly deps: EnvironmentEngineDeps,
    private readonly record: PluginEnvironmentProviderRecord,
    initialRow: EnvironmentRow,
    private readonly context: ProviderOperationContext,
    private readonly signal: AbortSignal,
  ) {
    this.row = initialRow;
    this.pathFlavor = getHostPathFlavorForHost(deps, context.host.id);
    // Project checkout's cleanup never touches the folder, so a failed attach
    // must not keep other threads out of it until archive or retry (#1366).
    // Only a returned failure is final: a thrown one, like a dropped host
    // connection, may leave a branch switch running, so it keeps the claim.
    this.releaseFailedClaim =
      record.provider.id === DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout;
  }

  async run(): Promise<void> {
    let transitioned = false;
    updatePreparingEnvironmentFields(this.deps, this.row, ["creating"], () => ({
      hostId: this.context.host.id,
    }));

    try {
      const outcome = await this.obtainProviderResult();
      if (outcome.status === "created") {
        const canonicalPath = await this.claimAndBindPath(outcome.path);
        updatePreparingEnvironmentFields(
          this.deps,
          this.row,
          ["creating", "ready", "error"],
          () => ({
            hostId: this.context.host.id,
            mergeBaseBranch: outcome.mergeBaseBranch ?? null,
            path: canonicalPath,
            providerOwnsPath: outcome.ownsPath,
            resource: outcome.resource ?? null,
          }),
        );
        this.signal.throwIfAborted();
      }

      transitioned = updatePreparingEnvironmentFields(
        this.deps,
        this.row,
        ["creating", "ready"],
        (current) =>
          outcome.status === "created"
            ? { status: current.status === "ready" ? "ready" : "provisioning" }
            : {
                status: "error",
                statusMessage: outcome.message,
                ...(this.releaseFailedClaim ? { claimPath: null } : {}),
              },
      );
    } catch (caught) {
      const latest = getEnvironment(this.deps.db, this.row.id);
      if (
        this.signal.aborted &&
        latest?.attempt === this.row.attempt &&
        latest.teardownStatus === "running"
      ) {
        return;
      }
      transitioned = updatePreparingEnvironmentFields(
        this.deps,
        this.row,
        ["creating"],
        () => ({
          status: "error",
          statusMessage: `The "${this.record.provider.id}" environment provider (plugin "${this.record.pluginId}") failed: ${errorMessage(caught)}`,
        }),
      );
    } finally {
      const readyNow =
        getPreparingEnvironment(this.deps.db, this.context.thread.id)
          ?.status === "ready";
      if (transitioned || readyNow) {
        this.finishStepAndRecheck();
      }
    }
  }

  private async obtainProviderResult(): Promise<PluginEnvironmentProviderCreateResult> {
    if (this.row.providerOwnsPath && this.row.path !== null) {
      return {
        mergeBaseBranch: this.row.mergeBaseBranch ?? undefined,
        ownsPath: true,
        path: this.row.path,
        resource: this.row.resource ?? undefined,
        status: "created",
      };
    }

    const priorEnv =
      this.context.environment !== null
        ? getEnvironment(this.deps.db, this.context.environment.id)
        : null;
    const pathValidator = z
      .string()
      .min(1)
      .refine((candidate) => isAbsoluteHostPath(candidate, this.pathFlavor))
      .refine((candidate) => !candidate.includes("\0"));

    const startedMs = Date.now();
    const result = await invokeEnvironmentProviderCreate(this.record, {
      attempt: this.row.attempt,
      experimental_claimPath: async (rawPath) => {
        const parsedPath = pathValidator.parse(rawPath);
        if (this.signal.aborted) {
          return false;
        }
        return claimEnvironmentPath(
          this.deps.db,
          this.row,
          canonicalizeHostPath(parsedPath, this.pathFlavor),
        );
      },
      gitRemote: this.context.gitRemote,
      host: this.context.host,
      inputs: this.context.inputs,
      pathKey: this.row.environmentProviderInstanceKey ?? this.row.id,
      previous:
        priorEnv !== null
          ? {
              environment: toEnvironmentResponse(priorEnv),
              resource:
                priorEnv.teardownStatus === "removed"
                  ? null
                  : priorEnv.resource,
            }
          : null,
      project: this.context.project,
      projectCheckout: this.context.projectCheckout,
      rebuild: priorEnv !== null,
      report: createProvisioningProgressReporter(this.deps, this.row),
      signal: this.signal,
      suggestedBranchName: this.context.suggestedBranchName,
      thread: this.context.thread,
    });

    if (result.status === "created") {
      noteWorkspaceCreated(this.context.thread.id, Date.now() - startedMs);
    }
    return result;
  }

  private async claimAndBindPath(rawPath: string): Promise<string> {
    try {
      if (
        this.pathFlavor === "windows" &&
        !isAbsoluteHostPath(rawPath, this.pathFlavor)
      ) {
        throw new Error(
          `The environment provider returned an invalid workspace path. ${invalidHostPathMessage(this.pathFlavor)}`,
        );
      }

      const canonicalPath = canonicalizeHostPath(rawPath, this.pathFlavor);
      const { dataDir } = await ensureHostSessionReadyForWork(this.deps, {
        hostId: this.context.host.id,
      });

      this.deps.db.transaction(
        () => {
          const refusal = foreignProviderOwnedPathRefusal(this.deps.db, {
            dataDir,
            hostId: this.context.host.id,
            path: canonicalPath,
            projectId: this.context.project.id,
          });
          if (refusal !== null) {
            throw new Error(refusal);
          }

          if (
            !claimEnvironmentPath(this.deps.db, this.row, canonicalPath, true)
          ) {
            throw new Error(
              "Workspace path is already claimed by another provisioning.",
            );
          }

          const existing = findProjectEnvironmentByHostPath(
            this.deps.db,
            this.context.project.id,
            this.context.host.id,
            canonicalPath,
          );
          const ownerConflict =
            existing !== null &&
            existing.environmentProviderId !== null &&
            (existing.environmentProviderId !== this.record.provider.id ||
              existing.environmentProviderPluginId !== this.record.pluginId);
          if (ownerConflict) {
            throw new Error(
              `Workspace ${canonicalPath} is owned by the "${existing.environmentProviderId}" environment provider (plugin "${existing.environmentProviderPluginId ?? "unknown"}").`,
            );
          }

          this.row = bindEnvironmentPath(this.deps.db, this.row, canonicalPath);
        },
        { behavior: "immediate" },
      );

      return canonicalPath;
    } catch (caught) {
      updatePreparingEnvironmentFields(
        this.deps,
        this.row,
        ["creating", "ready", "error"],
        () => ({
          claimPath: null,
          path: null,
          resource: null,
          teardownStatus: "removed",
        }),
      );
      throw caught;
    }
  }

  private finishStepAndRecheck(): void {
    const threadId = this.context.thread.id;
    const preparing = getPreparingEnvironment(this.deps.db, threadId);
    const startup = getThreadProvisionContext(this.deps.db, threadId);
    if (
      preparing !== null &&
      startup !== null &&
      (preparing.status === "ready" || preparing.status === "provisioning")
    ) {
      // appendThreadProvisioningEvent already notifies the thread hub.
      appendThreadProvisioningEvent(this.deps, {
        entries: [
          {
            key: `provider-step-${preparing.attempt}-${preparing.statusMessage}`,
            status: "completed",
            text: preparing.statusMessage ?? "Creating environment",
            type: "step",
          },
        ],
        environmentId: preparing.id,
        provisioningId: startup.state.provisioningId,
        status: "active",
        threadId,
      });
    }
    requestEnvironmentProvisioningRecheck(threadId);
  }
}

export function runProviderEnvironmentCreate(
  deps: EnvironmentEngineDeps,
  record: PluginEnvironmentProviderRecord,
  initialRow: EnvironmentRow,
  context: ProviderOperationContext,
  signal: AbortSignal,
): Promise<void> {
  return new ProviderEnvironmentCreateRunner(
    deps,
    record,
    initialRow,
    context,
    signal,
  ).run();
}

export function markProviderEnvironmentAttached(
  db: DbConnection | DbTransaction,
  threadId: string,
  environmentId: string,
): void {
  const preparing = getPreparingEnvironment(db, threadId);
  if (
    preparing === null ||
    (preparing.status !== "provisioning" && preparing.status !== "ready")
  ) {
    return;
  }
  if (preparing.id !== environmentId) {
    throw new Error("Provisioning must attach its reserved environment");
  }
  db.update(environments)
    .set({ claimPath: null, ownerThreadId: null, retireAt: null })
    .where(eq(environments.id, preparing.id))
    .run();
}

export function providerEnvironmentHasPendingWork(
  db: DbConnection | DbTransaction,
  threadId: string,
): boolean {
  const preparing = getPreparingEnvironment(db, threadId);
  return preparing !== null && preparing.teardownStatus !== "removed";
}
