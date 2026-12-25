import { eq, inArray } from "drizzle-orm";
import type {
  PermissionMode,
  ProjectExecutionDefaults,
  ReasoningLevel,
  ServiceTier,
} from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { projectExecutionDefaults } from "../schema.js";
import {
  findProjectedMany,
  findProjectedOne,
  upsertRowReturning,
} from "./table-ops.js";

export interface GetProjectExecutionDefaultsArgs {
  projectId: string;
}

export interface ListProjectExecutionDefaultsByProjectIdsArgs {
  projectIds: readonly string[];
}

export interface UpsertProjectExecutionDefaultsArgs
  extends GetProjectExecutionDefaultsArgs {
  model: string;
  permissionMode: PermissionMode;
  providerId: string;
  reasoningLevel: ReasoningLevel;
  serviceTier: ServiceTier;
  updatedAt?: number;
}

const EXECUTION_DEFAULTS_FIELDS = {
  providerId: projectExecutionDefaults.providerId,
  model: projectExecutionDefaults.model,
  reasoningLevel: projectExecutionDefaults.reasoningLevel,
  permissionMode: projectExecutionDefaults.permissionMode,
  serviceTier: projectExecutionDefaults.serviceTier,
};

export function getProjectExecutionDefaults(
  db: DbConnection,
  args: GetProjectExecutionDefaultsArgs,
): ProjectExecutionDefaults | null {
  return findProjectedOne<ProjectExecutionDefaults>(
    db,
    projectExecutionDefaults,
    EXECUTION_DEFAULTS_FIELDS,
    eq(projectExecutionDefaults.projectId, args.projectId),
  );
}

export function listProjectExecutionDefaultsByProjectIds(
  db: DbConnection,
  args: ListProjectExecutionDefaultsByProjectIdsArgs,
): Map<string, ProjectExecutionDefaults> {
  const byProjectId = new Map<string, ProjectExecutionDefaults>();
  if (args.projectIds.length === 0) {
    return byProjectId;
  }

  const rows = findProjectedMany<
    ProjectExecutionDefaults & { projectId: string }
  >(
    db,
    projectExecutionDefaults,
    {
      projectId: projectExecutionDefaults.projectId,
      ...EXECUTION_DEFAULTS_FIELDS,
    },
    {
      where: inArray(projectExecutionDefaults.projectId, [...args.projectIds]),
    },
  );

  for (const { projectId, ...defaults } of rows) {
    byProjectId.set(projectId, defaults);
  }
  return byProjectId;
}

export function upsertProjectExecutionDefaults(
  db: DbConnection,
  args: UpsertProjectExecutionDefaultsArgs,
): ProjectExecutionDefaults {
  const fields = {
    providerId: args.providerId,
    model: args.model,
    reasoningLevel: args.reasoningLevel,
    permissionMode: args.permissionMode,
    serviceTier: args.serviceTier,
    updatedAt: args.updatedAt ?? Date.now(),
  };

  return upsertRowReturning<
    typeof projectExecutionDefaults,
    ProjectExecutionDefaults
  >(db, projectExecutionDefaults, {
    target: [projectExecutionDefaults.projectId],
    values: { projectId: args.projectId, ...fields },
    set: fields,
    fields: EXECUTION_DEFAULTS_FIELDS,
  });
}
