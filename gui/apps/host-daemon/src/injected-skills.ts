import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentRuntimeSkillRoot } from "@cloudroom/agent-runtime";
import { resolveUserSkillsRootPath } from "@cloudroom/config/skill-storage-paths";
import type { HostDaemonInjectedSkillSource } from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import { isFsErrorWithCode } from "./fs-errors.js";
import {
  assertValidSkillInputs,
  codePointCompare,
  collectSkillDirectorySnapshot,
  copyInjectedSkillSource,
  enqueueStoreGarbageCollection,
  ensureStoredSkillTree,
  hashInstalledSkillDirectory,
  MAX_SKILL_STORE_TREES,
  materializeSkillFiles,
  pinActiveStoreTrees,
  publishAtomicDirectory,
  registerStoreEvictionListener,
  unpinActiveStoreTrees,
  type CollectedSkillDirectory,
  type CollectedSkillFile,
  type MaterializedSkillFiles,
} from "./injected-skill-store.js";
import { safeRemoveInsideRoot } from "./safe-fs-remove.js";
import type { FetchSkillTree } from "./skill-trees.js";

export {
  copyInjectedSkillSource,
  ensureStoredSkillTree,
  hashInstalledSkillDirectory,
  MAX_SKILL_STORE_TREES,
};

const STAGE_SUBPATH = ["runtime", "global-skills"] as const;
const PATH_CACHE_CAPACITY = 512;
const COARSE_MTIME_GUARD_MS = 2_000;
const STALE_TEMP_STAGE_MAX_AGE_MS = 60 * 60_000;
// Retired stages stay on disk briefly because an active agent session can still
// run a script there after the catalog changed (#4187): a stage no longer active
// is pruned only after retention expires or the cap is exceeded.
const RETIRED_STAGE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MAX_RETAINED_RETIRED_STAGES = 16;

export const EMPTY_SKILL_CATALOG_HASH = createHash("sha256")
  .update("room-global-skills-v1-empty")
  .digest("hex");

export interface InjectedSkillsLogger {
  debug(context: object, message: string): void;
  warn(context: object, message: string): void;
}

type PathSkillInput = Exclude<HostDaemonInjectedSkillSource, { kind: "tree" }>;
type TreeSkillInput = Extract<HostDaemonInjectedSkillSource, { kind: "tree" }>;

interface StagedSkillEntry {
  readonly directories: readonly CollectedSkillDirectory[];
  readonly files: readonly CollectedSkillFile[] | null;
  readonly fileDigests: string;
  readonly skillFilePath: string;
  readonly source: HostDaemonInjectedSkillSource;
  readonly sourceRootPath: string;
  readonly totalBytes: number;
}

interface CachedPathSkillEntry extends StagedSkillEntry {
  readonly fileStats: readonly string[];
}

const NOOP_LOGGER: InjectedSkillsLogger = {
  debug: () => undefined,
  warn: () => undefined,
};

const inflightStageWrites = new Map<string, Promise<string>>();
// Cached content-addressed trees are walked and hashed once, not on every prompt (#2892).
// File bytes are dropped after hashing and read again only to build a new stage (#2892).
const storedTreeCache = new Map<string, StagedSkillEntry>();
// Path-based skill trees cache file stat tuples and re-read only when a path or stat changes (#2892).
const pathTreeLru = new Map<string, CachedPathSkillEntry>();

registerStoreEvictionListener((prefixOrKey, keptPaths) => {
  if (keptPaths.size === 0 && storedTreeCache.has(prefixOrKey)) {
    storedTreeCache.delete(prefixOrKey);
    return;
  }
  const dirPrefix = `${prefixOrKey}${path.sep}`;
  for (const key of storedTreeCache.keys()) {
    if (key.startsWith(dirPrefix) && !keptPaths.has(key)) {
      storedTreeCache.delete(key);
    }
  }
});

export async function ensureUserSkillsRootPath(
  homeDir: string,
): Promise<string> {
  const userRoot = resolveUserSkillsRootPath(homeDir);
  await fs.mkdir(userRoot, { recursive: true });
  return userRoot;
}

function stagingRootDir(dataDir: string): string {
  return path.join(dataDir, ...STAGE_SUBPATH);
}

function stageCatalogDir(dataDir: string, catalogHash: string): string {
  return path.join(stagingRootDir(dataDir), catalogHash);
}

function targetBucketDirName(source: HostDaemonInjectedSkillSource): string {
  // Separate project skills from global ~/.cloudroom/skills so providers can apply
  // each folder's own settings in Full access (#4258).
  const isProjectType =
    source.sourceType === "project" || source.sourceType === "shared-project";
  if (!isProjectType) {
    return "skills";
  }
  const insideUserGlobal = isPathWithinDirectory(
    resolveUserSkillsRootPath(homedir()),
    path.resolve(source.sourceRootPath),
  );
  return insideUserGlobal ? "skills" : "project-skills";
}

function digestMaterializedFiles(files: readonly CollectedSkillFile[]): string {
  let acc = "";
  for (const file of files) {
    const hex = createHash("sha256").update(file.bytes).digest("hex");
    acc += `\0file\0${file.relativePath}\0${hex}\0${file.mode.toString(8)}`;
  }
  return acc;
}

async function readSkillEntryFromDisk(args: {
  source: HostDaemonInjectedSkillSource;
  sourceRootPath: string;
  skillFilePath: string;
}): Promise<StagedSkillEntry & { changedAtMs: number; fileStats: string[] }> {
  const snapshot = await collectSkillDirectorySnapshot({
    name: args.source.name,
    sourceRootPath: args.sourceRootPath,
    skillFilePath: args.skillFilePath,
  });
  return {
    changedAtMs: snapshot.changedAtMs,
    directories: snapshot.directories,
    fileStats: snapshot.fileStats,
    files: snapshot.files,
    fileDigests: digestMaterializedFiles(snapshot.files),
    skillFilePath: args.skillFilePath,
    source: args.source,
    sourceRootPath: args.sourceRootPath,
    totalBytes: snapshot.totalBytes,
  };
}

async function loadStoredTreeEntry(args: {
  source: HostDaemonInjectedSkillSource;
  sourceRootPath: string;
  skillFilePath: string;
}): Promise<StagedSkillEntry> {
  const cached = storedTreeCache.get(args.sourceRootPath);
  if (cached && cached.skillFilePath === args.skillFilePath) {
    assertValidSkillInputs({
      name: args.source.name,
      sourceRootPath: args.sourceRootPath,
      skillFilePath: args.skillFilePath,
    });
    return { ...cached, source: args.source };
  }
  const fresh = await readSkillEntryFromDisk(args);
  storedTreeCache.set(args.sourceRootPath, { ...fresh, files: null });
  return fresh;
}

function touchPathCacheLru(entry: CachedPathSkillEntry): void {
  pathTreeLru.delete(entry.sourceRootPath);
  pathTreeLru.set(entry.sourceRootPath, entry);
  for (const key of pathTreeLru.keys()) {
    if (pathTreeLru.size <= PATH_CACHE_CAPACITY) {
      break;
    }
    pathTreeLru.delete(key);
  }
}

async function loadPathSkillEntry(
  source: PathSkillInput,
  logger: InjectedSkillsLogger,
): Promise<StagedSkillEntry | null> {
  const { sourceRootPath, skillFilePath } = source;
  try {
    const cached = pathTreeLru.get(sourceRootPath);
    if (cached && cached.skillFilePath === skillFilePath) {
      const statOnly = await collectSkillDirectorySnapshot({
        name: source.name,
        sourceRootPath,
        skillFilePath,
        readFiles: false,
      });
      if (statOnly.fileStats.join("\0") === cached.fileStats.join("\0")) {
        touchPathCacheLru(cached);
        return { ...cached, source };
      }
    }

    const startedAt = Date.now();
    const fresh = await readSkillEntryFromDisk({
      source,
      sourceRootPath,
      skillFilePath,
    });
    if (startedAt - fresh.changedAtMs >= COARSE_MTIME_GUARD_MS) {
      touchPathCacheLru({ ...fresh, files: null });
    } else {
      pathTreeLru.delete(sourceRootPath);
    }
    return fresh;
  } catch (thrown) {
    pathTreeLru.delete(sourceRootPath);
    const reason =
      thrown instanceof Error && thrown.message.trim().length > 0
        ? thrown.message
        : "Unable to stage injected skill";
    logger.warn(
      {
        name: source.name,
        sourceRootPath,
        sourceType: source.sourceType,
        reason,
      },
      "Skipping injected skill during staging",
    );
    return null;
  }
}

function computeCatalogHash(entries: readonly StagedSkillEntry[]): string {
  const hash = createHash("sha256");
  hash.update("room-global-skills-v1");
  for (const entry of entries) {
    hash.update("\0skill\0");
    hash.update(entry.source.name);
    hash.update("\0");
    hash.update(entry.source.description);
    hash.update("\0");
    hash.update(entry.source.sourceType);
    hash.update("\0");
    // Names the layout bucket too, so a stage from before #4258 is never reused.
    hash.update(targetBucketDirName(entry.source));
    hash.update("\0");
    hash.update(
      entry.source.kind === "tree"
        ? entry.source.treeHash
        : entry.source.sourceRootPath,
    );
    hash.update(entry.fileDigests);
  }
  return hash.digest("hex");
}

async function stageExists(stageDir: string): Promise<boolean> {
  try {
    await fs.access(path.join(stageDir, "catalog.json"));
    return true;
  } catch (err) {
    if (isFsErrorWithCode(err, "ENOENT")) {
      return false;
    }
    throw err;
  }
}

async function resolveFilesForMaterialization(
  entry: StagedSkillEntry,
): Promise<MaterializedSkillFiles> {
  if (entry.files !== null) {
    return { directories: entry.directories, files: entry.files };
  }
  const fresh = await readSkillEntryFromDisk(entry);
  if (fresh.fileDigests !== entry.fileDigests) {
    throw new Error(
      `Stored skill tree changed on disk: ${entry.sourceRootPath}`,
    );
  }
  return { directories: fresh.directories, files: fresh.files! };
}

async function writeStageDirectory(
  dataDir: string,
  catalogHash: string,
  entries: readonly StagedSkillEntry[],
): Promise<string> {
  const stageRoot = stagingRootDir(dataDir);
  const destinationDir = stageCatalogDir(dataDir, catalogHash);
  const catalogJsonPath = path.join(destinationDir, "catalog.json");

  if (await stageExists(destinationDir)) {
    const nowSec = Date.now() / 1000;
    await fs.utimes(catalogJsonPath, nowSec, nowSec).catch(() => undefined);
    return destinationDir;
  }

  await fs.mkdir(stageRoot, { recursive: true });
  const tempDir = path.join(
    stageRoot,
    `.tmp-${catalogHash}-${process.pid}-${Date.now()}-${randomUUID()}`,
  );
  await safeRemoveInsideRoot({
    rootDir: stageRoot,
    targetPath: tempDir,
    force: true,
  });
  await fs.mkdir(path.join(tempDir, "skills"), { recursive: true });

  try {
    for (const entry of entries) {
      const materialized = await resolveFilesForMaterialization(entry);
      const skillDest = path.join(
        tempDir,
        targetBucketDirName(entry.source),
        entry.source.name,
      );
      await materializeSkillFiles(skillDest, materialized);
    }

    const catalogBody = {
      catalogHash,
      generatedAt: new Date().toISOString(),
      skills: entries.map((entry) => ({
        description: entry.source.description,
        name: entry.source.name,
        sourceRootPath:
          entry.source.kind === "tree"
            ? `skill-tree:${entry.source.treeHash}`
            : entry.source.sourceRootPath,
        sourceType: entry.source.sourceType,
      })),
    };
    await fs.writeFile(
      path.join(tempDir, "catalog.json"),
      `${JSON.stringify(catalogBody, null, 2)}\n`,
      "utf8",
    );

    await publishAtomicDirectory({
      owningRoot: stageRoot,
      tempPath: tempDir,
      destinationPath: destinationDir,
      completeMarkerPath: catalogJsonPath,
    });
  } catch (err) {
    await safeRemoveInsideRoot({
      rootDir: stageRoot,
      targetPath: tempDir,
      force: true,
    });
    throw err;
  }

  return destinationDir;
}

function writeStageDirectoryDeduplicated(
  dataDir: string,
  catalogHash: string,
  entries: readonly StagedSkillEntry[],
): Promise<string> {
  const key = `${dataDir}\0${catalogHash}`;
  const active = inflightStageWrites.get(key);
  if (active !== undefined) {
    return active;
  }
  const job = writeStageDirectory(dataDir, catalogHash, entries).finally(() => {
    if (inflightStageWrites.get(key) === job) {
      inflightStageWrites.delete(key);
    }
  });
  inflightStageWrites.set(key, job);
  return job;
}

function buildRuntimeSkillRoots(
  catalogHash: string,
  stageDir: string,
  entries: readonly StagedSkillEntry[],
): AgentRuntimeSkillRoot[] {
  const buckets = [
    ["global-skills", "skills"],
    ["project-skills", "project-skills"],
  ] as const;

  const result: AgentRuntimeSkillRoot[] = [];
  for (const [prefix, dirName] of buckets) {
    const matched = entries.filter(
      (entry) => targetBucketDirName(entry.source) === dirName,
    );
    if (matched.length === 0) {
      continue;
    }
    result.push({
      id: `${prefix}:${catalogHash}`,
      path: path.join(stageDir, dirName),
      skills: matched.map((entry) => ({
        name: entry.source.name,
        description: entry.source.description,
      })),
    });
  }
  return result;
}

function logTreePullFailure(
  logger: InjectedSkillsLogger,
  source: TreeSkillInput,
  thrown: unknown,
): void {
  const reason =
    thrown instanceof Error && thrown.message.trim().length > 0
      ? thrown.message
      : "Unable to pull injected skill tree";
  logger.warn(
    {
      name: source.name,
      treeHash: source.treeHash,
      sourceType: source.sourceType,
      reason,
    },
    "Failed to pull required injected skill tree",
  );
}

async function rehydrateMissingStageEntries(
  entries: StagedSkillEntry[],
  logger: InjectedSkillsLogger,
): Promise<void> {
  for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
    const item = entries[idx]!;
    if (item.files !== null) {
      continue;
    }
    if (item.source.kind !== "tree") {
      pathTreeLru.delete(item.sourceRootPath);
      const reloaded = await loadPathSkillEntry(item.source, logger);
      if (reloaded === null) {
        entries.splice(idx, 1);
      } else {
        entries[idx] = reloaded;
      }
      continue;
    }
    storedTreeCache.delete(item.sourceRootPath);
    try {
      entries[idx] = await loadStoredTreeEntry(item);
    } catch (err) {
      logTreePullFailure(logger, item.source, err);
      throw err;
    }
  }
}

export async function stageInjectedSkillSources(args: {
  dataDir: string;
  fetchSkillTree?: FetchSkillTree;
  injectedSkillSources: readonly HostDaemonInjectedSkillSource[];
  logger?: InjectedSkillsLogger;
}): Promise<{
  catalogHash: string;
  skillRoots: readonly AgentRuntimeSkillRoot[];
}> {
  if (args.injectedSkillSources.length === 0) {
    return { catalogHash: EMPTY_SKILL_CATALOG_HASH, skillRoots: [] };
  }

  const logger = args.logger ?? NOOP_LOGGER;
  const orderedSources = Array.from(args.injectedSkillSources).sort((a, b) =>
    codePointCompare(a.name, b.name),
  );
  const treeHashes = orderedSources.flatMap((src) =>
    src.kind === "tree" ? [src.treeHash] : [],
  );

  pinActiveStoreTrees(args.dataDir, treeHashes);
  try {
    const collected: StagedSkillEntry[] = [];
    for (const source of orderedSources) {
      if (source.kind === "tree") {
        try {
          if (!args.fetchSkillTree) {
            throw new Error("Skill tree fetch transport is unavailable");
          }
          const storeContentRoot = await ensureStoredSkillTree({
            dataDir: args.dataDir,
            fetchSkillTree: args.fetchSkillTree,
            name: source.name,
            treeHash: source.treeHash,
          });
          const entryFilePath = path.resolve(
            storeContentRoot,
            source.entryPath,
          );
          if (!isPathWithinDirectory(storeContentRoot, entryFilePath)) {
            throw new Error(
              `Injected skill entry path escapes tree: ${source.entryPath}`,
            );
          }
          collected.push(
            await loadStoredTreeEntry({
              source,
              sourceRootPath: storeContentRoot,
              skillFilePath: entryFilePath,
            }),
          );
        } catch (err) {
          logTreePullFailure(logger, source, err);
          throw err;
        }
        continue;
      }

      const pathEntry = await loadPathSkillEntry(source, logger);
      if (pathEntry !== null) {
        collected.push(pathEntry);
      }
    }

    collected.sort((a, b) => codePointCompare(a.source.name, b.source.name));
    const hasMetadataOnlyEntries = collected.some(
      (item) => item.files === null,
    );
    if (hasMetadataOnlyEntries) {
      const tentativeHash = computeCatalogHash(collected);
      if (!(await stageExists(stageCatalogDir(args.dataDir, tentativeHash)))) {
        await rehydrateMissingStageEntries(collected, logger);
      }
    }

    collected.sort((a, b) => codePointCompare(a.source.name, b.source.name));
    if (collected.length === 0) {
      return { catalogHash: EMPTY_SKILL_CATALOG_HASH, skillRoots: [] };
    }

    const catalogHash = computeCatalogHash(collected);
    const stageDir = await writeStageDirectoryDeduplicated(
      args.dataDir,
      catalogHash,
      collected,
    );
    return {
      catalogHash,
      skillRoots: buildRuntimeSkillRoots(catalogHash, stageDir, collected),
    };
  } finally {
    unpinActiveStoreTrees(args.dataDir, treeHashes);
    await enqueueStoreGarbageCollection(args.dataDir);
  }
}

export async function cleanupInjectedSkillStagingDirs(args: {
  dataDir: string;
  keepCatalogHashes: readonly string[];
  logger?: InjectedSkillsLogger;
}): Promise<void> {
  const stageRoot = stagingRootDir(args.dataDir);
  const keepSet = new Set(args.keepCatalogHashes);
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(stageRoot, { withFileTypes: true });
  } catch (err) {
    if (isFsErrorWithCode(err, "ENOENT")) {
      return;
    }
    throw err;
  }

  const logger = args.logger ?? NOOP_LOGGER;
  const retired: { name: string; usedAt: number }[] = [];

  await Promise.all(
    dirents.map(async (dirent) => {
      const fullPath = path.join(stageRoot, dirent.name);
      if (dirent.name.startsWith(".tmp-")) {
        let mtimeMs: number;
        try {
          mtimeMs = (await fs.stat(fullPath)).mtimeMs;
        } catch (err) {
          if (isFsErrorWithCode(err, "ENOENT")) {
            return;
          }
          throw err;
        }
        if (Date.now() - mtimeMs >= STALE_TEMP_STAGE_MAX_AGE_MS) {
          await safeRemoveInsideRoot({
            rootDir: stageRoot,
            targetPath: fullPath,
            force: true,
          });
        }
        return;
      }

      if (!dirent.isDirectory()) {
        await safeRemoveInsideRoot({
          rootDir: stageRoot,
          targetPath: fullPath,
          allowSymlinkLeaf: true,
          force: true,
        });
        return;
      }

      if (keepSet.has(dirent.name)) {
        return;
      }

      let usedAt = 0;
      try {
        usedAt = (await fs.stat(path.join(fullPath, "catalog.json"))).mtimeMs;
      } catch {
        // Incomplete stage; eligible for immediate eviction.
      }
      retired.push({ name: dirent.name, usedAt });
    }),
  );

  const now = Date.now();
  retired.sort(
    (a, b) => b.usedAt - a.usedAt || codePointCompare(a.name, b.name),
  );

  await Promise.all(
    retired
      .filter(
        (stage, idx) =>
          idx >= MAX_RETAINED_RETIRED_STAGES ||
          now - stage.usedAt >= RETIRED_STAGE_RETENTION_MS,
      )
      .map(async (stage) => {
        logger.debug(
          { catalogHash: stage.name, stagingRootPath: stageRoot },
          "Removing unused injected skill staging directory",
        );
        await safeRemoveInsideRoot({
          rootDir: stageRoot,
          targetPath: path.join(stageRoot, stage.name),
          force: true,
        });
      }),
  );
}
