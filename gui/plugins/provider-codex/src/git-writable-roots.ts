import fs from "node:fs";
import path from "node:path";

type ContainmentCheck =
  | { readonly kind: "ok"; readonly realPath: string }
  | { readonly kind: "absent" }
  | { readonly kind: "outside" };

type ParsedHead =
  | { readonly kind: "detached" }
  | { readonly kind: "branchRef"; readonly refName: string }
  | { readonly kind: "invalid" };

const HEX_COMMIT_RE = /^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/u;

export function isPathContainedWithin(
  parentDir: string,
  targetPath: string,
): boolean {
  const rel = path.relative(parentDir, targetPath);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function resolveRealDirectory(dirPath: string): string | null {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return null;
    return fs.realpathSync.native(dirPath);
  } catch {
    return null;
  }
}

function readFirstLine(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    return content.split(/\r?\n/u)[0]?.trim() ?? null;
  } catch {
    return null;
  }
}

function resolveRegularFileUnder(
  baseDir: string,
  filePath: string,
): string | null {
  try {
    const normalized = path.normalize(filePath);
    if (!fs.lstatSync(normalized).isFile()) return null;
    return isPathContainedWithin(baseDir, normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function checkDirectoryContainment(
  trustedParent: string,
  candidate: string,
): ContainmentCheck {
  const resolved = resolveRealDirectory(candidate);
  if (resolved === null) return { kind: "absent" };
  if (!isPathContainedWithin(trustedParent, resolved))
    return { kind: "outside" };
  return { kind: "ok", realPath: resolved };
}

function resolveRelativeTo(baseDir: string, rawTarget: string): string {
  return path.normalize(
    path.isAbsolute(rawTarget) ? rawTarget : path.resolve(baseDir, rawTarget),
  );
}

function parseHeadContent(firstLine: string | null): ParsedHead {
  if (!firstLine) return { kind: "invalid" };
  if (firstLine.startsWith("ref:")) {
    const refName = firstLine.slice(4).trim();
    return refName.length > 0
      ? { kind: "branchRef", refName }
      : { kind: "invalid" };
  }
  return HEX_COMMIT_RE.test(firstLine)
    ? { kind: "detached" }
    : { kind: "invalid" };
}

function isSafeRefPath(refName: string): boolean {
  if (
    !refName.startsWith("refs/") ||
    path.isAbsolute(refName) ||
    refName.includes("\\")
  ) {
    return false;
  }
  return refName
    .split("/")
    .every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function appendContainedIfPresent(
  trustedParent: string,
  candidateDir: string,
  outRoots: string[],
): boolean {
  const check = checkDirectoryContainment(trustedParent, candidateDir);
  if (check.kind === "outside") return false;
  if (check.kind === "ok") outRoots.push(check.realPath);
  return true;
}

function appendHeadRefDirectories(
  commonDir: string,
  refName: string,
  outRoots: string[],
): boolean {
  if (!isSafeRefPath(refName)) return true;

  const subRoots: ReadonlyArray<readonly [string, string]> = [
    [path.join(commonDir, "refs"), path.dirname(path.join(commonDir, refName))],
    [
      path.join(commonDir, "logs", "refs"),
      path.dirname(path.join(commonDir, "logs", refName)),
    ],
  ];

  for (const [parentCandidate, leafCandidate] of subRoots) {
    const parentCheck = checkDirectoryContainment(commonDir, parentCandidate);
    if (parentCheck.kind === "outside") return false;
    if (
      parentCheck.kind === "ok" &&
      !appendContainedIfPresent(parentCheck.realPath, leafCandidate, outRoots)
    ) {
      return false;
    }
  }
  return true;
}

function verifyWorktreeBacklink(
  gitDir: string,
  workspaceRealPath: string,
  workspaceDotGitFile: string,
): boolean {
  const backlinkLine = readFirstLine(path.join(gitDir, "gitdir"));
  if (!backlinkLine) return false;
  const resolved = resolveRegularFileUnder(
    workspaceRealPath,
    resolveRelativeTo(gitDir, backlinkLine),
  );
  return resolved === workspaceDotGitFile;
}

export function gitWritableRootsForWorkspace(
  cwd: string | undefined,
): string[] {
  const workspaceReal = cwd ? resolveRealDirectory(cwd) : null;
  if (!workspaceReal) return [];

  const dotGitFile = resolveRegularFileUnder(
    workspaceReal,
    path.join(workspaceReal, ".git"),
  );
  if (!dotGitFile) return [];

  const pointerLine = readFirstLine(dotGitFile);
  if (!pointerLine?.startsWith("gitdir:")) return [];
  const rawGitDir = pointerLine.slice("gitdir:".length).trim();
  if (!rawGitDir) return [];

  const gitDir = resolveRealDirectory(
    resolveRelativeTo(workspaceReal, rawGitDir),
  );
  if (!gitDir || !verifyWorktreeBacklink(gitDir, workspaceReal, dotGitFile))
    return [];

  const commonLine = readFirstLine(path.join(gitDir, "commondir"));
  const commonDir = commonLine
    ? resolveRealDirectory(resolveRelativeTo(gitDir, commonLine))
    : null;
  if (!commonDir) return [];

  const worktreesCheck = checkDirectoryContainment(
    commonDir,
    path.join(commonDir, "worktrees"),
  );
  if (
    worktreesCheck.kind !== "ok" ||
    !isPathContainedWithin(worktreesCheck.realPath, gitDir)
  ) {
    return [];
  }

  const objectsCheck = checkDirectoryContainment(
    commonDir,
    path.join(commonDir, "objects"),
  );
  if (objectsCheck.kind !== "ok") return [];

  const collected = [gitDir, objectsCheck.realPath];
  const head = parseHeadContent(readFirstLine(path.join(gitDir, "HEAD")));

  if (head.kind === "detached") {
    const okHeads = appendContainedIfPresent(
      commonDir,
      path.join(commonDir, "refs", "heads"),
      collected,
    );
    const okLogs =
      okHeads &&
      appendContainedIfPresent(
        commonDir,
        path.join(commonDir, "logs", "refs", "heads"),
        collected,
      );
    if (!okLogs) return [];
  } else if (head.kind === "branchRef") {
    if (!appendHeadRefDirectories(commonDir, head.refName, collected))
      return [];
  }

  return Array.from(new Set(collected));
}
