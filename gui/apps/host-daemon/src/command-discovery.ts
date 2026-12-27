import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  DiscoveredSkill,
  HostCommandOrigin,
  HostCommandSource,
  HostProviderCommand,
  SkillRootKind,
} from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import { parse as parseYaml } from "yaml";

export const SKILL_FILE_NAME = "SKILL.md";
export const MAX_SCAN_ENTRY_COUNT = 5_000;

const MARKDOWN_EXT = ".md";
const MAX_TREE_DEPTH = 24;
const WORKER_LIMIT = 16;
const FRONTMATTER_PEEK_BYTES = 8 * 1024;
const FRONTMATTER_CACHE_LIMIT = 512;
const FRONTMATTER_BODY_RE = /^\uFEFF?---([\s\S]*?)(?:\r?\n---|$)/u;
const FRONTMATTER_CLOSED_RE = /^\uFEFF?---[\s\S]*?\r?\n---(?:\r?\n|$)/u;

interface ScanRootCommon {
  namePrefix: string;
  skipIfManifest?: string;
  source: HostCommandSource;
  origin: HostCommandOrigin;
  skillIdentitySeed?: string;
}

interface DirectoryScanRoot extends ScanRootCommon {
  boundaryPath?: string;
  rootPath: string;
  shape: "skill" | "skill-recursive" | "skill-directory" | "command";
}

interface CommandFileScanRoot extends ScanRootCommon {
  filePath: string;
  shape: "command-file";
}

interface SkillFileScanRoot extends ScanRootCommon {
  fallbackName: string;
  filePath: string;
  shape: "skill-file";
  source: "skill";
}

export type CommandScanRoot =
  | DirectoryScanRoot
  | CommandFileScanRoot
  | SkillFileScanRoot;

export type SkillScanRoot = CommandScanRoot & {
  identitySeed: string;
  rootKind: SkillRootKind;
};

interface TraversalBudget {
  entriesLeft: number;
  seenRealDirs: Set<string>;
}

interface FrontmatterFields {
  readonly name: string | null;
  readonly description: string | null;
  readonly argumentHint: string | null;
}

interface FoundSkillFile {
  readonly filePath: string;
  readonly frontmatter: FrontmatterFields;
  readonly linked: boolean;
  readonly name: string;
}

const EMPTY_FRONTMATTER: FrontmatterFields = {
  name: null,
  description: null,
  argumentHint: null,
};

const frontmatterLru = new Map<
  string,
  { mtimeMs: number; size: number; value: FrontmatterFields }
>();

async function runBoundedPool<TInput, TOutput>(
  inputs: readonly TInput[],
  limit: number,
  worker: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  if (inputs.length === 0) {
    return [];
  }
  const outputs = new Array<TOutput>(inputs.length);
  let cursor = 0;
  const lanes = Math.min(limit, inputs.length);

  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (;;) {
        const idx = cursor;
        cursor += 1;
        if (idx >= inputs.length) {
          return;
        }
        outputs[idx] = await worker(inputs[idx]!, idx);
      }
    }),
  );
  return outputs;
}

function createBudget(): TraversalBudget {
  return { entriesLeft: MAX_SCAN_ENTRY_COUNT, seenRealDirs: new Set() };
}

async function listSortedDirents(
  dirPath: string,
  budget?: TraversalBudget,
): Promise<Dirent[] | null> {
  try {
    const dir = await fs.opendir(dirPath);
    const items: Dirent[] = [];
    for await (const dirent of dir) {
      if (budget !== undefined) {
        if (budget.entriesLeft <= 0) {
          break;
        }
        budget.entriesLeft -= 1;
      }
      items.push(dirent);
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    return items;
  } catch {
    return null;
  }
}

function startsWithFrontmatterFence(text: string): boolean {
  const leading = text.trimStart();
  return leading.startsWith("---\n") || leading.startsWith("---\r\n");
}

function extractStringField(
  obj: Record<string, unknown>,
  field: string,
): string | null {
  const raw = obj[field];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function readHeadOrWhole(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(FRONTMATTER_PEEK_BYTES);
    const { bytesRead } = await handle.read(
      chunk,
      0,
      FRONTMATTER_PEEK_BYTES,
      0,
    );
    const snippet = chunk.toString("utf8", 0, bytesRead);
    if (
      bytesRead < FRONTMATTER_PEEK_BYTES ||
      !startsWithFrontmatterFence(snippet) ||
      FRONTMATTER_CLOSED_RE.test(snippet)
    ) {
      return snippet;
    }
  } finally {
    await handle.close();
  }
  return fs.readFile(filePath, "utf8");
}

async function loadFrontmatter(
  filePath: string,
  knownStat?: { mtimeMs: number; size: number },
): Promise<FrontmatterFields> {
  const stat = knownStat ?? (await fs.stat(filePath).catch(() => null));
  if (stat !== null) {
    const hit = frontmatterLru.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return hit.value;
    }
  }

  let content: string;
  try {
    content = await readHeadOrWhole(filePath);
  } catch {
    return EMPTY_FRONTMATTER;
  }

  let parsed: FrontmatterFields = EMPTY_FRONTMATTER;
  if (startsWithFrontmatterFence(content)) {
    try {
      const yamlBlock = FRONTMATTER_BODY_RE.exec(content)?.[1];
      const decoded: unknown =
        yamlBlock === undefined ? {} : parseYaml(yamlBlock);
      if (typeof decoded === "object" && decoded !== null) {
        const record = decoded as Record<string, unknown>;
        parsed = {
          name: extractStringField(record, "name"),
          description: extractStringField(record, "description"),
          argumentHint: extractStringField(record, "argument-hint"),
        };
      }
    } catch {
      parsed = EMPTY_FRONTMATTER;
    }
  }

  if (stat !== null) {
    if (
      frontmatterLru.size >= FRONTMATTER_CACHE_LIMIT &&
      !frontmatterLru.has(filePath)
    ) {
      const firstKey = frontmatterLru.keys().next().value;
      if (firstKey !== undefined) {
        frontmatterLru.delete(firstKey);
      }
    }
    frontmatterLru.set(filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      value: parsed,
    });
  }

  return parsed;
}

function allowsSkillSymlinks(root: CommandScanRoot): boolean {
  return root.origin === "user" && root.source === "skill";
}

async function checkIsSymlink(targetPath: string): Promise<boolean> {
  const info = await fs.lstat(targetPath).catch(() => null);
  return info?.isSymbolicLink() ?? false;
}

async function statCandidateSkillFile(
  filePath: string,
  root: CommandScanRoot,
): Promise<{ linked: boolean; mtimeMs: number; size: number } | null> {
  try {
    const linkStat = await fs.lstat(filePath);
    if (linkStat.isFile()) {
      return { linked: false, mtimeMs: linkStat.mtimeMs, size: linkStat.size };
    }
    if (!linkStat.isSymbolicLink() || !allowsSkillSymlinks(root)) {
      return null;
    }
    const targetStat = await fs.stat(filePath);
    if (!targetStat.isFile()) {
      return null;
    }
    return { linked: true, mtimeMs: targetStat.mtimeMs, size: targetStat.size };
  } catch {
    return null;
  }
}

async function entryIsSkillDir(
  entry: Dirent,
  entryPath: string,
  root: DirectoryScanRoot,
): Promise<boolean> {
  if (entry.isDirectory()) {
    return true;
  }
  if (!entry.isSymbolicLink() || !allowsSkillSymlinks(root)) {
    return false;
  }
  const target = await fs.stat(entryPath).catch(() => null);
  return target?.isDirectory() ?? false;
}

async function directoryHasSkipManifest(
  root: ScanRootCommon,
  dirPath: string,
): Promise<boolean> {
  if (!root.skipIfManifest) {
    return false;
  }
  const info = await fs
    .lstat(path.join(dirPath, root.skipIfManifest))
    .catch(() => null);
  return info?.isFile() ?? false;
}

async function scanFlatSkillRoot(
  root: DirectoryScanRoot,
): Promise<FoundSkillFile[]> {
  const entries = await listSortedDirents(root.rootPath);
  if (entries === null) {
    return [];
  }
  const rootIsLink = await checkIsSymlink(root.rootPath);
  const resolved = await runBoundedPool(
    entries,
    WORKER_LIMIT,
    async (entry): Promise<FoundSkillFile | null> => {
      const skillDir = path.join(root.rootPath, entry.name);
      if (!(await entryIsSkillDir(entry, skillDir, root))) {
        return null;
      }
      if (await directoryHasSkipManifest(root, skillDir)) {
        return null;
      }
      const skillFile = path.join(skillDir, SKILL_FILE_NAME);
      const fileStat = await statCandidateSkillFile(skillFile, root);
      if (fileStat === null) {
        return null;
      }
      return {
        filePath: skillFile,
        frontmatter: await loadFrontmatter(skillFile, fileStat),
        linked: rootIsLink || entry.isSymbolicLink() || fileStat.linked,
        name: entry.name,
      };
    },
  );
  return resolved.filter((item): item is FoundSkillFile => item !== null);
}

async function resolveGuardedRecursiveRoot(
  root: DirectoryScanRoot,
): Promise<string | null> {
  const canonicalRoot = await fs.realpath(root.rootPath).catch(() => null);
  if (canonicalRoot === null) {
    return null;
  }
  if (root.origin !== "project" || root.boundaryPath === undefined) {
    return canonicalRoot;
  }
  const canonicalBoundary = await fs
    .realpath(root.boundaryPath)
    .catch(() => null);
  if (
    canonicalBoundary === null ||
    !isPathWithinDirectory(canonicalBoundary, canonicalRoot)
  ) {
    return null;
  }
  return canonicalRoot;
}

async function traverseSkillSubtree(args: {
  budget: TraversalBudget;
  dirPath: string;
  depth: number;
  followSymlinks: boolean;
  linked: boolean;
  found: { filePath: string; linked: boolean }[];
}): Promise<void> {
  if (args.depth > MAX_TREE_DEPTH || args.budget.entriesLeft <= 0) {
    return;
  }
  const canonicalDir = await fs.realpath(args.dirPath).catch(() => null);
  if (canonicalDir === null || args.budget.seenRealDirs.has(canonicalDir)) {
    return;
  }
  args.budget.seenRealDirs.add(canonicalDir);

  const entries = await listSortedDirents(args.dirPath, args.budget);
  if (entries === null) {
    return;
  }

  // Stop descending once SKILL.md is found so bundled resource files don't exhaust budget.
  const hasSkillManifest = entries.some(
    (entry) => entry.name === SKILL_FILE_NAME && entry.isFile(),
  );
  if (hasSkillManifest) {
    args.found.push({
      filePath: path.join(args.dirPath, SKILL_FILE_NAME),
      linked: args.linked,
    });
    return;
  }

  for (const entry of entries) {
    const childPath = path.join(args.dirPath, entry.name);
    let childLinked = false;
    if (entry.isSymbolicLink()) {
      if (!args.followSymlinks) {
        continue;
      }
      const stat = await fs.stat(childPath).catch(() => null);
      if (!stat?.isDirectory()) {
        continue;
      }
      childLinked = true;
    } else if (!entry.isDirectory()) {
      continue;
    }
    await traverseSkillSubtree({
      budget: args.budget,
      dirPath: childPath,
      depth: args.depth + 1,
      followSymlinks: args.followSymlinks,
      linked: args.linked || childLinked,
      found: args.found,
    });
  }
}

async function scanRecursiveSkillRoot(
  root: DirectoryScanRoot,
  budget: TraversalBudget,
): Promise<FoundSkillFile[]> {
  const realRoot = await resolveGuardedRecursiveRoot(root);
  if (realRoot === null) {
    return [];
  }
  const found: { filePath: string; linked: boolean }[] = [];
  await traverseSkillSubtree({
    budget,
    dirPath: realRoot,
    depth: 0,
    followSymlinks: allowsSkillSymlinks(root),
    linked: await checkIsSymlink(root.rootPath),
    found,
  });
  return runBoundedPool(found, WORKER_LIMIT, async (hit) => ({
    filePath: path.join(root.rootPath, path.relative(realRoot, hit.filePath)),
    frontmatter: await loadFrontmatter(hit.filePath),
    linked: hit.linked,
    name: path.basename(path.dirname(hit.filePath)),
  }));
}

async function scanSingleSkillDir(
  root: DirectoryScanRoot,
): Promise<FoundSkillFile[]> {
  const skillFile = path.join(root.rootPath, SKILL_FILE_NAME);
  const info = await statCandidateSkillFile(skillFile, root);
  if (info === null) {
    return [];
  }
  return [
    {
      filePath: skillFile,
      frontmatter: await loadFrontmatter(skillFile, info),
      linked: (await checkIsSymlink(root.rootPath)) || info.linked,
      name: path.basename(root.rootPath),
    },
  ];
}

async function scanSkillFileRoot(
  root: SkillFileScanRoot,
): Promise<FoundSkillFile[]> {
  const info = await statCandidateSkillFile(root.filePath, root);
  if (info === null) {
    return [];
  }
  const frontmatter = await loadFrontmatter(root.filePath, info);
  return [
    {
      filePath: root.filePath,
      frontmatter,
      linked: info.linked,
      name: frontmatter.name ?? root.fallbackName,
    },
  ];
}

async function collectSkillsForRoot(
  root: CommandScanRoot,
  budget: TraversalBudget,
): Promise<FoundSkillFile[]> {
  if (root.shape === "skill") {
    return scanFlatSkillRoot(root);
  }
  if (root.shape === "skill-recursive") {
    return scanRecursiveSkillRoot(root, budget);
  }
  if (root.shape === "skill-directory") {
    return scanSingleSkillDir(root);
  }
  if (root.shape === "skill-file") {
    return scanSkillFileRoot(root);
  }
  return [];
}

async function walkCommandMarkdown(
  dirPath: string,
  depth: number,
  budget: TraversalBudget,
  outFiles: string[],
): Promise<void> {
  if (depth > MAX_TREE_DEPTH || budget.entriesLeft <= 0) {
    return;
  }
  const entries = await listSortedDirents(dirPath, budget);
  if (entries === null) {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkCommandMarkdown(fullPath, depth + 1, budget, outFiles);
    } else if (entry.isFile() && entry.name.endsWith(MARKDOWN_EXT)) {
      outFiles.push(fullPath);
    }
  }
}

function toProviderCommandRecord(
  root: CommandScanRoot,
  name: string,
  frontmatter: FrontmatterFields,
): HostProviderCommand {
  return {
    name: `${root.namePrefix}${name}`,
    source: root.source,
    origin: root.origin,
    description: frontmatter.description,
    argumentHint: frontmatter.argumentHint,
  };
}

async function scanCommandDirectory(
  root: DirectoryScanRoot,
  budget: TraversalBudget,
): Promise<HostProviderCommand[]> {
  const mdFiles: string[] = [];
  await walkCommandMarkdown(root.rootPath, 0, budget, mdFiles);
  return runBoundedPool(mdFiles, WORKER_LIMIT, async (filePath) => {
    const rel = path.relative(root.rootPath, filePath);
    const stem = rel.slice(0, rel.length - MARKDOWN_EXT.length);
    const cmdName = stem.split(path.sep).join(":");
    const frontmatter = await loadFrontmatter(filePath);
    return toProviderCommandRecord(root, cmdName, frontmatter);
  });
}

async function scanCommandFile(
  root: CommandFileScanRoot,
): Promise<HostProviderCommand[]> {
  const info = await fs.lstat(root.filePath).catch(() => null);
  if (!info?.isFile()) {
    return [];
  }
  const cmdName = path.basename(root.filePath, MARKDOWN_EXT);
  const frontmatter = await loadFrontmatter(root.filePath);
  return [toProviderCommandRecord(root, cmdName, frontmatter)];
}

export async function discoverProviderCommands(args: {
  roots: readonly CommandScanRoot[];
}): Promise<HostProviderCommand[]> {
  const output: HostProviderCommand[] = [];
  const budget = createBudget();

  for (const root of args.roots) {
    if (root.shape === "command") {
      output.push(...(await scanCommandDirectory(root, budget)));
    } else if (root.shape === "command-file") {
      output.push(...(await scanCommandFile(root)));
    } else {
      const skills = await collectSkillsForRoot(root, budget);
      for (const skill of skills) {
        output.push(
          toProviderCommandRecord(root, skill.name, skill.frontmatter),
        );
      }
    }
  }

  return output;
}

async function formatDiscoveredSkill(
  root: SkillScanRoot,
  found: FoundSkillFile,
): Promise<DiscoveredSkill> {
  const baseRoot =
    "rootPath" in root ? root.rootPath : path.dirname(root.filePath);
  const logicalRel = path
    .relative(baseRoot, found.filePath)
    .split(path.sep)
    .join("/");
  const idDigest = createHash("sha256")
    .update(`${root.identitySeed}\0${logicalRel}`)
    .digest("hex");

  return {
    id: `skill_${idDigest}`,
    name: `${root.namePrefix}${found.name}`,
    description: found.frontmatter.description,
    filePath: found.filePath,
    rootKind: root.rootKind,
    linked: found.linked,
    realDirectoryPath: found.linked
      ? await fs.realpath(path.dirname(found.filePath)).catch(() => undefined)
      : undefined,
  };
}

export async function discoverSkills(args: {
  roots: readonly SkillScanRoot[];
}): Promise<DiscoveredSkill[]> {
  const candidates: DiscoveredSkill[] = [];
  const budget = createBudget();

  for (const root of args.roots) {
    const matches = await collectSkillsForRoot(root, budget);
    const formatted = await runBoundedPool(matches, WORKER_LIMIT, (hit) =>
      formatDiscoveredSkill(root, hit),
    );
    candidates.push(...formatted);
  }

  const canonicalFiles = await runBoundedPool(
    candidates,
    WORKER_LIMIT,
    (record) => fs.realpath(record.filePath).catch(() => record.filePath),
  );

  const deduped: DiscoveredSkill[] = [];
  const seenCanonical = new Set<string>();
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const realFile = canonicalFiles[idx]!;
    if (seenCanonical.has(realFile)) {
      continue;
    }
    seenCanonical.add(realFile);
    deduped.push(candidates[idx]!);
  }

  return deduped;
}
