import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  ACP_BRIDGE_MCP_SERVER_NAME,
  type AcpMcpServerConfig,
} from "./tool-proxy-mcp.js";

const APPROVALS_FILENAME = "mcp-approvals.json";
const LOCK_SUFFIX = ".bb-lock";
const LOCK_STALE_AGE_MS = 30_000;
const LOCK_WAIT_BUDGET_MS = 5_000;
const WIN32_LOCK_HARD_CAP_MS = 15_000;
const LOCK_POLL_MS = 25;
const WIN32_RENAME_MAX_TRIES = 8;
const WIN32_RETRYABLE_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export interface CursorMcpApproval {
  approval: string;
  installedByBb: boolean;
  path: string;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

function isCursorAgentBinary(command: string): boolean {
  const leaf = basename(command).toLowerCase();
  return leaf.replace(/\.(?:bat|cmd|exe)$/u, "") === "cursor-agent";
}

function slugifyProjectPath(rootPath: string): string {
  return rootPath
    .replace(/[^a-zA-Z0-9]/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function resolveCursorHome(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const override = env["CURSOR_DATA_DIR"]?.trim();
  if (override) {
    return override;
  }
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || homedir();
  return join(home, ".cursor");
}

function toCursorServerRecord(config: AcpMcpServerConfig): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const envRecord: Record<string, string> = {};
  for (const item of config.env) {
    envRecord[item.name] = item.value;
  }
  return {
    command: config.command,
    args: config.args,
    env: envRecord,
  };
}

export function buildCursorMcpApprovalIdentifier(args: {
  config: AcpMcpServerConfig;
  projectRoot: string;
}): string {
  // Exact Cursor approval fingerprint key order: path, then server { command, args, env }.
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        path: args.projectRoot,
        server: toCursorServerRecord(args.config),
      }),
    )
    .digest("hex")
    .slice(0, 16);
  return `${args.config.name}-${digest}`;
}

function detectGitRoot(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  return new Promise((resolvePath) => {
    execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, env, windowsHide: true },
      (err, stdout) => {
        const trimmed = stdout.trim();
        resolvePath(!err && trimmed.length > 0 ? trimmed : resolve(cwd));
      },
    );
  });
}

async function loadApprovalList(filePath: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      return [];
    }
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new Error(
      `Cursor MCP approval file is not a string array: ${filePath}`,
    );
  }
  return parsed;
}

async function saveApprovalListAtomic(
  filePath: string,
  entries: readonly string[],
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const staging = `${filePath}.room-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(staging, `${JSON.stringify(entries, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(staging, filePath);
  } catch (err) {
    await rm(staging, { force: true });
    throw err;
  }
}

async function lockApprovalFile(
  filePath: string,
): Promise<() => Promise<void>> {
  const lockDir = `${filePath}${LOCK_SUFFIX}`;
  const startTime = Date.now();
  let deadline = startTime + LOCK_WAIT_BUDGET_MS;
  let lastOwnerSig = "";

  await mkdir(dirname(filePath), { recursive: true });

  for (;;) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      return () => rm(lockDir, { recursive: true, force: true });
    } catch (err) {
      if (getErrnoCode(err) !== "EEXIST") {
        throw err;
      }
    }

    try {
      const info = await stat(lockDir);
      const now = Date.now();
      if (now - info.mtimeMs > LOCK_STALE_AGE_MS) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      const ownerSig = `${info.ino}:${info.mtimeMs}`;
      if (process.platform === "win32" && ownerSig !== lastOwnerSig) {
        lastOwnerSig = ownerSig;
        deadline = Math.min(
          now + LOCK_WAIT_BUDGET_MS,
          startTime + WIN32_LOCK_HARD_CAP_MS,
        );
      }
    } catch (err) {
      if (getErrnoCode(err) === "ENOENT") {
        continue;
      }
      throw err;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out updating Cursor MCP approvals: ${filePath}`);
    }
    await new Promise<void>((r) => setTimeout(r, LOCK_POLL_MS));
  }
}

function listsEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

async function updateApprovalFile(
  filePath: string,
  transform: (current: string[]) => string[],
): Promise<void> {
  const unlock = await lockApprovalFile(filePath);
  try {
    for (let tryNum = 1; ; tryNum += 1) {
      const before = await loadApprovalList(filePath);
      const after = transform(before);
      if (listsEqual(before, after)) {
        return;
      }
      try {
        await saveApprovalListAtomic(filePath, after);
        return;
      } catch (err) {
        const code = getErrnoCode(err);
        const canRetryWin32 =
          process.platform === "win32" &&
          tryNum < WIN32_RENAME_MAX_TRIES &&
          code !== undefined &&
          WIN32_RETRYABLE_CODES.has(code);
        if (!canRetryWin32) {
          throw err;
        }
      }
      await delay(Math.min(25 * 2 ** (tryNum - 1), 250));
    }
  } finally {
    await unlock();
  }
}

export async function approveCursorSessionMcpServer(args: {
  agentCommand: string;
  config: AcpMcpServerConfig;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
}): Promise<CursorMcpApproval | undefined> {
  if (
    !isCursorAgentBinary(args.agentCommand) ||
    args.config.name !== ACP_BRIDGE_MCP_SERVER_NAME
  ) {
    return undefined;
  }
  const projectRoot = await detectGitRoot(args.cwd, args.env);
  const filePath = join(
    resolveCursorHome(args.env),
    "projects",
    slugifyProjectPath(projectRoot),
    APPROVALS_FILENAME,
  );
  const approval = buildCursorMcpApprovalIdentifier({
    config: args.config,
    projectRoot,
  });
  let added = false;
  await updateApprovalFile(filePath, (existing) => {
    added = !existing.includes(approval);
    return added ? [...existing, approval] : existing;
  });
  return { approval, installedByBb: added, path: filePath };
}

export async function revokeCursorSessionMcpServer(
  approval: CursorMcpApproval,
): Promise<void> {
  if (!approval.installedByBb) {
    return;
  }
  await updateApprovalFile(approval.path, (existing) =>
    existing.filter((item) => item !== approval.approval),
  );
}
