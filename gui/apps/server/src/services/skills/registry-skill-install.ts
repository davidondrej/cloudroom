import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { resolvePluginNpmCli } from "@cloudroom/plugin-build";
import { ensureDataTempDir, execPortableFile, nodeModeExecPath } from "@cloudroom/process-utils";
import { ApiError } from "../../errors.js";
import {
  hasSupportedFrontmatterDelimiter,
  parseFrontmatter,
} from "./injected-skills.js";
import { REGISTRY_SKILL_NAME_PATTERN } from "./registry-parse.js";
import {
  REGISTRY_SKILL_PROVENANCE_FILE_NAME,
  writeRegistrySkillProvenance,
} from "./registry-skill-provenance.js";
import { isFakeSkill } from "./skill-safety.js";

const SKILL_FILE_NAME = "SKILL.md";
const SKILLS_INSTALL_TIMEOUT_MS = 120_000;
const MAX_INSTALL_OUTPUT_BYTES = 1_000_000;
const MAX_SKILL_FILES = 1_000;
const MAX_SKILL_DIRECTORIES = 1_000;
const MAX_SKILL_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_DEPTH = 24;
const REGISTRY_SKILLS_CLI_VERSION = "1.5.19";
const GITHUB_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_GITHUB_ARCHIVE_BYTES = 25 * 1024 * 1024;
const MAX_GITHUB_TAR_BYTES = 64 * 1024 * 1024;
const GITHUB_REPO_PATTERN = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/u;
const gunzipAsync = promisify(gunzip);

interface TarEntry {
  data: Buffer;
  mode: number;
  path: string;
  type: "dir" | "file" | "other";
}

function parseOctal(buf: Buffer, start: number, end: number): number {
  const raw = buf
    .subarray(start, end)
    .toString("ascii")
    .replace(/\0.*$/u, "")
    .trim();
  return raw.length === 0 ? 0 : Number.parseInt(raw, 8);
}

function parsePaxHeaders(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(
      data.subarray(offset, space).toString("ascii"),
      10,
    );
    if (!Number.isFinite(len) || len <= 0 || offset + len > data.length) break;
    const line = data
      .subarray(space + 1, offset + len)
      .toString("utf8")
      .replace(/\n$/u, "");
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    offset += len;
  }
  return out;
}

/** `complete` only when the archive reached its two-block end marker; a cut or bad member discards every entry. */
function parseTarEntries(tar: Buffer): {
  complete: boolean;
  entries: TarEntry[];
} {
  const entries: TarEntry[] = [];
  const discarded = { complete: false, entries: [] };
  let offset = 0;
  let pax: Record<string, string> = {};
  let gnuLongName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      // The end marker is two zero blocks; one alone may be a cut archive.
      const next = tar.subarray(offset + 512, offset + 1024);
      const complete = next.length === 512 && next.every((byte) => byte === 0);
      return { complete, entries };
    }
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const rawSize = parseOctal(header, 124, 136);
    const size = pax.size ? Number(pax.size) : rawSize;
    if (!Number.isSafeInteger(size) || size < 0) return discarded;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) return discarded;
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (typeFlag === "x") {
      pax = { ...pax, ...parsePaxHeaders(data) };
      continue;
    }
    if (typeFlag === "g") continue;
    if (typeFlag === "L") {
      gnuLongName = data.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    const rawName = header
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/u, "");
    const prefix = header
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0.*$/u, "");
    const fullName =
      pax.path ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pax = {};
    gnuLongName = null;
    const slash = fullName.indexOf("/");
    if (slash < 0) continue;
    const relPath = fullName.slice(slash + 1).replace(/\/+$/u, "");
    if (!relPath) continue;
    const type =
      typeFlag === "0" || typeFlag === "\0"
        ? "file"
        : typeFlag === "5"
          ? "dir"
          : "other";
    entries.push({
      path: relPath,
      type,
      mode: parseOctal(header, 100, 108),
      data,
    });
  }
  return { complete: false, entries };
}

function skillDirRank(dir: string, skillId: string): number {
  if (dir === `skills/${skillId}`) return 0;
  if (dir.startsWith("skills/")) return 1;
  if (dir.startsWith(".agents/skills/")) return 2;
  if (dir.startsWith(".claude/skills/")) return 3;
  if (dir.startsWith(".github/skills/")) return 4;
  if (dir === skillId || dir === "") return 5;
  return 6;
}

function findTarSkillPrefix(
  entries: readonly TarEntry[],
  skillId: string,
): string | null {
  const dirs = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "file" || entry.data.length > MAX_SKILL_BYTES) continue;
    const isRoot = entry.path === SKILL_FILE_NAME;
    if (!isRoot && !entry.path.endsWith(`/${SKILL_FILE_NAME}`)) continue;
    const text = entry.data.toString("utf8");
    if (!hasSupportedFrontmatterDelimiter(text)) continue;
    try {
      if (parseFrontmatter(text).name !== skillId) continue;
    } catch {
      continue;
    }
    dirs.add(
      isRoot ? "" : entry.path.slice(0, -(SKILL_FILE_NAME.length + 1)),
    );
  }
  if (dirs.size === 0) return null;
  return [...dirs].sort(
    (a, b) =>
      skillDirRank(a, skillId) - skillDirRank(b, skillId) ||
      a.split("/").length - b.split("/").length ||
      a.localeCompare(b),
  )[0]!;
}

async function fetchGithubTarball(repo: string): Promise<Buffer | null> {
  const signal = AbortSignal.timeout(GITHUB_DOWNLOAD_TIMEOUT_MS);
  let url = `https://codeload.github.com/${repo}/tar.gz/HEAD`;
  let response: Response | null = null;
  for (let redirects = 0; redirects < 3; redirects += 1) {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "cloudroom-skills-registry" },
      signal,
    }).catch(() => null);
    if (!res) return null;
    if (res.status >= 300 && res.status < 400) {
      // We discard this body; a failed cancel (e.g. already-errored body) is harmless.
      void res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      if (!location) return null;
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.hostname !== "codeload.github.com") {
        return null;
      }
      url = next.toString();
      continue;
    }
    response = res;
    break;
  }
  if (!response?.ok || !response.body) return null;
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_GITHUB_ARCHIVE_BYTES) {
    // We discard this body; a failed cancel (e.g. already-errored body) is harmless.
    void response.body.cancel().catch(() => {});
    return null;
  }
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      // Returning ends the for-await, which cancels the locked stream itself.
      // Calling body.cancel() here rejects ("ReadableStream is locked") and
      // crashed the server as an unhandled rejection (#4636).
      if (total > MAX_GITHUB_ARCHIVE_BYTES) return null;
      chunks.push(chunk);
    }
    return await gunzipAsync(Buffer.concat(chunks, total), {
      maxOutputLength: MAX_GITHUB_TAR_BYTES,
    });
  } catch {
    void response.body.cancel().catch(() => {});
    return null;
  }
}

async function downloadGithubSkillDirect(args: {
  destinationPath: string;
  packageRef: string;
  skillId: string;
}): Promise<"downloaded" | "failed" | "missing"> {
  const match = GITHUB_REPO_PATTERN.exec(args.packageRef);
  if (!match || match[2] === "." || match[2] === "..") return "failed";
  const tar = await fetchGithubTarball(`${match[1]}/${match[2]}`);
  if (!tar) return "failed";
  const { complete, entries } = parseTarEntries(tar);
  const skillPrefix = findTarSkillPrefix(entries, args.skillId);
  if (skillPrefix === null) return complete ? "missing" : "failed";
  const prefixWithSlash = skillPrefix === "" ? "" : `${skillPrefix}/`;
  const skillEntries =
    prefixWithSlash === ""
      ? entries
      : entries.filter((entry) => entry.path.startsWith(prefixWithSlash));
  let fileCount = 0;
  let dirCount = 0;
  let totalBytes = 0;
  await fs.mkdir(args.destinationPath, { recursive: true });
  for (const entry of skillEntries) {
    const rel = entry.path.slice(prefixWithSlash.length);
    if (!rel) continue;
    const segments = rel.split("/");
    if (
      segments.length - 1 > MAX_SKILL_DEPTH ||
      segments.some(
        (seg) =>
          seg.length === 0 ||
          seg === "." ||
          seg === ".." ||
          seg.includes("\\") ||
          seg.includes("\0"),
      )
    ) {
      throw new ApiError(
        422,
        "registry_skill_invalid",
        "Downloaded skill contains an invalid path",
      );
    }
    if (entry.type === "other") {
      throw new ApiError(
        422,
        "registry_skill_invalid",
        "Skill tree contains a symlink",
      );
    }
    const target = path.join(args.destinationPath, ...segments);
    if (entry.type === "dir") {
      dirCount += 1;
      if (dirCount > MAX_SKILL_DIRECTORIES) {
        throw new ApiError(
          422,
          "registry_skill_invalid",
          "Skill tree exceeds installation limits",
        );
      }
      await fs.mkdir(target, { recursive: true });
      continue;
    }
    fileCount += 1;
    totalBytes += entry.data.length;
    if (fileCount > MAX_SKILL_FILES || totalBytes > MAX_SKILL_BYTES) {
      throw new ApiError(
        422,
        "registry_skill_invalid",
        "Skill tree exceeds installation limits",
      );
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, entry.data, {
      mode: entry.mode & 0o100 ? 0o755 : 0o644,
    });
  }
  return "downloaded";
}

interface InstallCommandResult {
  ok: boolean;
  /** When unknown, check whether the npx shim had Node on PATH. */
  requiresNpm?: boolean;
  /** It ran and exited with a non-zero code: not a timeout, kill, or spawn error. */
  exitedNonZero?: boolean;
  stderr: string;
  stdout: string;
}

function appendBounded(current: string, chunk: unknown): string {
  if (current.length >= MAX_INSTALL_OUTPUT_BYTES) return current;
  return `${current}${String(chunk)}`.slice(0, MAX_INSTALL_OUTPUT_BYTES);
}

function registrySkillsCliInvocation(args: {
  cwd: string;
  packageRef: string;
  skillId: string;
}): {
  args: string[];
  command: string;
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: true };
} {
  const allowedKeys =
    process.platform === "win32"
      ? [
          "PATH",
          "Path",
          "PATHEXT",
          "SYSTEMROOT",
          "SystemRoot",
          "COMSPEC",
          "ComSpec",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "APPDATA",
          "LOCALAPPDATA",
        ]
      : ["PATH", "HOME", "TMPDIR"];
  const env: NodeJS.ProcessEnv = { DISABLE_TELEMETRY: "1" };
  for (const key of allowedKeys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // The CLI clones the skill into TMPDIR before it copies it here, so that stays private too (Windows keeps its TEMP).
  if (process.platform !== "win32") env.TMPDIR = args.cwd;
  return {
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: [
      "-y",
      `skills@${REGISTRY_SKILLS_CLI_VERSION}`,
      "add",
      args.packageRef,
      "--agent",
      "universal",
      "--skill",
      args.skillId,
      "--copy",
      "--yes",
    ],
    options: { cwd: args.cwd, env, windowsHide: true },
  };
}

// A bundled npx would still run a shim that needs node.exe on PATH. Stage the pinned CLI in
// the install's private folder and run both steps with our own Node instead (#5970).
async function runBundledSkillsCli(
  invocation: ReturnType<typeof registrySkillsCliInvocation>,
): Promise<InstallCommandResult> {
  const node = nodeModeExecPath();
  const { cwd, env } = invocation.options;
  const options = {
    cwd,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    signal: AbortSignal.timeout(SKILLS_INSTALL_TIMEOUT_MS),
  };
  const [, pkg, ...cliArgs] = invocation.args;
  const dir = path.join(cwd, "node_modules", "skills");
  let installed = false;
  try {
    await execPortableFile(node, [
      resolvePluginNpmCli(), "install", "--prefix", cwd,
      "--ignore-scripts", "--no-audit", "--no-fund", pkg,
    ], options);
    const { bin } = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
    const entry = path.join(dir, typeof bin === "string" ? bin : bin.skills);
    installed = true;
    const output = await execPortableFile(node, [entry, ...cliArgs], options);
    return { ok: true, ...output };
  } catch (error) {
    const { code } = error as { code?: string | number };
    return {
      ok: false,
      requiresNpm: !installed && code === "ENOENT",
      exitedNonZero: installed && !options.signal.aborted && typeof code === "number",
      stdout: "",
      stderr: "Unable to install the skill with Cloudroom's bundled Node.js",
    };
  }
}

async function runRegistrySkillsCli(args: {
  cwd: string;
  packageRef: string;
  skillId: string;
}): Promise<InstallCommandResult> {
  const invocation = registrySkillsCliInvocation({
    cwd: args.cwd,
    packageRef: args.packageRef,
    skillId: args.skillId,
  });
  if (process.platform === "win32") {
    return execPortableFile(invocation.command, invocation.args, {
      ...invocation.options,
      timeoutMs: SKILLS_INSTALL_TIMEOUT_MS,
    }).then(
      ({ stdout, stderr }) => ({ ok: true, stdout, stderr }),
      (
        error: Error & {
          code?: number | string;
          stderr?: string;
          stdout?: string;
        },
      ) => {
        if (error.code === "EINVAL" || error.code === "ENOENT")
          return runBundledSkillsCli(invocation);
        return {
          ok: false,
          exitedNonZero: typeof error.code === "number",
          stdout: error.stdout ?? "",
          stderr: error.stderr || (error.message ?? String(error)),
        };
      },
    );
  }
  return new Promise((resolve) => {
    const child = spawn(
      invocation.command,
      invocation.args,
      invocation.options,
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result: InstallCommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, SKILLS_INSTALL_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        requiresNpm: (error as NodeJS.ErrnoException).code === "ENOENT" || undefined,
        stdout,
        stderr: stderr || error.message,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({
        ok: !timedOut && code === 0,
        exitedNonZero: !timedOut && typeof code === "number" && code !== 0,
        stdout,
        stderr: timedOut ? "Skill install timed out" : stderr,
      });
    });
  });
}

/**
 * Whether the installer's PATH (the server's own) has the `node` an npx shim runs. Errs toward "yes" (main's 502):
 * relative and empty entries resolve against the installer's cwd, and Windows drops the quotes around an entry.
 */
async function nodeOnPath(cwd: string): Promise<boolean> {
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
      : [""];
  const files = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((directory) =>
      path.resolve(
        cwd,
        process.platform === "win32"
          ? directory.replaceAll('"', "")
          : directory,
      ),
    )
    .flatMap((directory) =>
      extensions.map((extension) => path.join(directory, `node${extension}`)),
    );
  const found = await Promise.all(
    files.map((file) =>
      fs.access(file, fs.constants.X_OK).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

async function validateSkillFile(
  skillFilePath: string,
  skillId: string,
): Promise<void> {
  const content = await fs.readFile(skillFilePath, "utf8").catch(() => null);
  if (content === null) {
    throw new ApiError(
      422,
      "registry_skill_invalid",
      "Skill is missing SKILL.md",
    );
  }
  if (!hasSupportedFrontmatterDelimiter(content)) {
    throw new ApiError(
      422,
      "registry_skill_invalid",
      "Skill frontmatter must start with a plain --- delimiter",
    );
  }
  let data: Record<string, unknown>;
  try {
    data = parseFrontmatter(content);
  } catch {
    throw new ApiError(
      422,
      "registry_skill_invalid",
      "Skill has invalid frontmatter",
    );
  }
  if (
    data.name !== skillId ||
    typeof data.description !== "string" ||
    data.description.trim().length === 0 ||
    data.description.length > 1_024
  ) {
    throw new ApiError(
      422,
      "registry_skill_invalid",
      "Skill metadata does not match the registry entry",
    );
  }
}

async function copyBoundedSkillTree(args: {
  destinationPath: string;
  sourcePath: string;
}): Promise<void> {
  const entries = await collectBoundedSkillTree(args.sourcePath);
  await fs.mkdir(args.destinationPath, { recursive: true });
  for (const entry of entries) {
    const destinationPath = path.join(args.destinationPath, entry.path);
    if (entry.kind === "directory") {
      await fs.mkdir(destinationPath);
      continue;
    }
    await fs.copyFile(path.join(args.sourcePath, entry.path), destinationPath);
    await fs.chmod(destinationPath, entry.mode);
  }
}

type SkillTreeEntry =
  | { kind: "directory"; path: string }
  | { kind: "file"; mode: number; path: string; size: number };

async function collectBoundedSkillTree(
  rootPath: string,
): Promise<SkillTreeEntry[]> {
  const rootStat = await fs.lstat(rootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Skill root is not a directory");
  }
  const entries: SkillTreeEntry[] = [];
  let fileCount = 0;
  let directoryCount = 0;
  let totalBytes = 0;

  async function walk(currentPath: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_DEPTH) {
      throw new Error(`Skill tree exceeds max depth ${MAX_SKILL_DEPTH}`);
    }
    const children = await fs.readdir(currentPath, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const childPath = path.join(currentPath, child.name);
      const relativePath = path.relative(rootPath, childPath);
      const stat = await fs.lstat(childPath);
      if (stat.isSymbolicLink()) {
        throw new Error("Skill tree contains a symlink");
      }
      if (stat.isDirectory()) {
        directoryCount += 1;
        if (directoryCount > MAX_SKILL_DIRECTORIES) {
          throw new Error("Skill tree exceeds installation limits");
        }
        entries.push({ kind: "directory", path: relativePath });
        await walk(childPath, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error("Skill tree contains a special file");
      }
      fileCount += 1;
      totalBytes += stat.size;
      if (fileCount > MAX_SKILL_FILES || totalBytes > MAX_SKILL_BYTES) {
        throw new Error("Skill tree exceeds installation limits");
      }
      entries.push({
        kind: "file",
        mode: stat.mode & 0o777,
        path: relativePath,
        size: stat.size,
      });
    }
  }

  await walk(rootPath, 0);
  return entries;
}

async function boundedSkillTreesMatch(
  leftRootPath: string,
  rightRootPath: string,
): Promise<boolean> {
  try {
    const [leftEntries, rightEntries] = await Promise.all([
      collectBoundedSkillTree(leftRootPath),
      collectBoundedSkillTree(rightRootPath),
    ]);
    if (leftEntries.length !== rightEntries.length) return false;
    for (const [index, left] of leftEntries.entries()) {
      const right = rightEntries[index];
      if (
        right === undefined ||
        left.kind !== right.kind ||
        left.path !== right.path
      ) {
        return false;
      }
      if (left.kind === "directory" || right.kind === "directory") continue;
      if (
        left.size !== right.size ||
        (process.platform !== "win32" && left.mode !== right.mode)
      ) {
        return false;
      }
      const [leftBytes, rightBytes] = await Promise.all([
        fs.readFile(path.join(leftRootPath, left.path)),
        fs.readFile(path.join(rightRootPath, right.path)),
      ]);
      if (!leftBytes.equals(rightBytes)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function installConflict(skillId: string): ApiError {
  return new ApiError(
    409,
    "skill_install_conflict",
    `Skill "${skillId}" already exists with different or unsafe contents; Cloudroom left it unchanged`,
  );
}

export async function installServerRegistrySkill(args: {
  dataDir: string;
  userSkillsRootPath: string;
  packageRef: string;
  registrySkillId: string;
  skillId: string;
}): Promise<{ filePath: string }> {
  if (!REGISTRY_SKILL_NAME_PATTERN.test(args.skillId)) {
    throw new ApiError(
      400,
      "invalid_registry_skill",
      "Registry skill id is invalid",
    );
  }
  // In the data folder, never the OS temp folder, where Read-only Mac commands and sandboxed agents could plant an
  // `.npmrc` that npx obeys outside any sandbox, or change the skill before it is copied.
  const extractionRoot = await fs.mkdtemp(
    path.join(ensureDataTempDir(args.dataDir), "bb-registry-skill-"),
  );
  const skillsRootPath = args.userSkillsRootPath;
  await fs.mkdir(skillsRootPath, { recursive: true });
  const finalSkillPath = path.join(skillsRootPath, args.skillId);
  const temporarySkillPath = path.join(
    skillsRootPath,
    `.tmp-import-${args.skillId}-${randomUUID()}`,
  );
  try {
    const existingTarget = await fs.lstat(finalSkillPath).catch(() => null);
    const existingProvenanceFile =
      existingTarget === null
        ? null
        : await fs
            .lstat(
              path.join(finalSkillPath, REGISTRY_SKILL_PROVENANCE_FILE_NAME),
            )
            .catch(() => null);
    if (
      existingTarget !== null &&
      (!existingTarget.isDirectory() ||
        existingTarget.isSymbolicLink() ||
        existingProvenanceFile !== null)
    ) {
      throw new ApiError(
        409,
        "skill_already_installed",
        `Skill "${args.skillId}" is already installed in Cloudroom`,
      );
    }
    const extractedSkillPath = path.join(
      extractionRoot,
      ".agents",
      "skills",
      args.skillId,
    );
    const direct = await downloadGithubSkillDirect({
      destinationPath: extractedSkillPath,
      packageRef: args.packageRef,
      skillId: args.skillId,
    });
    if (direct !== "downloaded") {
      const result = await runRegistrySkillsCli({
        cwd: extractionRoot,
        packageRef: args.packageRef,
        skillId: args.skillId,
      });
      if (!result.ok) {
        const detail = result.stderr.trim() || result.stdout.trim();
        if (result.requiresNpm ?? !(await nodeOnPath(extractionRoot))) {
          throw new ApiError(
            424,
            "registry_install_requires_npm",
            `Installing registry skills needs Node.js with npm (${detail || "npx failed"}). Install Node.js from https://nodejs.org, restart Cloudroom, then try again.`,
          );
        }
        // skills.sh still lists skills deleted or renamed upstream (#5607).
        if (direct === "missing" && result.exitedNonZero) {
          throw new ApiError(
            404,
            "registry_skill_unavailable",
            `Skill "${args.skillId}" no longer exists in ${args.packageRef}`,
          );
        }
        throw new ApiError(
          502,
          "registry_install_failed",
          detail || "Unable to download the skill package",
        );
      }
    }
    await validateSkillFile(
      path.join(extractedSkillPath, SKILL_FILE_NAME),
      args.skillId,
    );
    if (await isFakeSkill(extractedSkillPath)) {
      throw new ApiError(
        422,
        "registry_skill_fake",
        "It's a fake that installs malware, so Cloudroom blocked it.",
      );
    }
    try {
      await copyBoundedSkillTree({
        sourcePath: extractedSkillPath,
        destinationPath: temporarySkillPath,
      });
    } catch (error) {
      throw new ApiError(
        422,
        "registry_skill_invalid",
        error instanceof Error ? error.message : "Downloaded skill is invalid",
      );
    }
    if (existingTarget !== null) {
      if (!(await boundedSkillTreesMatch(temporarySkillPath, finalSkillPath))) {
        throw installConflict(args.skillId);
      }
      try {
        await writeRegistrySkillProvenance({
          registrySkillId: args.registrySkillId,
          skillDirectoryPath: finalSkillPath,
        });
      } catch {
        throw installConflict(args.skillId);
      }
      return { filePath: path.join(finalSkillPath, SKILL_FILE_NAME) };
    }
    try {
      await writeRegistrySkillProvenance({
        registrySkillId: args.registrySkillId,
        skillDirectoryPath: temporarySkillPath,
      });
    } catch (error) {
      throw new ApiError(
        422,
        "registry_skill_invalid",
        error instanceof Error ? error.message : "Downloaded skill is invalid",
      );
    }
    try {
      await fs.rename(temporarySkillPath, finalSkillPath);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "EEXIST" || error.code === "ENOTEMPTY")
      ) {
        throw new ApiError(
          409,
          "skill_already_installed",
          `Skill "${args.skillId}" is already installed in Cloudroom`,
        );
      }
      throw error;
    }
    return { filePath: path.join(finalSkillPath, SKILL_FILE_NAME) };
  } finally {
    await Promise.all([
      fs.rm(extractionRoot, { recursive: true, force: true }),
      fs.rm(temporarySkillPath, { recursive: true, force: true }),
    ]);
  }
}
