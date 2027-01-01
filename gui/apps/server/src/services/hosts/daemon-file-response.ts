import { Buffer } from "node:buffer";
import type {
  HostDaemonOnlineRpcResultByType,
  HostReadFileIfNoneMatch,
} from "@cloudroom/host-daemon-contract";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import {
  matchesIfRange,
  parseSingleByteRange,
  tryServeColocatedLocalFile,
  type LocalFileStreamOptions,
} from "./local-file-stream.js";
import { callHostRetryableOnlineRpc } from "./online-rpc.js";

type FileReadPayload = HostDaemonOnlineRpcResultByType["host.read_file"];
export type DaemonFileReadResult =
  | FileReadPayload
  | HostDaemonOnlineRpcResultByType["host.read_file_relative"];

const DAEMON_ERR_STATUS_MAP: Readonly<Record<string, 400 | 403 | 404 | 413>> = {
  ENOENT: 404,
  file_too_large: 413,
  invalid_path: 400,
  permission_denied: 403,
};

const SHA256_ETAG_PATTERN = /^"([a-f0-9]{64})"$/u;

function normalizeTag(rawTag: string): string {
  const trimmed = rawTag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

function parseIfNoneMatch(headerVal: string): {
  tags: string[];
  wildcard: boolean;
} {
  const cleaned = headerVal.trim();
  if (cleaned === "*") {
    return { tags: [], wildcard: true };
  }
  return {
    tags: cleaned.split(",").map(normalizeTag),
    wildcard: false,
  };
}

function buildDaemonIfNoneMatch(
  headerVal: string | undefined,
): HostReadFileIfNoneMatch | undefined {
  if (headerVal === undefined) {
    return undefined;
  }
  const parsed = parseIfNoneMatch(headerVal);
  if (parsed.wildcard) {
    return { kind: "any" };
  }
  const digests: string[] = [];
  for (const tag of parsed.tags) {
    const match = SHA256_ETAG_PATTERN.exec(tag);
    if (match?.[1]) {
      digests.push(match[1]);
    }
  }
  return digests.length > 0 ? { kind: "sha256", values: digests } : undefined;
}

export function requestMatchesEntityTag(
  headerVal: string | undefined,
  etag: string,
): boolean {
  if (headerVal === undefined) {
    return false;
  }
  const parsed = parseIfNoneMatch(headerVal);
  return parsed.wildcard || parsed.tags.includes(normalizeTag(etag));
}

export function requireDaemonFileContentResult(
  payload: FileReadPayload,
): Exclude<FileReadPayload, { notModified: true }> {
  if ("notModified" in payload) {
    throw new Error("Unconditional daemon file read returned not modified");
  }
  return payload;
}

// Repo, agent, and attachment files are untrusted: never let them run as the app's origin.
// PDFs stay unsandboxed so built-in PDF viewers keep working; nosniff stops them posing as HTML.
export function setUntrustedFileHeaders(hdrs: Headers): Headers {
  const mediaType = (hdrs.get("content-type") ?? "")
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/pdf" && !hdrs.has("content-security-policy")) {
    hdrs.set("content-security-policy", "sandbox allow-scripts");
  }
  hdrs.set("x-content-type-options", "nosniff");
  return hdrs;
}

export function createByteRangeResponse(
  bodyBytes: Uint8Array,
  opts: {
    etag?: string | undefined;
    headers: Headers;
    ifRange?: string | undefined;
    lastModified?: string | undefined;
    range?: string | undefined;
  },
): Response {
  const { headers } = opts;
  headers.set("accept-ranges", "bytes");
  const size = bodyBytes.byteLength;
  const range =
    opts.range !== undefined &&
    (opts.ifRange === undefined ||
      matchesIfRange(opts.ifRange, opts.etag ?? "", opts.lastModified))
      ? parseSingleByteRange(opts.range, size)
      : null;
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { headers, status: 416 });
  }
  if (range !== null) {
    const slice = bodyBytes.subarray(range.start, range.end + 1);
    headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
    headers.set("content-length", String(slice.byteLength));
    return new Response(slice as unknown as BodyInit, { headers, status: 206 });
  }
  headers.set("content-length", String(size));
  return new Response(bodyBytes as unknown as BodyInit, {
    headers,
    status: 200,
  });
}

export function createDaemonFileContentResponse(
  payload: DaemonFileReadResult,
  opts: {
    headers?: HeadersInit;
    ifNoneMatch?: string | undefined;
    ifRange?: string | undefined;
    range?: string | undefined;
  } = {},
): Response {
  const tag = `"${payload.sha256}"`;
  const hdrs = new Headers(opts.headers);
  if (!hdrs.has("content-type")) {
    hdrs.set("content-type", payload.mimeType ?? "application/octet-stream");
  }
  if (!hdrs.has("cache-control")) {
    hdrs.set("cache-control", "private, no-cache");
  }
  hdrs.set("etag", tag);
  const lastModified =
    payload.modifiedAtMs !== undefined
      ? new Date(payload.modifiedAtMs).toUTCString()
      : undefined;
  if (lastModified !== undefined) {
    hdrs.set("last-modified", lastModified);
  }
  setUntrustedFileHeaders(hdrs);

  const unchanged =
    "notModified" in payload || requestMatchesEntityTag(opts.ifNoneMatch, tag);
  if (unchanged) {
    return new Response(null, { headers: hdrs, status: 304 });
  }

  const encoding = payload.contentEncoding === "utf8" ? "utf8" : "base64";
  const bodyBytes = Buffer.from(payload.content, encoding);
  return createByteRangeResponse(bodyBytes, {
    etag: tag,
    headers: hdrs,
    ifRange: opts.ifRange,
    lastModified,
    range: opts.range,
  });
}

export function remapDaemonFileRouteError(caught: unknown): never {
  if (
    caught instanceof ApiError &&
    Object.hasOwn(DAEMON_ERR_STATUS_MAP, caught.body.code)
  ) {
    const httpStatus = DAEMON_ERR_STATUS_MAP[caught.body.code]!;
    throw new ApiError(
      httpStatus,
      caught.body.code,
      caught.body.message,
      caught.body.retryable,
    );
  }
  throw caught;
}

export async function serveDaemonFileContent(
  sessionDeps: LoggedWorkSessionDeps,
  req: {
    hostId: string;
    ifNoneMatch?: string | undefined;
    path: string;
    rootPath?: string;
    pinnedRoot?: boolean;
  },
  toResponse: (payload: DaemonFileReadResult) => Response,
  opts?: { directLocal?: LocalFileStreamOptions },
): Promise<Response> {
  if (opts?.directLocal) {
    const direct = await tryServeColocatedLocalFile(
      sessionDeps,
      req,
      opts.directLocal,
      { requestMatchesEntityTag, setUntrustedFileHeaders },
    );
    if (direct !== null) {
      return direct;
    }
  }

  const ifNoneMatch = buildDaemonIfNoneMatch(req.ifNoneMatch);
  const rpcCommand = {
    path: req.path,
    type: "host.read_file" as const,
    ...(req.rootPath !== undefined ? { rootPath: req.rootPath } : {}),
    ...(req.pinnedRoot === true ? { pinnedRoot: true as const } : {}),
    ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
  };

  try {
    const result = await callHostRetryableOnlineRpc(sessionDeps, {
      command: rpcCommand,
      hostId: req.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return toResponse(result);
  } catch (caught) {
    remapDaemonFileRouteError(caught);
  }
}
