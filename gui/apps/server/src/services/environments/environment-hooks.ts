import { eq } from "drizzle-orm";
import { environmentHookOperations } from "@cloudroom/db";
import type { EnvironmentHookProgressMessage } from "@cloudroom/host-daemon-contract";
import type { PluginEnvironmentProviderProgress } from "@cloudroom/plugin-sdk/environment-provider";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import { resolveHostEnvironment } from "../hosts/host-environment.js";
import {
  callHostOnlineRpc,
  callHostOnlineRpcForWork,
} from "../hosts/online-rpc.js";

export const ENVIRONMENT_HOOK_TIMEOUT_MS = 15 * 60 * 1_000;
const HOOK_CANCEL_TIMEOUT_MS = 6_000;

interface ProgressBinding {
  hostId: string;
  sink: PluginEnvironmentProviderProgress;
}

const hookListenersByDb = new WeakMap<object, Map<string, ProgressBinding>>();

function listenerTable(db: object): Map<string, ProgressBinding> {
  let table = hookListenersByDb.get(db);
  if (!table) {
    table = new Map();
    hookListenersByDb.set(db, table);
  }
  return table;
}

class EnvironmentHookRunner {
  constructor(private readonly sessionDeps: WorkSessionDeps) {}

  private findOperation(opId: string) {
    return this.sessionDeps.db
      .select()
      .from(environmentHookOperations)
      .where(eq(environmentHookOperations.id, opId))
      .get();
  }

  private completeOperation(opId: string, failureText?: string): void {
    const patch =
      failureText === undefined
        ? { finishedAt: Date.now() }
        : { error: failureText, finishedAt: Date.now() };
    this.sessionDeps.db
      .update(environmentHookOperations)
      .set(patch)
      .where(eq(environmentHookOperations.id, opId))
      .run();
  }

  async cancel(hostId: string, opId: string): Promise<void> {
    if (this.findOperation(opId)?.finishedAt != null) {
      return;
    }
    const res = await callHostOnlineRpc(this.sessionDeps, {
      command: { operationId: opId, type: "environment.hook.cancel" },
      hostId,
      timeoutMs: HOOK_CANCEL_TIMEOUT_MS,
    });
    if (res.status === "unknown") {
      throw new Error(
        "Environment hook outcome is unknown after interruption, so cleanup waits in case it still runs. Cloudroom retries on its own; if this lasts past 15 minutes, restart Cloudroom.",
      );
    }
    this.completeOperation(opId, "Environment hook cancelled");
  }

  async run(spec: {
    environmentId: string;
    hostId: string;
    id: string;
    kind: "teardown";
    path: string;
    report: PluginEnvironmentProviderProgress;
    signal: AbortSignal;
  }): Promise<void> {
    spec.signal.throwIfAborted();
    const prior = this.findOperation(spec.id);
    if (prior?.finishedAt != null) {
      return;
    }

    if (!prior) {
      this.sessionDeps.db
        .insert(environmentHookOperations)
        .values({
          hostId: spec.hostId,
          id: spec.id,
          kind: spec.kind,
          operationId: spec.id,
          path: spec.path,
          startedAt: Date.now(),
        })
        .run();
    }

    const detachReport = registerEnvironmentProgressReport(this.sessionDeps, {
      hostId: spec.hostId,
      operationId: spec.id,
      report: spec.report,
    });
    const onAbort = () => {
      void callHostOnlineRpc(this.sessionDeps, {
        command: { operationId: spec.id, type: "environment.hook.cancel" },
        hostId: spec.hostId,
        timeoutMs: HOOK_CANCEL_TIMEOUT_MS,
      }).catch((err: unknown) => {
        this.sessionDeps.logger.warn(
          { error: err, operationId: spec.id },
          "Environment hook cancellation failed",
        );
      });
    };
    spec.signal.addEventListener("abort", onAbort, { once: true });

    const totalBudgetMs = ENVIRONMENT_HOOK_TIMEOUT_MS + HOOK_CANCEL_TIMEOUT_MS;
    try {
      spec.signal.throwIfAborted();
      const contributedEnv = await resolveHostEnvironment(this.sessionDeps, {
        hostId: spec.hostId,
        projectId: null,
      });
      await callHostOnlineRpcForWork(this.sessionDeps, {
        command: {
          contributedEnv,
          environmentId: spec.environmentId,
          kind: spec.kind,
          operationId: spec.id,
          path: spec.path,
          // Only a saved row means it was sent before (#2517).
          resumeOnly: prior !== undefined,
          timeoutMs: ENVIRONMENT_HOOK_TIMEOUT_MS,
          type: "environment.hook.run",
        },
        hostId: spec.hostId,
        timeoutMs: totalBudgetMs,
      });
      this.completeOperation(spec.id);
      spec.signal.throwIfAborted();
    } catch (err) {
      // The daemon has no record of it (it restarted, or never got it) and the
      // hook's time limit has passed: give up on it so removal can go on (#2517).
      const expiredUnknown =
        prior !== undefined &&
        err instanceof ApiError &&
        err.body.code === "environment_hook_unknown" &&
        Date.now() - prior.startedAt > totalBudgetMs;

      if (expiredUnknown) {
        this.completeOperation(
          spec.id,
          "Environment hook outcome unknown after its time limit",
        );
      } else {
        await this.cancel(spec.hostId, spec.id);
      }

      const detail = err instanceof Error ? err.message : String(err);
      spec.report.log(detail);
      this.sessionDeps.logger.warn(
        { error: detail, hostId: spec.hostId, path: spec.path },
        "Environment teardown hook failed; continuing removal",
      );
    } finally {
      spec.signal.removeEventListener("abort", onAbort);
      detachReport();
    }
  }
}

export function registerEnvironmentProgressReport(
  sessionDeps: Pick<WorkSessionDeps, "db">,
  spec: {
    hostId: string;
    operationId: string;
    report: PluginEnvironmentProviderProgress;
  },
): () => void {
  const table = listenerTable(sessionDeps.db);
  table.set(spec.operationId, { hostId: spec.hostId, sink: spec.report });
  return () => {
    if (table.get(spec.operationId)?.sink === spec.report) {
      table.delete(spec.operationId);
    }
  };
}

export function reportEnvironmentHookProgress(
  sessionDeps: Pick<WorkSessionDeps, "db">,
  hostId: string,
  msg: EnvironmentHookProgressMessage,
): void {
  const listener = hookListenersByDb.get(sessionDeps.db)?.get(msg.operationId);
  if (!listener || listener.hostId !== hostId) {
    return;
  }
  if (msg.entry.type === "output") {
    listener.sink.log(`${msg.entry.text}\n`);
  } else if (msg.entry.status !== "failed") {
    listener.sink.step(msg.entry.text);
  }
}

export function cancelPendingEnvironmentHook(
  sessionDeps: WorkSessionDeps,
  target: { hostId: string; id: string },
): Promise<void> {
  return new EnvironmentHookRunner(sessionDeps).cancel(
    target.hostId,
    target.id,
  );
}

export function runEnvironmentHook(
  sessionDeps: WorkSessionDeps,
  spec: {
    environmentId: string;
    hostId: string;
    id: string;
    kind: "teardown";
    path: string;
    report: PluginEnvironmentProviderProgress;
    signal: AbortSignal;
  },
): Promise<void> {
  return new EnvironmentHookRunner(sessionDeps).run(spec);
}
