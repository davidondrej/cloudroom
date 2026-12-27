import { hostPlatformSchema } from "@cloudroom/domain";
import { flag, nonEmpty, positive, text } from "@cloudroom/domain/shapes";
import type { Hono } from "hono";
import { hc } from "hono/client";
import { z } from "zod";
import type { Endpoint } from "./routes.js";

export { hostPlatformSchema, type HostPlatform } from "@cloudroom/domain";

export const HOST_DAEMON_PROTOCOL_VERSION = 250;
export const HOST_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
export const HOST_AUTH_FILE_NAME = "auth.json";
export const HOST_ID_FILE_NAME = "host-id";
export const DEFAULT_HOST_DAEMON_LOCAL_HEALTH_PATH = "/health";
export const DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST = "127.0.0.1";
export const DEFAULT_HOST_DAEMON_LOCAL_HEALTH_VALUE = "ok";
export const WORKSPACE_OPEN_TARGET_ICON_DATA_URL_MAX_LENGTH = 200_000;
export const PATHS_EXIST_MAX_PATHS = 200;

export const workspaceOpenTargetIdSchema = text.trim().min(1).max(200);
export type WorkspaceOpenTargetId = z.infer<typeof workspaceOpenTargetIdSchema>;

const capabilities = z.object({
  openDirectory: flag,
  openFile: flag,
  openFileAtLine: flag,
  openFileAtColumn: flag.optional(),
});

export const workspaceOpenTargetSchema = z.object({
  id: workspaceOpenTargetIdSchema,
  label: nonEmpty,
  kind: z
    .enum(["editor", "file-manager", "terminal", "default-app", "native-app"])
    .optional(),
  icon: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("builtin"),
        name: text.trim().min(1).max(100),
      }),
      z.strictObject({
        kind: z.literal("data-url"),
        dataUrl: text
          .trim()
          .startsWith("data:image/")
          .max(WORKSPACE_OPEN_TARGET_ICON_DATA_URL_MAX_LENGTH),
      }),
      z.strictObject({
        kind: z.literal("symbol"),
        name: z.enum(["default-app", "file-manager", "terminal", "app"]),
      }),
    ])
    .optional(),
  capabilities,
  remoteSshCapabilities: capabilities.optional(),
});
export type WorkspaceOpenTarget = z.infer<typeof workspaceOpenTargetSchema>;
export type WorkspaceOpenTargetCapabilities =
  WorkspaceOpenTarget["capabilities"];
export type WorkspaceOpenTargetKind = NonNullable<WorkspaceOpenTarget["kind"]>;
export type WorkspaceOpenTargetIcon = NonNullable<WorkspaceOpenTarget["icon"]>;

export const workspaceOpenTargetsResponseSchema = z.object({
  targets: z.array(workspaceOpenTargetSchema),
});

export const workspaceOpenTargetsQuerySchema = z.object({
  path: nonEmpty.optional(),
});
export type WorkspaceOpenTargetsQuery = z.infer<
  typeof workspaceOpenTargetsQuerySchema
>;

export const openInTargetRequestSchema = z.object({
  context: z
    .discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("local") }),
      z.strictObject({
        kind: z.literal("remote-ssh"),
        serverOrigin: z.url(),
        hostId: nonEmpty,
      }),
    ])
    .default({ kind: "local" }),
  columnNumber: positive.nullable().default(null),
  lineNumber: positive.nullable(),
  path: nonEmpty,
  targetId: workspaceOpenTargetIdSchema,
});
export type OpenInTargetRequest = z.infer<typeof openInTargetRequestSchema>;
export type OpenInTargetContext = OpenInTargetRequest["context"];

export const workspaceResolutionFailureSchema = z.strictObject({
  code: z.enum([
    "path_not_found",
    "not_git_repo",
    "workspace_type_mismatch",
    "permission_denied",
    "unknown_environment",
    "unknown",
  ]),
  workspacePath: nonEmpty,
  message: nonEmpty,
});
export type WorkspaceResolutionFailure = z.infer<
  typeof workspaceResolutionFailureSchema
>;
export const workspaceResolutionFailureCodeSchema =
  workspaceResolutionFailureSchema.shape.code;
export type WorkspaceResolutionFailureCode = WorkspaceResolutionFailure["code"];

export const pickFolderResponseSchema = z.object({ path: text.nullable() });
export type PickFolderResponse = z.infer<typeof pickFolderResponseSchema>;

export const pathsExistResponseSchema = z.object({
  existence: z.record(text, flag),
});
export type PathsExistResponse = z.infer<typeof pathsExistResponseSchema>;

const paths = z.array(nonEmpty).min(1).max(PATHS_EXIST_MAX_PATHS);
export const pathsExistRequestSchema = z.object({
  paths: paths.transform((all) => [...new Set(all)]),
});
export type PathsExistRequest = z.infer<typeof pathsExistRequestSchema>;

export const statusResponseSchema = z.object({
  hostId: nonEmpty,
  connected: flag,
  protocolVersion: positive,
  serverUrl: text,
  supportsNativeFolderPicker: flag,
  platform: hostPlatformSchema,
  /** Windows only: no Git for Windows on PATH. Cloudroom bundles Git only on macOS. */
  gitMissing: flag.optional(),
});
export type StatusResponse = z.infer<typeof statusResponseSchema>;

export const healthResponseSchema = nonEmpty;

export const providerCliInstallActionKindSchema = z.enum(["install", "update"]);
export type ProviderCliInstallActionKind = z.infer<
  typeof providerCliInstallActionKindSchema
>;

export const providerCliStatusResponseSchema = z.record(
  nonEmpty,
  z.object({
    /** Added by the server for an opted-in update on a persistent host. */
    autoUpdateState: z
      .enum(["queued", "updating", "retrying", "failed"])
      .optional(),
    displayName: nonEmpty,
    executableName: nonEmpty,
    executablePath: nonEmpty.nullable(),
    installed: flag,
    installSource: z.enum(["notInstalled", "npmGlobal", "external"]),
    currentVersion: nonEmpty.nullable(),
    latestVersion: nonEmpty.nullable(),
    minimumSupportedVersion: nonEmpty.nullable(),
    npmPackageName: nonEmpty.nullable(),
    npmGlobalPackageVersion: nonEmpty.nullable(),
    installAction: z
      .object({
        kind: providerCliInstallActionKindSchema,
        label: z.enum(["Install", "Update"]),
        command: nonEmpty,
      })
      .nullable(),
    needsUpdate: flag,
    versionUnsupported: flag,
  }),
);
export type ProviderCliStatusResponse = z.infer<
  typeof providerCliStatusResponseSchema
>;
export type ProviderCliKey = keyof ProviderCliStatusResponse;
export type ProviderCliStatus = ProviderCliStatusResponse[ProviderCliKey];
export type ProviderCliInstallAction = NonNullable<
  ProviderCliStatus["installAction"]
>;

export const providerCliInstallRequestSchema = z.object({
  provider: nonEmpty,
  actionKind: providerCliInstallActionKindSchema,
});
export type ProviderCliInstallRequest = z.infer<
  typeof providerCliInstallRequestSchema
>;

const installCompletedSchema = z.object({
  type: z.literal("completed"),
  provider: nonEmpty,
  exitCode: z.number().int().nullable(),
  signal: nonEmpty.nullable(),
  success: flag,
});
export type ProviderCliInstallCompletedEvent = z.infer<
  typeof installCompletedSchema
>;

export const providerCliInstallEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("started"),
    provider: nonEmpty,
    command: nonEmpty,
  }),
  z.object({
    type: z.literal("output"),
    provider: nonEmpty,
    stream: z.enum(["stdout", "stderr"]),
    text,
  }),
  installCompletedSchema,
  z.object({
    type: z.literal("error"),
    provider: nonEmpty,
    message: nonEmpty,
    code: nonEmpty.optional(),
    targetVersion: nonEmpty.nullish(),
    actualVersion: nonEmpty.nullish(),
    installed: flag.optional(),
  }),
]);
export type ProviderCliInstallEvent = z.infer<
  typeof providerCliInstallEventSchema
>;

const auth = z.strictObject({ hostId: nonEmpty, hostKey: text.trim().min(1) });
export const hostAuthStateSchema = z.union([
  auth,
  // Two more fields may be in the file. They are dropped.
  auth
    .extend({
      hostType: z.literal("persistent").optional(),
      serverUrl: z.unknown().optional(),
    })
    .transform(({ hostType, serverUrl, ...current }) => current),
]);
export type HostAuthState = z.infer<typeof hostAuthStateSchema>;

export type HostDaemonLocalSchema = {
  [DEFAULT_HOST_DAEMON_LOCAL_HEALTH_PATH]: {
    $get: Endpoint<{}, z.infer<typeof healthResponseSchema>>;
  };
  "/workspace-open-targets": {
    $get: Endpoint<
      { query?: WorkspaceOpenTargetsQuery },
      z.infer<typeof workspaceOpenTargetsResponseSchema>
    >;
  };
  "/open-in-target": {
    $post: Endpoint<{ json: OpenInTargetRequest }, Record<string, never>>;
  };
  "/status": { $get: Endpoint<{}, StatusResponse> };
};

export function createHostDaemonLocalClient(
  baseUrl: string,
  headers?: Record<string, string>,
) {
  return hc<Hono<{}, HostDaemonLocalSchema>>(baseUrl.replace(/\/$/, ""), {
    headers,
  });
}

export function normalizeServerUrl(serverUrl: string): string {
  const parsed = new URL(serverUrl);
  if (parsed.hostname === "localhost") parsed.hostname = "127.0.0.1";
  return parsed.href.replace(/\/$/, "");
}
