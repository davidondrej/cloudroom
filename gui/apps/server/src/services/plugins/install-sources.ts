import * as semver from "@cloudroom/domain/semver";
import { runPackageTool } from "@cloudroom/plugin-build";
import {
  omitNpmScriptPolicyEnv,
  spawnPortableOutputProcess,
} from "@cloudroom/process-utils";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

type ParsedGitSelector =
  | { kind: "ref"; ref: string }
  | { kind: "range"; range: string; tagPrefix: string }
  | { kind: "ref-or-range"; ref: string; range: string };

type ParsedPluginSource =
  | { kind: "path"; path: string }
  | { kind: "builtin"; name: string }
  | {
      kind: "git";
      url: string;
      spec: string;
      selector: ParsedGitSelector;
      cachePath: string;
    }
  | {
      kind: "npm";
      name: string;
      spec: string;
      specKind: "default" | "exact" | "tag" | "range";
    };

export const DEFAULT_GIT_REF = "HEAD";

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SEMVER_PREFIX = "semver:";
const REF_PREFIX = "ref:";
const PLAIN_VERSION_RE = /^v?\d+(?:\.\d+)*$/u;
const TAG_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const TAG_PREFIX_LIMIT = 128;
const NPM_PKG_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const NPM_TAG_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/;
const BUILTIN_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const URL_EMBEDDED_LOGIN_RE = /^(?:https?:[/\\]*)?[^/?#\\]+@/iu;
const SCP_SSH_RE = /^[^/?#\\:@]+@[^/?#\\:@]+:/u;
const WIN_DRIVE_RE = /^([A-Za-z]):[\\/]+/u;
const GIT_AUTH_ERR_RE =
  /could not read Username|Authentication failed|terminal prompts disabled/iu;
const CREDENTIALS_REJECTED_MSG =
  "git url must not contain a username, password, or token — remove it and sign in through Git's credential helper (https://git-scm.com/docs/gitcredentials)";

const WIN_CACHE_HASH_LEN = 12;
const WIN_CACHE_NAME_MAX = 100;
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const STDIO_TAIL_CAP = 8_192;

export function isCommitSha(ref: string): boolean {
  return COMMIT_SHA_RE.test(ref);
}

function assertCleanPathSegments(value: string, label: string): void {
  for (const part of value.split("/")) {
    if (part === "" || part === "." || part === "..") {
      throw new Error(`invalid ${label} "${value}"`);
    }
  }
}

export function normalizeGitTagPrefix(value: string): string {
  if (value.length === 0) return value;
  const badSegment = value
    .split("/")
    .some((part) => part.startsWith(".") || part.endsWith(".lock"));
  if (
    value.length > TAG_PREFIX_LIMIT ||
    !TAG_PREFIX_RE.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith(".") ||
    badSegment
  ) {
    throw new Error(`invalid git tag prefix "${value}"`);
  }
  return value;
}

export function gitRangeSourceSpec(args: {
  url: string;
  range: string;
  tagPrefix: string;
}): string {
  const prefixPart =
    args.tagPrefix.length > 0
      ? `${normalizeGitTagPrefix(args.tagPrefix)}:`
      : "";
  return `git:${args.url}@${SEMVER_PREFIX}${prefixPart}${args.range}`;
}

export function gitSemverTagName(tagPrefix: string, version: string): string {
  return `${tagPrefix}v${version}`;
}

export function gitSemverTagVersion(
  tag: string,
  tagPrefix: string,
): string | null {
  if (!tag.startsWith(tagPrefix)) return null;
  const remainder = tag.slice(tagPrefix.length);
  if (!remainder.startsWith("v")) return null;
  const rawVersion = remainder.slice(1);
  return semver.parse(rawVersion)?.version === rawVersion ? rawVersion : null;
}

function classifyGitSelector(spec: string): ParsedGitSelector {
  if (spec.startsWith(REF_PREFIX)) {
    const ref = spec.slice(REF_PREFIX.length);
    if (ref.length === 0) throw new Error("git source has an empty ref");
    return { kind: "ref", ref };
  }
  if (spec.startsWith(SEMVER_PREFIX)) {
    const tokens = spec.slice(SEMVER_PREFIX.length).split(":");
    if (tokens.length > 2) {
      throw new Error(`invalid git semver spec "${spec}"`);
    }
    const range = tokens[tokens.length - 1] ?? "";
    const tagPrefix = normalizeGitTagPrefix(
      tokens.length === 2 ? (tokens[0] ?? "") : "",
    );
    if (semver.validRange(range) === null) {
      throw new Error(`invalid git semver range "${range}"`);
    }
    return { kind: "range", range, tagPrefix };
  }
  if (spec.includes(":")) {
    throw new Error(
      `invalid git spec "${spec}" — use "ref:<name>" or "semver:[<tagPrefix>:]<range>"`,
    );
  }
  const looksLikeRange =
    semver.validRange(spec) !== null &&
    semver.valid(spec) === null &&
    !PLAIN_VERSION_RE.test(spec);
  return looksLikeRange
    ? { kind: "ref-or-range", ref: spec, range: spec }
    : { kind: "ref", ref: spec };
}

function resolveGitLocation(rawLocation: string): {
  url: string;
  host: string;
  repoPath: string;
} {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawLocation);
  } catch {
    throw new Error(`invalid git url "${rawLocation}"`);
  }

  const winDrive = WIN_DRIVE_RE.test(rawLocation);
  const splitRe = winDrive ? /[\\/]/u : "/";
  if (decoded.split(splitRe).some((part) => part === "..")) {
    throw new Error(`invalid git repository path "${rawLocation}"`);
  }

  const parseHttpsUrl = (url: string, stripTrailingSlash: boolean) => {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") {
      throw new Error(CREDENTIALS_REJECTED_MSG);
    }
    const trimmed = stripTrailingSlash
      ? parsed.pathname.replace(/^\/+|\/+$/g, "")
      : parsed.pathname.replace(/^\/+/, "");
    return { url, host: parsed.host, repoPath: trimmed.replace(/\.git$/, "") };
  };
  if (/^https?:\/\//iu.test(rawLocation))
    return parseHttpsUrl(rawLocation, true);
  if (rawLocation.startsWith("/")) {
    return {
      url: rawLocation,
      host: "local",
      repoPath: rawLocation.replace(/^\/+/, "").replace(/\.git$/, ""),
    };
  }
  if (winDrive) {
    const slashPath = rawLocation
      .replace(WIN_DRIVE_RE, "$1/")
      .replaceAll("\\", "/")
      .replace(/\/+$/u, "")
      .replace(/\.git$/, "");
    const leaf = slashPath.slice(slashPath.lastIndexOf("/") + 1);
    const digest = createHash("sha256")
      .update(slashPath.toLowerCase())
      .digest("hex")
      .slice(0, WIN_CACHE_HASH_LEN);
    return {
      url: rawLocation,
      host: "local",
      repoPath:
        leaf.length === 0
          ? ""
          : `${leaf.slice(0, WIN_CACHE_NAME_MAX)}-${digest}`,
    };
  }
  if (/^[a-z0-9]/i.test(rawLocation))
    return parseHttpsUrl(`https://${rawLocation}`, false);
  throw new Error(`invalid git url "${rawLocation}"`);
}

function parseGitPluginSource(raw: string): ParsedPluginSource {
  if (URL_EMBEDDED_LOGIN_RE.test(raw)) {
    throw new Error(
      SCP_SSH_RE.test(raw)
        ? "ssh git urls are not supported — use the repository's https URL"
        : CREDENTIALS_REJECTED_MSG,
    );
  }
  const atIndex = raw.lastIndexOf("@");
  if (atIndex === raw.length - 1) {
    throw new Error("git source has an empty ref");
  }
  const rawLocation = atIndex <= 0 ? raw : raw.slice(0, atIndex);
  const spec = atIndex <= 0 ? DEFAULT_GIT_REF : raw.slice(atIndex + 1);
  if (spec.startsWith("-") || spec.includes("..")) {
    throw new Error(`invalid git ref "${spec}"`);
  }

  const selector = classifyGitSelector(spec);
  const { url, host, repoPath } = resolveGitLocation(rawLocation);
  if (repoPath.length === 0) {
    throw new Error(`git url "${rawLocation}" has no repository path`);
  }
  assertCleanPathSegments(repoPath, "git repository path");
  if (host.includes("..") || host.includes("/")) {
    throw new Error(`invalid git host "${host}"`);
  }
  return {
    kind: "git",
    url,
    spec,
    selector,
    cachePath: `${host}/${repoPath}`,
  };
}

function parseNpmPluginSource(raw: string): ParsedPluginSource {
  const atIndex = raw.lastIndexOf("@");
  if (atIndex > 0 && atIndex === raw.length - 1) {
    throw new Error(`npm source has an empty version spec: "${raw}"`);
  }
  const hasExplicitSpec = atIndex > 0;
  const name = hasExplicitSpec ? raw.slice(0, atIndex) : raw;
  const requested = hasExplicitSpec ? raw.slice(atIndex + 1) : "";
  if (!NPM_PKG_RE.test(name)) {
    throw new Error(`invalid npm package name "${name}"`);
  }
  if (requested.length === 0) {
    return { kind: "npm", name, spec: "", specKind: "default" };
  }
  if (semver.valid(requested) !== null) {
    return { kind: "npm", name, spec: requested, specKind: "exact" };
  }
  if (semver.validRange(requested) !== null) {
    return { kind: "npm", name, spec: requested, specKind: "range" };
  }
  if (NPM_TAG_RE.test(requested)) {
    return { kind: "npm", name, spec: requested, specKind: "tag" };
  }
  throw new Error(`invalid npm version, range, or dist-tag "${requested}"`);
}

export function parsePluginSource(source: string): ParsedPluginSource {
  if (source.startsWith("builtin:")) {
    const slug = source.slice("builtin:".length);
    if (!BUILTIN_SLUG_RE.test(slug)) {
      throw new Error(
        `invalid builtin plugin name "${slug}" — use lowercase letters, digits, and dashes`,
      );
    }
    return { kind: "builtin", name: slug };
  }
  if (source.startsWith("git:")) {
    return parseGitPluginSource(source.slice("git:".length));
  }
  if (source.startsWith("npm:")) {
    return parseNpmPluginSource(source.slice("npm:".length));
  }
  if (/^https?:\/\//iu.test(source)) {
    return parseGitPluginSource(source);
  }
  const localPath = source.startsWith("path:")
    ? source.slice("path:".length)
    : source;
  if (localPath.length === 0) {
    throw new Error("install source path is empty");
  }
  return { kind: "path", path: localPath };
}

export function normalizePluginSubdirectory(value: string): string {
  const stripped = value.startsWith("./") ? value.slice(2) : value;
  if (
    stripped.length === 0 ||
    stripped.startsWith("/") ||
    stripped.includes("\\") ||
    /^[a-zA-Z]:/.test(stripped)
  ) {
    throw new Error(`invalid plugin subdirectory "${value}"`);
  }
  assertCleanPathSegments(stripped, "plugin subdirectory");
  if (stripped.split("/").includes(".git")) {
    throw new Error(`invalid plugin subdirectory "${value}"`);
  }
  return stripped;
}

function isStrictDescendantRel(rel: string): boolean {
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function nestedPluginRoots(root: string, paths: string[]): string[] {
  const candidates = paths
    .map((candidate) => relative(root, candidate))
    .filter(isStrictDescendantRel)
    .sort((a, b) => a.length - b.length);

  const selected: string[] = [];
  for (const rel of candidates) {
    const covered = selected.some(
      (ancestor) => rel === ancestor || rel.startsWith(`${ancestor}${sep}`),
    );
    if (!covered) selected.push(rel);
  }
  return selected;
}

export function pluginRootDir(
  checkoutDir: string,
  subdirectory: string | null,
): string {
  return subdirectory === null
    ? checkoutDir
    : join(checkoutDir, ...subdirectory.split("/"));
}

export function npmInstallPrefix(
  dataDir: string,
  name: string,
  version: string,
): string {
  return join(dataDir, "plugins", "npm", ...`${name}@${version}`.split("/"));
}

export function npmPackageRoot(prefix: string, packageName: string): string {
  return join(prefix, "node_modules", ...packageName.split("/"));
}

function resolveContainedCachePath(
  baseDir: string,
  segments: readonly string[],
  label: string,
): string {
  for (const seg of segments) assertCleanPathSegments(seg, label);
  const absBase = resolve(baseDir);
  const absTarget = resolve(absBase, ...segments);
  const rel = relative(absBase, absTarget);
  if (!isStrictDescendantRel(rel)) {
    throw new Error(`invalid ${label} cache path`);
  }
  return absTarget;
}

export async function realPathInside(
  root: string,
  target: string,
  label: string,
  allowRoot = false,
): Promise<string> {
  const [canonicalRoot, canonicalTarget] = await Promise.all([
    fs.realpath(root),
    fs.realpath(target),
  ]);
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === "" && !allowRoot)
    throw new Error(`${label} resolves to its root`);
  if (rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`${label} resolves outside its root`);
  }
  return canonicalTarget;
}

export function npmArtifactCacheDir(
  dataDir: string,
  packageName: string,
  version: string,
): string {
  if (!NPM_PKG_RE.test(packageName)) {
    throw new Error(`invalid npm package name "${packageName}"`);
  }
  return resolveContainedCachePath(
    join(dataDir, "plugins", "cache", "npm"),
    [...packageName.split("/"), version],
    "npm artifact",
  );
}

export function gitArtifactCacheDir(
  dataDir: string,
  cachePath: string,
  commit: string,
): string {
  if (!isCommitSha(commit)) throw new Error(`invalid git commit "${commit}"`);
  return resolveContainedCachePath(
    join(dataDir, "plugins", "cache", "git"),
    [...cachePath.split("/"), commit],
    "git artifact",
  );
}

export async function hashInstallDir(rootDir: string): Promise<string> {
  const digest = createHash("sha256");
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const dirents = (await fs.readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    for (const dirent of dirents) {
      const fullPath = join(dir, dirent.name);
      const relName = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      const info = await fs.lstat(fullPath);
      if (info.isDirectory()) {
        digest.update(`d\0${relName}\0`);
        await walk(fullPath, relName);
      } else if (info.isSymbolicLink()) {
        digest.update(`l\0${relName}\0${await fs.readlink(fullPath)}\0`);
      } else if (info.isFile()) {
        digest.update(`f\0${relName}\0${info.mode & 0o777}\0`);
        digest.update(await fs.readFile(fullPath));
      }
    }
  };
  await walk(rootDir, "");
  return `sha256:${digest.digest("hex")}`;
}

async function syncPath(targetPath: string): Promise<void> {
  const fh = await fs.open(targetPath, constants.O_RDONLY);
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function syncDirectoryTree(dirPath: string): Promise<void> {
  for (const dirent of await fs.readdir(dirPath, { withFileTypes: true })) {
    const childPath = join(dirPath, dirent.name);
    if (dirent.isDirectory()) await syncDirectoryTree(childPath);
    else if (dirent.isFile()) await syncPath(childPath);
  }
  await syncPath(dirPath);
}

async function entryExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (err) {
    if (
      err instanceof Error &&
      "code" in err &&
      (err.code === "ENOENT" || err.code === "ENOTDIR")
    ) {
      return false;
    }
    throw err;
  }
}

const rmrf = (dir: string) => fs.rm(dir, { recursive: true, force: true });

export async function recoverInterruptedGitPluginPromotion(
  targetDir: string,
): Promise<void> {
  const backupDir = `${targetDir}.corrupt`;
  if (await entryExists(backupDir)) {
    if (await entryExists(targetDir)) await rmrf(backupDir);
    else {
      await fs.mkdir(dirname(targetDir), { recursive: true });
      await fs.rename(backupDir, targetDir);
    }
  }
  await rmrf(`${targetDir}.promoting`);
}

async function crossDevicePromote(
  stagingDir: string,
  targetDir: string,
): Promise<void> {
  const copyDir = `${targetDir}.promoting`;
  try {
    await fs.cp(stagingDir, copyDir, {
      recursive: true,
      preserveTimestamps: true,
    });
    await syncDirectoryTree(copyDir);
    await fs.rename(copyDir, targetDir);
    await syncPath(dirname(targetDir));
    await rmrf(stagingDir);
  } finally {
    await rmrf(copyDir);
  }
}

export async function promoteImmutableDir(args: {
  stagingDir: string;
  targetDir: string;
  contentHash: string;
}): Promise<void> {
  const backupDir = `${args.targetDir}.corrupt`;
  await rmrf(`${args.targetDir}.promoting`);
  let backedUp = false;
  try {
    if ((await hashInstallDir(args.targetDir)) === args.contentHash) {
      await rmrf(args.stagingDir);
      return;
    }
    await rmrf(backupDir);
    await fs.rename(args.targetDir, backupDir);
    backedUp = true;
  } catch {}
  try {
    await fs.rename(args.stagingDir, args.targetDir);
  } catch (err) {
    const isExdev =
      err instanceof Error && "code" in err && err.code === "EXDEV";
    if (!isExdev) {
      if (backedUp) await fs.rename(backupDir, args.targetDir);
      throw err;
    }
    try {
      await crossDevicePromote(args.stagingDir, args.targetDir);
    } catch (copyErr) {
      if (backedUp) await fs.rename(backupDir, args.targetDir);
      throw copyErr;
    }
  }
  if (backedUp) await rmrf(backupDir);
}

export async function promoteGitPluginArtifact(args: {
  stagingDir: string;
  targetDir: string;
  subdirectory: string | null;
  contentHash: string;
  preserveNestedRoots: string[];
}): Promise<string> {
  const targetPresent = await fs
    .stat(args.targetDir)
    .then(() => true)
    .catch(() => false);
  if (!targetPresent) {
    await promoteImmutableDir({
      stagingDir: args.stagingDir,
      targetDir: args.targetDir,
      contentHash: args.contentHash,
    });
    return args.contentHash;
  }
  const stagedSubRoot = await realPathInside(
    args.stagingDir,
    pluginRootDir(args.stagingDir, args.subdirectory),
    "git plugin subdirectory",
    args.subdirectory === null,
  );
  const targetSubRoot = pluginRootDir(args.targetDir, args.subdirectory);
  let preserved = 0;
  try {
    if (
      (await hashInstallDir(targetSubRoot).catch(() => null)) ===
      args.contentHash
    ) {
      return args.contentHash;
    }
    await fs.mkdir(dirname(targetSubRoot), { recursive: true });
    for (const nestedRel of args.preserveNestedRoots) {
      const sourcePath = join(targetSubRoot, nestedRel);
      if (
        !(await fs.stat(sourcePath).then(
          () => true,
          () => false,
        ))
      )
        continue;
      const destPath = join(stagedSubRoot, nestedRel);
      await rmrf(destPath);
      const verified = await realPathInside(
        args.targetDir,
        sourcePath,
        "nested git plugin root",
      );
      await fs.cp(verified, destPath, {
        recursive: true,
        preserveTimestamps: true,
      });
      preserved += 1;
    }
    await promoteImmutableDir({
      stagingDir: stagedSubRoot,
      targetDir: targetSubRoot,
      contentHash: args.contentHash,
    });
  } finally {
    await rmrf(args.stagingDir);
  }
  return preserved === 0 ? args.contentHash : hashInstallDir(targetSubRoot);
}

export async function runInstallCommand(
  command: string,
  args: string[],
  options?: {
    notFoundHint?: string;
    maxStdoutBytes?: number;
  },
): Promise<string> {
  const timeoutMs = COMMAND_TIMEOUT_MS;
  if (command === "npm") {
    const limit = options?.maxStdoutBytes;
    const result = await runPackageTool({
      tool: "npm",
      args,
      timeoutMs,
      maxOutputBytes: limit ?? STDIO_TAIL_CAP,
      failOnOutputOverflow: limit !== undefined,
    });
    if (result.overflowed && limit !== undefined) {
      throw new Error(
        `npm ${args[0]} produced more than ${limit} bytes of output`,
      );
    }
    if (result.ok) return result.stdout.trim();
    if (result.reason === "missing") {
      throw new Error(
        options?.notFoundHint ??
          `"npm" is missing from this install — reinstall Cloudroom or install Node.js with npm`,
      );
    }
    if (result.reason === "timeout") {
      throw new Error(`npm ${args[0]} timed out after ${timeoutMs}ms`);
    }
    const tail = result.stderr.trim().slice(-1000);
    throw new Error(`npm ${args[0]} failed${tail ? `: ${tail}` : ""}`);
  }
  const child = spawnPortableOutputProcess({
    command,
    args,
    env: omitNpmScriptPolicyEnv(process.env),
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  let stdoutByteCount = 0;
  let exceededLimit = false;
  const maxStdout = options?.maxStdoutBytes;

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    stdoutByteCount += chunk.byteLength;
    if (maxStdout === undefined) {
      if (stdoutBuf.length > STDIO_TAIL_CAP) {
        stdoutBuf = stdoutBuf.slice(-STDIO_TAIL_CAP);
      }
    } else if (stdoutByteCount > maxStdout && !exceededLimit) {
      exceededLimit = true;
      child.kill("SIGKILL");
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > STDIO_TAIL_CAP) {
      stderrBuf = stderrBuf.slice(-STDIO_TAIL_CAP);
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const subcommand = args[0];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(
        new Error(
          `${command} ${subcommand} timed out after ${COMMAND_TIMEOUT_MS}ms`,
        ),
      );
    }, COMMAND_TIMEOUT_MS);
    timer.unref?.();

    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ENOENT") {
        rejectPromise(
          new Error(
            options?.notFoundHint ?? `"${command}" was not found on PATH`,
          ),
        );
        return;
      }
      rejectPromise(err);
    });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      if (exceededLimit) {
        rejectPromise(
          new Error(
            `${command} ${subcommand} produced more than ${maxStdout} bytes of output`,
          ),
        );
        return;
      }
      if (exitCode === 0) {
        resolvePromise();
        return;
      }
      const tail = stderrBuf.trim().slice(-1000);
      const authHint =
        command === "git" && GIT_AUTH_ERR_RE.test(tail)
          ? " — for a private repository, sign in through Git's credential helper (https://git-scm.com/docs/gitcredentials)"
          : "";
      rejectPromise(
        new Error(
          `${command} ${subcommand} failed (exit ${exitCode ?? "signal"})${tail ? `: ${tail}` : ""}${authHint}`,
        ),
      );
    });
  });

  return stdoutBuf.trim();
}
