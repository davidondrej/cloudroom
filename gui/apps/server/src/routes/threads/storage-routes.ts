import { lookupMimeType } from "@cloudroom/config/mime-types";
import { LEGACY_CHAT_FILE_COPIES_FOLDER } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { createHash } from "node:crypto";
import path from "node:path";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { isCloudThread } from "../../services/cloudroom/commands.js";
import {
  cloudFile,
  cloudFilesExist,
} from "../../services/cloudroom/teleport-local.js";
import {
  createByteRangeResponse,
  createDaemonFileContentResponse,
  remapDaemonFileRouteError,
  requestMatchesEntityTag,
  serveDaemonFileContent,
  setUntrustedFileHeaders,
  type DaemonFileReadResult,
} from "../../services/hosts/daemon-file-response.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import {
  requireEnvironment,
  requirePublicThread,
  requireReadyEnvironment,
} from "../../services/lib/entity-lookup.js";
import {
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../../services/lib/lifecycle-api-errors.js";
import {
  listChatFileCopies,
  requireThreadStoragePath,
} from "../../services/threads/thread-storage.js";
import type {
  AppDeps,
  LoggedWorkSessionDeps,
  WorkSessionDeps,
} from "../../types.js";
import { parseFileListLimit } from "../file-list-query.js";
import { parsePathKindInclusion } from "../path-list-inclusion.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
} from "../path-list-policy.js";
import { parseSafeRelativeRoutePath } from "../relative-route-path.js";

const HTML_PREVIEW_BYTE_LIMIT = 5 * 1024 * 1024;
const HTML_PREVIEW_CSP = "sandbox allow-scripts";
const HTML_PREVIEW_CONTENT_TYPE = "text/html; charset=utf-8";

interface RawPreviewHeaders {
  ifNoneMatch?: string;
  ifRange?: string;
  range?: string;
}

function readConditionalHeaders(context: {
  req: { header(name: string): string | undefined; method: string };
}): RawPreviewHeaders {
  const isGet = context.req.method === "GET";
  return {
    ifNoneMatch: context.req.header("if-none-match"),
    ifRange: isGet ? context.req.header("if-range") : undefined,
    range: isGet ? context.req.header("range") : undefined,
  };
}

function assertSafeStorageQueryPath(filePath: string): void {
  if (
    filePath.startsWith("/") ||
    filePath.split("/").includes("..") ||
    filePath.split("\\").includes("..")
  ) {
    throw new ApiError(400, "invalid_request", "Invalid file path");
  }
}

function isHtmlFilePath(relativePath: string): boolean {
  return relativePath.toLowerCase().endsWith(".html");
}

function buildPreviewResponse(
  result: DaemonFileReadResult,
  relativePath: string,
  conditional: RawPreviewHeaders,
): Response {
  const html = isHtmlFilePath(relativePath);
  if (html && result.sizeBytes > HTML_PREVIEW_BYTE_LIMIT) {
    throw new ApiError(
      413,
      "file_too_large",
      "HTML preview exceeds the 5 MB limit",
      false,
    );
  }

  const headers = new Headers({ "x-content-type-options": "nosniff" });
  if (html) {
    headers.set("cache-control", "no-store");
    headers.set("content-security-policy", HTML_PREVIEW_CSP);
    headers.set("content-type", HTML_PREVIEW_CONTENT_TYPE);
  }
  return createDaemonFileContentResponse(result, {
    headers,
    ...(html
      ? {}
      : {
          ifNoneMatch: conditional.ifNoneMatch,
          ifRange: conditional.ifRange,
          range: conditional.range,
        }),
  });
}

async function resolveStorageLocation(
  deps: WorkSessionDeps,
  threadId: string,
): Promise<{ hostId: string; storagePath: string }> {
  const thread = requirePublicThread(deps.db, threadId);
  if (!thread.environmentId) {
    throwThreadEnvironmentUnavailable(
      threadEnvironmentUnavailableDetails("never_attached", null),
    );
  }
  const env = requireEnvironment(deps.db, thread.environmentId);
  const storagePath = await requireThreadStoragePath(deps, {
    hostId: env.hostId,
    threadId: thread.id,
  });
  return { hostId: env.hostId, storagePath };
}

async function serveScopedRawFile(
  deps: LoggedWorkSessionDeps,
  args: {
    headers: RawPreviewHeaders;
    hostId: string;
    relativePath: string;
    rootPath: string;
  },
): Promise<Response> {
  const { relativePath } = args;
  const html = isHtmlFilePath(relativePath);

  return serveDaemonFileContent(
    deps,
    {
      hostId: args.hostId,
      path: path.join(args.rootPath, relativePath),
      rootPath: args.rootPath,
      ...(!html ? { ifNoneMatch: args.headers.ifNoneMatch } : {}),
    },
    (result) => buildPreviewResponse(result, relativePath, args.headers),
    html
      ? undefined
      : {
          directLocal: {
            ifRange: args.headers.ifRange,
            range: args.headers.range,
          },
        },
  );
}

const STORAGE_EXCLUDED_NAMES = [
  ...DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  LEGACY_CHAT_FILE_COPIES_FOLDER,
];

export function registerThreadStorageAndFileRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;

  router.get(endpoints.worktreeFile, async (context) => {
    const { relativePath } = parseSafeRelativeRoutePath(
      context.req.param("filePath"),
    );
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (!thread.environmentId) {
      throw new ApiError(409, "invalid_request", "Thread has no environment");
    }
    const env = requireReadyEnvironment(deps.db, thread.environmentId);
    return serveScopedRawFile(deps, {
      headers: readConditionalHeaders(context),
      hostId: env.hostId,
      relativePath,
      rootPath: env.path,
    });
  });

  router.get(endpoints.storageFiles, async (context, query) => {
    const location = await resolveStorageLocation(
      deps,
      context.req.param("id"),
    );
    const limit = parseFileListLimit(query.limit);

    try {
      const listed = await callHostRetryableOnlineRpc(deps, {
        command: {
          excludeNames: STORAGE_EXCLUDED_NAMES,
          includeHidden: THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
          limit,
          path: location.storagePath,
          respectGitIgnore: false,
          type: "host.list_files",
          ...(query.query ? { query: query.query } : {}),
        },
        hostId: location.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      return context.json({
        files: listed.files,
        storageRootPath: location.storagePath,
        truncated: listed.truncated,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        return context.json({
          files: [],
          storageRootPath: location.storagePath,
          truncated: false,
        });
      }
      throw error;
    }
  });

  router.get(endpoints.storageLocation, async (context) => {
    const location = await resolveStorageLocation(
      deps,
      context.req.param("id"),
    );
    return context.json({
      hostId: location.hostId,
      storageRootPath: location.storagePath,
    });
  });

  router.get(endpoints.storageFile, async (context) => {
    const { relativePath } = parseSafeRelativeRoutePath(
      context.req.param("filePath"),
    );
    const location = await resolveStorageLocation(
      deps,
      context.req.param("id"),
    );
    return serveScopedRawFile(deps, {
      headers: readConditionalHeaders(context),
      hostId: location.hostId,
      relativePath,
      rootPath: location.storagePath,
    });
  });

  router.get(endpoints.storagePaths, async (context, query) => {
    const location = await resolveStorageLocation(
      deps,
      context.req.param("id"),
    );
    const limit = parseFileListLimit(query.limit);
    const inclusion = parsePathKindInclusion({
      includeDirectories: query.includeDirectories,
      includeFiles: query.includeFiles,
    });

    try {
      const listed = await callHostRetryableOnlineRpc(deps, {
        command: {
          excludeNames: STORAGE_EXCLUDED_NAMES,
          includeDirectories: inclusion.includeDirectories,
          includeFiles: inclusion.includeFiles,
          includeHidden: THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
          limit,
          path: location.storagePath,
          respectGitIgnore: false,
          type: "host.list_paths",
          ...(query.query ? { query: query.query } : {}),
        },
        hostId: location.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      return context.json({
        paths: listed.paths,
        storageRootPath: location.storagePath,
        truncated: listed.truncated,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        return context.json({
          paths: [],
          storageRootPath: location.storagePath,
          truncated: false,
        });
      }
      throw error;
    }
  });

  router.get(endpoints.storageContent, async (context, query) => {
    assertSafeStorageQueryPath(query.path);
    const location = await resolveStorageLocation(
      deps,
      context.req.param("id"),
    );
    const conditional = readConditionalHeaders(context);

    return serveDaemonFileContent(
      deps,
      {
        hostId: location.hostId,
        ifNoneMatch: conditional.ifNoneMatch,
        path: path.join(location.storagePath, query.path),
        rootPath: location.storagePath,
      },
      (result) =>
        createDaemonFileContentResponse(result, {
          ifNoneMatch: conditional.ifNoneMatch,
          ifRange: conditional.ifRange,
          range: conditional.range,
        }),
      {
        directLocal: {
          ifRange: conditional.ifRange,
          range: conditional.range,
        },
      },
    );
  });

  router.post(endpoints.hostFilesExist, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      return context.json({
        existence: await cloudFilesExist(deps, thread.id, payload.paths),
      });
    }
    if (!thread.environmentId) {
      return context.json({ existence: {} });
    }
    const env = requireEnvironment(deps.db, thread.environmentId);
    return context.json(
      await callHostRetryableOnlineRpc(deps, {
        command: { paths: payload.paths, type: "host.paths_exist" },
        hostId: env.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
      }),
    );
  });

  router.get(endpoints.hostFileMetadata, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread) || !thread.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }
    const env = requireEnvironment(deps.db, thread.environmentId);
    const metadata = await callHostRetryableOnlineRpc(deps, {
      command: { path: query.path, type: "host.file_metadata" },
      hostId: env.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    }).catch(remapDaemonFileRouteError);
    return context.json(metadata);
  });

  router.get(endpoints.hostFileContent, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const conditional = readConditionalHeaders(context);
    if (isCloudThread(thread)) {
      const rawBytes = await cloudFile(
        deps,
        thread.id,
        query.path,
        conditional.ifRange ? { ifRange: conditional.ifRange } : undefined,
      );
      const etag = `"${createHash("sha256").update(rawBytes).digest("hex")}"`;
      const headers = setUntrustedFileHeaders(
        new Headers({
          "cache-control": "private, no-cache",
          "content-type":
            lookupMimeType(query.path) || "application/octet-stream",
          etag,
        }),
      );
      if (requestMatchesEntityTag(conditional.ifNoneMatch, etag)) {
        return new Response(null, { headers, status: 304 });
      }
      return createByteRangeResponse(rawBytes, {
        etag,
        headers,
        ifRange: conditional.ifRange,
        range: conditional.range,
      });
    }
    if (!thread.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }

    const env = requireEnvironment(deps.db, thread.environmentId);
    const serveHostFile = (target: { path: string; rootPath?: string }) =>
      serveDaemonFileContent(
        deps,
        {
          hostId: env.hostId,
          ifNoneMatch: conditional.ifNoneMatch,
          ...target,
        },
        (result) =>
          createDaemonFileContentResponse(result, {
            ifNoneMatch: conditional.ifNoneMatch,
            ifRange: conditional.ifRange,
            range: conditional.range,
          }),
        {
          directLocal: {
            ifRange: conditional.ifRange,
            range: conditional.range,
          },
        },
      );

    try {
      return await serveHostFile({ path: query.path });
    } catch (primaryError) {
      if (!(primaryError instanceof ApiError) || primaryError.status !== 404) {
        throw primaryError;
      }
      // Fall back to copies saved in thread storage when the original file is gone.
      const savedCopies = await listChatFileCopies(deps, {
        hostId: env.hostId,
        path: query.path,
        thread,
      }).catch(() => []);
      for (const copy of savedCopies) {
        try {
          return await serveHostFile(copy);
        } catch (copyError) {
          if (!(copyError instanceof ApiError) || copyError.status !== 404) {
            break;
          }
        }
      }
      throw primaryError;
    }
  });
}
