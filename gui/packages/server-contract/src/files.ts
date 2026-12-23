import {
  FILE_LIST_EXCLUDE_NAME_MAX_LENGTH,
  FILE_LIST_EXCLUDE_NAMES_MAX,
  FILE_LIST_LIMIT_MAX,
} from "@cloudroom/domain";
import {
  count,
  flag,
  nonEmpty,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import type { HostDaemonOnlineRpcResultByType } from "@cloudroom/host-daemon-contract";
import { z } from "zod";
import { get, post } from "@cloudroom/host-daemon-contract/routes";

const hostId = nonEmpty.optional();
const target = { hostId, path: nonEmpty, rootPath: nonEmpty.optional() };
const listTarget = {
  hostId,
  path: nonEmpty,
  query: text.optional(),
  limit: positive.max(FILE_LIST_LIMIT_MAX).optional(),
};
const listFilters = {
  includeHidden: flag.optional(),
  excludeNames: z
    .array(nonEmpty.max(FILE_LIST_EXCLUDE_NAME_MAX_LENGTH))
    .max(FILE_LIST_EXCLUDE_NAMES_MAX)
    .optional(),
};

const hostFileWriteRequestSchema = z.strictObject({
  ...target,
  content: text,
  contentEncoding: z.enum(["utf8", "base64"]).optional(),
  createParents: flag.optional(),
  expectedSha256: text.nullable().optional(),
  mode: count.max(0o777).optional(),
});
const hostMkdirRequestSchema = z.strictObject({
  ...target,
  recursive: flag.optional(),
});
export interface CreateFilePreviewResponse {
  baseUrl: string;
  expiresAtMs: number;
}

type Results = HostDaemonOnlineRpcResultByType;
export type HostFileReadResponse = Exclude<
  Results["host.read_file"],
  { notModified: true }
>;
export type HostFileMetadataResponse = Results["host.file_metadata"];
export type HostFileWriteResponse = Results["host.write_file"];
export type HostFileListResponse = Results["host.list_files"];
export type HostPathListResponse = Results["host.list_paths"];
export type HostMkdirResponse = Results["host.mkdir"];
export type HostMovePathResponse = Results["host.move_path"];
export type HostRemovePathResponse = Results["host.remove_path"];

export const fileRoutes = {
  read: post("/files/read", {
    json: z.strictObject(target),
  }).reply<HostFileReadResponse>(),
  write: post("/files/write", {
    json: hostFileWriteRequestSchema,
  }).reply<HostFileWriteResponse>(),
  list: post("/files/list", {
    json: z.strictObject({ ...listTarget, ...listFilters }),
  }).reply<HostFileListResponse>(),
  listPaths: post("/files/paths", {
    json: z.strictObject({
      ...listTarget,
      includeFiles: flag,
      includeDirectories: flag,
      ...listFilters,
    }),
  }).reply<HostPathListResponse>(),
  mkdir: post("/files/mkdir", {
    json: hostMkdirRequestSchema,
  }).reply<HostMkdirResponse>(),
  move: post("/files/move", {
    json: z.strictObject({
      hostId,
      sourcePath: nonEmpty,
      destinationPath: nonEmpty,
      rootPath: nonEmpty.optional(),
    }),
  }).reply<HostMovePathResponse>(),
  remove: post("/files/remove", {
    json: hostMkdirRequestSchema,
  }).reply<HostRemovePathResponse>(),
  createPreview: post("/files/previews", {
    json: z.strictObject({
      hostId,
      rootPath: nonEmpty,
      ttlMs: z.number().int().min(60_000).max(3_600_000).optional(),
    }),
  }).reply<CreateFilePreviewResponse>(),
};

export const filePreviewRoutes = {
  content: get("/file-previews/:id/:filePath{.+}").reply<
    Uint8Array,
    200,
    "binary"
  >(),
};
