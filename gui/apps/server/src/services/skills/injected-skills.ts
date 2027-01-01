import type { Dirent } from "node:fs";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  isSkippedSkillTreeEntry,
  SKILL_TREE_MAX_BYTES,
  SKILL_TREE_MAX_DEPTH,
  SKILL_TREE_MAX_FILES,
  type HostDaemonInjectedSkillSource,
} from "@cloudroom/host-daemon-contract";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ServerLogger } from "../../types.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";
import { isRecord } from "./registry-parse.js";
import { joinHostPathSegments } from "../lib/host-path.js";
import {
  REGISTRY_SKILL_PROVENANCE_FILE_NAME,
  TEAM_SKILL_FILE_NAME,
} from "./registry-skill-provenance.js";
import { readSharedBuiltinSkillNames } from "./builtin-skills-copy.js";

const SKILL_FILE_NAME = "SKILL.md";
const SKILL_NAME_PATTERN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const SKILL_FRONTMATTER_DELIMITER = "---";
const FRONTMATTER_PATTERN = /^\uFEFF?---([\s\S]*?)(?:\r?\n---|$)/u;

const skillFrontmatterSchema = z
  .object({
    name: z
      .string()
      .max(64)
      .regex(
        SKILL_NAME_PATTERN,
        "Skill name must use lowercase letters, numbers, and single hyphens",
      ),
    description: z
      .string()
      .max(1024)
      .refine((value) => value.trim().length > 0, {
        message: "Skill description must be non-empty",
      }),
  })
  .passthrough();

export interface ResolveInjectedSkillSourcesArgs {
  builtinSkillsRootPath?: string;
  additionalSkillsRootPaths?: readonly string[];
  userSkillsRootPath: string;
  pluginSkillRoots?: readonly PluginSkillRoot[];
  pluginSkillSelections?: ReadonlyMap<string, ReadonlySet<string>>;
  projectSkillSources?: readonly ProjectInjectedSkillSource[];
  sharedSkillSources?: readonly SharedInjectedSkillSource[];
  skillTreeRegistry: SkillTreeRegistry;
  /** Skip recursive tree reads + SHA-256 hashing when only name/description metadata is needed. */
  includeTreeHash?: boolean;
}

interface PluginSkillRoot {
  pluginId: string;
  rootPath: string;
}

export function discoverPluginSkillIds(
  logger: ServerLogger,
  args: {
    pluginSkillRoots: readonly PluginSkillRoot[];
    skillTreeRegistry: SkillTreeRegistry;
  },
): ReadonlyMap<string, readonly string[]> {
  const idsByPlugin = new Map<string, Set<string>>();
  for (const { pluginId, rootPath } of args.pluginSkillRoots) {
    const ids = idsByPlugin.get(pluginId) ?? new Set<string>();
    for (const source of readSkillsRoot({
      logger,
      skillTreeRegistry: args.skillTreeRegistry,
      skillsRootPath: rootPath,
      sourceType: "data-dir",
    })) {
      ids.add(source.name);
    }
    idsByPlugin.set(pluginId, ids);
  }
  return new Map(
    [...idsByPlugin].map(([pluginId, ids]) => [
      pluginId,
      [...ids].sort(compareStringsByCodePoint),
    ]),
  );
}

type SkillCatalogProvenance =
  | { kind: "builtin" }
  | { kind: "plugin"; pluginId: string }
  | { kind: "project" }
  | { kind: "user" };

export interface ResolvedSkillCatalogEntry {
  provenance: SkillCatalogProvenance;
  runtimeSource: HostDaemonInjectedSkillSource;
}

interface ResolveServerOwnedSkillCatalogEntriesArgs {
  builtinSkillsRootPath: string | null;
  // False for the Skills page: it lists a skill even if it is too big to run.
  includeTreeHash?: boolean;
  userSkillsRootPath: string;
  logger: ServerLogger;
  skillTreeRegistry: SkillTreeRegistry;
}

export type ProjectInjectedSkillSource = Extract<
  HostDaemonInjectedSkillSource,
  { kind: "workspace-path" }
>;
export type SharedInjectedSkillSource = Extract<
  HostDaemonInjectedSkillSource,
  { kind: "host-path" }
>;

export interface SkillTreeEntry {
  bytes: Buffer;
  mode: number;
  path: string;
}

interface SkillTreeManifest {
  entries: readonly SkillTreeEntry[];
  treeHash: string;
}

export class SkillTreeRegistry {
  readonly #rootsByHash = new Map<string, string>();

  register(treeHash: string, sourceRootPath: string): void {
    this.#rootsByHash.set(treeHash, sourceRootPath);
  }

  resolve(treeHash: string): string | undefined {
    return this.#rootsByHash.get(treeHash);
  }
}

interface SkillCandidateSource {
  sourceType: Extract<
    HostDaemonInjectedSkillSource["sourceType"],
    "builtin" | "data-dir" | "project"
  >;
}

interface SkillTreeCandidateSource {
  sourceType: Extract<
    HostDaemonInjectedSkillSource["sourceType"],
    "builtin" | "data-dir"
  >;
}

interface SkillRootScanArgs extends SkillTreeCandidateSource {
  logger: ServerLogger;
  skillTreeRegistry: SkillTreeRegistry;
  skillsRootPath: string;
  includeTreeHash?: boolean;
}

interface SkillCandidateArgs extends SkillTreeCandidateSource {
  candidatePath: string;
  directoryName: string;
  logger: ServerLogger;
  skillTreeRegistry: SkillTreeRegistry;
  includeTreeHash?: boolean;
}

interface InvalidSkillLogArgs extends SkillCandidateSource {
  candidatePath: string;
  logger: ServerLogger;
  reason: string;
}

interface SkillCollisionLogArgs {
  colliding: readonly HostDaemonInjectedSkillSource[];
  logger: ServerLogger;
  name: string;
}

function compactZodIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
    .join("; ");
}

export function hasSupportedFrontmatterDelimiter(content: string): boolean {
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith(`${SKILL_FRONTMATTER_DELIMITER}\n`) ||
    trimmed.startsWith(`${SKILL_FRONTMATTER_DELIMITER}\r\n`)
  );
}

export function parseFrontmatter(content: string): Record<string, unknown> {
  const yaml = FRONTMATTER_PATTERN.exec(content)?.[1];
  const data: unknown = yaml === undefined ? {} : parseYaml(yaml);
  return isRecord(data) ? data : {};
}

function logInvalidSkill(args: InvalidSkillLogArgs): void {
  args.logger.warn(
    {
      candidatePath: args.candidatePath,
      reason: args.reason,
      sourceType: args.sourceType,
    },
    "Skipping invalid injected skill",
  );
}

function logSkillCollision(args: SkillCollisionLogArgs): void {
  for (const source of args.colliding) {
    args.logger.warn(
      {
        name: args.name,
        sourceRootPath: sourceRootPath(source),
        sourceType: source.sourceType,
      },
      "Skipping colliding injected skill",
    );
  }
}

function sortDirentsByName(left: Dirent, right: Dirent): number {
  return compareStringsByCodePoint(left.name, right.name);
}

function compareStringsByCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

interface SkillTreeFile {
  entryPath: string;
  path: string;
  stat: fs.Stats;
}

class SkillTreeLimitError extends Error {}

// The whole tree if the host daemon accepts it, else the tree without
// dependency and cache folders. Throws if that is rejected too, naming the
// folder and its real size (#3652). The daemon applies the same rule.
function walkSkillTreeFiles(
  rootPath: string,
  skipDependencies = false,
): SkillTreeFile[] {
  const files: SkillTreeFile[] = [];
  let totalBytes = 0;
  let sawDependency = false;
  const visit = (currentPath: string, depth: number): void => {
    if (depth > SKILL_TREE_MAX_DEPTH) {
      throw new SkillTreeLimitError(
        `Skill tree exceeds max depth ${SKILL_TREE_MAX_DEPTH}: ${currentPath}`,
      );
    }
    for (const entry of fs
      .readdirSync(currentPath, { withFileTypes: true })
      .sort(sortDirentsByName)) {
      if (
        (currentPath === rootPath &&
          (entry.name === REGISTRY_SKILL_PROVENANCE_FILE_NAME ||
            entry.name === TEAM_SKILL_FILE_NAME)) ||
        isSkippedSkillTreeEntry(entry.name, entry.isFile(), skipDependencies)
      ) {
        continue;
      }
      sawDependency ||= isSkippedSkillTreeEntry(
        entry.name,
        entry.isFile(),
        true,
      );
      const entryPath = path.join(currentPath, entry.name);
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Skill tree contains a symlink: ${entryPath}`);
      }
      if (stat.isDirectory()) {
        visit(entryPath, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`Skill tree entry is not a regular file: ${entryPath}`);
      }
      totalBytes += stat.size;
      files.push({
        entryPath,
        path: normalizeRelativePath(path.relative(rootPath, entryPath)),
        stat,
      });
      // Stop at the limit, so a huge node_modules isn't walked to the end
      // on every turn (#3652).
      if (files.length > SKILL_TREE_MAX_FILES) {
        throw new SkillTreeLimitError(
          `Skill tree has over ${SKILL_TREE_MAX_FILES} files, over the file limit: ${rootPath}`,
        );
      }
      if (totalBytes > SKILL_TREE_MAX_BYTES) {
        throw new SkillTreeLimitError(
          `Skill tree has at least ${totalBytes} bytes, over the ${SKILL_TREE_MAX_BYTES} byte limit: ${rootPath}`,
        );
      }
    }
  };
  try {
    visit(rootPath, 0);
  } catch (error) {
    if (
      skipDependencies ||
      (error instanceof SkillTreeLimitError && !sawDependency)
    ) {
      throw error;
    }
    return walkSkillTreeFiles(rootPath, true);
  }
  return files;
}

function readSkillTreeFiles(files: readonly SkillTreeFile[]): SkillTreeEntry[] {
  return files.map((file) => ({
    bytes: fs.readFileSync(file.entryPath),
    mode: file.stat.mode & 0o777,
    path: file.path,
  }));
}

export function hashSkillTreeEntries(
  entries: readonly SkillTreeEntry[],
): string {
  const hash = createHash("sha256");
  hash.update("room-skill-tree-v1");
  for (const entry of [...entries].sort((left, right) =>
    compareStringsByCodePoint(left.path, right.path),
  )) {
    hash.update("\0file\0");
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.mode.toString(8));
    hash.update("\0");
    hash.update(String(entry.bytes.length));
    hash.update("\0");
    hash.update(entry.bytes);
  }
  return hash.digest("hex");
}

export function readSkillTreeManifest(rootPath: string): SkillTreeManifest {
  const entries = readSkillTreeFiles(walkSkillTreeFiles(rootPath));
  return { entries, treeHash: hashSkillTreeEntries(entries) };
}

function sourceRootPath(source: HostDaemonInjectedSkillSource): string {
  return source.kind === "tree"
    ? `skill-tree:${source.treeHash}`
    : source.sourceRootPath;
}

function toSkillFilePath(candidatePath: string): string {
  return path.join(candidatePath, SKILL_FILE_NAME);
}

interface CachedSkillFrontmatter {
  mtimeMs: number;
  size: number;
  name: string;
  description: string;
}

const SKILL_CACHE_MAX_ENTRIES = 512;
const skillFrontmatterCache = new Map<string, CachedSkillFrontmatter>();

function readCachedSkillFrontmatter(
  skillFilePath: string,
  stat: fs.Stats,
): { name: string; description: string } | null {
  const cached = skillFrontmatterCache.get(skillFilePath);
  if (
    cached !== undefined &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return { name: cached.name, description: cached.description };
  }
  return null;
}

function setBoundedCacheEntry<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
): void {
  if (cache.size >= SKILL_CACHE_MAX_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function writeCachedSkillFrontmatter(
  skillFilePath: string,
  stat: fs.Stats,
  data: { name: string; description: string },
): void {
  setBoundedCacheEntry(skillFrontmatterCache, skillFilePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    name: data.name,
    description: data.description,
  });
}

// Every turn resolves the skill catalog. Hash a tree's bytes only when a
// file's stats change, so unchanged skill files aren't reopened (and
// rescanned by antivirus) on every prompt (#2892).
const SKILL_TREE_SETTLED_MS = 2_000;
const skillTreeHashCache = new Map<
  string,
  { signature: string; treeHash: string }
>();

function readCachedSkillTreeHash(rootPath: string): string {
  // Sample the clock before reading stats, so a slow read can't make a file
  // that was just written look settled.
  const settledBefore = Date.now() - SKILL_TREE_SETTLED_MS;
  const files = walkSkillTreeFiles(rootPath);
  const signature = files
    .map(
      ({ path: filePath, stat }) =>
        `${filePath}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`,
    )
    .join("\0");
  const cached = skillTreeHashCache.get(rootPath);
  if (cached?.signature === signature) return cached.treeHash;
  const treeHash = hashSkillTreeEntries(readSkillTreeFiles(files));
  // A same-size rewrite within one clock tick keeps the same stats, so a
  // file changed just now is hashed again next time (like Git's racy check).
  if (
    files.every(
      ({ stat }) => Math.max(stat.mtimeMs, stat.ctimeMs) < settledBefore,
    )
  ) {
    setBoundedCacheEntry(skillTreeHashCache, rootPath, { signature, treeHash });
  }
  return treeHash;
}

function readSkillCandidate(
  args: SkillCandidateArgs,
): HostDaemonInjectedSkillSource | null {
  const skillFilePath = toSkillFilePath(args.candidatePath);
  let skillFileStat;
  try {
    skillFileStat = fs.lstatSync(skillFilePath);
  } catch (error) {
    if (error instanceof Error && isFsErrorWithCode(error, "ENOENT")) {
      logInvalidSkill({
        ...args,
        reason: "Missing SKILL.md",
      });
      return null;
    }
    throw error;
  }

  if (skillFileStat.isSymbolicLink()) {
    logInvalidSkill({
      ...args,
      reason: "SKILL.md is a symlink",
    });
    return null;
  }
  if (!skillFileStat.isFile()) {
    logInvalidSkill({
      ...args,
      reason: "SKILL.md is not a regular file",
    });
    return null;
  }

  let validated = readCachedSkillFrontmatter(skillFilePath, skillFileStat);
  if (validated === null) {
    const content = fs.readFileSync(skillFilePath, "utf8");
    if (!hasSupportedFrontmatterDelimiter(content)) {
      logInvalidSkill({
        ...args,
        reason: "SKILL.md frontmatter must start with a plain --- delimiter",
      });
      return null;
    }

    let parsed;
    try {
      parsed = parseFrontmatter(content);
    } catch (error) {
      logInvalidSkill({
        ...args,
        reason:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Invalid SKILL.md frontmatter",
      });
      return null;
    }

    const frontmatter = skillFrontmatterSchema.safeParse(parsed);
    if (!frontmatter.success) {
      logInvalidSkill({
        ...args,
        reason: compactZodIssues(frontmatter.error.issues),
      });
      return null;
    }
    validated = {
      name: frontmatter.data.name,
      description: frontmatter.data.description,
    };
    writeCachedSkillFrontmatter(skillFilePath, skillFileStat, validated);
  }

  if (validated.name !== args.directoryName) {
    logInvalidSkill({
      ...args,
      reason: "Frontmatter name must match the skill directory name",
    });
    return null;
  }

  if (args.includeTreeHash === false) {
    return {
      kind: "tree",
      sourceType: args.sourceType,
      name: validated.name,
      description: validated.description,
      treeHash: "",
      entryPath: SKILL_FILE_NAME,
    };
  }

  let treeHash: string;
  try {
    treeHash = readCachedSkillTreeHash(args.candidatePath);
  } catch (error) {
    logInvalidSkill({
      ...args,
      reason:
        error instanceof Error ? error.message : "Unable to read skill tree",
    });
    return null;
  }
  args.skillTreeRegistry.register(treeHash, args.candidatePath);
  return {
    kind: "tree",
    sourceType: args.sourceType,
    name: validated.name,
    description: validated.description,
    treeHash,
    entryPath: SKILL_FILE_NAME,
  };
}

export function resolveProjectSkillSourceFromContent(
  logger: ServerLogger,
  args: {
    candidatePath: string;
    content: string;
    directoryName: string;
  },
): ProjectInjectedSkillSource | null {
  if (!hasSupportedFrontmatterDelimiter(args.content)) {
    logInvalidSkill({
      candidatePath: args.candidatePath,
      logger,
      reason: "SKILL.md frontmatter must start with a plain --- delimiter",
      sourceType: "project",
    });
    return null;
  }

  let parsed;
  try {
    parsed = parseFrontmatter(args.content);
  } catch (error) {
    logInvalidSkill({
      candidatePath: args.candidatePath,
      logger,
      reason:
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Invalid SKILL.md frontmatter",
      sourceType: "project",
    });
    return null;
  }

  const frontmatter = skillFrontmatterSchema.safeParse(parsed);
  if (!frontmatter.success) {
    logInvalidSkill({
      candidatePath: args.candidatePath,
      logger,
      reason: compactZodIssues(frontmatter.error.issues),
      sourceType: "project",
    });
    return null;
  }
  if (frontmatter.data.name !== args.directoryName) {
    logInvalidSkill({
      candidatePath: args.candidatePath,
      logger,
      reason: "Frontmatter name must match the skill directory name",
      sourceType: "project",
    });
    return null;
  }

  return {
    kind: "workspace-path",
    sourceType: "project",
    name: frontmatter.data.name,
    description: frontmatter.data.description,
    sourceRootPath: args.candidatePath,
    skillFilePath: joinHostPathSegments(args.candidatePath, SKILL_FILE_NAME),
  };
}

function readSkillsRoot(
  args: SkillRootScanArgs,
): HostDaemonInjectedSkillSource[] {
  let rootStat;
  try {
    rootStat = fs.lstatSync(args.skillsRootPath);
  } catch (error) {
    if (error instanceof Error && isFsErrorWithCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }

  if (rootStat.isSymbolicLink()) {
    args.logger.warn(
      {
        skillsRootPath: args.skillsRootPath,
        sourceType: args.sourceType,
      },
      "Skipping symlinked injected skills root",
    );
    return [];
  }
  if (!rootStat.isDirectory()) {
    args.logger.warn(
      {
        skillsRootPath: args.skillsRootPath,
        sourceType: args.sourceType,
      },
      "Skipping non-directory injected skills root",
    );
    return [];
  }

  const entries = fs
    .readdirSync(args.skillsRootPath, {
      withFileTypes: true,
    })
    .sort(sortDirentsByName);
  const sources: HostDaemonInjectedSkillSource[] = [];

  for (const entry of entries) {
    const candidatePath = path.join(args.skillsRootPath, entry.name);
    if (entry.isSymbolicLink()) {
      logInvalidSkill({
        ...args,
        candidatePath,
        reason: "Skill directory is a symlink",
      });
      continue;
    }
    if (!entry.isDirectory()) {
      logInvalidSkill({
        ...args,
        candidatePath,
        reason: "Skill candidate is not a directory",
      });
      continue;
    }
    const source = readSkillCandidate({
      candidatePath,
      directoryName: entry.name,
      logger: args.logger,
      skillTreeRegistry: args.skillTreeRegistry,
      sourceType: args.sourceType,
      ...(args.includeTreeHash !== undefined
        ? { includeTreeHash: args.includeTreeHash }
        : {}),
    });
    if (source) {
      sources.push(source);
    }
  }

  return sources;
}

export function resolveServerOwnedSkillCatalogEntries(
  args: ResolveServerOwnedSkillCatalogEntriesArgs,
): ResolvedSkillCatalogEntry[] {
  const treeHashOption =
    args.includeTreeHash !== undefined
      ? { includeTreeHash: args.includeTreeHash }
      : {};
  const builtin = (
    args.builtinSkillsRootPath === null
      ? []
      : readSkillsRoot({
          logger: args.logger,
          skillTreeRegistry: args.skillTreeRegistry,
          skillsRootPath: args.builtinSkillsRootPath,
          sourceType: "builtin",
          ...treeHashOption,
        })
  ).map((runtimeSource) => ({
    provenance: { kind: "builtin" } as const,
    runtimeSource,
  }));
  const user = readSkillsRoot({
    logger: args.logger,
    skillTreeRegistry: args.skillTreeRegistry,
    skillsRootPath: args.userSkillsRootPath,
    sourceType: "data-dir",
    ...treeHashOption,
  }).map((runtimeSource) => ({
    provenance: { kind: "user" } as const,
    runtimeSource,
  }));
  return [...builtin, ...user];
}

interface ExcludeOverriddenLowerPriorityUserSourcesArgs {
  higherPrioritySources: readonly HostDaemonInjectedSkillSource[];
  lowerPrioritySources: readonly HostDaemonInjectedSkillSource[];
}

function excludeOverriddenLowerPriorityUserSources(
  logger: ServerLogger,
  args: ExcludeOverriddenLowerPriorityUserSourcesArgs,
): HostDaemonInjectedSkillSource[] {
  const higherPriorityNames = new Set(
    args.higherPrioritySources.map((source) => source.name),
  );
  return args.lowerPrioritySources.filter((source) => {
    if (!higherPriorityNames.has(source.name)) {
      return true;
    }
    logger.debug(
      {
        name: source.name,
        sourceRootPath: sourceRootPath(source),
      },
      "Lower-priority injected skill overridden by higher-priority skill",
    );
    return false;
  });
}

function excludeCollisions(
  logger: ServerLogger,
  sources: readonly HostDaemonInjectedSkillSource[],
): HostDaemonInjectedSkillSource[] {
  const byName = new Map<string, HostDaemonInjectedSkillSource[]>();
  for (const source of sources) {
    const existing = byName.get(source.name) ?? [];
    existing.push(source);
    byName.set(source.name, existing);
  }

  const resolved: HostDaemonInjectedSkillSource[] = [];
  for (const [name, entries] of byName) {
    if (entries.length === 1) {
      const source = entries[0];
      if (source) {
        resolved.push(source);
      }
      continue;
    }
    logSkillCollision({
      colliding: entries,
      logger,
      name,
    });
  }

  return resolved.sort((left, right) =>
    compareStringsByCodePoint(left.name, right.name),
  );
}

export function resolveSkillCatalogEntries(
  logger: ServerLogger,
  args: ResolveInjectedSkillSourcesArgs,
): ResolvedSkillCatalogEntry[] {
  const { skillTreeRegistry, includeTreeHash } = args;
  const treeHashOption =
    includeTreeHash !== undefined ? { includeTreeHash } : {};
  const builtinSources = args.builtinSkillsRootPath
    ? readSharedBuiltinSkillNames(args.builtinSkillsRootPath).map((name) => {
        const source = readSkillCandidate({
          candidatePath: path.join(args.builtinSkillsRootPath!, name),
          directoryName: name,
          logger,
          skillTreeRegistry,
          sourceType: "builtin",
          ...treeHashOption,
        });
        if (!source) throw new Error(`Invalid built-in skill: ${name}`);
        return source;
      })
    : [];
  const projectSources = [...(args.projectSkillSources ?? [])];
  const sharedProjectSources = (args.sharedSkillSources ?? []).filter(
    (source) => source.sourceType === "shared-project",
  );
  const sharedUserSources = (args.sharedSkillSources ?? []).filter(
    (source) => source.sourceType === "shared-user",
  );

  const dataDirSources = readSkillsRoot({
    logger,
    skillTreeRegistry,
    skillsRootPath: args.userSkillsRootPath,
    sourceType: "data-dir",
    ...treeHashOption,
  });
  const inheritedSourceGroups = (args.additionalSkillsRootPaths ?? []).map(
    (skillsRootPath) =>
      readSkillsRoot({
        logger,
        skillTreeRegistry,
        skillsRootPath,
        sourceType: "data-dir",
        ...treeHashOption,
      }),
  );

  const configuredUserSources = [
    ...dataDirSources,
    ...excludeOverriddenLowerPriorityUserSources(logger, {
      higherPrioritySources: dataDirSources,
      lowerPrioritySources: sharedUserSources,
    }),
  ];
  const userSources = inheritedSourceGroups.reduce<
    HostDaemonInjectedSkillSource[]
  >(
    (higherPrioritySources, lowerPrioritySources) => [
      ...higherPrioritySources,
      ...excludeOverriddenLowerPriorityUserSources(logger, {
        higherPrioritySources,
        lowerPrioritySources,
      }),
    ],
    configuredUserSources,
  );
  const pluginSourceGroups = (args.pluginSkillRoots ?? []).map(
    ({ pluginId, rootPath }) => ({
      pluginId,
      sources: readSkillsRoot({
        logger,
        skillTreeRegistry,
        skillsRootPath: rootPath,
        sourceType: "data-dir",
        ...treeHashOption,
      }).filter(
        (source) =>
          !args.pluginSkillSelections?.has(pluginId) ||
          args.pluginSkillSelections.get(pluginId)?.has(source.name) === true,
      ),
    }),
  );
  const pluginSources = pluginSourceGroups.reduce<
    HostDaemonInjectedSkillSource[]
  >(
    (higherPrioritySources, { sources: lowerPrioritySources }) => [
      ...higherPrioritySources,
      ...excludeOverriddenLowerPriorityUserSources(logger, {
        higherPrioritySources,
        lowerPrioritySources,
      }),
    ],
    [],
  );
  const activePluginSources = excludeOverriddenLowerPriorityUserSources(
    logger,
    {
      higherPrioritySources: userSources,
      lowerPrioritySources: pluginSources,
    },
  );
  const globalSources = excludeCollisions(logger, [
    ...userSources,
    ...activePluginSources,
    ...excludeOverriddenLowerPriorityUserSources(logger, {
      higherPrioritySources: [...userSources, ...activePluginSources],
      lowerPrioritySources: builtinSources,
    }),
  ]);
  const activeProjectSources = excludeCollisions(logger, projectSources);
  const activeSharedProjectSources = excludeOverriddenLowerPriorityUserSources(
    logger,
    {
      higherPrioritySources: activeProjectSources,
      lowerPrioritySources: excludeCollisions(logger, sharedProjectSources),
    },
  );
  const projectTierSources = [
    ...activeProjectSources,
    ...activeSharedProjectSources,
  ];
  const projectNames = new Set(projectTierSources.map((source) => source.name));

  const provenanceBySource = new Map<
    HostDaemonInjectedSkillSource,
    SkillCatalogProvenance
  >();
  for (const source of builtinSources) {
    provenanceBySource.set(source, { kind: "builtin" });
  }
  for (const source of projectSources) {
    provenanceBySource.set(source, { kind: "project" });
  }
  for (const source of sharedProjectSources) {
    provenanceBySource.set(source, { kind: "project" });
  }
  for (const source of sharedUserSources) {
    provenanceBySource.set(source, { kind: "user" });
  }
  for (const source of [...dataDirSources, ...inheritedSourceGroups.flat()]) {
    provenanceBySource.set(source, { kind: "user" });
  }
  for (const group of pluginSourceGroups) {
    for (const source of group.sources) {
      provenanceBySource.set(source, {
        kind: "plugin",
        pluginId: group.pluginId,
      });
    }
  }

  return [...projectTierSources, ...globalSources]
    .filter(
      (source) =>
        source.sourceType === "project" ||
        source.sourceType === "shared-project" ||
        !projectNames.has(source.name),
    )
    .sort((left, right) => compareStringsByCodePoint(left.name, right.name))
    .map((runtimeSource) => {
      const provenance = provenanceBySource.get(runtimeSource);
      if (provenance === undefined) {
        throw new Error(`Missing skill provenance for ${runtimeSource.name}`);
      }
      return { provenance, runtimeSource };
    });
}
