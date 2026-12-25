import { asc, eq } from "drizzle-orm";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { createThreadSectionId } from "../ids.js";
import type { DbNotifier } from "../notifier.js";
import { threadSections, threads } from "../schema.js";
import {
  deleteWhere,
  findManyRows,
  findOneRow,
  findProjectedMany,
  insertOneRow,
  updateManyRows,
} from "./table-ops.js";

export type ThreadSectionRow = typeof threadSections.$inferSelect;

export interface CreateThreadSectionInput {
  name: string;
}

export interface RenameThreadSectionInput {
  id: string;
  name: string;
}

export interface DeleteThreadSectionInput {
  id: string;
}

export interface ThreadSectionMutationResult {
  id: string;
  name: string;
  updatedThreadCount: number;
}

export type CreateThreadSectionResult =
  | { section: ThreadSectionRow; status: "created" }
  | { section: ThreadSectionRow; status: "duplicate" };

export type RenameThreadSectionResult =
  | { result: ThreadSectionMutationResult; status: "renamed" }
  | { section: ThreadSectionRow; status: "duplicate" }
  | { status: "not_found" };

export function normalizeThreadSectionName(
  name: string | null | undefined,
): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function sectionByName(
  db: DbQueryConnection,
  name: string,
): ThreadSectionRow | null {
  return findOneRow(db, threadSections, eq(threadSections.name, name));
}

export function getThreadSectionById(
  db: DbQueryConnection,
  id: string,
): ThreadSectionRow | null {
  return findOneRow(db, threadSections, eq(threadSections.id, id));
}

export function listThreadSections(db: DbQueryConnection): ThreadSectionRow[] {
  return findManyRows(db, threadSections, {
    orderBy: [asc(threadSections.name), asc(threadSections.id)],
  });
}

export function createThreadSection(
  db: DbQueryConnection,
  notifier: DbNotifier,
  input: CreateThreadSectionInput,
): CreateThreadSectionResult {
  const name = normalizeThreadSectionName(input.name);
  if (name === null) {
    throw new Error("Thread section name cannot be empty");
  }

  const duplicate = sectionByName(db, name);
  if (duplicate) {
    return { status: "duplicate", section: duplicate };
  }

  const now = Date.now();
  const section = insertOneRow(db, threadSections, {
    id: createThreadSectionId(),
    name,
    createdAt: now,
    updatedAt: now,
  });

  notifier.notifyProject(PERSONAL_PROJECT_ID, ["threads-changed"]);
  return { status: "created", section };
}

export function renameThreadSection(
  db: DbConnection,
  notifier: DbNotifier,
  input: RenameThreadSectionInput,
): RenameThreadSectionResult {
  const nextName = normalizeThreadSectionName(input.name);
  if (nextName === null) {
    return { status: "not_found" };
  }

  let didRename = false;
  const result = db.transaction(
    (tx): RenameThreadSectionResult => {
      const existing = getThreadSectionById(tx, input.id);
      if (!existing) {
        return { status: "not_found" };
      }
      if (existing.name === nextName) {
        return {
          status: "renamed",
          result: {
            id: existing.id,
            name: existing.name,
            updatedThreadCount: 0,
          },
        };
      }

      const collision = sectionByName(tx, nextName);
      if (collision && collision.id !== input.id) {
        return { status: "duplicate", section: collision };
      }

      updateManyRows(tx, threadSections, eq(threadSections.id, input.id), {
        name: nextName,
        updatedAt: Date.now(),
      });
      didRename = true;
      return {
        status: "renamed",
        result: { id: input.id, name: nextName, updatedThreadCount: 0 },
      };
    },
    { behavior: "immediate" },
  );

  if (didRename) {
    notifier.notifyProject(PERSONAL_PROJECT_ID, ["threads-changed"]);
  }
  return result;
}

export function deleteThreadSection(
  db: DbConnection,
  notifier: DbNotifier,
  input: DeleteThreadSectionInput,
): ThreadSectionMutationResult | null {
  const removal = db.transaction(
    (tx) => {
      const section = getThreadSectionById(tx, input.id);
      if (!section) {
        return null;
      }

      const clearedThreads = findProjectedMany<{
        id: string;
        projectId: string;
      }>(
        tx,
        threads,
        { id: threads.id, projectId: threads.projectId },
        { where: eq(threads.sectionId, input.id) },
      );

      updateManyRows(tx, threads, eq(threads.sectionId, input.id), {
        sectionId: null,
        updatedAt: Date.now(),
      });
      deleteWhere(tx, threadSections, eq(threadSections.id, input.id));
      return { clearedThreads, section };
    },
    { behavior: "immediate" },
  );

  if (!removal) {
    return null;
  }

  const touchedProjects = new Set<string>([PERSONAL_PROJECT_ID]);
  for (const thread of removal.clearedThreads) {
    touchedProjects.add(thread.projectId);
    notifier.notifyThread(thread.id, ["title-changed"], {
      projectId: thread.projectId,
    });
  }
  for (const projectId of touchedProjects) {
    notifier.notifyProject(projectId, ["threads-changed"]);
  }

  return {
    id: removal.section.id,
    name: removal.section.name,
    updatedThreadCount: removal.clearedThreads.length,
  };
}
