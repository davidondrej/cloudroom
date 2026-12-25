import fs from "node:fs/promises";
import path from "node:path";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import {
  CommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import { isFsErrorWithCode } from "../fs-errors.js";
import {
  UnsafeRemovePathError,
  safeRemoveInsideRoot,
} from "../safe-fs-remove.js";
import { resolveWriteTarget } from "./file-write.js";
import { resolveNonSymlinkDirectoryPath } from "./root-path.js";

function requireAbsolute(value: string, fieldName: string): void {
  if (value.length === 0 || !path.isAbsolute(value)) {
    throw new CommandDispatchError(
      "invalid_path",
      `${fieldName} must be absolute`,
    );
  }
}

class MutationBoundary {
  private constructor(readonly canonicalRoot: string | null) {}

  static async open(rootPath?: string): Promise<MutationBoundary> {
    if (rootPath === undefined) {
      return new MutationBoundary(null);
    }
    requireAbsolute(rootPath, "rootPath");
    const canonical = await resolveNonSymlinkDirectoryPath({
      description: "Root path",
      path: rootPath,
    });
    return new MutationBoundary(canonical);
  }

  assertContained(canonicalCandidate: string, displayPath: string): void {
    if (
      this.canonicalRoot !== null &&
      !isPathWithinDirectory(this.canonicalRoot, canonicalCandidate)
    ) {
      throw new CommandDispatchError(
        "invalid_path",
        `Path "${displayPath}" escapes root`,
      );
    }
  }

  async resolveExistingConcrete(rawPath: string): Promise<string> {
    requireAbsolute(rawPath, "Path");
    const info = await fs.lstat(rawPath);
    if (info.isSymbolicLink()) {
      throw new CommandDispatchError(
        "invalid_path",
        `Path "${rawPath}" must not be a symbolic link`,
      );
    }
    const real = await fs.realpath(rawPath);
    this.assertContained(real, rawPath);
    return real;
  }

  async resolveDestinationPath(rawDest: string): Promise<string> {
    requireAbsolute(rawDest, "destinationPath");
    const parentReal = await fs.realpath(path.dirname(rawDest));
    const joined = path.join(parentReal, path.basename(rawDest));
    this.assertContained(joined, rawDest);
    return joined;
  }
}

async function pathEntryExists(candidate: string): Promise<boolean> {
  try {
    await fs.lstat(candidate);
    return true;
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) return false;
    throw error;
  }
}

export async function mkdirHostPath(
  command: CommandOf<"host.mkdir">,
): Promise<HostDaemonOnlineRpcResult<"host.mkdir">> {
  requireAbsolute(command.path, "Path");
  const [boundary, target] = await Promise.all([
    MutationBoundary.open(command.rootPath),
    resolveWriteTarget(command.path, command.path),
  ]);
  boundary.assertContained(target.writePath, command.path);
  await fs.mkdir(target.writePath, { recursive: command.recursive });
  return { ok: true };
}

export async function moveHostPath(
  command: CommandOf<"host.move_path">,
): Promise<HostDaemonOnlineRpcResult<"host.move_path">> {
  const boundary = await MutationBoundary.open(command.rootPath);
  const [sourceReal, destReal] = await Promise.all([
    boundary.resolveExistingConcrete(command.sourcePath),
    boundary.resolveDestinationPath(command.destinationPath),
  ]);

  if (await pathEntryExists(destReal)) {
    throw new CommandDispatchError(
      "path_exists",
      `Destination already exists: ${command.destinationPath}`,
    );
  }

  await fs.rename(sourceReal, destReal);
  return { ok: true };
}

export async function removeHostPath(
  command: CommandOf<"host.remove_path">,
): Promise<HostDaemonOnlineRpcResult<"host.remove_path">> {
  const boundary = await MutationBoundary.open(command.rootPath);
  const targetReal = await boundary.resolveExistingConcrete(command.path);

  if (
    boundary.canonicalRoot !== null &&
    targetReal === boundary.canonicalRoot
  ) {
    throw new CommandDispatchError(
      "invalid_path",
      "Cannot remove the declared root",
    );
  }
  const fsRoot = path.parse(targetReal).root;
  if (fsRoot === targetReal) {
    throw new CommandDispatchError(
      "invalid_path",
      "Cannot remove filesystem root",
    );
  }

  if (!command.recursive) {
    const info = await fs.lstat(targetReal);
    if (info.isDirectory()) {
      await fs.rmdir(targetReal);
    } else {
      await fs.rm(targetReal, { recursive: false, force: false });
    }
    return { ok: true };
  }

  // When no rootPath was given and the target is a direct child of the filesystem root
  // (e.g. "/scratch"), use the verified non-root target itself as the guard boundary
  // so safeRemoveInsideRoot does not reject "/" as owning root while still refusing "/".
  const parentDir = path.dirname(targetReal);
  const isDirectChildOfFsRoot =
    boundary.canonicalRoot === null && parentDir === fsRoot;
  const guardRoot =
    boundary.canonicalRoot ?? (isDirectChildOfFsRoot ? targetReal : parentDir);

  try {
    await safeRemoveInsideRoot({
      rootDir: guardRoot,
      targetPath: targetReal,
      allowRoot: isDirectChildOfFsRoot,
      force: false,
    });
  } catch (error) {
    if (error instanceof UnsafeRemovePathError) {
      throw new CommandDispatchError("invalid_path", error.message);
    }
    throw error;
  }
  return { ok: true };
}
