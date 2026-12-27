import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isFsErrorWithCode } from "./fs-errors.js";

export interface SafeRemoveOptions {
  readonly rootDir: string;
  readonly targetPath: string;
  readonly allowRoot?: boolean;
  readonly allowSymlinkLeaf?: boolean;
  readonly force?: boolean;
}

export class UnsafeRemovePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRemovePathError";
  }
}

function assertNonEmptyPath(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || value.includes("\0")) {
    throw new UnsafeRemovePathError(`Refusing to delete: invalid ${label}`);
  }
  return path.resolve(value);
}

function assertNotFilesystemRoot(resolvedPath: string, label: string): void {
  if (path.parse(resolvedPath).root === resolvedPath) {
    throw new UnsafeRemovePathError(
      `Refusing to delete using filesystem root as ${label}: ${resolvedPath}`,
    );
  }
}

function isContainedPath(
  rootPath: string,
  candidatePath: string,
  allowEqual: boolean,
): boolean {
  const rel = path.relative(rootPath, candidatePath);
  if (rel === "") {
    return allowEqual;
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function assertLexicallyContained(
  resolvedRoot: string,
  resolvedTarget: string,
  allowRoot: boolean,
): void {
  assertNotFilesystemRoot(resolvedRoot, "owning root");
  assertNotFilesystemRoot(resolvedTarget, "target path");
  if (!isContainedPath(resolvedRoot, resolvedTarget, allowRoot)) {
    throw new UnsafeRemovePathError(
      `Refusing to delete path outside owning root: ${resolvedTarget} (root: ${resolvedRoot})`,
    );
  }
}

async function resolveRealpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (
      isFsErrorWithCode(error, "ENOENT") ||
      isFsErrorWithCode(error, "ENOTDIR")
    ) {
      return null;
    }
    throw error;
  }
}

function resolveRealpathSyncOrNull(target: string): string | null {
  try {
    return fsSync.realpathSync(target);
  } catch (error) {
    if (
      isFsErrorWithCode(error, "ENOENT") ||
      isFsErrorWithCode(error, "ENOTDIR")
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Verifies that `targetPath` is strictly inside `rootDir` (or equal when
 * `allowRoot` is set) without traversing any symlink that escapes `rootDir`,
 * then removes it. Refuses empty paths, filesystem roots, parent escapes, and
 * symlink escapes.
 */
export async function safeRemoveInsideRoot(
  options: SafeRemoveOptions,
): Promise<void> {
  const allowRoot = options.allowRoot === true;
  const allowSymlinkLeaf = options.allowSymlinkLeaf === true;
  const force = options.force !== false;

  const resolvedRoot = assertNonEmptyPath(options.rootDir, "owning root");
  const resolvedTarget = assertNonEmptyPath(options.targetPath, "target path");
  assertLexicallyContained(resolvedRoot, resolvedTarget, allowRoot);

  let targetStat: fsSync.Stats;
  try {
    targetStat = await fs.lstat(resolvedTarget);
  } catch (error) {
    if (
      force &&
      (isFsErrorWithCode(error, "ENOENT") ||
        isFsErrorWithCode(error, "ENOTDIR"))
    ) {
      return;
    }
    throw error;
  }

  const realRoot = await resolveRealpathOrNull(resolvedRoot);
  if (realRoot === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Owning root does not exist: ${resolvedRoot}`,
    );
  }
  assertNotFilesystemRoot(realRoot, "canonical owning root");

  const targetParent = path.dirname(resolvedTarget);
  const realParent = await resolveRealpathOrNull(targetParent);
  if (realParent === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Parent directory of target does not exist: ${targetParent}`,
    );
  }

  const isRootTarget = resolvedTarget === resolvedRoot;
  if (!isRootTarget && !isContainedPath(realRoot, realParent, true)) {
    throw new UnsafeRemovePathError(
      `Refusing to delete via symlinked ancestor escaping root: ${resolvedTarget}`,
    );
  }

  if (targetStat.isSymbolicLink()) {
    if (!allowSymlinkLeaf) {
      throw new UnsafeRemovePathError(
        `Refusing to recursively delete symbolic link target: ${resolvedTarget}`,
      );
    }
    const safeLinkPath = path.join(realParent, path.basename(resolvedTarget));
    if (!isContainedPath(realRoot, safeLinkPath, false)) {
      throw new UnsafeRemovePathError(
        `Refusing to unlink symbolic link outside owning root: ${resolvedTarget}`,
      );
    }
    await fs.unlink(safeLinkPath);
    return;
  }

  const realTarget = await resolveRealpathOrNull(resolvedTarget);
  if (realTarget === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Target vanished before removal: ${resolvedTarget}`,
    );
  }
  if (!isContainedPath(realRoot, realTarget, allowRoot)) {
    throw new UnsafeRemovePathError(
      `Refusing to delete canonical path outside owning root: ${realTarget} (root: ${realRoot})`,
    );
  }

  await fs.rm(realTarget, { recursive: true, force });
}

export function safeRemoveSyncInsideRoot(options: SafeRemoveOptions): void {
  const allowRoot = options.allowRoot === true;
  const allowSymlinkLeaf = options.allowSymlinkLeaf === true;
  const force = options.force !== false;

  const resolvedRoot = assertNonEmptyPath(options.rootDir, "owning root");
  const resolvedTarget = assertNonEmptyPath(options.targetPath, "target path");
  assertLexicallyContained(resolvedRoot, resolvedTarget, allowRoot);

  let targetStat: fsSync.Stats;
  try {
    targetStat = fsSync.lstatSync(resolvedTarget);
  } catch (error) {
    if (
      force &&
      (isFsErrorWithCode(error, "ENOENT") ||
        isFsErrorWithCode(error, "ENOTDIR"))
    ) {
      return;
    }
    throw error;
  }

  const realRoot = resolveRealpathSyncOrNull(resolvedRoot);
  if (realRoot === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Owning root does not exist: ${resolvedRoot}`,
    );
  }
  assertNotFilesystemRoot(realRoot, "canonical owning root");

  const realParent = resolveRealpathSyncOrNull(path.dirname(resolvedTarget));
  if (realParent === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Parent directory of target does not exist: ${resolvedTarget}`,
    );
  }

  if (
    resolvedTarget !== resolvedRoot &&
    !isContainedPath(realRoot, realParent, true)
  ) {
    throw new UnsafeRemovePathError(
      `Refusing to delete via symlinked ancestor escaping root: ${resolvedTarget}`,
    );
  }

  if (targetStat.isSymbolicLink()) {
    if (!allowSymlinkLeaf) {
      throw new UnsafeRemovePathError(
        `Refusing to recursively delete symbolic link target: ${resolvedTarget}`,
      );
    }
    const safeLinkPath = path.join(realParent, path.basename(resolvedTarget));
    if (!isContainedPath(realRoot, safeLinkPath, false)) {
      throw new UnsafeRemovePathError(
        `Refusing to unlink symbolic link outside owning root: ${resolvedTarget}`,
      );
    }
    fsSync.unlinkSync(safeLinkPath);
    return;
  }

  const realTarget = resolveRealpathSyncOrNull(resolvedTarget);
  if (realTarget === null) {
    if (force) {
      return;
    }
    throw new UnsafeRemovePathError(
      `Target vanished before removal: ${resolvedTarget}`,
    );
  }
  if (!isContainedPath(realRoot, realTarget, allowRoot)) {
    throw new UnsafeRemovePathError(
      `Refusing to delete canonical path outside owning root: ${realTarget} (root: ${realRoot})`,
    );
  }

  fsSync.rmSync(realTarget, { recursive: true, force });
}
