import { and, eq, isNull } from "drizzle-orm";
import {
  environments,
  getEnvironment,
  getPreparingEnvironment,
  getThread,
  threads,
  updateThread,
  type EnvironmentRow,
} from "@cloudroom/db";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import {
  createLiveHostCommandExecution,
  expectedLiveHostCommandErrorLogFields,
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  runLiveHostCommand,
} from "../hosts/live-command.js";
import { isHostUnavailableApiError } from "../hosts/online-rpc.js";
import { findHostDataDir } from "../lib/entity-lookup.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getEnvironmentProvider,
  requestEnvironmentProvisioningRecheck,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import { buildEnvironmentProvisionCommand } from "../threads/thread-create-helpers.js";
import {
  refreshAttachedEnvironmentBranch,
  resolveProviderOperationContext,
} from "../threads/thread-environment-placement.js";
import { advanceThreadProvisioning } from "../threads/thread-provisioning.js";
import {
  getThreadProvisionContext,
  saveThreadProvisionContext,
} from "../threads/thread-startup-store.js";
import {
  markProviderEnvironmentAttached,
  runProviderEnvironmentCreate,
} from "./engine-create.js";
import { updatePreparingEnvironmentFields } from "./engine-progress.js";
import {
  cancelProviderEnvironmentCreation as cancelCreationWithSweep,
  removeTrackedEnvironment,
  sweepAllProviderLifecycles,
} from "./engine-removal.js";
import {
  interruptSingleProvisioningEnvironment,
  listLiveThreadsForEnvironment,
  listStoppingThreadsForEnvironment,
} from "./engine-settlement.js";
import {
  environmentOpsForDb,
  shouldRunLifecycleHooks,
  writeEnvironmentFields,
  type EnvironmentEngineDeps,
  type ProviderOperationContext,
} from "./engine-state.js";
import { ENVIRONMENT_HOOK_TIMEOUT_MS } from "./environment-hooks.js";
import type { EnvironmentProvisionRequest } from "./environment-provision-request.js";
import { applyLoggedEnvironmentLifecycleEvent } from "./lifecycle-outcome.js";
import { assertEnvironmentPathAvailable } from "./path-admission.js";

interface AdvanceProvisionArgs {
  creation?: {
    context?: ProviderOperationContext;
    record: PluginEnvironmentProviderRecord;
  };
  environmentId: string | null | undefined;
  removal?: boolean;
  request?: EnvironmentProvisionRequest | null;
  threadId?: string;
}

class EnvironmentProvisioningDriver {
  constructor(private readonly deps: CommandResultSideEffectsDeps) {}

  async advance(args: AdvanceProvisionArgs): Promise<void> {
    if (!args.environmentId) {
      return;
    }
    let env = getEnvironment(this.deps.db, args.environmentId);
    if (env === null) {
      return;
    }

    if (
      args.threadId !== undefined &&
      env.ownerThreadId !== null &&
      env.ownerThreadId !== args.threadId
    ) {
      assertEnvironmentPathAvailable(this.deps, {
        ...env,
        threadId: args.threadId,
      });
    }

    const needsRemoval =
      args.removal === true ||
      (env.teardownStatus !== null && env.teardownStatus !== "removed");
    if (needsRemoval) {
      await removeTrackedEnvironment(this.deps, env.id);
      return;
    }

    if (this.shouldCancelInflightAttach(env)) {
      this.dispatchAttachCancel(env);
      return;
    }

    if (env.status === "destroyed") {
      return;
    }

    if (env.status === "creating") {
      this.ensureCreationRunning(env, args.creation);
      return;
    }

    if (env.status === "error") {
      const retried = this.retryErroredEnvironment(env, args.threadId);
      if (retried === null) {
        return;
      }
      env = retried;
    }

    const bindThreadId = env.ownerThreadId ?? args.threadId;
    if (bindThreadId !== undefined && bindThreadId !== null) {
      const bound = await this.bindEnvironmentToThread(env, bindThreadId);
      if (bound === null) {
        return;
      }
      env = bound;
    }

    if (env.status === "ready") {
      if (bindThreadId != null && args.threadId === undefined) {
        void advanceThreadProvisioning(this.deps, { threadId: bindThreadId });
      }
      return;
    }

    this.launchAttachIfEligible(env, args.request);
  }

  private shouldCancelInflightAttach(env: EnvironmentRow): boolean {
    if (env.status !== "provisioning") {
      return false;
    }
    const stopping = listStoppingThreadsForEnvironment(this.deps.db, env.id);
    if (stopping.length === 0) {
      return false;
    }
    const live = listLiveThreadsForEnvironment(this.deps.db, env.id);
    return !live.some((t) => t.status === "starting");
  }

  private dispatchAttachCancel(env: EnvironmentRow): void {
    const ledger = environmentOpsForDb(this.deps.db);
    const sendCancel = (): Promise<void> =>
      runLiveHostCommand(this.deps, {
        command: {
          environmentId: env.id,
          type: "environment.attach.cancel",
        },
        hostId: env.hostId,
        timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      })
        .then(() => undefined)
        .catch((err: unknown) => {
          this.deps.logger.warn(
            { environmentId: env.id, error: err },
            "Environment cancellation failed",
          );
        });

    const inflight = ledger.get(env.id);
    if (inflight !== undefined) {
      inflight.cancellation ??= sendCancel();
      return;
    }
    ledger.runOrJoin({
      environmentId: env.id,
      kind: "attach",
      run: sendCancel,
    });
  }

  private ensureCreationRunning(
    row: EnvironmentRow,
    provided: AdvanceProvisionArgs["creation"],
  ): void {
    const ledger = environmentOpsForDb(this.deps.db);
    if (ledger.has(row.id)) {
      return;
    }

    const owner =
      row.ownerThreadId !== null
        ? getThread(this.deps.db, row.ownerThreadId)
        : null;
    const startup =
      owner !== null ? getThreadProvisionContext(this.deps.db, owner.id) : null;
    const record =
      provided?.record ??
      (row.environmentProviderId !== null
        ? getEnvironmentProvider(row.environmentProviderId)
        : undefined);
    if (record === undefined) {
      return;
    }

    const op = ledger.runOrJoin({
      environmentId: row.id,
      kind: "create",
      run: async (signal) => {
        let context: ProviderOperationContext | null = null;
        try {
          if (provided?.context !== undefined) {
            context = provided.context;
          } else if (
            owner !== null &&
            startup?.request.environmentIntent.type === "provider"
          ) {
            context = await resolveProviderOperationContext(
              this.deps,
              owner,
              startup.request.environmentIntent,
              record,
            );
          }
        } catch (err) {
          updatePreparingEnvironmentFields(
            this.deps,
            row,
            ["creating"],
            () => ({
              status: "error",
              statusMessage: errorMessage(err),
            }),
          );
          if (row.ownerThreadId !== null) {
            requestEnvironmentProvisioningRecheck(row.ownerThreadId);
          }
          return;
        }

        if (context === null) {
          return;
        }
        await runProviderEnvironmentCreate(
          this.deps,
          record,
          row,
          context,
          signal,
        );
      },
    });

    void op.done
      .then(async () => {
        if (row.ownerThreadId === null) {
          return;
        }
        const nextRow = getPreparingEnvironment(
          this.deps.db,
          row.ownerThreadId,
        );
        if (nextRow !== null && nextRow.status !== "creating") {
          await this.advance({ environmentId: nextRow.id });
        }
      })
      .catch((err: unknown) => {
        this.deps.logger.warn(
          { environmentId: row.id, error: err },
          "Environment advancement failed",
        );
      });
  }

  private retryErroredEnvironment(
    env: EnvironmentRow,
    threadId: string | undefined,
  ): EnvironmentRow | null {
    if (
      env.ownerThreadId !== null ||
      threadId === undefined ||
      getThread(this.deps.db, threadId)?.status !== "starting"
    ) {
      return null;
    }
    const transition = applyLoggedEnvironmentLifecycleEvent(this.deps, {
      environmentId: env.id,
      event: { type: "provision.requested" },
    });
    if (!transition.applied) {
      return null;
    }
    writeEnvironmentFields(this.deps, env.id, {
      attempt: env.attempt + 1,
      statusMessage: "Retrying workspace setup",
    });
    return getEnvironment(this.deps.db, env.id);
  }

  private async bindEnvironmentToThread(
    env: EnvironmentRow,
    threadId: string,
  ): Promise<EnvironmentRow | null> {
    const startupCtx = getThreadProvisionContext(this.deps.db, threadId);
    if (startupCtx === null) {
      return null;
    }

    if (
      env.status === "ready" &&
      env.ownerThreadId !== null &&
      env.path !== null
    ) {
      await refreshAttachedEnvironmentBranch(this.deps, {
        environmentId: env.id,
        hostId: env.hostId,
        path: env.path,
      });
      // A second advance can attach this thread during the await and hand the
      // folder to the next sibling. This pass is then stale: stop rather than
      // read that sibling's claim as a conflict (feedback #498, #565, #636).
      if (getEnvironment(this.deps.db, env.id)?.ownerThreadId !== threadId) {
        return null;
      }
    }

    assertEnvironmentPathAvailable(this.deps, { ...env, threadId });

    this.deps.db.transaction(
      (tx) => {
        const latestCtx = getThreadProvisionContext(tx, threadId);
        if (
          latestCtx?.state.provisioningId !== startupCtx.state.provisioningId
        ) {
          return;
        }
        updateThread(tx, this.deps.hub, threadId, { environmentId: env.id });
        markProviderEnvironmentAttached(tx, threadId, env.id);
        startupCtx.request.environmentIntent = {
          environmentId: env.id,
          type: "reuse",
        };
        startupCtx.state.environmentId = env.id;
        saveThreadProvisionContext({
          context: startupCtx,
          db: tx,
          replace: false,
          threadId,
        });
      },
      { behavior: "immediate" },
    );

    const reloaded = getEnvironment(this.deps.db, env.id);
    if (reloaded === null || reloaded.ownerThreadId !== null) {
      return null;
    }
    return reloaded;
  }

  private reconstructAttachRequest(
    env: EnvironmentRow,
  ): EnvironmentProvisionRequest | null {
    if (env.path === null) {
      return null;
    }
    const candidates = this.deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(
        and(
          eq(threads.environmentId, env.id),
          eq(threads.status, "starting"),
          isNull(threads.archivedAt),
          isNull(threads.deletedAt),
        ),
      )
      .all();

    for (const candidate of candidates) {
      const ctx = getThreadProvisionContext(this.deps.db, candidate.id);
      if (ctx?.state.environmentId !== env.id) {
        continue;
      }
      return {
        command: buildEnvironmentProvisionCommand({
          environmentId: env.id,
          hookBaseBranch: env.mergeBaseBranch,
          hostId: env.hostId,
          initiator: {
            provisioningId: ctx.state.provisioningId,
            threadId: candidate.id,
          },
          path: env.path,
          setupScriptTimeoutMs: shouldRunLifecycleHooks(env)
            ? ENVIRONMENT_HOOK_TIMEOUT_MS
            : null,
        }),
      };
    }
    return null;
  }

  private launchAttachIfEligible(
    env: EnvironmentRow,
    suppliedRequest: EnvironmentProvisionRequest | null | undefined,
  ): void {
    const ledger = environmentOpsForDb(this.deps.db);
    if (
      env.status !== "provisioning" ||
      ledger.has(env.id) ||
      findHostDataDir(this.deps, env.hostId) === null
    ) {
      return;
    }

    const request = suppliedRequest ?? this.reconstructAttachRequest(env);
    if (request === null) {
      interruptSingleProvisioningEnvironment(
        this.deps,
        env.id,
        "Environment setup did not finish. Retry provisioning to continue.",
      );
      return;
    }

    ledger.runOrJoin({
      environmentId: env.id,
      kind: "attach",
      run: () => this.sendAttachCommand(env, request),
    });
  }

  private async sendAttachCommand(
    env: EnvironmentRow,
    request: EnvironmentProvisionRequest,
  ): Promise<void> {
    const execution = createLiveHostCommandExecution(env.hostId);
    try {
      await runLiveHostCommand(this.deps, {
        command: request.command,
        execution,
        hostId: env.hostId,
        preserveOnHostUnavailable: true,
        timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
      });
    } catch (caught) {
      if (caught instanceof Error && isHostUnavailableApiError(caught)) {
        this.deps.logger.info(
          {
            commandType: request.command.type,
            environmentId: env.id,
            executionId: execution.id,
            hostId: env.hostId,
          },
          "Environment provisioning waiting for host reconnect",
        );
        return;
      }
      const expected =
        caught instanceof Error
          ? expectedLiveHostCommandErrorLogFields(caught)
          : null;
      if (expected !== null) {
        this.deps.logger.debug(
          {
            ...expected,
            commandType: request.command.type,
            environmentId: env.id,
            executionId: execution.id,
            hostId: env.hostId,
            initiatorThreadId: request.command.initiator?.threadId ?? null,
            provisioningId: request.command.initiator?.provisioningId ?? null,
          },
          "Live environment provisioning cancelled",
        );
        return;
      }
      this.deps.logger.warn(
        {
          commandType: request.command.type,
          environmentId: env.id,
          err: caught,
          executionId: execution.id,
          hostId: env.hostId,
        },
        "Live environment provision command failed",
      );
    }
  }
}

export async function resumeEnvironmentProvisioningForHost(
  deps: CommandResultSideEffectsDeps,
  args: { hostId: string },
): Promise<void> {
  const provisioning = deps.db
    .select({ id: environments.id })
    .from(environments)
    .where(
      and(
        eq(environments.hostId, args.hostId),
        eq(environments.status, "provisioning"),
      ),
    )
    .all();

  const driver = new EnvironmentProvisioningDriver(deps);
  for (const { id } of provisioning) {
    await driver.advance({ environmentId: id });
  }
}

export function advanceEnvironmentProvisioning(
  deps: CommandResultSideEffectsDeps,
  args: AdvanceProvisionArgs,
): Promise<void> {
  return new EnvironmentProvisioningDriver(deps).advance(args);
}

export async function sweepProviderEnvironment(
  deps: EnvironmentEngineDeps,
  environmentId: string,
): Promise<void> {
  await advanceEnvironmentProvisioning(deps, { environmentId, removal: true });
}

export function cancelProviderEnvironmentCreation(
  deps: EnvironmentEngineDeps,
  threadId: string,
): Promise<void> {
  return cancelCreationWithSweep(deps, threadId, sweepProviderEnvironment);
}

export function sweepProviderLifecycles(
  deps: EnvironmentEngineDeps,
): Promise<void> {
  return sweepAllProviderLifecycles(deps, sweepProviderEnvironment);
}
