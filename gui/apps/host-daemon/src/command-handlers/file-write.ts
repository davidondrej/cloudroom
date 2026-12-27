import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import {
  CommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import { isFsErrorWithCode } from "../fs-errors.js";
import { runInSerialLane } from "../serial-lane.js";
import { sha256Hex } from "../sha256-hex.js";
import {
  NON_IMAGE_FILE_SIZE_LIMIT_BYTES,
  createMissingTargetError,
} from "./file-read.js";
import { resolveNonSymlinkDirectoryPath } from "./root-path.js";

const writeQueuesByPath = new Map<string, Promise<void>>();

export interface ResolvedWriteTarget {
  readonly writePath: string;
  readonly parentMissing: boolean;
  readonly danglingLink?: boolean;
}

async function entryExistsViaLstat(candidate: string): Promise<boolean> {
  try {
    await fs.lstat(candidate);
    return true;
  } catch {
    return false;
  }
}

export async function resolveWriteTarget(
  resolvedPath: string,
  displayPath: string,
): Promise<ResolvedWriteTarget> {
  const directReal = await fs.realpath(resolvedPath).catch((error) => {
    if (isFsErrorWithCode(error, "ENOENT")) return null;
    throw error;
  });
  if (directReal !== null) {
    return { writePath: directReal, parentMissing: false };
  }

  const missingSuffix: string[] = [];
  let probe = resolvedPath;
  while (true) {
    missingSuffix.unshift(path.basename(probe));
    const parent = path.dirname(probe);
    const parentReal = await fs.realpath(parent).catch((error) => {
      if (isFsErrorWithCode(error, "ENOENT")) return null;
      throw error;
    });
    if (parentReal !== null) {
      const danglingLink = await entryExistsViaLstat(
        path.join(parentReal, missingSuffix[0]!),
      );
      return {
        writePath: path.join(parentReal, ...missingSuffix),
        parentMissing: missingSuffix.length > 1,
        danglingLink,
      };
    }
    if (parent === probe) {
      throw createMissingTargetError(displayPath);
    }
    probe = parent;
  }
}

async function computeCurrentFileHash(
  filePath: string,
): Promise<string | null> {
  const bytes = await fs.readFile(filePath).catch(() => null);
  return bytes === null ? null : sha256Hex(bytes);
}

async function writeTempDurableFile(
  tempPath: string,
  data: Buffer,
  mode: number | undefined,
): Promise<void> {
  const handle = await fs.open(tempPath, "wx", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

class HostFileWriter {
  constructor(
    private readonly command: CommandOf<"host.write_file">,
    private readonly payload: Buffer,
    private readonly target: ResolvedWriteTarget,
  ) {}

  async execute(): Promise<HostDaemonOnlineRpcResult<"host.write_file">> {
    await this.assertWithinDeclaredRoot();
    if (this.target.parentMissing && !this.command.createParents) {
      throw createMissingTargetError(path.dirname(this.command.path));
    }

    const snapshot = await this.inspectExistingFile();
    if (
      this.command.expectedSha256 !== undefined &&
      this.command.expectedSha256 !== snapshot.sha256
    ) {
      return { outcome: "conflict", currentSha256: snapshot.sha256 };
    }

    if (this.command.createParents) {
      await fs.mkdir(path.dirname(this.target.writePath), { recursive: true });
    }

    const mode = this.command.mode ?? snapshot.mode;
    const conflict = await this.performWrite(mode);
    if (conflict !== null) return conflict;

    return {
      outcome: "written",
      sha256: sha256Hex(this.payload),
      sizeBytes: this.payload.length,
    };
  }

  private async assertWithinDeclaredRoot(): Promise<void> {
    if (this.command.rootPath === undefined) return;
    let canonicalRoot: string;
    try {
      canonicalRoot = await resolveNonSymlinkDirectoryPath({
        description: "Root path",
        path: this.command.rootPath,
      });
    } catch (error) {
      if (isFsErrorWithCode(error, "ENOENT")) {
        throw createMissingTargetError(this.command.path);
      }
      throw error;
    }
    if (
      this.target.danglingLink ||
      !isPathWithinDirectory(canonicalRoot, this.target.writePath)
    ) {
      throw new CommandDispatchError(
        "invalid_path",
        `Path "${this.command.path}" escapes write root`,
      );
    }
  }

  private async inspectExistingFile(): Promise<{
    readonly sha256: string | null;
    readonly mode: number | undefined;
  }> {
    let info;
    try {
      info = await fs.stat(this.target.writePath);
    } catch (error) {
      if (isFsErrorWithCode(error, "ENOENT")) {
        return { sha256: null, mode: undefined };
      }
      throw error;
    }
    if (info.isDirectory()) {
      throw new CommandDispatchError(
        "invalid_path",
        "Path is a directory, not a file",
      );
    }
    const content = await fs.readFile(this.target.writePath);
    return { sha256: sha256Hex(content), mode: info.mode & 0o777 };
  }

  private async performWrite(
    mode: number | undefined,
  ): Promise<{ outcome: "conflict"; currentSha256: string | null } | null> {
    try {
      if (this.command.expectedSha256 === undefined) {
        await fs.writeFile(
          this.target.writePath,
          this.payload,
          mode === undefined ? {} : { mode },
        );
        return null;
      }
      return await this.writeCompareAndSwap(this.command.expectedSha256, mode);
    } catch (error) {
      if (isFsErrorWithCode(error, "ENOENT")) {
        throw createMissingTargetError(path.dirname(this.command.path));
      }
      if (
        isFsErrorWithCode(error, "ENOTDIR") ||
        isFsErrorWithCode(error, "EISDIR")
      ) {
        throw new CommandDispatchError(
          "invalid_path",
          `Cannot write file at ${this.command.path}`,
        );
      }
      throw error;
    }
  }

  private async writeCompareAndSwap(
    expectedSha256: string | null,
    mode: number | undefined,
  ): Promise<{ outcome: "conflict"; currentSha256: string | null } | null> {
    const tempPath = `${this.target.writePath}.room-write-${randomUUID()}`;
    let retainTempCleanup = true;
    try {
      await writeTempDurableFile(tempPath, this.payload, mode);
      if (expectedSha256 === null) {
        try {
          await fs.link(tempPath, this.target.writePath);
          return null;
        } catch (error) {
          if (isFsErrorWithCode(error, "EEXIST")) {
            return {
              outcome: "conflict",
              currentSha256: await computeCurrentFileHash(
                this.target.writePath,
              ),
            };
          }
          throw error;
        }
      }

      const currentHash = await computeCurrentFileHash(this.target.writePath);
      if (currentHash !== expectedSha256) {
        return { outcome: "conflict", currentSha256: currentHash };
      }
      await fs.rename(tempPath, this.target.writePath);
      retainTempCleanup = false;
      return null;
    } finally {
      if (retainTempCleanup) {
        await fs.rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
  }
}

export async function writeHostFile(
  command: CommandOf<"host.write_file">,
): Promise<HostDaemonOnlineRpcResult<"host.write_file">> {
  if (!path.isAbsolute(command.path)) {
    throw new CommandDispatchError("invalid_path", "Path must be absolute");
  }
  if (command.rootPath !== undefined && !path.isAbsolute(command.rootPath)) {
    throw new CommandDispatchError("invalid_path", "rootPath must be absolute");
  }

  const payload = Buffer.from(command.content, command.contentEncoding);
  if (payload.length > NON_IMAGE_FILE_SIZE_LIMIT_BYTES) {
    const maxMb = Math.floor(NON_IMAGE_FILE_SIZE_LIMIT_BYTES / (1024 * 1024));
    throw new CommandDispatchError(
      "file_too_large",
      `File size ${payload.length} bytes exceeds the ${maxMb} MB limit`,
    );
  }

  const target = await resolveWriteTarget(
    path.resolve(command.path),
    command.path,
  );
  return runInSerialLane(writeQueuesByPath, target.writePath, () =>
    new HostFileWriter(command, payload, target).execute(),
  );
}
