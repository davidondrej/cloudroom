import { isUtf8 } from "node:buffer";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import { getHost } from "@cloudroom/db";
import { isWindowsNetworkOrDevicePath } from "@cloudroom/domain";
import {
  isPathWithinDirectory,
  openFileWithoutLinks,
  readHandleBytes,
} from "@cloudroom/process-utils";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { findHostDataDir } from "../lib/entity-lookup.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";
import { readPrimaryHostIdFromDataDir } from "./primary-host.js";

const OCTET_STREAM_MIME_TYPE = "application/octet-stream";
const REVALIDATE_CACHE_CONTROL = "private, no-cache";
const NON_MEDIA_FILE_SIZE_LIMIT_BYTES = 50 * 1024 * 1024;
const UTF8_PROBE_MAX_BYTES = 25 * 1024 * 1024;

export interface LocalFileStreamOptions {
  headers?: HeadersInit;
  ifRange?: string | undefined;
  includeContentEncodingHeader?: boolean;
  range?: string | undefined;
}

interface LocalFileTarget {
  hostId: string;
  ifNoneMatch?: string | undefined;
  path: string;
  rootPath?: string;
  /** `rootPath` is a real path fixed earlier (a preview lease): refuse when a link now leads anywhere along it. */
  pinnedRoot?: boolean;
}

interface LocalFileResponseHelpers {
  requestMatchesEntityTag: (
    ifNoneMatch: string | undefined,
    entityTag: string,
  ) => boolean;
  setUntrustedFileHeaders: (headers: Headers) => Headers;
}

function mapFsError(error: unknown, shownPath: string): never {
  if (isFsErrorWithCode(error, "ENOENT") || isFsErrorWithCode(error, "ENOTDIR")) {
    throw new ApiError(404, "ENOENT", `Path does not exist: ${shownPath}`, false);
  }
  if (isFsErrorWithCode(error, "EPERM") || isFsErrorWithCode(error, "EACCES")) {
    const message =
      process.platform === "darwin" && error.code === "EPERM"
        ? "macOS blocked Cloudroom from reading this folder. Quit and reopen Cloudroom; if it keeps happening, check Cloudroom's access in System Settings > Privacy & Security."
        : error.message;
    throw new ApiError(403, "permission_denied", message, false);
  }
  throw error;
}

function normalizeLocalPath(filePath: string): string {
  return process.platform === "win32" && /^\/[A-Za-z]:[\\/]/u.test(filePath)
    ? filePath.slice(1)
    : filePath;
}

function assertValidLocalPath(filePath: string, label: string): void {
  if (filePath.includes("\0") || !path.isAbsolute(filePath)) {
    throw new ApiError(400, "invalid_path", `${label} must be absolute`, false);
  }
  if (process.platform === "win32" && isWindowsNetworkOrDevicePath(filePath)) {
    throw new ApiError(
      400,
      "invalid_path",
      "Network paths are not supported",
      false,
    );
  }
}

export function isColocatedPrimaryHost(
  deps: Pick<LoggedWorkSessionDeps, "config" | "db" | "hub">,
  hostId: string,
): boolean {
  if (
    readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir }) !== hostId
  ) {
    return false;
  }
  const host = getHost(deps.db, hostId);
  if (host === null || host.phase !== "active") {
    return false;
  }
  const hostDataDir = findHostDataDir(deps, hostId);
  return (
    hostDataDir !== null &&
    path.resolve(hostDataDir) === path.resolve(deps.config.dataDir)
  );
}

/** The real path of a read root on this machine: a folder that is not a link itself. `pinned`: `rootPath` is a real
 *  path fixed earlier, and must still be one. */
export async function resolveLocalReadRoot(
  rootPath: string,
  shownPath: string,
  pinned = false,
): Promise<string> {
  const normalizedRoot = normalizeLocalPath(rootPath);
  assertValidLocalPath(normalizedRoot, "rootPath");
  const rootInfo = await lstat(normalizedRoot).catch((error: unknown) =>
    mapFsError(error, shownPath),
  );
  if (rootInfo.isSymbolicLink()) {
    throw new ApiError(
      400,
      "invalid_path",
      `Root path "${rootPath}" must not be a symlink`,
      false,
    );
  }
  if (!rootInfo.isDirectory()) {
    throw new ApiError(
      400,
      "invalid_path",
      `Root path "${rootPath}" is not a directory`,
      false,
    );
  }
  const realRoot = await realpath(normalizedRoot).catch((error: unknown) =>
    mapFsError(error, shownPath),
  );
  if (pinned && realRoot !== normalizedRoot) {
    throw new ApiError(
      400,
      "invalid_path",
      `Root path "${rootPath}" changed: a link now leads somewhere along it`,
      false,
    );
  }
  return realRoot;
}

function escapesRoot(shownPath: string): ApiError {
  return new ApiError(
    400,
    "invalid_path",
    `Path "${shownPath}" escapes read root`,
    false,
  );
}

// An agent can write the folder a root names and swap a link in at any moment, while this read runs outside every
// sandbox (docs/scopes/security.md). So the real path is checked once, then opened once with no link anywhere in it:
// a link swapped in after the check fails the open. A link inside the root that stays inside still works, as the
// real path is what gets opened. Only a regular file with one name: a hard link can be a file the agent may not read.
async function openRootedLocalFile(
  filePath: string,
  shownPath: string,
  rootPath: string,
  pinnedRoot: boolean,
): Promise<FileHandle> {
  const realRoot = await resolveLocalReadRoot(rootPath, shownPath, pinnedRoot);
  const realTarget = await realpath(filePath).catch((error: unknown) =>
    mapFsError(error, shownPath),
  );
  if (!isPathWithinDirectory(realRoot, realTarget)) {
    throw escapesRoot(shownPath);
  }
  const opened =
    realTarget === realRoot
      ? ({ skipped: "folder" } as const)
      : await openFileWithoutLinks(
          realRoot,
          path.relative(realRoot, realTarget),
        ).catch((error: unknown) => mapFsError(error, shownPath));
  if ("handle" in opened) return opened.handle;
  switch (opened.skipped) {
    case "missing":
      throw new ApiError(404, "ENOENT", `Path does not exist: ${shownPath}`, false);
    case "folder":
      throw new ApiError(400, "invalid_path", "Path is a directory, not a file", false);
    case "not_a_file":
      throw new ApiError(400, "invalid_path", "Path is not a regular file", false);
    case "many_names":
      throw new ApiError(
        400,
        "invalid_path",
        `Path "${shownPath}" has more than one name (a hard link)`,
        false,
      );
    default:
      throw escapesRoot(shownPath);
  }
}

/** A path with no root: nothing to stay inside, so it is opened by path, after its type is checked so a FIFO or
 *  device never blocks. */
async function openUnrootedLocalFile(
  filePath: string,
  shownPath: string,
): Promise<FileHandle> {
  const preOpenStat = await stat(filePath).catch((error: unknown) =>
    mapFsError(error, shownPath),
  );
  if (preOpenStat.isDirectory()) {
    throw new ApiError(400, "invalid_path", "Path is a directory, not a file", false);
  }
  if (!preOpenStat.isFile()) {
    throw new ApiError(400, "invalid_path", "Path is not a regular file", false);
  }
  return open(filePath, "r").catch((error: unknown) =>
    mapFsError(error, shownPath),
  );
}

function isKnownBinaryMediaMimeType(mimeType: string): boolean {
  return (
    (mimeType.startsWith("image/") && mimeType !== "image/svg+xml") ||
    mimeType.startsWith("video/") ||
    mimeType.startsWith("audio/")
  );
}

export function matchesIfRange(
  ifRange: string | undefined,
  entityTag: string,
  lastModified?: string,
): boolean {
  if (ifRange === undefined) return true;
  const trimmed = ifRange.trim();
  if (trimmed === "") return true;
  if (trimmed.startsWith('"') || trimmed.startsWith("W/")) {
    return !trimmed.startsWith("W/") && trimmed === entityTag;
  }
  if (lastModified === undefined || trimmed !== lastModified) return false;
  // RFC 9110 §8.8.2.2: HTTP-date is only a strong validator when strictly older than the current second.
  const modifiedMs = Date.parse(lastModified);
  return Number.isFinite(modifiedMs) && Date.now() - modifiedMs >= 2_000;
}

export function parseSingleByteRange(
  rangeHeader: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim());
  if (!match) return null;
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") return null;
  if (size === 0) return "unsatisfiable";

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start >= size ||
    start > end
  ) {
    return "unsatisfiable";
  }
  return { start, end };
}

function streamHandleResponse(
  handle: FileHandle,
  args: {
    end?: number;
    headers: Headers;
    start?: number;
    status: 200 | 206;
  },
): Response {
  const stream = handle.createReadStream({
    autoClose: true,
    ...(args.start !== undefined ? { start: args.start } : {}),
    ...(args.end !== undefined ? { end: args.end } : {}),
  });
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
    status: args.status,
    headers: args.headers,
  });
}

/** Streams a file straight from local disk when the target host is this machine's active primary host. */
export async function tryServeColocatedLocalFile(
  deps: LoggedWorkSessionDeps,
  target: LocalFileTarget,
  options: LocalFileStreamOptions,
  helpers: LocalFileResponseHelpers,
): Promise<Response | null> {
  if (!isColocatedPrimaryHost(deps, target.hostId)) {
    return null;
  }

  const normalizedPath = normalizeLocalPath(target.path);
  assertValidLocalPath(normalizedPath, "Path");
  const handle =
    target.rootPath === undefined
      ? await openUnrootedLocalFile(normalizedPath, target.path)
      : await openRootedLocalFile(
          normalizedPath,
          target.path,
          target.rootPath,
          target.pinnedRoot === true,
        );
  let handoffToStream = false;
  try {
    const fileStat = await handle.stat();
    if (fileStat.isDirectory()) {
      throw new ApiError(400, "invalid_path", "Path is a directory, not a file", false);
    }
    if (!fileStat.isFile()) {
      throw new ApiError(400, "invalid_path", "Path is not a regular file", false);
    }

    const mimeType = lookupMimeType(target.path) || OCTET_STREAM_MIME_TYPE;
    if (
      !isKnownBinaryMediaMimeType(mimeType) &&
      fileStat.size > NON_MEDIA_FILE_SIZE_LIMIT_BYTES
    ) {
      throw new ApiError(
        413,
        "file_too_large",
        `File size ${fileStat.size} bytes exceeds the 50 MB limit`,
        false,
      );
    }

    const entityTag = `"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}-${fileStat.ino.toString(16)}"`;
    const lastModified = new Date(fileStat.mtimeMs).toUTCString();
    const headers = new Headers(options.headers);
    if (!headers.has("content-type")) headers.set("content-type", mimeType);
    if (!headers.has("cache-control")) {
      headers.set("cache-control", REVALIDATE_CACHE_CONTROL);
    }
    headers.set("etag", entityTag);
    headers.set("last-modified", lastModified);
    helpers.setUntrustedFileHeaders(headers);

    const needsUtf8Probe =
      options.includeContentEncodingHeader === true &&
      !isKnownBinaryMediaMimeType(mimeType) &&
      fileStat.size > 0 &&
      fileStat.size <= UTF8_PROBE_MAX_BYTES;
    if (options.includeContentEncodingHeader === true && !needsUtf8Probe) {
      const encoding = fileStat.size === 0 ? "utf8" : "base64";
      headers.set("x-room-content-encoding", encoding);
      headers.set("x-bb-content-encoding", encoding);
    }

    if (helpers.requestMatchesEntityTag(target.ifNoneMatch, entityTag)) {
      return new Response(null, { status: 304, headers });
    }

    // Reads stop at the size checked above, so a file that keeps growing can't use more memory or overrun its length.
    if (needsUtf8Probe) {
      const buffer = await readHandleBytes(handle, fileStat.size);
      const encoding = isUtf8(buffer) ? "utf8" : "base64";
      headers.set("x-room-content-encoding", encoding);
      headers.set("x-bb-content-encoding", encoding);
      headers.set("content-length", String(buffer.byteLength));
      return new Response(buffer as unknown as BodyInit, {
        status: 200,
        headers,
      });
    }

    headers.set("accept-ranges", "bytes");
    const range = matchesIfRange(options.ifRange, entityTag, lastModified)
      ? parseSingleByteRange(options.range, fileStat.size)
      : null;
    if (range === "unsatisfiable") {
      headers.set("content-range", `bytes */${fileStat.size}`);
      return new Response(null, { status: 416, headers });
    }
    if (range !== null) {
      headers.set("content-range", `bytes ${range.start}-${range.end}/${fileStat.size}`);
      headers.set("content-length", String(range.end - range.start + 1));
      const response = streamHandleResponse(handle, {
        end: range.end,
        headers,
        start: range.start,
        status: 206,
      });
      handoffToStream = true;
      return response;
    }

    headers.set("content-length", String(fileStat.size));
    if (fileStat.size === 0) {
      return new Response(new Uint8Array(0), { status: 200, headers });
    }
    const response = streamHandleResponse(handle, {
      end: fileStat.size - 1,
      headers,
      status: 200,
    });
    handoffToStream = true;
    return response;
  } finally {
    if (!handoffToStream) {
      await handle.close().catch(() => {});
    }
  }
}
