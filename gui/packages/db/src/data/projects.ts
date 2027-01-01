import { asc, desc, eq, isNotNull, isNull, type SQL } from "drizzle-orm";
import { PERSONAL_PROJECT_ID, stripGitUrlCredentials } from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createProjectId, createProjectSourceId } from "../ids.js";
import { projects, projectSources } from "../schema.js";
import { setMcpScope } from "./app-settings.js";
import { hostPathEquals } from "./host-path-sql.js";
import { executeNeighborReorder } from "./neighbor-reorder.js";
import { createOrderKeyAfter, createOrderKeyBetween } from "./order-keys.js";
import { toProjectSource } from "./project-sources.js";
import {
  allOf,
  deleteWhere,
  findManyRows,
  findOneRow,
  insertOneRow,
  rowExists,
  updateManyRows,
  updateOneRow,
} from "./table-ops.js";

export interface CreateProjectLocalPathSourceInput {
  type: "local_path";
  hostId: string;
  path: string;
}

export type CreateProjectSourceInput = CreateProjectLocalPathSourceInput;

export interface CreateProjectInput {
  name: string;
  source: CreateProjectSourceInput;
}

export type ProjectRow = typeof projects.$inferSelect;

export interface ReorderProjectArgs {
  db: DbConnection;
  nextProjectId: string | null;
  notifier: DbNotifier;
  previousProjectId: string | null;
  projectId: string;
}

export interface ReorderProjectSuccess {
  kind: "reordered";
  projects: ProjectRow[];
}

export interface ReorderProjectUnchanged {
  kind: "unchanged";
  projects: ProjectRow[];
}

export interface ReorderProjectNotFound {
  kind: "not_found";
}

export interface ReorderProjectStaleNeighbor {
  kind: "stale_neighbor";
}

export interface ReorderProjectInvalidNeighborOrder {
  kind: "invalid_neighbor_order";
}

export type ReorderProjectResult =
  | ReorderProjectSuccess
  | ReorderProjectUnchanged
  | ReorderProjectNotFound
  | ReorderProjectStaleNeighbor
  | ReorderProjectInvalidNeighborOrder;

export type ProjectVisibilityFilter = "visible" | "hidden" | "all";

export interface UpdateProjectInput {
  name?: string;
}

export interface MarkProjectDeletedArgs {
  deletedAt?: number;
  projectId: string;
}

function standardProjectFilter(
  visibility: ProjectVisibilityFilter = "all",
): SQL | undefined {
  return allOf(
    eq(projects.kind, "standard"),
    isNull(projects.deletedAt),
    visibility === "visible" ? isNull(projects.hiddenAt) : undefined,
    visibility === "hidden" ? isNotNull(projects.hiddenAt) : undefined,
  );
}

function updateProjectAndNotify(
  db: DbQueryConnection,
  notifier: DbNotifier,
  id: string,
  where: SQL | undefined,
  patch: Partial<typeof projects.$inferInsert>,
): ProjectRow | null {
  const row = updateOneRow(db, projects, where, patch);
  if (row) {
    notifier.notifyProject(id, ["project-updated"]);
  }
  return row;
}

function lookupStandardProjectByLocalSource(
  db: DbQueryConnection,
  source: CreateProjectLocalPathSourceInput,
) {
  return (
    db
      .select({ project: projects, source: projectSources })
      .from(projects)
      .innerJoin(projectSources, eq(projectSources.projectId, projects.id))
      .where(
        allOf(
          standardProjectFilter("all"),
          eq(projectSources.type, source.type),
          eq(projectSources.hostId, source.hostId),
          hostPathEquals(projectSources.path, source.path),
        ),
      )
      .orderBy(asc(projects.sortKey), asc(projects.id))
      .limit(1)
      .get() ?? null
  );
}

function createStandardProjectRecord(
  tx: DbTransaction,
  input: { name: string; gitRemoteUrl?: string; githubRepoId?: number },
): ProjectRow {
  const now = Date.now();
  const last = findOneRow(tx, projects, standardProjectFilter("all"), [
    desc(projects.sortKey),
    desc(projects.id),
  ]);
  const sortKey = last
    ? createOrderKeyAfter({ previousKey: last.sortKey })
    : createOrderKeyBetween({ previousKey: null, nextKey: null });

  return insertOneRow(tx, projects, {
    id: createProjectId(),
    name: input.name,
    sortKey,
    ...(input.gitRemoteUrl
      ? { gitRemoteUrl: stripGitUrlCredentials(input.gitRemoteUrl) }
      : {}),
    ...(input.githubRepoId ? { githubRepoId: input.githubRepoId } : {}),
    createdAt: now,
    updatedAt: now,
  });
}

function createLocalProjectBundle(tx: DbTransaction, input: CreateProjectInput) {
  const now = Date.now();
  const project = createStandardProjectRecord(tx, { name: input.name });
  const source = insertOneRow(tx, projectSources, {
    id: createProjectSourceId(),
    projectId: project.id,
    type: input.source.type,
    hostId: input.source.hostId,
    path: input.source.path,
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  return { project, source };
}

function notifyProjectCreated(notifier: DbNotifier, projectId: string): void {
  notifier.notifyProject(projectId, ["project-created"]);
  notifier.notifyProject(projectId, ["project-sources-changed"]);
}

export function listPublicProjects(
  db: DbQueryConnection,
  visibility: ProjectVisibilityFilter = "visible",
): ProjectRow[] {
  return findManyRows(db, projects, {
    where: standardProjectFilter(visibility),
    orderBy: [asc(projects.sortKey), asc(projects.id)],
  });
}

export function getPublicProjectByLocalPathSource(
  db: DbQueryConnection,
  source: CreateProjectLocalPathSourceInput,
): ProjectRow | null {
  return lookupStandardProjectByLocalSource(db, source)?.project ?? null;
}

export function createProject(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateProjectInput,
) {
  const bundle = db.transaction((tx) => createLocalProjectBundle(tx, input));
  notifyProjectCreated(notifier, bundle.project.id);
  return {
    project: bundle.project,
    source: toProjectSource(bundle.source),
  };
}

export function createRemoteProject(
  db: DbConnection,
  notifier: DbNotifier,
  input: { name: string; gitRemoteUrl: string; githubRepoId?: number },
): ProjectRow {
  const project = db.transaction((tx) =>
    createStandardProjectRecord(tx, input),
  );
  notifier.notifyProject(project.id, ["project-created"]);
  return project;
}

export function findOrCreateProjectByLocalPathSource(
  db: DbConnection,
  notifier: DbNotifier,
  input: CreateProjectInput,
) {
  const result = db.transaction(
    (tx) => {
      const match = lookupStandardProjectByLocalSource(tx, input.source);
      if (match) {
        return { isNew: false, ...match };
      }
      return { isNew: true, ...createLocalProjectBundle(tx, input) };
    },
    { behavior: "immediate" },
  );

  if (result.isNew) {
    notifyProjectCreated(notifier, result.project.id);
  }
  return {
    project: result.project,
    source: toProjectSource(result.source),
  };
}

export function getProject(db: DbConnection, id: string): ProjectRow | null {
  return findOneRow(db, projects, eq(projects.id, id));
}

export function getPersonalProject(db: DbConnection): ProjectRow | null {
  return findOneRow(
    db,
    projects,
    allOf(eq(projects.id, PERSONAL_PROJECT_ID), eq(projects.kind, "personal")),
  );
}

export function ensurePersonalProject(db: DbConnection): ProjectRow {
  const now = Date.now();
  db.insert(projects)
    .values({
      id: PERSONAL_PROJECT_ID,
      kind: "personal",
      name: "Personal",
      sortKey: "V",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();

  const personal = getPersonalProject(db);
  if (!personal) {
    throw new Error("Personal project row was not created");
  }
  return personal;
}

export function setProjectGithubRepo(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  input: { githubRepoId: number; gitRemoteUrl: string },
  from?: string,
): void {
  const changed = updateManyRows(
    db,
    projects,
    allOf(
      eq(projects.id, id),
      from === undefined ? undefined : eq(projects.gitRemoteUrl, from),
    ),
    {
      githubRepoId: input.githubRepoId,
      gitRemoteUrl: input.gitRemoteUrl,
      updatedAt: Date.now(),
    },
  );
  if (changed > 0) {
    notifier.notifyProject(id, ["project-updated"]);
  }
}

export function setProjectGitRemoteUrlIfMissing(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  gitRemoteUrl: string,
): ProjectRow | null {
  return updateProjectAndNotify(
    db,
    notifier,
    id,
    allOf(eq(projects.id, id), isNull(projects.gitRemoteUrl)),
    {
      gitRemoteUrl: stripGitUrlCredentials(gitRemoteUrl),
      updatedAt: Date.now(),
    },
  );
}

export function replaceProjectGitRemoteUrl(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  from: string,
  gitRemoteUrl: string,
): ProjectRow | null {
  return updateProjectAndNotify(
    db,
    notifier,
    id,
    allOf(eq(projects.id, id), eq(projects.gitRemoteUrl, from)),
    {
      gitRemoteUrl: stripGitUrlCredentials(gitRemoteUrl),
      githubRepoId: null,
      updatedAt: Date.now(),
    },
  );
}

export function setProjectHidden(
  db: DbQueryConnection,
  notifier: DbNotifier,
  id: string,
  hidden: boolean,
): ProjectRow | null {
  const now = Date.now();
  return updateProjectAndNotify(
    db,
    notifier,
    id,
    allOf(
      eq(projects.id, id),
      hidden ? isNull(projects.hiddenAt) : isNotNull(projects.hiddenAt),
    ),
    { hiddenAt: hidden ? now : null, updatedAt: now },
  );
}

export function updateProject(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
  input: UpdateProjectInput,
): ProjectRow | null {
  return updateProjectAndNotify(db, notifier, id, eq(projects.id, id), {
    ...input,
    updatedAt: Date.now(),
  });
}

export function markProjectDeleted(
  db: DbConnection | DbTransaction,
  notifier: DbNotifier,
  args: MarkProjectDeletedArgs,
): ProjectRow | null {
  const deletedAt = args.deletedAt ?? Date.now();
  return updateProjectAndNotify(
    db,
    notifier,
    args.projectId,
    allOf(eq(projects.id, args.projectId), isNull(projects.deletedAt)),
    { deletedAt, updatedAt: deletedAt },
  );
}

export function reorderProject({
  db,
  nextProjectId,
  notifier,
  previousProjectId,
  projectId,
}: ReorderProjectArgs): ReorderProjectResult {
  const findStandard = (tx: DbTransaction, id: string) =>
    findOneRow(tx, projects, allOf(eq(projects.id, id), standardProjectFilter("all")));

  const outcome = db.transaction(
    (tx): ReorderProjectResult => {
      if (!findStandard(tx, projectId)) {
        return { kind: "not_found" };
      }

      const result = executeNeighborReorder({
        allowUnlistedSubject: true,
        movedId: projectId,
        previousId: previousProjectId,
        nextId: nextProjectId,
        resolveNeighbor: (neighborId) => findStandard(tx, neighborId),
        getSortKey: (project) => project.sortKey,
        listItems: () => listPublicProjects(tx),
        applySortKey: (sortKey) =>
          updateManyRows(tx, projects, eq(projects.id, projectId), {
            sortKey,
            updatedAt: Date.now(),
          }) > 0,
      });

      if (result.kind === "reordered" || result.kind === "unchanged") {
        return { kind: result.kind, projects: result.items };
      }
      return result;
    },
    { behavior: "immediate" },
  );

  if (outcome.kind === "reordered") {
    notifier.notifyProject(projectId, ["project-order-changed"]);
  }
  return outcome;
}

export function deleteProject(
  db: DbConnection,
  notifier: DbNotifier,
  id: string,
): boolean {
  if (!rowExists(db, projects, eq(projects.id, id))) {
    return false;
  }
  deleteWhere(db, projects, eq(projects.id, id));
  setMcpScope(db, id, null);
  notifier.notifyProject(id, ["project-deleted"]);
  return true;
}
