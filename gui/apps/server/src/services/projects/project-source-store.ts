import {
  createProjectSource,
  isSqliteUniqueConstraintOnColumns,
  setProjectGitRemoteUrlIfMissing,
} from "@cloudroom/db";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";

export type RegisteredProjectSource = ReturnType<typeof createProjectSource>;

type DbHandle = CommandResultSideEffectsDeps["db"];

const PROJECT_HOST_UNIQUE_INDEX = {
  columnNames: ["project_id", "host_id"],
  indexName: "project_sources_project_host_idx",
  tableName: "project_sources",
} as const;

export const projectSourceHostConflict = (): ApiError =>
  new ApiError(
    409,
    "project_source_host_conflict",
    "Project already has a source on this host",
  );

export async function inspectProjectGitRemoteBestEffort(
  sideEffectDeps: CommandResultSideEffectsDeps,
  loc: { hostId: string; path: string },
): Promise<string | null> {
  try {
    const inspected = await callHostRetryableOnlineRpc(sideEffectDeps, {
      command: { path: loc.path, type: "project.inspect" },
      hostId: loc.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return inspected.gitRemoteUrl;
  } catch (caught) {
    sideEffectDeps.logger.warn(
      { err: caught, hostId: loc.hostId, path: loc.path },
      "Unable to inspect project source; continuing without a Git remote anchor",
    );
    return null;
  }
}

/** Saves a project's Git remote from its folder when it has none yet. */
export async function fillProjectGitRemote(
  sideEffectDeps: CommandResultSideEffectsDeps,
  project: { id: string; gitRemoteUrl: string | null },
  loc: { hostId: string; path: string },
): Promise<void> {
  if (project.gitRemoteUrl !== null) {
    return;
  }
  const detected = await inspectProjectGitRemoteBestEffort(sideEffectDeps, loc);
  if (detected !== null) {
    setProjectGitRemoteUrlIfMissing(
      sideEffectDeps.db,
      sideEffectDeps.hub,
      project.id,
      detected,
    );
  }
}

export function registerProjectSourceOnHost(
  storeDeps: Pick<CommandResultSideEffectsDeps, "db" | "hub">,
  spec: {
    gitRemoteUrl: string | null;
    hostId: string;
    ownsPath?: boolean;
    path: string;
    projectId: string;
  },
): RegisteredProjectSource {
  let created: RegisteredProjectSource;
  try {
    const sourceRecord = {
      hostId: spec.hostId,
      ownsPath: spec.ownsPath ?? false,
      path: spec.path,
      projectId: spec.projectId,
      type: "local_path" as const,
    };
    created = createProjectSource(storeDeps.db, storeDeps.hub, sourceRecord);
  } catch (err) {
    const isDuplicate =
      err instanceof Error &&
      isSqliteUniqueConstraintOnColumns(err, PROJECT_HOST_UNIQUE_INDEX);
    if (isDuplicate) {
      throw projectSourceHostConflict();
    }
    throw err;
  }

  if (spec.gitRemoteUrl !== null) {
    setProjectGitRemoteUrlIfMissing(
      storeDeps.db,
      storeDeps.hub,
      spec.projectId,
      spec.gitRemoteUrl,
    );
  }
  return created;
}

class HostSourceSetupTracker {
  private readonly running = new Map<
    string,
    { hostId: string; task: Promise<RegisteredProjectSource> }
  >();

  hasForHost(hostId: string): boolean {
    return Array.from(this.running.values()).some((e) => e.hostId === hostId);
  }

  async deduplicate(
    projectId: string,
    hostId: string,
    run: () => Promise<RegisteredProjectSource>,
  ): Promise<RegisteredProjectSource> {
    const compositeKey = `${projectId}\0${hostId}`;
    const existing = this.running.get(compositeKey);
    if (existing) {
      return existing.task;
    }
    const task = run();
    this.running.set(compositeKey, { hostId, task });
    try {
      return await task;
    } finally {
      if (this.running.get(compositeKey)?.task === task) {
        this.running.delete(compositeKey);
      }
    }
  }
}

const trackersByDb = new WeakMap<DbHandle, HostSourceSetupTracker>();

export function pendingSourceRegistryForDb(
  db: DbHandle,
): HostSourceSetupTracker {
  let tracker = trackersByDb.get(db);
  if (!tracker) {
    tracker = new HostSourceSetupTracker();
    trackersByDb.set(db, tracker);
  }
  return tracker;
}

export function hasPendingProjectSourceSetupOnHost(
  db: DbHandle,
  hostId: string,
): boolean {
  return trackersByDb.get(db)?.hasForHost(hostId) ?? false;
}
