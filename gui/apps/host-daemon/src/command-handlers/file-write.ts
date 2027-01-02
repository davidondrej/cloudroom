import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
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
// In-place saves with a root. O_NOFOLLOW: a link swapped in for the file after its real path was checked fails the open
// (not on Windows, which has no such flag). O_NONBLOCK: a FIFO can't hang it.
const IN_PLACE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);
/** Why a copy can't be renamed over a file that can still be written in place: a folder the user can't write, or a
 *  mounted single file. */
const IN_PLACE_CODES = ["EACCES", "EPERM", "EROFS", "EBUSY", "ENAMETOOLONG"];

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
  exact = false,
): Promise<void> {
  const handle = await fs.open(tempPath, "wx", mode);
  try {
    await handle.writeFile(data);
    // Exactly `mode`, through the handle: created lowered by the umask, so the data never sits in a wider file.
    if (exact && mode !== undefined) await handle.chmod(mode);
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
    const conflict = await this.performWrite(mode, snapshot.mode);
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
    const mode = info.mode & 0o777;
    // An overwrite needs no old content, so a link swapped in meanwhile can't make it read anything.
    if (this.command.expectedSha256 === undefined)
      return { sha256: null, mode };
    const content = await fs.readFile(this.target.writePath);
    return { sha256: sha256Hex(content), mode };
  }

  private async performWrite(
    mode: number | undefined,
    currentMode: number | undefined,
  ): Promise<{ outcome: "conflict"; currentSha256: string | null } | null> {
    try {
      if (this.command.expectedSha256 === undefined) {
        if (this.command.rootPath !== undefined) {
          await this.overwriteWithinRoot(mode, currentMode);
          return null;
        }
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

  // A finished copy is renamed over the file, as in writeCompareAndSwap, so the save never writes through a link to a
  // file elsewhere. A replaced file keeps its own mode. Only when the copy can't be renamed is it written in place.
  private async overwriteWithinRoot(
    mode: number | undefined,
    currentMode: number | undefined,
  ): Promise<void> {
    // A file the user can't write is refused as in place, before anything replaces it.
    if (currentMode !== undefined) {
      try {
        await (
          await this.openInPlace(IN_PLACE_FLAGS & ~constants.O_CREAT)
        ).close();
      } catch (error) {
        if (!isFsErrorWithCode(error, "ENOENT")) throw error;
        currentMode = undefined; // Deleted meanwhile: a new file.
      }
    }
    const tempPath = `${this.target.writePath}.room-write-${randomUUID()}`;
    try {
      await writeTempDurableFile(
        tempPath,
        this.payload,
        currentMode ?? mode,
        currentMode !== undefined,
      );
      await fs.rename(tempPath, this.target.writePath);
      return;
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      if (!IN_PLACE_CODES.some((code) => isFsErrorWithCode(error, code))) {
        throw error;
      }
    }
    // A file with another name is refused in place: that name can be a file outside the root.
    const handle = await this.openInPlace(IN_PLACE_FLAGS, mode);
    try {
      if ((await handle.stat()).nlink > 1) {
        throw new CommandDispatchError(
          "invalid_path",
          `Path "${this.command.path}" has more than one name (a hard link)`,
        );
      }
      await handle.truncate(0);
      await handle.writeFile(this.payload);
    } finally {
      await handle.close();
    }
  }

  private async openInPlace(
    flags: number,
    mode?: number,
  ): Promise<fs.FileHandle> {
    try {
      return await fs.open(this.target.writePath, flags, mode);
    } catch (error) {
      if (isFsErrorWithCode(error, "ELOOP")) {
        throw new CommandDispatchError(
          "invalid_path",
          `Path "${this.command.path}" escapes write root`,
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
