import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  environmentIsQuiet,
  environments,
  threads,
  type DbConnection,
  type DbTransaction,
  type EnvironmentRow,
} from "@cloudroom/db";
import {
  jsonValueSchema,
  type Environment,
  type EnvironmentMachineSelection,
  type Host,
  type JsonValue,
  type Project,
} from "@cloudroom/domain";
import type {
  PluginEnvironmentProviderCreateResult,
  PluginEnvironmentProviderProgress,
} from "@cloudroom/plugin-sdk/environment-provider";
import {
  ensureDataPrivateDir,
  listProcessesWithCwdUnder,
  WORKTREE_NOTES_DIR_NAME,
} from "@cloudroom/process-utils";
import type { ThreadResponse } from "@cloudroom/server-contract";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import { findHostDataDir } from "../lib/entity-lookup.js";
import { weakMapGetOrCreate } from "../lib/per-db-registry.js";
import {
  invokeEnvironmentProvider,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import type { ThreadProvisioningDeps } from "../threads/thread-provisioning-environment.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";

export type EnvironmentEngineDeps = ThreadProvisioningDeps;

export type ProviderOperationContext = {
  environment: Environment | null;
  gitRemote: string | null;
  host: Host;
  inputs: JsonValue | null;
  machine: EnvironmentMachineSelection;
  project: Project;
  projectCheckout: { experimental_ownsPath: boolean; path: string } | null;
  suggestedBranchName: string;
  thread: ThreadResponse;
};

export type EnvironmentOpKind = "attach" | "create" | "remove";

export type TrackedEnvironmentOp = {
  cancellation: Promise<void> | null;
  controller: AbortController;
  done: Promise<void>;
  kind: EnvironmentOpKind;
};

export const REMOVE_RETRY_MS = 60_000;
export const WORK_RECHECK_MS = 60 * 60_000;
export const REMOTE_WORKTREE_GRACE_MS = 3 * 24 * 60 * 60_000;
export const TELEPORTED_WORKTREE_RETENTION_MS = 2 * 24 * 60 * 60_000;

const RESOURCE_BYTE_LIMIT = 16_384;

const resourcePayloadSchema = jsonValueSchema.refine(
  (val) => Buffer.byteLength(JSON.stringify(val)) <= RESOURCE_BYTE_LIMIT,
  { message: "Resource exceeds 16 KiB" },
);

const failureOutcomeSchema = z.object({
  message: z.string().min(1),
  status: z.literal("failed"),
});

const createdOutcomeSchema = z.object({
  mergeBaseBranch: z.string().min(1).optional(),
  ownsPath: z.boolean().default(false),
  path: z.string().min(1),
  resource: resourcePayloadSchema.optional(),
  status: z.literal("created"),
});

const removedOutcomeSchema = z.object({ status: z.literal("removed") });

export const environmentCreateResultSchema = z.discriminatedUnion("status", [
  createdOutcomeSchema,
  failureOutcomeSchema,
]);

export const environmentRemoveResultSchema = z.discriminatedUnion("status", [
  removedOutcomeSchema,
  failureOutcomeSchema,
]);

class EnvironmentOpLedger {
  readonly activeOps = new Map<string, TrackedEnvironmentOp>();
  readonly explicitRemovals = new Set<string>();
  // A removal refused because another environment uses the folder waits for
  // its recheck, even when asked again (#1284). Project deletion asks every 10 s.
  readonly deferredRemovals = new Map<string, number>();

  get(envId: string): TrackedEnvironmentOp | undefined {
    return this.activeOps.get(envId);
  }

  has(envId: string): boolean {
    return this.activeOps.has(envId);
  }

  runOrJoin(spec: {
    environmentId: string;
    kind: EnvironmentOpKind;
    run: (signal: AbortSignal) => Promise<void>;
  }): TrackedEnvironmentOp {
    const existing = this.activeOps.get(spec.environmentId);
    if (existing) {
      return existing;
    }

    const abortCtl = new AbortController();
    const entry: TrackedEnvironmentOp = {
      cancellation: null,
      controller: abortCtl,
      done: Promise.resolve(),
      kind: spec.kind,
    };
    this.activeOps.set(spec.environmentId, entry);

    entry.done = (async () => {
      try {
        await spec.run(abortCtl.signal);
      } finally {
        await entry.cancellation;
        if (this.activeOps.get(spec.environmentId) === entry) {
          this.activeOps.delete(spec.environmentId);
        }
      }
    })();
    return entry;
  }
}

const opLedgers = new WeakMap<object, EnvironmentOpLedger>();

export function environmentOpsForDb(db: object): EnvironmentOpLedger {
  return weakMapGetOrCreate(opLedgers, db, () => new EnvironmentOpLedger());
}

/** Registers a setup run started outside the engine, so the provisioning sweep doesn't mark its row abandoned (#1306).
 *  Null, without running, when a run for that row is already registered. */
export function trackEnvironmentAttach(
  engineDeps: Pick<EnvironmentEngineDeps, "db">,
  envId: string,
  task: () => Promise<unknown>,
): Promise<void> | null {
  const ledger = environmentOpsForDb(engineDeps.db);
  if (ledger.has(envId)) {
    return null;
  }
  return ledger.runOrJoin({
    environmentId: envId,
    kind: "attach",
    run: async () => {
      await task();
    },
  }).done;
}

/** An older daemon kept a runtime for a reused environment ID in its old folder (#2216). */
export function staleWorkspaceMessage(folderPath: string): string {
  return `Cloudroom on that computer still has this worktree's old folder open (${folderPath}). Restart or update Cloudroom there, then try again.`;
}

export function writeEnvironmentFields(
  engineDeps: {
    db: DbConnection | DbTransaction;
    hub: Pick<EnvironmentEngineDeps["hub"], "notifyEnvironment">;
  },
  envId: string,
  changes: Partial<EnvironmentRow>,
): void {
  const payload = { ...changes, updatedAt: Date.now() };
  engineDeps.db
    .update(environments)
    .set(payload)
    .where(eq(environments.id, envId))
    .run();
  engineDeps.hub.notifyEnvironment(envId, ["metadata-changed"]);
}

const SILENT_REPORTER: PluginEnvironmentProviderProgress = {
  log: () => undefined,
  step: () => undefined,
};

export function noopProgressReporter(): PluginEnvironmentProviderProgress {
  return SILENT_REPORTER;
}

export function isLocalManagedWorktree(
  engineDeps: Pick<EnvironmentEngineDeps, "config">,
  env: EnvironmentRow,
): boolean {
  const isWorktree =
    env.ownerThreadId === null &&
    env.path !== null &&
    env.status !== "destroyed" &&
    env.environmentProviderId === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree;
  if (!isWorktree) {
    return false;
  }
  return (
    env.hostId ===
    readPrimaryHostIdFromDataDir({ dataDir: engineDeps.config.dataDir })
  );
}

/** Every thread that used it was deleted, archived ones included: none can bring it back. */
function allEnvironmentThreadsDeleted(
  db: DbConnection | DbTransaction,
  environmentId: string,
): boolean {
  return (
    db
      .select({ id: threads.id })
      .from(threads)
      .where(eq(threads.environmentId, environmentId))
      .limit(1)
      .get() === undefined
  );
}

/** A Local worktree whose threads were all deleted: none can bring it back. */
export function allWorktreeThreadsDeleted(
  ctx: {
    config: EnvironmentEngineDeps["config"];
    db: DbConnection | DbTransaction;
  },
  env: EnvironmentRow,
): boolean {
  return (
    isLocalManagedWorktree(ctx, env) &&
    allEnvironmentThreadsDeleted(ctx.db, env.id)
  );
}

/** A personal workspace folder is the only copy of its files, so archiving
 *  never removes it: it goes once every thread that used it is deleted (#5382). */
export function isKeptPersonalWorkspace(
  ctx: { db: DbConnection | DbTransaction },
  env: EnvironmentRow,
): boolean {
  return (
    env.environmentProviderId ===
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace &&
    !allEnvironmentThreadsDeleted(ctx.db, env.id)
  );
}

/** Local worktrees are saved and parked at once. Other machines' worktrees can't be saved first, so they wait. */
export function resolveRetireGraceMs(
  engineDeps: {
    config: EnvironmentEngineDeps["config"];
    db: DbConnection | DbTransaction;
  },
  provider: PluginEnvironmentProviderRecord["provider"],
  env: EnvironmentRow,
): number | null {
  if (provider.id === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree) {
    return isLocalManagedWorktree(engineDeps, env)
      ? 0
      : REMOTE_WORKTREE_GRACE_MS;
  }
  if (isKeptPersonalWorkspace(engineDeps, env)) {
    return null;
  }
  return provider.policy.retireGraceMs;
}

/** Setup and teardown hooks run for a folder the provider owns, except a
 *  personal workspace: it has no repository to read committed hooks from. */
export function shouldRunLifecycleHooks(env: EnvironmentRow): boolean {
  return (
    env.providerOwnsPath &&
    env.environmentProviderId !==
      DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace
  );
}

export function worktreeNotesDir(
  engineDeps: Pick<EnvironmentEngineDeps, "config">,
  envId: string,
): string {
  return path.join(
    ensureDataPrivateDir(engineDeps.config.dataDir, WORKTREE_NOTES_DIR_NAME),
    envId,
  );
}

/**
 * A new removal time, which drops why an earlier removal kept the folder
 * (#3991). A parked row's message is its rebuild's error and stays, and so
 * does a removal's own.
 */
export function buildRetireAtPatch(
  env: EnvironmentRow,
  retireAt: number | null,
): { retireAt: number | null; teardownMessage?: null } {
  return env.teardownStatus === null && env.parkedAt === null
    ? { retireAt, teardownMessage: null }
    : { retireAt };
}

/**
 * A teardown script releases things outside the folder, like a database or a
 * container, and a rebuild can't bring those back. The daemon saves the
 * scripts in its data folder at the environment's first setup. Unreadable
 * counts as having one.
 */
export function hasSavedTeardownScript(
  engineDeps: Pick<EnvironmentEngineDeps, "db" | "hub">,
  env: EnvironmentRow,
): boolean {
  const dataDir = findHostDataDir(engineDeps, env.hostId);
  if (!dataDir) {
    return true;
  }
  const hookManifest = path.join(
    dataDir,
    "environment-hooks",
    `${env.id}.json`,
  );
  try {
    const parsed = JSON.parse(readFileSync(hookManifest, "utf8")) as {
      teardown?: unknown;
    };
    return parsed.teardown != null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * Whether open threads still need this worktree's folder. They don't once
 * nobody used it since `quietSince`: then it can be parked, and the next
 * message rebuilds it. A process running in the folder counts as use, since
 * removal would stop it.
 */
export async function isWorktreeInActiveUse(
  engineDeps: Pick<EnvironmentEngineDeps, "db" | "hub">,
  env: EnvironmentRow,
  quietSince: number,
): Promise<boolean> {
  if (
    !environmentIsQuiet(engineDeps.db, env.id, quietSince) ||
    hasSavedTeardownScript(engineDeps, env)
  ) {
    return true;
  }
  if (!env.path || !existsSync(env.path)) {
    return false;
  }
  const procs = await listProcessesWithCwdUnder({ directory: env.path });
  return procs.length > 0;
}

/**
 * A thread starts, runs or stops a turn in the folder: removing it would cut
 * the turn off (#3623). A pending thread never ran, and an archived one stays
 * "starting" when archived during setup, so only open ones count as starting.
 * Processes left after a turn don't count: they would keep the park from ever
 * finishing.
 */
export function hasActiveTurnInEnvironment(
  engineDeps: Pick<EnvironmentEngineDeps, "db">,
  envId: string,
): boolean {
  const activeCondition = and(
    eq(threads.environmentId, envId),
    isNull(threads.deletedAt),
    or(
      and(eq(threads.status, "starting"), isNull(threads.archivedAt)),
      inArray(threads.status, ["active", "stopping"]),
    ),
  );
  return (
    engineDeps.db
      .select({ id: threads.id })
      .from(threads)
      .where(activeCondition)
      .limit(1)
      .get() !== undefined
  );
}

export async function invokeEnvironmentProviderCreate(
  providerRec: PluginEnvironmentProviderRecord,
  params: Parameters<PluginEnvironmentProviderRecord["provider"]["create"]>[0],
): Promise<PluginEnvironmentProviderCreateResult> {
  const call = await invokeEnvironmentProvider(
    providerRec,
    "environment create",
    () => providerRec.provider.create(params),
  );
  if (!call.ok) {
    throw new Error(call.error);
  }
  if (call.value === null) {
    throw new Error("The environment provider became unavailable.");
  }
  return environmentCreateResultSchema.parse(call.value);
}
