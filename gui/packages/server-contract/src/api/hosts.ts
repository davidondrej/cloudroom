import { z } from "zod";
import { jsonValueSchema, permissionModeSchema } from "@cloudroom/domain";
import {
  pathsExistRequestSchema,
  providerCliInstallEventSchema,
  providerCliInstallRequestSchema,
  type PathsExistRequest,
  type PathsExistResponse,
  type PickFolderResponse,
  type ProviderCliInstallEvent,
  type ProviderCliInstallRequest,
  type ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract/local";

export const hostDirectoryQuerySchema = z.object({
  path: z.string().min(1).optional(),
  /** Folders anywhere under `path` whose names match, best first. Empty only warms the search. */
  search: z.string().max(200).optional(),
});
export type HostDirectoryQuery = z.infer<typeof hostDirectoryQuerySchema>;

export const hostDirectoryEntrySchema = z.object({
  kind: z.enum(["file", "directory"]),
  name: z.string(),
  path: z.string(),
  activityAt: z.number().optional(),
  git: z.enum(["repo", "worktree"]).optional(),
  /** The visible project that already uses this folder. */
  projectId: z.string().optional(),
});

export const hostDirectoryListingSchema = z.object({
  directory: z.string(),
  parent: z.string().nullable(),
  entries: z.array(hostDirectoryEntrySchema),
  roots: z.array(z.string()),
  /** The visible project that already uses `directory` itself. */
  projectId: z.string().optional(),
});
export type HostDirectoryListing = z.infer<typeof hostDirectoryListingSchema>;

export const hostCloneDefaultPathQuerySchema = z.object({
  projectId: z.string().min(1),
});
export type HostCloneDefaultPathQuery = z.infer<
  typeof hostCloneDefaultPathQuerySchema
>;

export const hostCloneDefaultPathResponseSchema = z
  .object({ path: z.string().min(1) })
  .strict();
export type HostCloneDefaultPathResponse = z.infer<
  typeof hostCloneDefaultPathResponseSchema
>;

export const createHostJoinCodeRequestSchema = z.object({}).strict();
export type CreateHostJoinCodeRequest = z.infer<
  typeof createHostJoinCodeRequestSchema
>;

export const createMachineRequestSchema = z
  .object({
    machineProviderId: z.string().min(1),
    inputs: jsonValueSchema.nullable(),
    key: z.string().min(1).optional(),
  })
  .strict();
export type CreateMachineRequest = z.infer<typeof createMachineRequestSchema>;

export const hostEnrollmentCommandResponseSchema = z
  .object({
    command: z.string().min(1),
    expiresAt: z.number().int().positive(),
  })
  .nullable();
export type HostEnrollmentCommandResponse = z.infer<
  typeof hostEnrollmentCommandResponseSchema
>;

export const createHostJoinCodeResponseSchema = z.object({
  joinCode: z.string().min(1),
  hostId: z.string().min(1),
  expiresAt: z.number().int().positive(),
});
export type CreateHostJoinCodeResponse = z.infer<
  typeof createHostJoinCodeResponseSchema
>;

export const updateHostRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
  })
  .strict();
export type UpdateHostRequest = z.infer<typeof updateHostRequestSchema>;

export const updateHostPermissionCeilingRequestSchema = z
  .object({
    maxPermissionMode: permissionModeSchema,
  })
  .strict();
export type UpdateHostPermissionCeilingRequest = z.infer<
  typeof updateHostPermissionCeilingRequestSchema
>;

export const hostActionResponseSchema = z
  .object({ ok: z.literal(true) })
  .strict();
export type HostActionResponse = z.infer<typeof hostActionResponseSchema>;

/** Older servers return only ok. */
export type HostDeleteResponse = HostActionResponse & (
  | { removal?: "removed" }
  | { removal: "pending" | "failed"; message: string }
);

export const hostRetryUpdateResponseSchema = hostActionResponseSchema;
export type HostRetryUpdateResponse = z.infer<
  typeof hostRetryUpdateResponseSchema
>;

export const hostPathsExistRequestSchema = pathsExistRequestSchema;
export type HostPathsExistRequest = PathsExistRequest;

export type HostPathsExistResponse = PathsExistResponse;

export const hostPickFolderRequestSchema = z
  .object({
    clientHostId: z.string().min(1),
  })
  .strict();
export type HostPickFolderRequest = z.infer<typeof hostPickFolderRequestSchema>;

export type HostPickFolderResponse = PickFolderResponse;

export type HostProviderCliStatusResponse = ProviderCliStatusResponse;

export const hostProviderCliInstallRequestSchema =
  providerCliInstallRequestSchema;
export type HostProviderCliInstallRequest = ProviderCliInstallRequest;

export const hostProviderCliInstallEventSchema = providerCliInstallEventSchema;
export type HostProviderCliInstallEvent = ProviderCliInstallEvent;

export const hostListQuerySchema = z.object({
  includeCreating: z.enum(["true", "false"]).optional(),
});
export type HostListQuery = z.input<typeof hostListQuerySchema>;
