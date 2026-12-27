import { eq, isNotNull } from "drizzle-orm";
import {
  deleteProject,
  getEnvironment,
  getProject,
  listEnvironments,
  markProjectDeleted,
  markThreadDeleted,
  projects,
  threads,
  type DbQueryConnection,
  type EnvironmentRow,
} from "@cloudroom/db";
import type { Thread, ThreadStatus } from "@cloudroom/domain";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { cloudroom } from "../cloudroom/commands.js";
import {
  requestEnvironmentRemoval,
  sweepProviderEnvironment,
} from "../environments/environment-engine.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { deferAfterResponse } from "../lib/response-deferral.js";
import { emitPluginThreadDeleted } from "../plugins/plugin-thread-events.js";
import { cancelAbandonedProviderCreations } from "../threads/thread-environment-providers.js";
import { requestThreadStorageDeletion } from "../threads/thread-lifecycle.js";
import { deleteProjectAttachments } from "./attachments.js";

type DeletionDeps = LoggedPendingInteractionWorkSessionDeps &
  Pick<AppDeps, "terminalSessions">;

interface ThreadSummary {
  deletedAt: number | null;
  environmentId: string | null;
  id: string;
  status: ThreadStatus;
}

class ProjectTeardownCoordinator {
  constructor(
    private readonly deps: DeletionDeps,
    private readonly projectId: string,
  ) {}

  private listThreads(conn: DbQueryConnection): ThreadSummary[] {
    return conn
      .select({
        deletedAt: threads.deletedAt,
        environmentId: threads.environmentId,
        id: threads.id,
        status: threads.status,
      })
      .from(threads)
      .where(eq(threads.projectId, this.projectId))
      .all();
  }

  private indexEnvironments(): {
    all: EnvironmentRow[];
    byId: Map<string, EnvironmentRow>;
  } {
    const all = listEnvironments(this.deps.db, { projectId: this.projectId });
    return { all, byId: new Map(all.map((env) => [env.id, env])) };
  }

  private scheduleStorageRemovals(
    list: readonly ThreadSummary[],
    byEnvId: ReadonlyMap<string, EnvironmentRow>,
  ): void {
    for (const item of list) {
      const boundEnv =
        item.environmentId !== null
          ? (byEnvId.get(item.environmentId) ?? null)
          : null;
      requestThreadStorageDeletion(this.deps, item, boundEnv);
    }
  }

  markDeleting(): void {
    if (getProject(this.deps.db, this.projectId) === null) {
      return;
    }

    const { byId } = this.indexEnvironments();
    const pendingNotices = new NotificationBuffer();
    const { newlyMarked, threadsSnapshot } = this.deps.db.transaction(
      (tx) => {
        markProjectDeleted(tx, pendingNotices, { projectId: this.projectId });
        const threadsSnapshot = this.listThreads(tx);
        const newlyMarked: Thread[] = [];
        for (const item of threadsSnapshot) {
          if (item.deletedAt !== null) {
            continue;
          }
          const tombstone = markThreadDeleted(tx, pendingNotices, {
            threadId: item.id,
          });
          if (tombstone !== null) {
            newlyMarked.push(tombstone);
          }
        }
        return { newlyMarked, threadsSnapshot };
      },
      { behavior: "immediate" },
    );
    pendingNotices.flushInto(this.deps.hub);

    const cloudThreadsToArchive: string[] = [];
    for (const deleted of newlyMarked) {
      emitPluginThreadDeleted(deleted);
      cancelAbandonedProviderCreations(this.deps, deleted.id);
      if (deleted.executionTarget === "cloud" && !deleted.archivedAt) {
        cloudThreadsToArchive.push(deleted.id);
      }
    }

    const cloud = cloudroom(this.deps);
    // Every computer follows a Cloud thread (#237): each is archived there, one at a time, and its running work stops.
    cloud.archiveInTurn(cloudThreadsToArchive);
    // Its rows are never adopted back, even if those archives don't all land (cloudDeletedProjects).
    void cloud.sync.projectDeleted(this.projectId);
    void cloud.pauseProjectLoops(this.projectId);

    this.scheduleStorageRemovals(threadsSnapshot, byId);
  }

  async progress(): Promise<boolean> {
    const row = getProject(this.deps.db, this.projectId);
    if (row === null) {
      return true;
    }
    if (row.deletedAt === null) {
      return false;
    }

    const { all: envs, byId } = this.indexEnvironments();
    const lingering = this.listThreads(this.deps.db);
    for (const item of lingering) {
      if (item.deletedAt === null) {
        const tombstone = markThreadDeleted(this.deps.db, this.deps.hub, {
          threadId: item.id,
        });
        if (tombstone !== null) {
          emitPluginThreadDeleted(tombstone);
        }
      }
      cancelAbandonedProviderCreations(this.deps, item.id);
      this.deps.terminalSessions.closeDeletedThreadTerminals({
        threadId: item.id,
      });
    }
    this.scheduleStorageRemovals(lingering, byId);

    if (this.listThreads(this.deps.db).length > 0) {
      return false;
    }

    for (const env of envs) {
      if (env.environmentProviderId === null) {
        continue;
      }
      if (!requestEnvironmentRemoval(this.deps, env.id)) {
        return false;
      }
      await sweepProviderEnvironment(this.deps, env.id);
      const refreshed = getEnvironment(this.deps.db, env.id);
      if (refreshed !== null && refreshed.teardownStatus !== "removed") {
        return false;
      }
    }

    deleteProject(this.deps.db, this.deps.hub, this.projectId);
    await deleteProjectAttachments(this.deps.config.dataDir, this.projectId);
    return true;
  }
}

export function beginProjectDeletion(
  deps: DeletionDeps,
  args: { projectId: string },
): void {
  new ProjectTeardownCoordinator(deps, args.projectId).markDeleting();
}

export function requestProjectDeletionAdvance(
  deps: DeletionDeps,
  args: { projectId: string },
): void {
  deferAfterResponse({
    config: deps.config,
    context: { projectId: args.projectId },
    logger: deps.logger,
    name: "Project deletion advance request",
    work: () => advanceProjectDeletion(deps, args).then(() => undefined),
  });
}

export function advanceProjectDeletion(
  deps: DeletionDeps,
  args: { projectId: string },
): Promise<boolean> {
  return new ProjectTeardownCoordinator(deps, args.projectId).progress();
}

export function listProjectsPendingDeletion(
  deps: Pick<AppDeps, "db">,
): string[] {
  return deps.db
    .select({ id: projects.id })
    .from(projects)
    .where(isNotNull(projects.deletedAt))
    .all()
    .map((row) => row.id);
}
