import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { CleanupConfig, HistoryEntry, Proposal, ScanSummary, SymlinkRecord } from "./types.js";

const DAY_MS = 86_400_000;
const BLOAT_MIN_LINES = 200;
const BLOAT_MIN_BYTES = 8_192;

interface GlobalRootSpec {
  rel: string;
  label: string;
  thirdParty: boolean;
  nestedCategories?: boolean;
}

const GLOBAL_ROOTS: readonly GlobalRootSpec[] = [
  { rel: ".agents/skills", label: "~/.agents/skills", thirdParty: false },
  { rel: ".cloudroom/skills", label: "~/.cloudroom/skills", thirdParty: false },
  { rel: ".claude/skills", label: "~/.claude/skills", thirdParty: true },
  { rel: ".codex/skills", label: "~/.codex/skills", thirdParty: true },
  { rel: ".cursor/skills", label: "~/.cursor/skills", thirdParty: true },
  { rel: ".pi/agent/skills", label: "~/.pi/agent/skills", thirdParty: true },
  { rel: ".hermes/skills", label: "~/.hermes/skills", thirdParty: true, nestedCategories: true },
  { rel: ".bb/skills", label: "~/.bb/skills", thirdParty: true },
];

export interface BloatedCandidate {
  skillName: string;
  sourceRoot: string;
  skillMdPath: string;
  content: string;
  lines: number;
  bytes: number;
  runs: number;
}

export interface ScanResult {
  summary: ScanSummary;
  archiveProposals: Proposal[];
  bloatedCandidates: BloatedCandidate[];
}

interface DiscoveredSkill {
  name: string;
  dirPath: string;
  realDir: string;
  skillMdPath: string;
  sourceRoot: string;
  mtimeMs: number;
  bytes: number;
}

const safeId = (prefix: string, key: string): string =>
  `${prefix}_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

const isInsideRoot = (candidate: string, root: string): boolean => {
  const rel = relative(resolve(root), resolve(candidate));
  return rel.length > 0 && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

async function assertGlobalPath(candidate: string, homeDir: string, action: string): Promise<void> {
  const realCandidate = await realpathLoose(candidate);
  const roots = await Promise.all(GLOBAL_ROOTS.map(async (r) => {
    const raw = resolve(homeDir, r.rel);
    return { raw, real: await realpathLoose(raw).catch(() => raw) };
  }));
  // The path as written must sit in a global root, and where it really points must too (links between roots are fine).
  const knownPath = roots.some((r) => isInsideRoot(candidate, r.raw) || isInsideRoot(candidate, r.real));
  if (knownPath && roots.some((r) => isInsideRoot(realCandidate, r.real))) return;
  throw new Error(`Refused to ${action} path outside global skill roots: ${candidate}`);
}

// realpath that also works for missing paths and dangling links. Walks one part at a time so a link is followed
// before any ".." after it (path.resolve would drop "<link>/.." and skip the link), and fails closed on link loops.
async function realpathLoose(p: string): Promise<string> {
  const real = await realpath(p).catch(() => null);
  if (real) return real;
  const split = (q: string) => q.split(sep === "\\" ? /[\\/]/ : "/");
  const start = isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
  let cur = parse(start).root;
  const pending = split(start.slice(cur.length));
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    // Check every part, even below a missing one: a later ".." can climb back into folders that exist.
    const next = join(cur, part);
    const st = await lstat(next).catch(() => null);
    if (st?.isSymbolicLink()) {
      if (++links > 40) throw new Error(`Too many symlinks in ${p}`);
      const target = await readlink(next);
      if (isAbsolute(target)) cur = parse(target).root;
      pending.unshift(...split(isAbsolute(target) ? target.slice(parse(target).root.length) : target));
      continue;
    }
    // Match realpath's spelling for the part that exists.
    cur = st ? next : join(await realpath(cur).catch(() => cur), part);
  }
  return cur;
}

// Claude Code re-syncs its account/org skills here, so archiving it only comes back next scan.
// Path-based, not existence-based: Claude can recreate synced/ between this check and the move.
async function isClaudeSynced(candidate: string, homeDir: string): Promise<boolean> {
  const synced = await realpathLoose(join(homeDir, ".claude/skills/synced")).catch(() => null);
  const real = await realpathLoose(candidate).catch(() => null);
  if (synced === null || real === null) return true; // Link loop: refuse to touch it.
  const raw = join(resolve(homeDir), ".claude/skills/synced"), path = resolve(candidate);
  return real === synced || real.startsWith(synced + sep) || path === raw || path.startsWith(raw + sep);
}

async function moveDir(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
    await cp(from, to, { recursive: true, verbatimSymlinks: true });
    await rm(from, { recursive: true, force: true });
  }
}

async function countNestedSkillFiles(dir: string, depth = 0): Promise<number> {
  if (depth > 3) return 0;
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name === "SKILL.md") count += 1;
    else if (entry.isDirectory()) count += await countNestedSkillFiles(full, depth + 1);
  }
  return count;
}

export async function discoverSkills(homeDir: string, config: CleanupConfig, now: number) {
  const canonicalRoots = new Map<string, { spec: GlobalRootSpec; dir: string }>();
  const symlinkIndex = new Map<string, SymlinkRecord[]>();
  const linkedFiles = new Set<string>();
  const duplicates: Proposal[] = [];
  const byRealDir = new Map<string, DiscoveredSkill>();

  for (const spec of GLOBAL_ROOTS) {
    const real = await realpath(resolve(homeDir, spec.rel)).catch(() => null);
    if (real && (await stat(real).catch(() => null))?.isDirectory() && !canonicalRoots.has(real)) {
      canonicalRoots.set(real, { spec, dir: real });
    }
  }

  async function recordLinkChain(startPath: string, excludeDir?: string): Promise<void> {
    let cur = startPath;
    for (let hops = 0; hops < 40; hops += 1) {
      const link = await readlink(cur).catch(() => null);
      if (!link) break;
      const nextRaw = isAbsolute(link) ? link : `${dirname(cur)}${sep}${link}`;
      const nextDir = await realpath(dirname(nextRaw)).catch(() => null);
      if (!nextDir) break;
      const next = join(nextDir, basename(nextRaw));
      if (!excludeDir || !isInsideRoot(next, excludeDir)) linkedFiles.add(next);
      if (!(await lstat(next).catch(() => null))?.isSymbolicLink()) break;
      cur = next;
    }
    const target = await realpath(startPath).catch(() => null);
    if (target && (!excludeDir || !isInsideRoot(target, excludeDir))) linkedFiles.add(target);
  }

  async function inspectEntry(parentDir: string, name: string, spec: GlobalRootSpec, allowNest: boolean): Promise<void> {
    if (name.startsWith(".")) return;
    const full = join(parentDir, name);
    const lst = await lstat(full).catch(() => null);
    if (!lst) return;

    // Excluded skills can still depend on a personal skill. Only check for links from their entries or SKILL.md.
    const linksOnly = spec.thirdParty && !config.includeThirdParty;
    if (lst.isSymbolicLink()) {
      const [target, resolved] = await Promise.all([readlink(full).catch(() => null), realpath(full).catch(() => null)]);
      if (resolved) {
        await recordLinkChain(full);
        if (!linksOnly && target) symlinkIndex.set(resolved, [...(symlinkIndex.get(resolved) ?? []), { linkPath: full, target }]);
      }
      return;
    }
    if (!lst.isDirectory()) return;

    if (name === "synced") {
      if (linksOnly || await isClaudeSynced(full, homeDir)) return;
      const nested = await countNestedSkillFiles(full);
      if (nested > 0) {
        duplicates.push({
          id: safeId("dup", full),
          kind: "archive-duplicate",
          skillName: "synced/",
          sourceRoot: spec.label,
          path: full,
          symlinks: [],
          reason: `${nested} nested duplicate SKILL.md copies in synced/`,
          createdAt: now,
        });
      }
      return;
    }

    const skillMd = join(full, "SKILL.md");
    const entry = await lstat(skillMd).catch(() => null);
    const linked = entry?.isSymbolicLink();
    const mdStat = linked ? await stat(skillMd).catch(() => null) : entry;
    if (mdStat?.isFile()) {
      if (linksOnly && !linked) return;
      const realDir = await realpath(full).catch(() => full);
      if (linked) await recordLinkChain(skillMd, realDir);
      if (!linksOnly && !byRealDir.has(realDir)) {
        byRealDir.set(realDir, { name, dirPath: full, realDir, skillMdPath: skillMd, sourceRoot: spec.label, mtimeMs: mdStat.mtimeMs, bytes: mdStat.size });
      }
      return;
    }
    if (allowNest) {
      for (const child of await readdir(full).catch(() => [])) await inspectEntry(full, child, spec, false);
    }
  }

  for (const { spec, dir } of canonicalRoots.values()) {
    for (const name of await readdir(dir).catch(() => [])) await inspectEntry(dir, name, spec, Boolean(spec.nestedCategories));
  }

  const hasLinkedFile = (dir: string) => [...linkedFiles].some((file) => isInsideRoot(file, dir));
  return { byRealDir, symlinkIndex, hasLinkedFile, duplicates: duplicates.filter((p) => !hasLinkedFile(p.path)) };
}

export async function scanGlobalSkills(args: {
  homeDir: string;
  config: CleanupConfig;
  usageByName: ReadonlyMap<string, number>;
  now: number;
}): Promise<ScanResult> {
  const { homeDir, config, usageByName, now } = args;
  const { byRealDir, symlinkIndex, hasLinkedFile, duplicates } = await discoverSkills(homeDir, config, now);
  const unusedCutoffMs = config.unusedDays * DAY_MS;
  const unusedProposals: Proposal[] = [];
  const bloatedCandidates: BloatedCandidate[] = [];
  let usedCount = 0;

  for (const skill of byRealDir.values()) {
    const runs = usageByName.get(skill.name) ?? 0;
    if (runs > 0) {
      usedCount += 1;
      if (!config.rewriteBloated) continue;
      const content = await readFile(skill.skillMdPath, "utf8").catch(() => null);
      if (!content) continue;
      const lines = content.split(/\r?\n/).length;
      if (lines > BLOAT_MIN_LINES || skill.bytes > BLOAT_MIN_BYTES) {
        bloatedCandidates.push({ skillName: skill.name, sourceRoot: skill.sourceRoot, skillMdPath: skill.skillMdPath, content, lines, bytes: skill.bytes, runs });
      }
      continue;
    }

    const ageMs = now - skill.mtimeMs;
    if (ageMs < unusedCutoffMs) continue; // Protect newly installed or edited skills.
    if (hasLinkedFile(skill.realDir)) continue;
    unusedProposals.push({
      id: safeId("unused", skill.dirPath),
      kind: "archive-unused",
      skillName: skill.name,
      sourceRoot: skill.sourceRoot,
      path: skill.dirPath,
      symlinks: symlinkIndex.get(skill.realDir) ?? [],
      reason: `0 runs in ${config.unusedDays}d (untouched ${Math.floor(ageMs / DAY_MS)}d)`,
      createdAt: now,
    });
  }

  unusedProposals.sort((a, b) => a.sourceRoot.localeCompare(b.sourceRoot) || a.skillName.localeCompare(b.skillName));
  bloatedCandidates.sort((a, b) => b.lines - a.lines || b.bytes - a.bytes);

  return {
    summary: { scanned: byRealDir.size, used: usedCount, unused: unusedProposals.length, duplicates: duplicates.length, bloated: bloatedCandidates.length },
    archiveProposals: [...duplicates, ...unusedProposals],
    bloatedCandidates,
  };
}

export async function archiveProposal(args: { proposal: Proposal; homeDir: string; archiveRoot: string; now: number }): Promise<HistoryEntry> {
  const { proposal, homeDir, archiveRoot, now } = args;
  await assertGlobalPath(proposal.path, homeDir, "archive");
  if (await isClaudeSynced(proposal.path, homeDir)) throw new Error(`Refused to archive Claude Code's synced skills folder: ${proposal.path}`);
  if (!(await exists(proposal.path))) throw new Error(`Skill folder no longer exists: ${proposal.path}`);

  const slug = proposal.skillName.replace(/[^a-zA-Z0-9._-]+/g, "_") || "skill";
  const destDir = join(archiveRoot, `${now}-${slug}-${proposal.id.slice(-6)}`);
  const savedSkillDir = join(destDir, "skill");
  await moveDir(proposal.path, savedSkillDir);

  const symlinks: SymlinkRecord[] = [];
  for (const link of proposal.symlinks) {
    if ((await lstat(link.linkPath).catch(() => null))?.isSymbolicLink()) {
      await unlink(link.linkPath).catch(() => {});
      symlinks.push(link);
    }
  }

  const entry: HistoryEntry = {
    id: safeId("hist", `${now}:${proposal.path}`),
    kind: "archived",
    skillName: proposal.skillName,
    originalPath: proposal.path,
    archivePath: savedSkillDir,
    symlinks,
    reason: proposal.reason,
    appliedAt: now,
    restoredAt: null,
  };
  await writeFile(join(destDir, "manifest.json"), JSON.stringify(entry, null, 2), "utf8");
  return entry;
}

export async function applyRewriteProposal(args: { proposal: Proposal; homeDir: string; now: number }): Promise<HistoryEntry> {
  const { proposal, homeDir, now } = args;
  if (proposal.originalContent === undefined || proposal.rewrittenContent === undefined) {
    throw new Error("Rewrite proposal is missing file content.");
  }
  await assertGlobalPath(proposal.path, homeDir, "edit");
  if ((await readFile(proposal.path, "utf8")) !== proposal.originalContent) {
    throw new Error(`${proposal.skillName} changed on disk since the scan; run a fresh scan first.`);
  }
  await writeFile(proposal.path, proposal.rewrittenContent, "utf8");
  return {
    id: safeId("hist", `${now}:${proposal.path}`),
    kind: "rewritten",
    skillName: proposal.skillName,
    originalPath: proposal.path,
    symlinks: [],
    originalContent: proposal.originalContent,
    reason: proposal.reason,
    appliedAt: now,
    restoredAt: null,
  };
}

export async function restoreHistoryEntry(args: { entry: HistoryEntry; homeDir: string }): Promise<void> {
  const { entry, homeDir } = args;
  await assertGlobalPath(entry.originalPath, homeDir, "restore");

  if (entry.kind === "rewritten") {
    if (entry.originalContent === undefined) throw new Error("Missing original content to restore.");
    await mkdir(dirname(entry.originalPath), { recursive: true });
    await writeFile(entry.originalPath, entry.originalContent, "utf8");
    return;
  }

  if (!entry.archivePath || !(await exists(entry.archivePath))) throw new Error("Archived backup folder is missing.");
  if (await exists(entry.originalPath)) throw new Error(`Cannot restore: ${entry.originalPath} already exists.`);
  await moveDir(entry.archivePath, entry.originalPath);
  for (const link of entry.symlinks) {
    if (!(await lstat(link.linkPath).catch(() => null))) {
      await mkdir(dirname(link.linkPath), { recursive: true });
      await symlink(link.target, link.linkPath).catch(() => {});
    }
  }
  await rm(dirname(entry.archivePath), { recursive: true, force: true }).catch(() => {});
}
