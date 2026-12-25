import {
  type Host,
  jsonValueSchema,
  permissionModeSchema,
} from "@cloudroom/domain";
import { nonEmpty, positive, text } from "@cloudroom/domain/shapes";
import {
  pathsExistRequestSchema,
  type PathsExistResponse,
  type PickFolderResponse,
  type ProviderCliInstallEvent,
  providerCliInstallEventSchema,
  providerCliInstallRequestSchema,
  type ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { z } from "zod";
import { del, get, patch, post } from "@cloudroom/host-daemon-contract/routes";

export type {
  PathsExistRequest as HostPathsExistRequest,
  PathsExistResponse as HostPathsExistResponse,
  PickFolderResponse as HostPickFolderResponse,
  ProviderCliInstallEvent as HostProviderCliInstallEvent,
  ProviderCliInstallRequest as HostProviderCliInstallRequest,
  ProviderCliStatusResponse as HostProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";

const hostDirectoryQuerySchema = z.object({
  path: nonEmpty.optional(),
  /** Folders anywhere under `path`, best match first. Empty only warms the search. */
  search: text.max(200).optional(),
});
export type HostDirectoryQuery = z.infer<typeof hostDirectoryQuerySchema>;

export type HostDirectoryListing = {
  directory: string;
  parent: string | null;
  entries: {
    kind: "file" | "directory";
    name: string;
    path: string;
    activityAt?: number | undefined;
    git?: "repo" | "worktree" | undefined;
    /** The visible project that already uses this folder. */
    projectId?: string | undefined;
  }[];
  roots: string[];
  /** The visible project that already uses `directory` itself. */
  projectId?: string | undefined;
};

const hostCloneDefaultPathQuerySchema = z.object({ projectId: nonEmpty });
export type HostCloneDefaultPathQuery = z.infer<
  typeof hostCloneDefaultPathQuerySchema
>;
export type HostCloneDefaultPathResponse = { path: string };

export const createHostJoinCodeRequestSchema = z.strictObject({});
export const createHostJoinCodeResponseSchema = z.object({
  joinCode: nonEmpty,
  hostId: nonEmpty,
  expiresAt: positive,
});
export type CreateHostJoinCodeResponse = z.infer<
  typeof createHostJoinCodeResponseSchema
>;
export type HostEnrollmentCommandResponse = {
  command: string;
  expiresAt: number;
} | null;

const createMachineRequestSchema = z.strictObject({
  machineProviderId: nonEmpty,
  inputs: jsonValueSchema.nullable(),
  key: nonEmpty.optional(),
});
export type CreateMachineRequest = z.infer<typeof createMachineRequestSchema>;

const updateHostRequestSchema = z.strictObject({
  name: text.trim().min(1).max(100),
});
export type UpdateHostRequest = z.infer<typeof updateHostRequestSchema>;

export type HostActionResponse = { ok: true };
/** Older servers return only ok. */
export type HostDeleteResponse = HostActionResponse &
  (
    | { removal?: "removed" }
    | { removal: "pending" | "failed"; message: string }
  );
export type HostRetryUpdateResponse = HostActionResponse;

export const hostPathsExistRequestSchema = pathsExistRequestSchema;

const hostPickFolderRequestSchema = z.strictObject({ clientHostId: nonEmpty });
export type HostPickFolderRequest = z.infer<typeof hostPickFolderRequestSchema>;

export const hostProviderCliInstallEventSchema = providerCliInstallEventSchema;

export const hostRoutes = {
  create: post("/hosts", { json: createMachineRequestSchema }).reply<
    Host,
    201
  >(),
  createJoinCode: post("/hosts/join-codes", {
    json: createHostJoinCodeRequestSchema,
  }).reply<CreateHostJoinCodeResponse, 201>(),
  list: get("/hosts", {
    query: z
      .object({ includeCreating: z.enum(["true", "false"]).optional() })
      .optional(),
  }).reply<Host[]>(),
  get: get("/hosts/:id").reply<Host & { connectMachineId: string | null }>(),
  enrollmentCommand: get(
    "/hosts/:id/enrollment-command",
  ).reply<HostEnrollmentCommandResponse>(),
  update: patch("/hosts/:id", { json: updateHostRequestSchema }).reply<Host>(),
  updatePermissionCeiling: patch("/hosts/:id/permission-ceiling", {
    json: z.strictObject({ maxPermissionMode: permissionModeSchema }),
  }).reply<Host>(),
  retryUpdate: post("/hosts/:id/retry-update").reply<HostRetryUpdateResponse>(),
  reconcile: post("/hosts/:id/reconcile").reply<Host, 202>(),
  suspend: post("/hosts/:id/suspend").reply<Host, 202>(),
  resume: post("/hosts/:id/resume").reply<Host, 202>(),
  retryCleanup: post("/hosts/:id/retry-cleanup").reply<HostActionResponse>(),
  forget: post("/hosts/:id/forget").reply<HostActionResponse>(),
  delete: del("/hosts/:id").reply<HostDeleteResponse>(),
  directory: get("/hosts/:id/directory", {
    query: hostDirectoryQuerySchema,
  }).reply<HostDirectoryListing>(),
  cloneDefaultPath: get("/hosts/:id/clone-default-path", {
    query: hostCloneDefaultPathQuerySchema,
  }).reply<HostCloneDefaultPathResponse>(),
  pathsExist: post("/hosts/:id/paths/exist", {
    json: hostPathsExistRequestSchema,
  }).reply<PathsExistResponse>(),
  pickFolder: post("/hosts/:id/pick-folder", {
    json: hostPickFolderRequestSchema,
  }).reply<PickFolderResponse>(),
  providerCliStatus: get(
    "/hosts/:id/provider-clis/status",
  ).reply<ProviderCliStatusResponse>(),
  providerCliInstall: post("/hosts/:id/provider-clis/install", {
    json: providerCliInstallRequestSchema,
  }).reply<ProviderCliInstallEvent, 200, "text">(),
};
