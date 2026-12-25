import { eq, inArray, ne } from "drizzle-orm";
import type { ProjectSource } from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createProjectSourceId } from "../ids.js";
import { projectSources } from "../schema.js";
import { hostPathEquals } from "./host-path-sql.js";
import {
  allOf,
  countRows,
  deleteWhere,
  findManyRows,
  findOneRow,
  findProjectedOne,
  insertOneRow,
  rowExists,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

type ProjectSourceRow = typeof projectSources.$inferSelect;

export interface CreateLocalPathProjectSourceInput {
  projectId: string;
  type: "local_path";
  hostId: string;
  path: string;
  isDefault?: boolean;
  ownsPath?: boolean;
}

export type CreateProjectSourceInput = CreateLocalPathProjectSourceInput;

export interface GetProjectSourceForProjectArgs {
  projectId: string;
  sourceId: string;
}

export interface CountProjectSourcesArgs {
  projectId: string;
}

export interface UpdateLocalPathProjectSourceInput {
  path?: string;
  isDefault?: true;
}

export type UpdateProjectSourceInput = UpdateLocalPathProjectSourceInput;

export function toProjectSource(row: ProjectSourceRow): ProjectSource {
  if (!row.hostId || !row.path) {
    throw new Error(`Invalid local_path project source row: ${row.id}`);
  }
  return {
    id: row.id,
    projectId: row.projectId,
    type: "local_path",
    hostId: row.hostId,
    path: row.path,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function clearProjectDefaultFlag(
  db: Parameters<typeof updateManyRows>[0],
  projectId: string,
  now: number,
): void {
  updateManyRows(db, projectSources, eq(projectSources.projectId, projectId), {
    isDefault: false,
    updatedAt: now,
  });
}

export function createProjectSource(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateProjectSourceInput,
): ProjectSource {
  const row = db.transaction((tx) => {
    const now = Date.now();
    const projectHasSource = rowExists(
      tx,
      projectSources,
      eq(projectSources.projectId, input.projectId),
    );
    const shouldBeDefault = input.isDefault === true || !projectHasSource;
    if (shouldBeDefault && projectHasSource) {
      clearProjectDefaultFlag(tx, input.projectId, now);
    }
    return insertOneRow(tx, projectSources, {
      id: createProjectSourceId(),
      projectId: input.projectId,
      type: input.type,
      hostId: input.hostId,
      path: input.path,
      isDefault: shouldBeDefault,
      ownsPath: input.ownsPath ?? false,
      createdAt: now,
      updatedAt: now,
    });
  });

  notifier.notifyProject(input.projectId, ["project-sources-changed"]);
  return toProjectSource(row);
}

export function listProjectSourcesByProjectIds(
  db: DbConnection,
  projectIds: readonly string[],
): ProjectSource[] {
  if (projectIds.length === 0) {
    return [];
  }
  return findManyRows(db, projectSources, {
    where: inArray(projectSources.projectId, [...projectIds]),
  }).map(toProjectSource);
}

export function listProjectSourcesByHost(
  db: DbConnection,
  hostId: string,
): ProjectSource[] {
  return findManyRows(db, projectSources, {
    where: eq(projectSources.hostId, hostId),
  }).map(toProjectSource);
}

export function getProjectSourceForProject(
  db: DbConnection,
  args: GetProjectSourceForProjectArgs,
): ProjectSource | null {
  const row = findOneRow(
    db,
    projectSources,
    allOf(
      eq(projectSources.id, args.sourceId),
      eq(projectSources.projectId, args.projectId),
    ),
  );
  return row ? toProjectSource(row) : null;
}

export function countProjectSources(
  db: DbConnection,
  args: CountProjectSourcesArgs,
): number {
  return countRows(
    db,
    projectSources,
    eq(projectSources.projectId, args.projectId),
  );
}

export function updateProjectSource(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  input: UpdateProjectSourceInput,
): ProjectSource | null {
  const changed = db.transaction((tx) => {
    const prior = findOneRow(tx, projectSources, eq(projectSources.id, id));
    if (!prior) {
      return null;
    }
    const now = Date.now();
    if (input.isDefault) {
      clearProjectDefaultFlag(tx, prior.projectId, now);
    }
    const patch: Partial<typeof projectSources.$inferInsert> = {
      updatedAt: now,
      ...(input.path !== undefined ? { path: input.path } : {}),
      ...(input.isDefault ? { isDefault: true } : {}),
    };
    const next = updateOneRow(tx, projectSources, eq(projectSources.id, id), patch);
    return next ? { projectId: prior.projectId, row: next } : null;
  });

  if (!changed) {
    return null;
  }
  notifier.notifyProject(changed.projectId, ["project-sources-changed"]);
  return toProjectSource(changed.row);
}

export function getProjectSourceByHost(
  db: DbConnection,
  projectId: string,
  hostId: string,
): ProjectSource | null {
  const row = findOneRow(
    db,
    projectSources,
    allOf(
      eq(projectSources.projectId, projectId),
      eq(projectSources.hostId, hostId),
    ),
  );
  return row ? toProjectSource(row) : null;
}

export function deleteProjectSource(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
): boolean {
  const affectedProjectId = db.transaction((tx) => {
    const target = findOneRow(tx, projectSources, eq(projectSources.id, id));
    if (!target) {
      return null;
    }
    const now = Date.now();
    deleteWhere(tx, projectSources, eq(projectSources.id, id));

    if (target.isDefault) {
      const replacement = findProjectedOne<{ id: string }>(
        tx,
        projectSources,
        { id: projectSources.id },
        allOf(
          eq(projectSources.projectId, target.projectId),
          ne(projectSources.id, id),
        ),
      );
      if (replacement) {
        updateManyRows(
          tx,
          projectSources,
          eq(projectSources.id, replacement.id),
          { isDefault: true, updatedAt: now },
        );
      }
    }
    return target.projectId;
  });

  if (!affectedProjectId) {
    return false;
  }
  notifier.notifyProject(affectedProjectId, ["project-sources-changed"]);
  return true;
}

export function projectSourceOwnsPath(
  db: DbConnection,
  projectId: string,
  hostId: string,
  path: string,
): boolean {
  const match = findProjectedOne<{ ownsPath: boolean }>(
    db,
    projectSources,
    { ownsPath: projectSources.ownsPath },
    allOf(
      eq(projectSources.projectId, projectId),
      eq(projectSources.hostId, hostId),
      hostPathEquals(projectSources.path, path),
    ),
  );
  return match?.ownsPath ?? false;
}
