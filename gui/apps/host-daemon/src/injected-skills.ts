import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveUserSkillsRootPath } from "@cloudroom/config/skill-storage-paths";
import type { AgentRuntimeSkillRoot } from "@cloudroom/agent-runtime";
import {
  isSkippedSkillTreeEntry,
  SKILL_TREE_MAX_BYTES as MAX_STAGED_SKILL_BYTES,
  SKILL_TREE_MAX_DEPTH as MAX_STAGED_SKILL_DEPTH,
  SKILL_TREE_MAX_FILES as MAX_STAGED_SKILL_FILES,
  type HostDaemonInjectedSkillSource,
  type HostDaemonSkillTree,
} from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import { SKILL_FILE_NAME } from "./command-discovery.js";
import { isFsErrorWithCode } from "./fs-errors.js";
import { runInSerialLane } from "./serial-lane.js";
import type { FetchSkillTree } from "./skill-trees.js";

const STAGING_ROOT_SEGMENTS = ["runtime", "global-skills"] as const;
const STORE_ROOT_SEGMENTS = ["runtime", "skill-store"] as const;
const STORE_CONTENT_DIR = "content";
const STORE_COMPLETE_MARKER = ".complete";
const STORE_LAST_USED_MARKER = ".last-used";
export const MAX_SKILL_STORE_TREES = 64;
const MAX_CACHED_PATH_SKILL_TREES = 512;
// A file changed this recently may change again without changing its stats
// (coarse timestamps), so its skill is read again on the next prompt.
const RECENT_CHANGE_WINDOW_MS = 2_000;
const PUBLISH_RENAME_ATTEMPTS = 5;
const PUBLISH_RENAME_RETRY_DELAY_MS = 50;
const STALE_TEMP_STAGING_DIR_AGE_MS = 60 * 60 * 1000;
// A chat keeps the skill paths of the catalog it ran with, and a later turn may
// still run a script there after the catalog changed (#4187): a stage no
// runtime uses is kept for a week after its last use, the newest 16 at most.
const RETIRED_STAGE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETIRED_STAGES = 16;
const SKILL_NAME_PATTERN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
export const EMPTY_SKILL_CATALOG_HASH = createHash("sha256")
  .update("room-global-skills-v1-empty")
  .digest("hex");

export interface InjectedSkillsLogger {
  debug(context: object, message: string): void;
  warn(context: object, message: string): void;
}

interface StageInjectedSkillSourcesArgs {
  dataDir: string;
  fetchSkillTree?: FetchSkillTree;
  injectedSkillSources: readonly HostDaemonInjectedSkillSource[];
  logger?: InjectedSkillsLogger;
}

interface CleanupInjectedSkillStagingDirsArgs {
  dataDir: string;
  keepCatalogHashes: readonly string[];
  logger?: InjectedSkillsLogger;
}

interface StagedInjectedSkills {
  catalogHash: string;
  skillRoots: readonly AgentRuntimeSkillRoot[];
}

interface CopyInjectedSkillSourceArgs {
  destinationPath: string;
  name: string;
  sourceRootPath: string;
  skillFilePath: string;
}

interface CollectedSkillFile {
  bytes: Buffer;
  mode: number;
  relativePath: string;
}

interface CollectedSkillDirectory {
  relativePath: string;
}

interface CollectedSkillTree {
  directories: CollectedSkillDirectory[];
  // Null for a tree reused from storedSkillTrees or pathSkillTrees: its bytes
  // are read again only to build a new stage (#2892).
  files: CollectedSkillFile[] | null;
  // Each file's path, sha256 and mode: the tree's part of the catalog hash.
  fileDigests: string;
  skillFilePath: string;
  source: HostDaemonInjectedSkillSource;
  sourceRootPath: string;
  totalBytes: number;
}

interface CollectSkillTreeArgs {
  source: HostDaemonInjectedSkillSource;
  sourceRootPath: string;
  skillFilePath: string;
}

interface CollectSkillDirectoryArgs {
  name: string;
  // False only stats the files, to compare a path skill with its cached tree.
  readFiles?: boolean;
  sourceRootPath: string;
  skillFilePath: string;
}

interface WalkSkillTreeArgs {
  currentPath: string;
  depth: number;
  readFiles: boolean;
  rootPath: string;
  skipDependencies: boolean;
  state: SkillTreeCollectionState;
}

interface SkillTreeCollectionState {
  // Newest mtime or ctime of any file.
  changedAtMs: number;
  directories: CollectedSkillDirectory[];
  // Each file's path and stats: a path skill is read again only when they
  // change (#2892).
  fileStats: string[];
  files: CollectedSkillFile[];
  totalBytes: number;
}

type CollectedSkillFiles = Pick<
  SkillTreeCollectionState,
  "directories" | "files"
>;

type PathSkillSource = Exclude<HostDaemonInjectedSkillSource, { kind: "tree" }>;

interface StageTreeArgs {
  skillDirectoryPath: string;
  tree: CollectedSkillFiles;
}

interface WriteStageRootArgs {
  catalogHash: string;
  dataDir: string;
  trees: readonly CollectedSkillTree[];
}

interface BuildSkillRootsArgs {
  catalogHash: string;
  stageRootPath: string;
  trees: readonly CollectedSkillTree[];
}

interface CatalogSkillEntry {
  description: string;
  name: string;
  sourceRootPath: string;
  sourceType: HostDaemonInjectedSkillSource["sourceType"];
}

interface CatalogFile {
  catalogHash: string;
  generatedAt: string;
  skills: CatalogSkillEntry[];
}

interface CreateCatalogFileArgs {
  catalogHash: string;
  trees: readonly CollectedSkillTree[];
}

const pendingStageRootWrites = new Map<string, Promise<string>>();
const pendingSkillTreePulls = new Map<string, Promise<string>>();
const skillStoreQueues = new Map<string, Promise<void>>();
const activeSkillTreeStages = new Map<string, Map<string, number>>();
// Store trees are content-addressed and never change once complete, so each is
// walked and hashed once, not on every prompt (#2892). Keyed by the tree's
// content path; gcSkillStore drops entries for trees the store no longer keeps.
const storedSkillTrees = new Map<string, CollectedSkillTree>();
// Path skills can change at any time, so each prompt stats their files and
// reads them only when a path or stat changed (#2892). Keyed by the skill's
// folder; a failed collection forgets it, and the least recently used go
// beyond MAX_CACHED_PATH_SKILL_TREES.
const pathSkillTrees = new Map<
  string,
  CollectedSkillTree & { fileStats: readonly string[] }
>();

function markActiveSkillTreeStages(
  dataDir: string,
  treeHashes: readonly string[],
): void {
  const counts =
    activeSkillTreeStages.get(dataDir) ?? new Map<string, number>();
  for (const treeHash of treeHashes) {
    counts.set(treeHash, (counts.get(treeHash) ?? 0) + 1);
  }
  activeSkillTreeStages.set(dataDir, counts);
}

function unmarkActiveSkillTreeStages(
  dataDir: string,
  treeHashes: readonly string[],
): void {
  const counts = activeSkillTreeStages.get(dataDir);
  if (!counts) return;
  for (const treeHash of treeHashes) {
    const count = counts.get(treeHash) ?? 0;
    if (count <= 1) counts.delete(treeHash);
    else counts.set(treeHash, count - 1);
  }
  if (counts.size === 0) activeSkillTreeStages.delete(dataDir);
}

function createNoopLogger(): InjectedSkillsLogger {
  return {
    debug: () => undefined,
    warn: () => undefined,
  };
}

// A repo's own skills (its .cloudroom/skills and .bb/skills, and shared
// project roots) get a root of their own: Claude loads them only with the
// folder's own settings, in Full access (#4258). The user's ~/.cloudroom/skills
// stays theirs when the workspace is their home folder.
function stagedSkillsDirName(source: HostDaemonInjectedSkillSource): string {
  return (source.sourceType === "project" ||
    source.sourceType === "shared-project") &&
    !isPathWithinDirectory(
      resolveUserSkillsRootPath(homedir()),
      path.resolve(source.sourceRootPath),
    )
    ? "project-skills"
    : "skills";
}

function resolveStagingRootPath(dataDir: string): string {
  return path.join(dataDir, ...STAGING_ROOT_SEGMENTS);
}

function resolveStageRootPath(dataDir: string, catalogHash: string): string {
  return path.join(resolveStagingRootPath(dataDir), catalogHash);
}

export async function ensureUserSkillsRootPath(
  homeDir: string,
): Promise<string> {
  const userSkillsRootPath = resolveUserSkillsRootPath(homeDir);
  await fs.mkdir(userSkillsRootPath, { recursive: true });
  return userSkillsRootPath;
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

function sortDirentsByName(left: Dirent, right: Dirent): number {
  return compareStringsByCodePoint(left.name, right.name);
}

function sortTreesByName(
  left: CollectedSkillTree,
  right: CollectedSkillTree,
): number {
  return compareStringsByCodePoint(left.source.name, right.source.name);
}

function compareStringsByCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertUsableSkillDirectory(args: CollectSkillDirectoryArgs): void {
  const { name, sourceRootPath, skillFilePath } = args;
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid injected skill name: ${name}`);
  }
  if (!path.isAbsolute(sourceRootPath)) {
    throw new Error(
      `Injected skill source root must be absolute: ${sourceRootPath}`,
    );
  }
  if (!path.isAbsolute(skillFilePath)) {
    throw new Error(
      `Injected skill file path must be absolute: ${skillFilePath}`,
    );
  }
  if (!isPathWithinDirectory(sourceRootPath, skillFilePath)) {
    throw new Error(
      `Injected skill file path escapes source root: ${skillFilePath}`,
    );
  }
  if (path.basename(skillFilePath) !== SKILL_FILE_NAME) {
    throw new Error(
      `Injected skill file path must end with ${SKILL_FILE_NAME}: ${skillFilePath}`,
    );
  }
}

async function walkSkillTree(args: WalkSkillTreeArgs): Promise<void> {
  if (args.depth > MAX_STAGED_SKILL_DEPTH) {
    throw new Error(
      `Skill tree exceeds max depth ${MAX_STAGED_SKILL_DEPTH}: ${args.rootPath}`,
    );
  }

  const entries = (
    await fs.readdir(args.currentPath, {
      withFileTypes: true,
    })
  ).sort(sortDirentsByName);

  for (const entry of entries) {
    if (
      isSkippedSkillTreeEntry(entry.name, entry.isFile(), args.skipDependencies)
    ) {
      continue;
    }
    const sourcePath = path.join(args.currentPath, entry.name);
    if (!isPathWithinDirectory(args.rootPath, sourcePath)) {
      throw new Error(`Skill tree entry escapes source root: ${sourcePath}`);
    }
    const relativePath = normalizeRelativePath(
      path.relative(args.rootPath, sourcePath),
    );
    const entryStat = await fs.lstat(sourcePath);
    if (entryStat.isSymbolicLink()) {
      throw new Error(`Skill tree contains a symlink: ${sourcePath}`);
    }
    if (entryStat.isDirectory()) {
      args.state.directories.push({ relativePath });
      await walkSkillTree({
        ...args,
        currentPath: sourcePath,
        depth: args.depth + 1,
      });
      continue;
    }
    if (!entryStat.isFile()) {
      throw new Error(`Skill tree entry is not a regular file: ${sourcePath}`);
    }
    if (args.state.fileStats.length + 1 > MAX_STAGED_SKILL_FILES) {
      throw new Error(
        `Skill tree exceeds max file count ${MAX_STAGED_SKILL_FILES}: ${args.rootPath}`,
      );
    }
    if (args.state.totalBytes + entryStat.size > MAX_STAGED_SKILL_BYTES) {
      throw new Error(
        `Skill tree exceeds max byte count ${MAX_STAGED_SKILL_BYTES}: ${args.rootPath}`,
      );
    }
    if (args.readFiles) {
      args.state.files.push({
        bytes: await fs.readFile(sourcePath),
        mode: entryStat.mode & 0o777,
        relativePath,
      });
    }
    args.state.fileStats.push(
      `${relativePath}\0${entryStat.mode}\0${entryStat.size}\0${entryStat.mtimeMs}\0${entryStat.ctimeMs}\0${entryStat.ino}`,
    );
    args.state.changedAtMs = Math.max(
      args.state.changedAtMs,
      entryStat.mtimeMs,
      entryStat.ctimeMs,
    );
    args.state.totalBytes += entryStat.size;
  }
}

async function collectSkillDirectory(
  args: CollectSkillDirectoryArgs,
): Promise<SkillTreeCollectionState> {
  assertUsableSkillDirectory(args);
  const rootStat = await fs.lstat(args.sourceRootPath);
  if (rootStat.isSymbolicLink()) {
    throw new Error(
      `Injected skill source root is a symlink: ${args.sourceRootPath}`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new Error(
      `Injected skill source root is not a directory: ${args.sourceRootPath}`,
    );
  }
  const skillFileStat = await fs.lstat(args.skillFilePath);
  if (skillFileStat.isSymbolicLink()) {
    throw new Error(`Injected skill file is a symlink: ${args.skillFilePath}`);
  }
  if (!skillFileStat.isFile()) {
    throw new Error(
      `Injected skill file is not a regular file: ${args.skillFilePath}`,
    );
  }

  // The whole tree if it fits, else the tree without dependency and cache
  // folders, the same rule as the server's walkSkillTreeFiles (#3652).
  const walk = async (skipDependencies: boolean) => {
    const state: SkillTreeCollectionState = {
      changedAtMs: 0,
      directories: [],
      fileStats: [],
      files: [],
      totalBytes: 0,
    };
    await walkSkillTree({
      currentPath: args.sourceRootPath,
      depth: 0,
      readFiles: args.readFiles ?? true,
      rootPath: args.sourceRootPath,
      skipDependencies,
      state,
    });
    return state;
  };
  return walk(false).catch(() => walk(true));
}

async function collectSkillTree(
  args: CollectSkillTreeArgs,
): Promise<CollectedSkillTree & SkillTreeCollectionState> {
  const state = await collectSkillDirectory({
    name: args.source.name,
    sourceRootPath: args.sourceRootPath,
    skillFilePath: args.skillFilePath,
  });

  return {
    changedAtMs: state.changedAtMs,
    directories: state.directories,
    fileStats: state.fileStats,
    files: state.files,
    fileDigests: state.files
      .map(
        (file) =>
          `\0file\0${file.relativePath}\0${createHash("sha256").update(file.bytes).digest("hex")}\0${file.mode.toString(8)}`,
      )
      .join(""),
    skillFilePath: args.skillFilePath,
    source: args.source,
    sourceRootPath: args.sourceRootPath,
    totalBytes: state.totalBytes,
  };
}

async function collectStoredSkillTree(
  args: CollectSkillTreeArgs,
): Promise<CollectedSkillTree> {
  const cached = storedSkillTrees.get(args.sourceRootPath);
  if (cached?.skillFilePath === args.skillFilePath) {
    assertUsableSkillDirectory({ ...args, name: args.source.name });
    return { ...cached, source: args.source };
  }
  const tree = await collectSkillTree(args);
  storedSkillTrees.set(args.sourceRootPath, { ...tree, files: null });
  return tree;
}

function rememberPathSkillTree(
  tree: CollectedSkillTree & { fileStats: readonly string[] },
): void {
  pathSkillTrees.delete(tree.sourceRootPath);
  pathSkillTrees.set(tree.sourceRootPath, tree);
  for (const key of pathSkillTrees.keys()) {
    if (pathSkillTrees.size <= MAX_CACHED_PATH_SKILL_TREES) break;
    pathSkillTrees.delete(key);
  }
}

// Null if the skill can't be staged: it is skipped with a warning, as before.
async function collectPathSkillTree(
  source: PathSkillSource,
  logger: InjectedSkillsLogger,
): Promise<CollectedSkillTree | null> {
  const { sourceRootPath, skillFilePath } = source;
  try {
    const cached = pathSkillTrees.get(sourceRootPath);
    if (cached?.skillFilePath === skillFilePath) {
      const { fileStats } = await collectSkillDirectory({
        name: source.name,
        readFiles: false,
        sourceRootPath,
        skillFilePath,
      });
      if (fileStats.join("\0") === cached.fileStats.join("\0")) {
        rememberPathSkillTree(cached);
        return { ...cached, source };
      }
    }
    const startedAtMs = Date.now();
    const tree = await collectSkillTree({
      source,
      sourceRootPath,
      skillFilePath,
    });
    if (startedAtMs - tree.changedAtMs >= RECENT_CHANGE_WINDOW_MS) {
      rememberPathSkillTree({ ...tree, files: null });
    } else {
      pathSkillTrees.delete(sourceRootPath);
    }
    return tree;
  } catch (error) {
    pathSkillTrees.delete(sourceRootPath);
    logger.warn(
      {
        name: source.name,
        sourceRootPath,
        sourceType: source.sourceType,
        reason:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Unable to stage injected skill",
      },
      "Skipping injected skill during staging",
    );
    return null;
  }
}

// Only if the stage was removed after stageInjectedSkillSources saw it: the
// reread must still match the digests the stage is named for.
async function readTreeFiles(
  tree: CollectedSkillTree,
): Promise<CollectedSkillFiles> {
  if (tree.files !== null) return { ...tree, files: tree.files };
  const fresh = await collectSkillTree(tree);
  if (fresh.fileDigests !== tree.fileDigests) {
    throw new Error(
      `Stored skill tree changed on disk: ${tree.sourceRootPath}`,
    );
  }
  return fresh;
}

function hashCollectedTrees(trees: readonly CollectedSkillTree[]): string {
  const hash = createHash("sha256");
  hash.update("room-global-skills-v1");
  for (const tree of trees) {
    hash.update("\0skill\0");
    hash.update(tree.source.name);
    hash.update("\0");
    hash.update(tree.source.description);
    hash.update("\0");
    hash.update(tree.source.sourceType);
    hash.update("\0");
    // Names the layout too, so a stage from before #4258 is never reused.
    hash.update(stagedSkillsDirName(tree.source));
    hash.update("\0");
    hash.update(
      tree.source.kind === "tree"
        ? tree.source.treeHash
        : tree.source.sourceRootPath,
    );
    hash.update(tree.fileDigests);
  }
  return hash.digest("hex");
}

async function copyCollectedTree(args: StageTreeArgs): Promise<void> {
  await fs.mkdir(args.skillDirectoryPath, { recursive: true });
  for (const directory of args.tree.directories) {
    await fs.mkdir(path.join(args.skillDirectoryPath, directory.relativePath), {
      recursive: true,
    });
  }
  for (const file of args.tree.files) {
    const destinationPath = path.join(
      args.skillDirectoryPath,
      file.relativePath,
    );
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, file.bytes, { mode: file.mode });
    await fs.chmod(destinationPath, file.mode);
  }
}

export async function copyInjectedSkillSource(
  args: CopyInjectedSkillSourceArgs,
): Promise<void> {
  const tree = await collectSkillDirectory({
    name: args.name,
    sourceRootPath: args.sourceRootPath,
    skillFilePath: args.skillFilePath,
  });
  await copyCollectedTree({
    skillDirectoryPath: args.destinationPath,
    tree,
  });
}

function createCatalogFile(args: CreateCatalogFileArgs): CatalogFile {
  return {
    catalogHash: args.catalogHash,
    generatedAt: new Date().toISOString(),
    skills: args.trees.map((tree) => ({
      description: tree.source.description,
      name: tree.source.name,
      sourceRootPath:
        tree.source.kind === "tree"
          ? `skill-tree:${tree.source.treeHash}`
          : tree.source.sourceRootPath,
      sourceType: tree.source.sourceType,
    })),
  };
}

// The destination is content-addressed, so a peer's complete copy is ours too.
// Windows reports that collision, or a scanner's open handle, as EPERM/EBUSY.
async function publishContentAddressedDir(args: {
  completePath: string;
  destinationPath: string;
  tempPath: string;
}): Promise<void> {
  let firstError: unknown;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(args.tempPath, args.destinationPath);
      return;
    } catch (error) {
      const collided =
        isFsErrorWithCode(error, "EEXIST") ||
        isFsErrorWithCode(error, "ENOTEMPTY");
      if (
        !collided &&
        !isFsErrorWithCode(error, "EPERM") &&
        !isFsErrorWithCode(error, "EBUSY")
      ) {
        throw error;
      }
      if (
        collided ||
        (await fs.access(args.completePath).then(
          () => true,
          () => false,
        ))
      ) {
        await fs.rm(args.tempPath, { recursive: true, force: true });
        return;
      }
      firstError ??= error;
      if (attempt >= PUBLISH_RENAME_ATTEMPTS) {
        throw firstError;
      }
      await delay(PUBLISH_RENAME_RETRY_DELAY_MS);
    }
  }
}

async function hasStageRoot(stageRootPath: string): Promise<boolean> {
  try {
    await fs.access(path.join(stageRootPath, "catalog.json"));
    return true;
  } catch (error) {
    if (!isFsErrorWithCode(error, "ENOENT")) {
      throw error;
    }
    return false;
  }
}

async function writeStageRoot(args: WriteStageRootArgs): Promise<string> {
  const stagingRootPath = resolveStagingRootPath(args.dataDir);
  const stageRootPath = resolveStageRootPath(args.dataDir, args.catalogHash);
  if (await hasStageRoot(stageRootPath)) {
    // catalog.json's mtime is the stage's last use for cleanup. Best effort:
    // a stage in use is kept anyway.
    const now = Date.now() / 1000;
    await fs
      .utimes(path.join(stageRootPath, "catalog.json"), now, now)
      .catch(() => {});
    return stageRootPath;
  }

  await fs.mkdir(stagingRootPath, { recursive: true });
  const tempRootPath = path.join(
    stagingRootPath,
    `.tmp-${args.catalogHash}-${process.pid}-${Date.now()}-${randomUUID()}`,
  );
  await fs.rm(tempRootPath, { recursive: true, force: true });
  await fs.mkdir(path.join(tempRootPath, "skills"), { recursive: true });

  try {
    for (const tree of args.trees) {
      await copyCollectedTree({
        skillDirectoryPath: path.join(
          tempRootPath,
          stagedSkillsDirName(tree.source),
          tree.source.name,
        ),
        tree: await readTreeFiles(tree),
      });
    }
    await fs.writeFile(
      path.join(tempRootPath, "catalog.json"),
      `${JSON.stringify(
        createCatalogFile({
          catalogHash: args.catalogHash,
          trees: args.trees,
        }),
        null,
        2,
      )}\n`,
      "utf8",
    );
    await publishContentAddressedDir({
      tempPath: tempRootPath,
      destinationPath: stageRootPath,
      completePath: path.join(stageRootPath, "catalog.json"),
    });
  } catch (error) {
    await fs.rm(tempRootPath, { recursive: true, force: true });
    throw error;
  }

  return stageRootPath;
}

function stageRootWriteKey(args: WriteStageRootArgs): string {
  return `${args.dataDir}\0${args.catalogHash}`;
}

async function writeStageRootOnce(args: WriteStageRootArgs): Promise<string> {
  const key = stageRootWriteKey(args);
  const pending = pendingStageRootWrites.get(key);
  if (pending) {
    return pending;
  }

  const write = writeStageRoot(args).finally(() => {
    pendingStageRootWrites.delete(key);
  });
  pendingStageRootWrites.set(key, write);
  return write;
}

function buildSkillRoots(args: BuildSkillRootsArgs): AgentRuntimeSkillRoot[] {
  return (
    [
      ["global-skills", "skills"],
      ["project-skills", "project-skills"],
    ] as const
  ).flatMap(([idPrefix, dirName]) => {
    const trees = args.trees.filter(
      (tree) => stagedSkillsDirName(tree.source) === dirName,
    );
    return trees.length === 0
      ? []
      : [
          {
            id: `${idPrefix}:${args.catalogHash}`,
            path: path.join(args.stageRootPath, dirName),
            skills: trees.map((tree) => ({
              name: tree.source.name,
              description: tree.source.description,
            })),
          },
        ];
  });
}

function resolveSkillStoreRootPath(dataDir: string): string {
  return path.join(dataDir, ...STORE_ROOT_SEGMENTS);
}

function resolveStoredTreeRootPath(dataDir: string, treeHash: string): string {
  return path.join(resolveSkillStoreRootPath(dataDir), treeHash);
}

function decodeTreeEntryContent(
  contentBase64: string,
  entryPath: string,
): Buffer {
  const bytes = Buffer.from(contentBase64, "base64");
  const normalizedInput = contentBase64.replace(/=+$/u, "");
  const normalizedDecoded = bytes.toString("base64").replace(/=+$/u, "");
  if (normalizedInput !== normalizedDecoded) {
    throw new Error(
      `Skill tree entry has invalid base64 content: ${entryPath}`,
    );
  }
  return bytes;
}

function validatedTreeEntries(
  tree: HostDaemonSkillTree,
  name: string,
): CollectedSkillFile[] {
  if (tree.entries.length > MAX_STAGED_SKILL_FILES) {
    throw new Error(
      `Skill ${name} has ${tree.entries.length} files, over the ${MAX_STAGED_SKILL_FILES} file limit`,
    );
  }
  const files: CollectedSkillFile[] = [];
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const entry of tree.entries) {
    if (
      entry.path.includes("\\") ||
      path.posix.isAbsolute(entry.path) ||
      entry.path
        .split("/")
        .some((segment) => segment === "" || segment === "..")
    ) {
      throw new Error(`Skill tree entry has unsafe path: ${entry.path}`);
    }
    if (paths.has(entry.path)) {
      throw new Error(`Skill tree contains duplicate path: ${entry.path}`);
    }
    paths.add(entry.path);
    const bytes = decodeTreeEntryContent(entry.contentBase64, entry.path);
    totalBytes += bytes.length;
    if (totalBytes > MAX_STAGED_SKILL_BYTES) {
      throw new Error(
        `Skill ${name} has at least ${totalBytes} bytes, over the ${MAX_STAGED_SKILL_BYTES} byte limit`,
      );
    }
    files.push({ bytes, mode: entry.mode, relativePath: entry.path });
  }
  return files.sort((left, right) =>
    compareStringsByCodePoint(left.relativePath, right.relativePath),
  );
}

function hashStoredTreeFiles(files: readonly CollectedSkillFile[]): string {
  const hash = createHash("sha256");
  hash.update("room-skill-tree-v1");
  for (const file of files) {
    hash.update("\0file\0");
    hash.update(file.relativePath);
    hash.update("\0");
    hash.update(file.mode.toString(8));
    hash.update("\0");
    hash.update(String(file.bytes.length));
    hash.update("\0");
    hash.update(file.bytes);
  }
  return hash.digest("hex");
}

export async function hashInstalledSkillDirectory(args: {
  name: string;
  skillDirectoryPath: string;
}): Promise<string | null> {
  try {
    const tree = await collectSkillDirectory({
      name: args.name,
      sourceRootPath: args.skillDirectoryPath,
      skillFilePath: path.join(args.skillDirectoryPath, SKILL_FILE_NAME),
    });
    return hashStoredTreeFiles(
      [...tree.files].sort((left, right) =>
        compareStringsByCodePoint(left.relativePath, right.relativePath),
      ),
    );
  } catch {
    return null;
  }
}

async function touchStoredTree(treeRootPath: string): Promise<void> {
  await fs.writeFile(path.join(treeRootPath, STORE_LAST_USED_MARKER), "");
}

async function gcSkillStore(dataDir: string): Promise<void> {
  const exemptTreeHashes = new Set(
    activeSkillTreeStages.get(dataDir)?.keys() ?? [],
  );
  const storeRootPath = resolveSkillStoreRootPath(dataDir);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(storeRootPath, { withFileTypes: true });
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) return;
    throw error;
  }
  const completeTrees: { name: string; usedAt: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) {
      continue;
    }
    const treeRootPath = path.join(storeRootPath, entry.name);
    try {
      await fs.access(path.join(treeRootPath, STORE_COMPLETE_MARKER));
      const stat = await fs.stat(
        path.join(treeRootPath, STORE_LAST_USED_MARKER),
      );
      completeTrees.push({ name: entry.name, usedAt: stat.mtimeMs });
    } catch (error) {
      if (!isFsErrorWithCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  completeTrees.sort(
    (left, right) =>
      right.usedAt - left.usedAt ||
      compareStringsByCodePoint(left.name, right.name),
  );
  const removalCount = Math.max(
    0,
    completeTrees.length - MAX_SKILL_STORE_TREES,
  );
  const evictionCandidates = completeTrees.filter(
    (entry) => !exemptTreeHashes.has(entry.name),
  );
  const evicted = evictionCandidates.slice(
    Math.max(0, evictionCandidates.length - removalCount),
  );
  const keptContentPaths = new Set(
    completeTrees
      .filter((entry) => !evicted.includes(entry))
      .map((entry) => path.join(storeRootPath, entry.name, STORE_CONTENT_DIR)),
  );
  for (const key of storedSkillTrees.keys()) {
    if (
      key.startsWith(`${storeRootPath}${path.sep}`) &&
      !keptContentPaths.has(key)
    ) {
      storedSkillTrees.delete(key);
    }
  }
  await Promise.all(
    evicted.map((entry) =>
      fs.rm(path.join(storeRootPath, entry.name), {
        recursive: true,
        force: true,
      }),
    ),
  );
}

async function writeFetchedTreeToStore(args: {
  dataDir: string;
  name: string;
  tree: HostDaemonSkillTree;
  treeHash: string;
}): Promise<string> {
  if (args.tree.treeHash !== args.treeHash) {
    throw new Error(
      `Fetched skill tree hash mismatch: expected ${args.treeHash}, received ${args.tree.treeHash}`,
    );
  }
  const files = validatedTreeEntries(args.tree, args.name);
  const actualHash = hashStoredTreeFiles(files);
  if (actualHash !== args.treeHash) {
    throw new Error(
      `Fetched skill tree content hash mismatch: expected ${args.treeHash}, computed ${actualHash}`,
    );
  }

  const storeRootPath = resolveSkillStoreRootPath(args.dataDir);
  const treeRootPath = resolveStoredTreeRootPath(args.dataDir, args.treeHash);
  storedSkillTrees.delete(path.join(treeRootPath, STORE_CONTENT_DIR));
  await fs.mkdir(storeRootPath, { recursive: true });
  const tempRootPath = path.join(
    storeRootPath,
    `.tmp-${args.treeHash}-${process.pid}-${Date.now()}-${randomUUID()}`,
  );
  const contentRootPath = path.join(tempRootPath, STORE_CONTENT_DIR);
  await fs.mkdir(contentRootPath, { recursive: true });
  try {
    for (const file of files) {
      const destinationPath = path.join(contentRootPath, file.relativePath);
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      await fs.writeFile(destinationPath, file.bytes, { mode: file.mode });
      await fs.chmod(destinationPath, file.mode);
    }
    await fs.writeFile(path.join(tempRootPath, STORE_LAST_USED_MARKER), "");
    await fs.writeFile(
      path.join(tempRootPath, STORE_COMPLETE_MARKER),
      "complete\n",
    );
    await publishContentAddressedDir({
      tempPath: tempRootPath,
      destinationPath: treeRootPath,
      completePath: path.join(treeRootPath, STORE_COMPLETE_MARKER),
    });
  } catch (error) {
    await fs.rm(tempRootPath, { recursive: true, force: true });
    throw error;
  }
  await touchStoredTree(treeRootPath);
  await gcSkillStore(args.dataDir);
  return path.join(treeRootPath, STORE_CONTENT_DIR);
}

export async function ensureStoredSkillTree(args: {
  dataDir: string;
  fetchSkillTree: FetchSkillTree;
  name: string;
  treeHash: string;
}): Promise<string> {
  const key = `${args.dataDir}\0${args.treeHash}`;
  const pending = pendingSkillTreePulls.get(key);
  if (pending) {
    return pending;
  }
  const pull = runInSerialLane(skillStoreQueues, args.dataDir, async () => {
    const treeRootPath = resolveStoredTreeRootPath(args.dataDir, args.treeHash);
    try {
      await fs.access(path.join(treeRootPath, STORE_COMPLETE_MARKER));
      await fs.access(path.join(treeRootPath, STORE_CONTENT_DIR));
      await touchStoredTree(treeRootPath);
      await gcSkillStore(args.dataDir);
      return path.join(treeRootPath, STORE_CONTENT_DIR);
    } catch (error) {
      if (!isFsErrorWithCode(error, "ENOENT")) {
        throw error;
      }
    }
    return writeFetchedTreeToStore({
      dataDir: args.dataDir,
      name: args.name,
      tree: await args.fetchSkillTree(args.treeHash),
      treeHash: args.treeHash,
    });
  }).finally(() => pendingSkillTreePulls.delete(key));
  pendingSkillTreePulls.set(key, pull);
  return pull;
}

function warnTreeSourceFailure(
  logger: InjectedSkillsLogger,
  source: Extract<HostDaemonInjectedSkillSource, { kind: "tree" }>,
  error: unknown,
): void {
  logger.warn(
    {
      name: source.name,
      treeHash: source.treeHash,
      sourceType: source.sourceType,
      reason:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Unable to pull injected skill tree",
    },
    "Failed to pull required injected skill tree",
  );
}

export async function stageInjectedSkillSources(
  args: StageInjectedSkillSourcesArgs,
): Promise<StagedInjectedSkills> {
  if (args.injectedSkillSources.length === 0) {
    return {
      catalogHash: EMPTY_SKILL_CATALOG_HASH,
      skillRoots: [],
    };
  }

  const logger = args.logger ?? createNoopLogger();
  const trees: CollectedSkillTree[] = [];
  const sortedSources = [...args.injectedSkillSources].sort((left, right) =>
    compareStringsByCodePoint(left.name, right.name),
  );
  const stagedTreeHashes = sortedSources.flatMap((source) =>
    source.kind === "tree" ? [source.treeHash] : [],
  );
  markActiveSkillTreeStages(args.dataDir, stagedTreeHashes);
  try {
    for (const source of sortedSources) {
      if (source.kind === "tree") {
        try {
          if (args.fetchSkillTree === undefined) {
            throw new Error("Skill tree fetch transport is unavailable");
          }
          const sourceRootPath = await ensureStoredSkillTree({
            dataDir: args.dataDir,
            fetchSkillTree: args.fetchSkillTree,
            name: source.name,
            treeHash: source.treeHash,
          });
          const skillFilePath = path.resolve(sourceRootPath, source.entryPath);
          if (!isPathWithinDirectory(sourceRootPath, skillFilePath)) {
            throw new Error(
              `Injected skill entry path escapes tree: ${source.entryPath}`,
            );
          }
          trees.push(
            await collectStoredSkillTree({
              source,
              sourceRootPath,
              skillFilePath,
            }),
          );
        } catch (error) {
          warnTreeSourceFailure(logger, source, error);
          throw error;
        }
        continue;
      }
      const tree = await collectPathSkillTree(source, logger);
      if (tree !== null) trees.push(tree);
    }
    // Reused trees carry no bytes. If their stage is gone, reread them, so
    // the new stage holds, and is named for, what is on disk now.
    if (
      trees.some((tree) => tree.files === null) &&
      !(await hasStageRoot(
        resolveStageRootPath(
          args.dataDir,
          hashCollectedTrees(trees.sort(sortTreesByName)),
        ),
      ))
    ) {
      for (let index = trees.length - 1; index >= 0; index -= 1) {
        const tree = trees[index];
        if (tree.files !== null) continue;
        if (tree.source.kind !== "tree") {
          pathSkillTrees.delete(tree.sourceRootPath);
          const fresh = await collectPathSkillTree(tree.source, logger);
          if (fresh === null) trees.splice(index, 1);
          else trees[index] = fresh;
          continue;
        }
        storedSkillTrees.delete(tree.sourceRootPath);
        try {
          trees[index] = await collectStoredSkillTree(tree);
        } catch (error) {
          warnTreeSourceFailure(logger, tree.source, error);
          throw error;
        }
      }
    }

    const sortedTrees = trees.sort(sortTreesByName);
    if (sortedTrees.length === 0) {
      return {
        catalogHash: EMPTY_SKILL_CATALOG_HASH,
        skillRoots: [],
      };
    }

    // Still marked: GC must not evict a tree the write may reread.
    const catalogHash = hashCollectedTrees(sortedTrees);
    const stageRootPath = await writeStageRootOnce({
      catalogHash,
      dataDir: args.dataDir,
      trees: sortedTrees,
    });
    return {
      catalogHash,
      skillRoots: buildSkillRoots({
        catalogHash,
        stageRootPath,
        trees: sortedTrees,
      }),
    };
  } finally {
    unmarkActiveSkillTreeStages(args.dataDir, stagedTreeHashes);
    await runInSerialLane(skillStoreQueues, args.dataDir, () =>
      gcSkillStore(args.dataDir),
    );
  }
}

export async function cleanupInjectedSkillStagingDirs(
  args: CleanupInjectedSkillStagingDirsArgs,
): Promise<void> {
  const stagingRootPath = resolveStagingRootPath(args.dataDir);
  const keep = new Set(args.keepCatalogHashes);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(stagingRootPath, { withFileTypes: true });
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }

  const logger = args.logger ?? createNoopLogger();
  const retired: { name: string; usedAt: number }[] = [];
  await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(stagingRootPath, entry.name);
      if (entry.name.startsWith(".tmp-")) {
        let mtimeMs: number;
        try {
          mtimeMs = (await fs.stat(entryPath)).mtimeMs;
        } catch (error) {
          if (isFsErrorWithCode(error, "ENOENT")) {
            return;
          }
          throw error;
        }
        if (Date.now() - mtimeMs < STALE_TEMP_STAGING_DIR_AGE_MS) {
          return;
        }
        await fs.rm(entryPath, { recursive: true, force: true });
        return;
      }
      if (!entry.isDirectory()) {
        await fs.rm(entryPath, { recursive: true, force: true });
        return;
      }
      if (keep.has(entry.name)) {
        return;
      }
      let usedAt = 0;
      try {
        usedAt = (await fs.stat(path.join(entryPath, "catalog.json"))).mtimeMs;
      } catch {
        // No readable catalog.json: never a complete stage, removed as before.
      }
      retired.push({ name: entry.name, usedAt });
    }),
  );

  const now = Date.now();
  retired.sort(
    (left, right) =>
      right.usedAt - left.usedAt ||
      compareStringsByCodePoint(left.name, right.name),
  );
  await Promise.all(
    retired
      .filter(
        (stage, index) =>
          index >= MAX_RETIRED_STAGES ||
          now - stage.usedAt >= RETIRED_STAGE_KEEP_MS,
      )
      .map(async (stage) => {
        logger.debug(
          {
            catalogHash: stage.name,
            stagingRootPath,
          },
          "Removing unused injected skill staging directory",
        );
        await fs.rm(path.join(stagingRootPath, stage.name), {
          recursive: true,
          force: true,
        });
      }),
  );
}
