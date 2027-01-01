import { lookupMimeType } from "@cloudroom/config/mime-types";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import { isCloudThread } from "../../services/cloudroom/commands.js";
import { cloudFile } from "../../services/cloudroom/teleport-local.js";
import {
  createDaemonFileContentResponse,
  remapDaemonFileRouteError,
  serveDaemonFileContent,
  type DaemonFileReadResult,
} from "../../services/hosts/daemon-file-response.js";
import {
  isColocatedPrimaryHost,
  resolveLocalReadRoot,
} from "../../services/hosts/local-file-stream.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import {
  requirePublicThread,
  resolveThreadEnvironment,
} from "../../services/lib/entity-lookup.js";
import type { AppDeps } from "../../types.js";

const HTML_PREVIEW_BYTE_LIMIT = 5 * 1024 * 1024;
const PREVIEW_LEASE_TTL_MS = 10 * 60 * 1000;
const HTML_SANDBOX_CSP = "sandbox allow-scripts";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";

interface ActivePreviewLease {
  expiresAtMs: number;
  hostId: string;
  rootPath: string;
}

function usesWindowsFlavor(candidate: string): boolean {
  return path.win32.isAbsolute(candidate) && !path.posix.isAbsolute(candidate);
}

function isAbsoluteAnyPlatform(candidate: string): boolean {
  return path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate);
}

function isHtmlMediaType(mime: string | null | undefined): boolean {
  return mime?.split(";")[0]?.trim().toLowerCase() === "text/html";
}

function assertPreviewableHtml(
  result: Pick<DaemonFileReadResult, "mimeType" | "contentEncoding" | "sizeBytes">,
): void {
  if (!isHtmlMediaType(result.mimeType) || result.contentEncoding !== "utf8") {
    throw new ApiError(
      415,
      "unsupported_media_type",
      "HTML preview only supports text/html files",
      false,
    );
  }
  if (result.sizeBytes > HTML_PREVIEW_BYTE_LIMIT) {
    throw new ApiError(
      413,
      "file_too_large",
      "HTML preview exceeds the 5 MB limit",
      false,
    );
  }
}

function applyHtmlPreviewSecurityHeaders(headers = new Headers()): Headers {
  headers.set("cache-control", "no-store");
  headers.set("content-security-policy", HTML_SANDBOX_CSP);
  headers.set("content-type", HTML_CONTENT_TYPE);
  headers.set("x-content-type-options", "nosniff");
  return headers;
}

class FilePreviewLeaseStore {
  private readonly records = new Map<string, ActivePreviewLease>();

  create(args: { hostId: string; rootPath: string; ttlMs?: number }) {
    const now = Date.now();
    for (const [leaseId, record] of this.records) {
      if (record.expiresAtMs <= now) {
        this.records.delete(leaseId);
      }
    }
    const id = randomUUID();
    const expiresAtMs = now + (args.ttlMs ?? PREVIEW_LEASE_TTL_MS);
    const normalizedRoot = usesWindowsFlavor(args.rootPath)
      ? path.win32.normalize(args.rootPath)
      : path.posix.normalize(args.rootPath);
    this.records.set(id, {
      expiresAtMs,
      hostId: args.hostId,
      rootPath: normalizedRoot,
    });
    return {
      baseUrl: `/api/v1/file-previews/${encodeURIComponent(id)}`,
      expiresAtMs,
    };
  }

  requireValid(leaseId: string): ActivePreviewLease {
    const record = this.records.get(leaseId);
    if (!record || record.expiresAtMs <= Date.now()) {
      this.records.delete(leaseId);
      throw new ApiError(404, "not_found", "File preview expired", false);
    }
    return record;
  }
}

export function registerFilePreviewRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
  resolveHostId: (requested: string | undefined) => string,
): void {
  const leases = new FilePreviewLeaseStore();

  router.get(publicApiRoutes.threads.rawFile, async (context, query) => {
    const rawPath = query.path;
    if (rawPath.includes("\0") || !path.isAbsolute(rawPath)) {
      throw new ApiError(400, "invalid_path", "Invalid file path", false);
    }
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const cloud = isCloudThread(thread);
    // Keep the sandbox path as-is on Windows, just like host-files/content.
    const resolvedPath = cloud ? rawPath : path.resolve(rawPath);
    const mimeType = lookupMimeType(resolvedPath) || undefined;
    if (!isHtmlMediaType(mimeType)) {
      throw new ApiError(
        415,
        "unsupported_media_type",
        "HTML preview only supports text/html files",
        false,
      );
    }
    if (cloud) {
      const bytes = await cloudFile(deps, thread.id, resolvedPath).catch(
        (error: unknown) => {
          if (error instanceof ApiError && error.body.code === "cloud_file_unavailable") {
            throw new ApiError(error.status, error.body.code, "Could not read the HTML file from the cloud.");
          }
          throw error;
        },
      );
      assertPreviewableHtml({
        mimeType,
        contentEncoding: isUtf8(bytes) ? "utf8" : "base64",
        sizeBytes: bytes.length,
      });
      return new Response(new Uint8Array(bytes), {
        headers: applyHtmlPreviewSecurityHeaders(),
      });
    }
    const { environment } = resolveThreadEnvironment(deps.db, thread);
    return serveDaemonFileContent(
      deps,
      { hostId: environment.hostId, path: resolvedPath },
      (result) => {
        assertPreviewableHtml(result);
        return createDaemonFileContentResponse(result, {
          headers: applyHtmlPreviewSecurityHeaders(),
        });
      },
    );
  });

  // The lease's folder is the real path of the one the user opened, resolved once now. Its reads take any local
  // caller and run outside every sandbox, in a folder an agent can write, so a link swapped in above it later must not
  // move it (pinnedRoot below; docs/scopes/security.md).
  router.post(publicApiRoutes.files.createPreview, async (context, payload) => {
    const hostId = resolveHostId(payload.hostId);
    if (!isAbsoluteAnyPlatform(payload.rootPath)) {
      throw new ApiError(
        400,
        "invalid_path",
        "rootPath must be absolute",
        false,
      );
    }
    const rootPath = isColocatedPrimaryHost(deps, hostId)
      ? await resolveLocalReadRoot(payload.rootPath, payload.rootPath)
      : (
          await callHostRetryableOnlineRpc(deps, {
            command: { type: "host.real_folder", path: payload.rootPath },
            hostId,
            timeoutMs: COMMAND_TIMEOUT_MS,
          }).catch(remapDaemonFileRouteError)
        ).path;
    return context.json(
      leases.create({ hostId, rootPath, ttlMs: payload.ttlMs }),
    );
  });

  router.get(publicApiRoutes.filePreviews.content, async (context) => {
    const lease = leases.requireValid(context.req.param("id"));
    const relative = context.req.param("filePath").replace(/\\/g, "/");
    const segments = relative.split("/");
    if (
      relative.startsWith("/") ||
      segments.some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      throw new ApiError(400, "invalid_path", "Invalid preview path", false);
    }

    const joined = usesWindowsFlavor(lease.rootPath)
      ? path.win32.join(lease.rootPath, ...segments)
      : path.posix.join(lease.rootPath, ...segments);
    const htmlRequested = isHtmlMediaType(lookupMimeType(relative) || null);
    const isGet = context.req.method === "GET";
    const ifNoneMatch = context.req.header("if-none-match");
    const ifRange = isGet ? context.req.header("if-range") : undefined;
    const range = isGet ? context.req.header("range") : undefined;

    return serveDaemonFileContent(
      deps,
      {
        hostId: lease.hostId,
        path: joined,
        rootPath: lease.rootPath,
        pinnedRoot: true,
        ...(!htmlRequested ? { ifNoneMatch } : {}),
      },
      (result) => {
        const headers = new Headers({ "x-content-type-options": "nosniff" });
        const htmlContent = isHtmlMediaType(result.mimeType);
        if (htmlContent) {
          assertPreviewableHtml(result);
          applyHtmlPreviewSecurityHeaders(headers);
        }
        return createDaemonFileContentResponse(result, {
          headers,
          ...(htmlContent ? {} : { ifNoneMatch, ifRange, range }),
        });
      },
      htmlRequested
        ? undefined
        : {
            directLocal: {
              ifRange,
              range,
            },
          },
    );
  });
}
