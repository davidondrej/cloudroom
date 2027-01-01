import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  isSkippedSkillTreeEntry,
  SKILL_TREE_MAX_BYTES,
  SKILL_TREE_MAX_DEPTH,
  SKILL_TREE_MAX_FILES,
  type HostDaemonSkillTree,
} from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import { SKILL_FILE_NAME } from "./command-discovery.js";
import { isFsErrorWithCode } from "./fs-errors.js";
import { safeRemoveInsideRoot } from "./safe-fs-remove.js";
import { runInSerialLane } from "./serial-lane.js";
import type { FetchSkillTree } from "./skill-trees.js";

export const STORE_CONTENT_SUBDIR = "content";
export const MAX_SKILL_STORE_TREES = 64;

const STORE_CONFIG = {
  subpath: ["runtime", "skill-store"] as const,
  completeFile: ".complete",
  lastUsedFile: ".last-used",
  renameRetries: 5,
  renameRetryDelayMs: 50,
  skillNamePattern: /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u,
} as const;

export interface CollectedSkillFile {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly relativePath: string;
}

export interface CollectedSkillDirectory {
  readonly relativePath: string;
}

export interface CollectedDirectorySnapshot {
  changedAtMs: number;
  readonly directories: CollectedSkillDirectory[];
  readonly fileStats: string[];
  readonly files: CollectedSkillFile[];
  totalBytes: number;
}

export interface MaterializedSkillFiles {
  readonly directories: readonly CollectedSkillDirectory[];
  readonly files: readonly CollectedSkillFile[];
}

type EvictionCallback = (
  storeRoot: string,
  keptContentPaths: ReadonlySet<string>,
) => void;

export function codePointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function skillStoreRoot(dataDir: string): string {
  return path.join(dataDir, ...STORE_CONFIG.subpath);
}

class SkillStorePinTable {
  private readonly refsByDataDir = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<EvictionCallback>();

  addListener(callback: EvictionCallback): void {
    this.listeners.add(callback);
  }

  notifyEviction(storeRoot: string, keptPaths: ReadonlySet<string>): void {
    for (const cb of this.listeners) cb(storeRoot, keptPaths);
  }

  pin(dataDir: string, hashes: readonly string[]): void {
    if (hashes.length === 0) return;
    let counts = this.refsByDataDir.get(dataDir);
    if (!counts) {
      counts = new Map();
      this.refsByDataDir.set(dataDir, counts);
    }
    for (const hash of hashes) {
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }
  }

  unpin(dataDir: string, hashes: readonly string[]): void {
    const counts = this.refsByDataDir.get(dataDir);
    if (!counts) return;
    for (const hash of hashes) {
      const next = (counts.get(hash) ?? 0) - 1;
      if (next <= 0) counts.delete(hash);
      else counts.set(hash, next);
    }
    if (counts.size === 0) this.refsByDataDir.delete(dataDir);
  }

  pinnedSet(dataDir: string): Set<string> {
    return new Set(this.refsByDataDir.get(dataDir)?.keys() ?? []);
  }
}

class SkillTreeLimitError extends Error {}

class SkillDirectoryScanner {
  sawDependency = false;
  private readonly snapshot: CollectedDirectorySnapshot = {
    changedAtMs: 0,
    directories: [],
    fileStats: [],
    files: [],
    totalBytes: 0,
  };

  constructor(
    private readonly rootPath: string,
    private readonly readFiles: boolean,
    private readonly skipDependencies: boolean,
  ) {}

  async run(): Promise<CollectedDirectorySnapshot> {
    await this.visit(this.rootPath, 0);
    return this.snapshot;
  }

  private async visit(currentDir: string, depth: number): Promise<void> {
    if (depth > SKILL_TREE_MAX_DEPTH) {
      throw new SkillTreeLimitError(
        `Skill tree exceeds max depth ${SKILL_TREE_MAX_DEPTH}: ${this.rootPath}`,
      );
    }

    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((left, right) => codePointCompare(left.name, right.name));

    for (const entry of entries) {
      // Skip ignored skill tree entries/folders, the same rule as the server's walkSkillTreeFiles (#3652).
      if (
        isSkippedSkillTreeEntry(
          entry.name,
          entry.isFile(),
          this.skipDependencies,
        )
      ) {
        continue;
      }
      this.sawDependency ||= isSkippedSkillTreeEntry(
        entry.name,
        entry.isFile(),
        true,
      );
      await this.inspectEntry(currentDir, entry.name, depth);
    }
  }

  private async inspectEntry(
    parentDir: string,
    entryName: string,
    depth: number,
  ): Promise<void> {
    const fullPath = path.join(parentDir, entryName);
    if (!isPathWithinDirectory(this.rootPath, fullPath)) {
      throw new Error(`Skill tree entry escapes source root: ${fullPath}`);
    }
    const relPath = path
      .relative(this.rootPath, fullPath)
      .split(path.sep)
      .join("/");
    const info = await fs.lstat(fullPath);

    if (info.isSymbolicLink()) {
      throw new Error(`Skill tree contains a symlink: ${fullPath}`);
    }
    if (info.isDirectory()) {
      this.snapshot.directories.push({ relativePath: relPath });
      await this.visit(fullPath, depth + 1);
      return;
    }
    if (!info.isFile()) {
      throw new Error(`Skill tree entry is not a regular file: ${fullPath}`);
    }

    this.assertLimits(info.size);
    if (this.readFiles) {
      this.snapshot.files.push({
        bytes: await fs.readFile(fullPath),
        mode: info.mode & 0o777,
        relativePath: relPath,
      });
    }
    this.snapshot.fileStats.push(
      `${relPath}\0${info.mode}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}\0${info.ino}`,
    );
    this.snapshot.changedAtMs = Math.max(
      this.snapshot.changedAtMs,
      info.mtimeMs,
      info.ctimeMs,
    );
    this.snapshot.totalBytes += info.size;
  }

  private assertLimits(fileSize: number): void {
    if (this.snapshot.fileStats.length + 1 > SKILL_TREE_MAX_FILES) {
      throw new SkillTreeLimitError(
        `Skill tree exceeds max file count ${SKILL_TREE_MAX_FILES}: ${this.rootPath}`,
      );
    }
    if (this.snapshot.totalBytes + fileSize > SKILL_TREE_MAX_BYTES) {
      throw new SkillTreeLimitError(
        `Skill tree exceeds max byte count ${SKILL_TREE_MAX_BYTES}: ${this.rootPath}`,
      );
    }
  }
}

class SkillStoreCoordinator {
  private readonly activePulls = new Map<string, Promise<string>>();
  private readonly dirLanes = new Map<string, Promise<void>>();
  readonly pins = new SkillStorePinTable();

  enqueueGc(dataDir: string): Promise<void> {
    return runInSerialLane(this.dirLanes, dataDir, () =>
      this.collectGarbage(dataDir),
    );
  }

  async collectGarbage(dataDir: string): Promise<void> {
    const storeRoot = skillStoreRoot(dataDir);
    const entries = await this.readStoreEntries(storeRoot);
    if (!entries) return;

    const completed = await this.scanCompletedTrees(storeRoot, entries);
    completed.sort(
      (a, b) => b.usedAt - a.usedAt || codePointCompare(a.name, b.name),
    );

    const pinned = this.pins.pinnedSet(dataDir);
    const overflow = Math.max(0, completed.length - MAX_SKILL_STORE_TREES);
    const evictCandidates = completed.filter((item) => !pinned.has(item.name));
    const evictNames = new Set(
      evictCandidates
        .slice(Math.max(0, evictCandidates.length - overflow))
        .map((item) => item.name),
    );

    const retainedContentPaths = new Set<string>();
    for (const item of completed) {
      if (!evictNames.has(item.name)) {
        retainedContentPaths.add(
          path.join(storeRoot, item.name, STORE_CONTENT_SUBDIR),
        );
      }
    }
    this.pins.notifyEviction(storeRoot, retainedContentPaths);

    await Promise.all(
      [...evictNames].map((name) =>
        safeRemoveInsideRoot({
          force: true,
          rootDir: storeRoot,
          targetPath: path.join(storeRoot, name),
        }),
      ),
    );
  }

  ensureTree(args: {
    dataDir: string;
    fetchSkillTree: FetchSkillTree;
    name: string;
    treeHash: string;
  }): Promise<string> {
    const pullKey = `${args.dataDir}\0${args.treeHash}`;
    const existing = this.activePulls.get(pullKey);
    if (existing) return existing;

    const pullPromise = runInSerialLane(this.dirLanes, args.dataDir, () =>
      this.resolveOrFetchTree(args),
    ).finally(() => {
      if (this.activePulls.get(pullKey) === pullPromise) {
        this.activePulls.delete(pullKey);
      }
    });

    this.activePulls.set(pullKey, pullPromise);
    return pullPromise;
  }

  private async resolveOrFetchTree(args: {
    dataDir: string;
    fetchSkillTree: FetchSkillTree;
    name: string;
    treeHash: string;
  }): Promise<string> {
    const storeRoot = skillStoreRoot(args.dataDir);
    const treeDir = path.join(storeRoot, args.treeHash);
    const contentDir = path.join(treeDir, STORE_CONTENT_SUBDIR);

    const hit = await this.tryTouchCachedTree(treeDir, contentDir);
    if (hit) {
      await this.collectGarbage(args.dataDir);
      return contentDir;
    }

    const remoteTree = await args.fetchSkillTree(args.treeHash);
    return this.storeValidatedTree(
      args.dataDir,
      args.name,
      args.treeHash,
      remoteTree,
    );
  }

  private async tryTouchCachedTree(
    treeDir: string,
    contentDir: string,
  ): Promise<boolean> {
    try {
      await fs.access(path.join(treeDir, STORE_CONFIG.completeFile));
      await fs.access(contentDir);
      await fs.writeFile(path.join(treeDir, STORE_CONFIG.lastUsedFile), "");
      return true;
    } catch (caught) {
      if (isFsErrorWithCode(caught, "ENOENT")) return false;
      throw caught;
    }
  }

  private async storeValidatedTree(
    dataDir: string,
    skillName: string,
    expectedHash: string,
    tree: HostDaemonSkillTree,
  ): Promise<string> {
    if (tree.treeHash !== expectedHash) {
      throw new Error(
        `Fetched skill tree hash mismatch: expected ${expectedHash}, received ${tree.treeHash}`,
      );
    }
    const decodedFiles = decodeTreeEntries(tree, skillName);
    const actualHash = computeStoredTreeHash(decodedFiles);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Fetched skill tree content hash mismatch: expected ${expectedHash}, computed ${actualHash}`,
      );
    }

    const storeRoot = skillStoreRoot(dataDir);
    const finalTreeDir = path.join(storeRoot, expectedHash);
    const finalContentDir = path.join(finalTreeDir, STORE_CONTENT_SUBDIR);
    // Invalidate any stale in-memory cache entry for this content path before rewriting.
    this.pins.notifyEviction(finalContentDir, new Set());

    await fs.mkdir(storeRoot, { recursive: true });
    const stagingDir = path.join(
      storeRoot,
      `.tmp-${expectedHash}-${process.pid}-${Date.now()}-${randomUUID()}`,
    );
    const stagingContentDir = path.join(stagingDir, STORE_CONTENT_SUBDIR);

    try {
      await materializeSkillFiles(stagingContentDir, {
        directories: [],
        files: decodedFiles,
      });
      await fs.writeFile(path.join(stagingDir, STORE_CONFIG.lastUsedFile), "");
      await fs.writeFile(
        path.join(stagingDir, STORE_CONFIG.completeFile),
        "complete\n",
      );
      await publishAtomicDirectory({
        completeMarkerPath: path.join(finalTreeDir, STORE_CONFIG.completeFile),
        destinationPath: finalTreeDir,
        owningRoot: storeRoot,
        tempPath: stagingDir,
      });
    } catch (caught) {
      await safeRemoveInsideRoot({
        force: true,
        rootDir: storeRoot,
        targetPath: stagingDir,
      });
      throw caught;
    }

    await fs.writeFile(path.join(finalTreeDir, STORE_CONFIG.lastUsedFile), "");
    await this.collectGarbage(dataDir);
    return finalContentDir;
  }

  private async readStoreEntries(storeRoot: string): Promise<Dirent[] | null> {
    try {
      return await fs.readdir(storeRoot, { withFileTypes: true });
    } catch (caught) {
      if (isFsErrorWithCode(caught, "ENOENT")) return null;
      throw caught;
    }
  }

  private async scanCompletedTrees(
    storeRoot: string,
    entries: readonly Dirent[],
  ): Promise<Array<{ name: string; usedAt: number }>> {
    const result: Array<{ name: string; usedAt: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
      const treeDir = path.join(storeRoot, entry.name);
      try {
        await fs.access(path.join(treeDir, STORE_CONFIG.completeFile));
        const used = await fs.stat(
          path.join(treeDir, STORE_CONFIG.lastUsedFile),
        );
        result.push({ name: entry.name, usedAt: used.mtimeMs });
      } catch (caught) {
        if (!isFsErrorWithCode(caught, "ENOENT")) throw caught;
      }
    }
    return result;
  }
}

const storeCoordinator = new SkillStoreCoordinator();

export function registerStoreEvictionListener(
  listener: EvictionCallback,
): void {
  storeCoordinator.pins.addListener(listener);
}

export function pinActiveStoreTrees(
  dataDir: string,
  hashes: readonly string[],
): void {
  storeCoordinator.pins.pin(dataDir, hashes);
}

export function unpinActiveStoreTrees(
  dataDir: string,
  hashes: readonly string[],
): void {
  storeCoordinator.pins.unpin(dataDir, hashes);
}

export function assertValidSkillInputs(args: {
  name: string;
  sourceRootPath: string;
  skillFilePath: string;
}): void {
  const checks: ReadonlyArray<[boolean, string]> = [
    [
      STORE_CONFIG.skillNamePattern.test(args.name),
      `Invalid injected skill name: ${args.name}`,
    ],
    [
      path.isAbsolute(args.sourceRootPath),
      `Injected skill source root must be absolute: ${args.sourceRootPath}`,
    ],
    [
      path.isAbsolute(args.skillFilePath),
      `Injected skill file path must be absolute: ${args.skillFilePath}`,
    ],
    [
      isPathWithinDirectory(args.sourceRootPath, args.skillFilePath),
      `Injected skill file path escapes source root: ${args.skillFilePath}`,
    ],
    [
      path.basename(args.skillFilePath) === SKILL_FILE_NAME,
      `Injected skill file path must end with ${SKILL_FILE_NAME}: ${args.skillFilePath}`,
    ],
  ];
  for (const [ok, message] of checks) {
    if (!ok) throw new Error(message);
  }
}

export async function collectSkillDirectorySnapshot(args: {
  name: string;
  sourceRootPath: string;
  skillFilePath: string;
  readFiles?: boolean;
}): Promise<CollectedDirectorySnapshot> {
  assertValidSkillInputs(args);

  const [rootInfo, manifestInfo] = await Promise.all([
    fs.lstat(args.sourceRootPath),
    fs.lstat(args.skillFilePath),
  ]);
  if (rootInfo.isSymbolicLink()) {
    throw new Error(
      `Injected skill source root is a symlink: ${args.sourceRootPath}`,
    );
  }
  if (!rootInfo.isDirectory()) {
    throw new Error(
      `Injected skill source root is not a directory: ${args.sourceRootPath}`,
    );
  }
  if (manifestInfo.isSymbolicLink()) {
    throw new Error(`Injected skill file is a symlink: ${args.skillFilePath}`);
  }
  if (!manifestInfo.isFile()) {
    throw new Error(
      `Injected skill file is not a regular file: ${args.skillFilePath}`,
    );
  }

  const readFiles = args.readFiles ?? true;
  const scanner = new SkillDirectoryScanner(
    args.sourceRootPath,
    readFiles,
    false,
  );
  try {
    return await scanner.run();
  } catch (error) {
    if (error instanceof SkillTreeLimitError && !scanner.sawDependency) {
      throw error;
    }
    return new SkillDirectoryScanner(
      args.sourceRootPath,
      readFiles,
      true,
    ).run();
  }
}

export async function materializeSkillFiles(
  destinationDir: string,
  materialized: MaterializedSkillFiles,
): Promise<void> {
  await fs.mkdir(destinationDir, { recursive: true });
  for (const dir of materialized.directories) {
    await fs.mkdir(path.join(destinationDir, dir.relativePath), {
      recursive: true,
    });
  }
  for (const file of materialized.files) {
    const destPath = path.join(destinationDir, file.relativePath);
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.writeFile(destPath, file.bytes, { mode: file.mode });
    await fs.chmod(destPath, file.mode);
  }
}

export async function copyInjectedSkillSource(args: {
  destinationPath: string;
  name: string;
  sourceRootPath: string;
  skillFilePath: string;
}): Promise<void> {
  const snapshot = await collectSkillDirectorySnapshot({
    name: args.name,
    skillFilePath: args.skillFilePath,
    sourceRootPath: args.sourceRootPath,
  });
  await materializeSkillFiles(args.destinationPath, snapshot);
}

export async function publishAtomicDirectory(args: {
  owningRoot: string;
  tempPath: string;
  destinationPath: string;
  completeMarkerPath: string;
}): Promise<void> {
  let firstError: unknown;
  for (let attempt = 1; attempt <= STORE_CONFIG.renameRetries; attempt += 1) {
    try {
      await fs.rename(args.tempPath, args.destinationPath);
      return;
    } catch (caught) {
      const targetOccupied =
        isFsErrorWithCode(caught, "EEXIST") ||
        isFsErrorWithCode(caught, "ENOTEMPTY");
      const transientLock =
        isFsErrorWithCode(caught, "EPERM") ||
        isFsErrorWithCode(caught, "EBUSY");
      if (!targetOccupied && !transientLock) throw caught;

      const published =
        targetOccupied ||
        (await fs
          .access(args.completeMarkerPath)
          .then(() => true)
          .catch(() => false));
      if (published) {
        await safeRemoveInsideRoot({
          force: true,
          rootDir: args.owningRoot,
          targetPath: args.tempPath,
        });
        return;
      }

      firstError ??= caught;
      if (attempt === STORE_CONFIG.renameRetries) throw firstError;
      await delay(STORE_CONFIG.renameRetryDelayMs);
    }
  }
}

export function computeStoredTreeHash(
  files: readonly CollectedSkillFile[],
): string {
  const hasher = createHash("sha256").update("room-skill-tree-v1");
  for (const file of files) {
    hasher
      .update(
        `\0file\0${file.relativePath}\0${file.mode.toString(8)}\0${file.bytes.length}\0`,
      )
      .update(file.bytes);
  }
  return hasher.digest("hex");
}

export async function hashInstalledSkillDirectory(args: {
  name: string;
  skillDirectoryPath: string;
}): Promise<string | null> {
  try {
    const snapshot = await collectSkillDirectorySnapshot({
      name: args.name,
      skillFilePath: path.join(args.skillDirectoryPath, SKILL_FILE_NAME),
      sourceRootPath: args.skillDirectoryPath,
    });
    const sortedFiles = [...snapshot.files].sort((left, right) =>
      codePointCompare(left.relativePath, right.relativePath),
    );
    return computeStoredTreeHash(sortedFiles);
  } catch {
    return null;
  }
}

function decodeTreeEntries(
  tree: HostDaemonSkillTree,
  skillName: string,
): CollectedSkillFile[] {
  if (tree.entries.length > SKILL_TREE_MAX_FILES) {
    throw new Error(
      `Skill ${skillName} has ${tree.entries.length} files, over the ${SKILL_TREE_MAX_FILES} file limit`,
    );
  }

  const seen = new Set<string>();
  const files: CollectedSkillFile[] = [];
  let accumulatedBytes = 0;

  for (const entry of tree.entries) {
    const unsafe =
      entry.path.includes("\\") ||
      path.posix.isAbsolute(entry.path) ||
      entry.path
        .split("/")
        .some((segment) => segment === "" || segment === "..");
    if (unsafe) {
      throw new Error(`Skill tree entry has unsafe path: ${entry.path}`);
    }
    if (seen.has(entry.path)) {
      throw new Error(`Skill tree contains duplicate path: ${entry.path}`);
    }
    seen.add(entry.path);

    const decoded = Buffer.from(entry.contentBase64, "base64");
    const rawTrimmed = entry.contentBase64.replace(/=+$/u, "");
    const roundTrip = decoded.toString("base64").replace(/=+$/u, "");
    if (rawTrimmed !== roundTrip) {
      throw new Error(
        `Skill tree entry has invalid base64 content: ${entry.path}`,
      );
    }

    accumulatedBytes += decoded.length;
    if (accumulatedBytes > SKILL_TREE_MAX_BYTES) {
      throw new Error(
        `Skill ${skillName} has at least ${accumulatedBytes} bytes, over the ${SKILL_TREE_MAX_BYTES} byte limit`,
      );
    }
    files.push({
      bytes: decoded,
      mode: entry.mode,
      relativePath: entry.path,
    });
  }

  files.sort((a, b) => codePointCompare(a.relativePath, b.relativePath));
  return files;
}

export function runSkillStoreGarbageCollection(dataDir: string): Promise<void> {
  return storeCoordinator.collectGarbage(dataDir);
}

export function enqueueStoreGarbageCollection(dataDir: string): Promise<void> {
  return storeCoordinator.enqueueGc(dataDir);
}

export function ensureStoredSkillTree(args: {
  dataDir: string;
  fetchSkillTree: FetchSkillTree;
  name: string;
  treeHash: string;
}): Promise<string> {
  return storeCoordinator.ensureTree(args);
}
