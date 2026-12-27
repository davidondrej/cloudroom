import { isUtf8 } from "node:buffer";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import type {
  HostReadFileIfNoneMatch,
  HostReadFileRelativeDotfilePolicy,
} from "@cloudroom/host-daemon-contract";
import {
  readGitBlob,
  WorkspaceError,
  type GitProcessOptions,
} from "@cloudroom/host-workspace";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import {
  CommandDispatchError,
  ExpectedCommandDispatchError,
} from "../command-dispatch-support.js";
import { isFsErrorWithCode } from "../fs-errors.js";
import { sha256Hex } from "../sha256-hex.js";
import { resolveNonSymlinkDirectoryPath } from "./root-path.js";

const TRANSPORT_READ_LIMIT_BYTES = 50 * 1024 * 1024;
export const NON_IMAGE_FILE_SIZE_LIMIT_BYTES = 25 * 1024 * 1024;

type PayloadEncoding = "utf8" | "base64";

type EncodedFileHeader = {
  contentEncoding: PayloadEncoding;
  mimeType?: string;
  modifiedAtMs?: number;
  path: string;
  sha256: string;
  sizeBytes: number;
};

export interface ReadFileContentForTransportResult extends EncodedFileHeader {
  content: string;
}

type ReadFileNotModifiedResult = EncodedFileHeader & {
  notModified: true;
};

export type ReadFileForTransportResult =
  | ReadFileContentForTransportResult
  | ReadFileNotModifiedResult;

type ReadTargetSpec = {
  readonly ifNoneMatch?: HostReadFileIfNoneMatch;
  readonly resolvedPath: string;
  readonly resultPath: string;
  readonly rootPath?: string;
};

export function createMissingTargetError(
  resultPath: string,
): ExpectedCommandDispatchError {
  return new ExpectedCommandDispatchError(
    "ENOENT",
    `Path does not exist: ${resultPath}`,
  );
}

class TransportFileEncoder {
  static encode(input: {
    bytes: Buffer;
    displayPath: string;
    ifNoneMatch?: HostReadFileIfNoneMatch;
    modifiedAtMs?: number;
    sizeBytes: number;
  }): ReadFileForTransportResult {
    const mimeType = lookupMimeType(input.displayPath) || undefined;
    const isBinaryImage =
      mimeType?.startsWith("image/") === true && mimeType !== "image/svg+xml";
    const contentEncoding: PayloadEncoding =
      isBinaryImage || !isUtf8(input.bytes) ? "base64" : "utf8";
    const sha256 = sha256Hex(input.bytes);

    const header: EncodedFileHeader = {
      contentEncoding,
      path: input.displayPath,
      sha256,
      sizeBytes: input.sizeBytes,
      ...(mimeType ? { mimeType } : {}),
      ...(input.modifiedAtMs !== undefined
        ? { modifiedAtMs: input.modifiedAtMs }
        : {}),
    };

    const matchesCondition =
      input.ifNoneMatch?.kind === "any" ||
      input.ifNoneMatch?.values.includes(sha256) === true;
    if (matchesCondition) {
      return { ...header, notModified: true };
    }
    return {
      ...header,
      content: input.bytes.toString(contentEncoding),
    };
  }
}

class GuardedDiskReader {
  constructor(private readonly spec: ReadTargetSpec) {}

  async readStatAndPath(): Promise<{
    pathOnDisk: string;
    stat: Stats;
  }> {
    const pathOnDisk = await this.resolveContainedPath();
    const stat = await this.wrapFsCall(() => fs.stat(pathOnDisk));
    return { pathOnDisk, stat };
  }

  async readBytes(pathOnDisk: string): Promise<Buffer> {
    return this.wrapFsCall(() => fs.readFile(pathOnDisk));
  }

  private async resolveContainedPath(): Promise<string> {
    if (!this.spec.rootPath) return this.spec.resolvedPath;
    const canonicalRoot = await this.resolveRoot(this.spec.rootPath);
    const canonicalTarget = await this.wrapFsCall(() =>
      fs.realpath(this.spec.resolvedPath),
    );
    if (!isPathWithinDirectory(canonicalRoot, canonicalTarget)) {
      throw new CommandDispatchError(
        "invalid_path",
        `Path "${this.spec.resultPath}" escapes read root`,
      );
    }
    return canonicalTarget;
  }

  private async resolveRoot(rootPath: string): Promise<string> {
    try {
      return await resolveNonSymlinkDirectoryPath({
        description: "Root path",
        path: rootPath,
      });
    } catch (caught) {
      if (isFsErrorWithCode(caught, "ENOENT")) {
        throw createMissingTargetError(this.spec.resultPath);
      }
      throw translateReadPermissionError(caught);
    }
  }

  private async wrapFsCall<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (caught) {
      if (!isFsErrorWithCode(caught, "ENOENT")) {
        throw translateReadPermissionError(caught);
      }
      if (this.spec.rootPath) {
        await this.resolveRoot(this.spec.rootPath);
      }
      throw createMissingTargetError(this.spec.resultPath);
    }
  }
}

function translateReadPermissionError(caught: unknown): unknown {
  // macOS privacy checks fail with EPERM, and they can stop allowing a long-running app mid-session (#1127).
  // Unix permission failures surface as EACCES; map both into a structured permission_denied dispatch error.
  if (
    !isFsErrorWithCode(caught, "EPERM") &&
    !isFsErrorWithCode(caught, "EACCES")
  ) {
    return caught;
  }
  const detail =
    process.platform === "darwin" && caught.code === "EPERM"
      ? "macOS blocked Cloudroom from reading this folder. Quit and reopen Cloudroom; if it keeps happening, check Cloudroom's access in System Settings > Privacy & Security."
      : caught.message;
  return new CommandDispatchError("permission_denied", detail, {
    cause: caught,
  });
}

function splitValidatedRelativePath(
  rawPath: string,
  dotfilePolicy: HostReadFileRelativeDotfilePolicy,
): string[] {
  if (/[\0\\]/u.test(rawPath) || path.posix.isAbsolute(rawPath)) {
    throw new CommandDispatchError("invalid_path", "Path must be relative");
  }
  const parts = rawPath.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") {
      throw new CommandDispatchError("invalid_path", "Path must be relative");
    }
    if (dotfilePolicy === "deny" && part.startsWith(".")) {
      throw createMissingTargetError(rawPath);
    }
  }
  return parts;
}

export async function readFileFromGitRef(
  args: GitProcessOptions & {
    ifNoneMatch?: HostReadFileIfNoneMatch;
    rootPath: string;
    resolvedPath: string;
    resultPath: string;
    ref: string;
  },
): Promise<ReadFileForTransportResult> {
  if (!path.isAbsolute(args.rootPath)) {
    throw new CommandDispatchError("invalid_path", "rootPath must be absolute");
  }
  if (!path.isAbsolute(args.resolvedPath)) {
    throw new CommandDispatchError("invalid_path", "Path must be absolute");
  }
  const relative = path.relative(args.rootPath, args.resolvedPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new CommandDispatchError(
      "invalid_path",
      `Path "${args.resultPath}" escapes read root`,
    );
  }

  let gitBlob;
  try {
    gitBlob = await readGitBlob(
      args.rootPath,
      args.ref,
      relative.split(path.sep).join("/"),
      TRANSPORT_READ_LIMIT_BYTES,
      args,
    );
  } catch (caught) {
    if (caught instanceof WorkspaceError && caught.code === "blob_too_large") {
      throw new CommandDispatchError("file_too_large", caught.message);
    }
    throw caught;
  }

  const bytes = gitBlob.contents ?? Buffer.alloc(0);
  return TransportFileEncoder.encode({
    bytes,
    displayPath: args.resultPath,
    ifNoneMatch: args.ifNoneMatch,
    sizeBytes: gitBlob.contents === null ? 0 : gitBlob.sizeBytes,
  });
}

export async function readFileForTransport(
  args: ReadTargetSpec,
): Promise<ReadFileForTransportResult> {
  const reader = new GuardedDiskReader(args);
  const { pathOnDisk, stat } = await reader.readStatAndPath();
  if (stat.isDirectory()) {
    throw new CommandDispatchError(
      "invalid_path",
      "Path is a directory, not a file",
    );
  }
  if (stat.isFIFO()) {
    throw new CommandDispatchError(
      "invalid_path",
      "Path is a FIFO, not a file",
    );
  }
  if (stat.size > TRANSPORT_READ_LIMIT_BYTES) {
    const limitMb = Math.floor(TRANSPORT_READ_LIMIT_BYTES / (1024 * 1024));
    throw new CommandDispatchError(
      "file_too_large",
      `File size ${stat.size} bytes exceeds the ${limitMb} MB limit`,
    );
  }

  const bytes = await reader.readBytes(pathOnDisk);
  return TransportFileEncoder.encode({
    bytes,
    displayPath: args.resultPath,
    ifNoneMatch: args.ifNoneMatch,
    modifiedAtMs: stat.mtimeMs,
    sizeBytes: stat.size,
  });
}

export async function readRootRelativeFileForTransport(args: {
  rootPath: string;
  relativePath: string;
  dotfiles: HostReadFileRelativeDotfilePolicy;
}): Promise<ReadFileContentForTransportResult> {
  if (!path.isAbsolute(args.rootPath)) {
    throw new CommandDispatchError("invalid_path", "rootPath must be absolute");
  }
  const parts = splitValidatedRelativePath(args.relativePath, args.dotfiles);
  const displayPath = parts.join("/");
  const reader = new GuardedDiskReader({
    resolvedPath: path.join(args.rootPath, ...parts),
    resultPath: displayPath,
    rootPath: args.rootPath,
  });
  const { pathOnDisk, stat } = await reader.readStatAndPath();
  if (stat.isDirectory()) {
    throw new CommandDispatchError(
      "invalid_path",
      "Path is a directory, not a file",
    );
  }

  const bytes = await reader.readBytes(pathOnDisk);
  return TransportFileEncoder.encode({
    bytes,
    displayPath,
    modifiedAtMs: stat.mtimeMs,
    sizeBytes: stat.size,
  }) as ReadFileContentForTransportResult;
}

export async function readFileMetadataForTransport(
  args: ReadTargetSpec,
): Promise<{
  modifiedAtMs: number;
  path: string;
  sizeBytes: number;
}> {
  const { stat } = await new GuardedDiskReader(args).readStatAndPath();
  if (stat.isDirectory()) {
    throw new CommandDispatchError(
      "invalid_path",
      "Path is a directory, not a file",
    );
  }
  return {
    modifiedAtMs: stat.mtimeMs,
    path: args.resultPath,
    sizeBytes: stat.size,
  };
}
