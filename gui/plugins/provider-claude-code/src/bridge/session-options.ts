import {
  experimental_findCliExecutable as findCliExecutable,
  experimental_isClaudeNpmPlaceholder as isClaudeNpmPlaceholder,
  experimental_privateDataPaths as privateDataPaths,
  type InstructionMode,
  type ReasoningLevel,
  type RuntimePermissionScope,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudePermissionMode } from "../interactive-contract.js";
import type {
  ClaudeMutableFlagSettings,
  ClaudeSdkReasoningEffort,
  SdkSessionOptions,
} from "./sdk-session.js";

export interface BuildSessionOptionsArgs {
  additionalWorkspaceWriteRoots?: readonly string[];
  /** The mode the user chose; `permissionMode` is "plan" while Plan mode is on. */
  approvedPlanPermissionMode?: ClaudePermissionMode;
  baseInstructions?: string;
  cwd: string;
  disallowedTools?: readonly string[];
  instructionMode: InstructionMode;
  model?: string;
  permissionMode: ClaudePermissionMode;
  permissionScope: RuntimePermissionScope;
  plugins?: SdkSessionOptions["plugins"];
  reasoningLevel?: ReasoningLevel;
  workflowsEnabled: boolean;
  chromeEnabled: boolean;
  claudeAiConnectorsEnabled?: boolean;
  memoryEnabled?: boolean;
  providerSubagentsEnabled?: boolean;
}

export interface PermissionEscalationWorkContext {
  agentId?: string;
  promptId?: string;
  toolUseId?: string;
}

interface ResolveClaudeCodeExecutableArgs {
  env: NodeJS.ProcessEnv;
}

const SUMMARIZED_ADAPTIVE_THINKING = {
  type: "adaptive",
  display: "summarized",
} satisfies Exclude<Options["thinking"], undefined>;
const CLAUDE_CODE_EXECUTABLE_ENV = "ROOM_CLAUDE_CODE_EXECUTABLE";
// Claude's own timers and schedules. Cloudroom can't see them, so a reply they wake can get lost: `room-cli wake` and
// loops replace them. The `/loop` and `/schedule` skills run on these tools, so they go too.
const CLAUDE_TIMER_TOOLS = [
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "CronList",
  "RemoteTrigger",
];
// Claude's native subagent tool (`Agent`, once `Task`). Hiding it also hides the `~/.claude/agents` types it lists, as
// Cloud does, so the model never plans around a tool the PreToolUse hook would deny.
export const CLAUDE_SUBAGENT_TOOLS = ["Agent", "Task"];

export function buildDisallowedTools(
  params: Pick<
    BuildSessionOptionsArgs,
    "disallowedTools" | "providerSubagentsEnabled"
  >,
): string[] {
  return [
    ...(params.disallowedTools ?? []),
    ...CLAUDE_TIMER_TOOLS,
    ...(params.providerSubagentsEnabled === false ? CLAUDE_SUBAGENT_TOOLS : []),
  ];
}

export function toSdkEffort(
  reasoningLevel: ReasoningLevel,
): ClaudeSdkReasoningEffort {
  if (reasoningLevel === "ultracode") return "xhigh";
  if (reasoningLevel === "none") return "low";
  if (reasoningLevel === "ultra" || reasoningLevel === "persistent") return "max";
  return reasoningLevel;
}

function buildFlagSettings(
  params: BuildSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
): Settings {
  const deny = privateDataDenyRules(env);
  return {
    autoMemoryEnabled: params.memoryEnabled ?? true,
    disableClaudeAiConnectors: params.claudeAiConnectorsEnabled !== true,
    enableWorkflows: params.workflowsEnabled,
    ultracode: params.reasoningLevel === "ultracode",
    skillOverrides: { loop: "off", schedule: "off" },
    ...(deny.length > 0 ? { permissions: { deny } } : {}),
  };
}

// CALLER_PROOF_DIRECTORY_NAME in @cloudroom/config, on the private list.
const CALLER_PROOF_DIR_NAME = "caller-proofs";

/**
 * `Read(//path)` deny rules for Cloudroom's credential files (#2191). Claude
 * applies them to its Read, Grep, and Glob tools in every mode, and adds them
 * to the sandbox's denyRead, so sandboxed shell commands can't read them.
 *
 * Plus one `Edit(//path)` rule for the caller-proof folder (#2192): a file
 * written there proves a caller runs outside any sandbox. Claude applies it to
 * its Edit and Write tools and adds it to the sandbox's denyWrite. Only that
 * folder, and only once it exists: on Linux, to block a missing denyWrite path
 * in a writable folder, the sandbox mounts over it, which leaves an empty file
 * or folder there that breaks Cloudroom (`auth.json`, `plugins/snapshots`).
 */
export function privateDataDenyRules(env: NodeJS.ProcessEnv): string[] {
  const paths = privateDataPaths(env.ROOM_DATA_DIR).filter((path) =>
    path.startsWith("/"),
  );
  const proofs = paths.find(
    (path) => basename(path) === CALLER_PROOF_DIR_NAME && existsSync(path),
  );
  return [
    ...paths.map((path) => `Read(/${path})`),
    ...(proofs === undefined ? [] : [`Edit(/${proofs})`]),
  ];
}

export function buildChromeExtraArgs(
  chromeEnabled: boolean,
): Options["extraArgs"] | undefined {
  return chromeEnabled ? { chrome: null } : undefined;
}

export function buildMutableFlagSettings(args: {
  memoryEnabled: boolean;
  reasoningLevel: ReasoningLevel | undefined;
  workflowsEnabled: boolean;
  autoCompactWindow?: string | undefined;
}): ClaudeMutableFlagSettings {
  return {
    autoMemoryEnabled: args.memoryEnabled,
    enableWorkflows: args.workflowsEnabled,
    ...(args.reasoningLevel !== undefined
      ? { effortLevel: toSdkEffort(args.reasoningLevel) }
      : {}),
    ultracode: args.reasoningLevel === "ultracode",
    ...(args.autoCompactWindow !== undefined
      ? { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: args.autoCompactWindow } }
      : {}),
  };
}

export function buildReadonlyDenialMessage(): string {
  return "bb readonly mode allows reading and analysis only. Continue with a read-only answer; do not modify files, run mutating shell commands, use network, or use mutating tools.";
}

export function buildWorkspaceWriteDenialMessage(): string {
  return "Cloudroom's workspace sandbox allows work inside the current workspace only. Stay inside the workspace or explain why extra access is needed.";
}

type PermissionSessionOptionsArgs = Pick<
  BuildSessionOptionsArgs,
  | "additionalWorkspaceWriteRoots"
  | "approvedPlanPermissionMode"
  | "cwd"
  | "permissionMode"
  | "permissionScope"
>;

function usesWorkspaceSandbox(params: PermissionSessionOptionsArgs): boolean {
  return (
    params.permissionScope === "workspace" &&
    (params.permissionMode === "acceptEdits" ||
      params.permissionMode === "auto")
  );
}

const LINUX_SANDBOX_PROBE_ARGS = (
  "--ro-bind / / --dev /dev --unshare-pid --unshare-user --cap-drop ALL " +
  "--proc /proc -- unshare -Urpm --fork true"
).split(" ");
let linuxSandboxWorks: boolean | undefined;

// Ubuntu's user-namespace limits stop Claude's bubblewrap sandbox, so every
// command fails and its unsandboxed retry is refused. Mirror Claude's bwrap
// call plus the nested namespace its seccomp helper makes, once per process.
// If it fails, skip the sandbox; Claude then asks before commands instead.
function claudeSandboxCanStart(): boolean {
  if (process.platform !== "linux" || process.env.VITEST) return true;
  linuxSandboxWorks ??=
    spawnSync("bwrap", LINUX_SANDBOX_PROBE_ARGS, {
      stdio: "ignore",
      timeout: 5_000,
    }).status === 0;
  return linuxSandboxWorks;
}

const MAC_USER_TEMP_DIR = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/u;

// macOS APIs (Swift, NSTemporaryDirectory, Vision) ignore the sandbox's
// TMPDIR and write to the user's /var/folders/.../T, which Codex's workspace
// sandbox already allows (#1117). TMPDIR can point anywhere, even $HOME, so ask
// macOS for the dir and grant it only in its canonical form.
export function macUserTempDirs(
  getconf: () => string | null | undefined = () =>
    spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
      timeout: 5_000,
    }).stdout,
): string[] {
  if (process.platform !== "darwin") return [];
  try {
    const reported = getconf()?.trim();
    const dir = reported ? realpathSync(reported) : "";
    return MAC_USER_TEMP_DIR.test(dir) ? [dir] : [];
  } catch {
    return [];
  }
}

const USER_TEMP_DIR_KEYS = [
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_TMPDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
];

/**
 * Claude keeps command output under CLAUDE_CODE_TMPDIR, else TMPDIR, else
 * /tmp. When a small /tmp fills, every thread loses its output (#2912). If
 * neither the environment nor Claude's user or managed settings set one, and
 * the thread's storage is on another volume with more free space, keep
 * Claude's temp files in its `.cache/claude-tmp`; it is deleted with the
 * thread. Any failure leaves Claude's default.
 */
export function claudeTempDir(
  env: NodeJS.ProcessEnv,
  volume = (path: string) => {
    const stats = statfsSync(path);
    return { id: statSync(path).dev, free: stats.bavail * stats.bsize };
  },
): string | undefined {
  const storage = env.ROOM_THREAD_STORAGE;
  if (process.platform !== "linux" || !storage) return undefined;
  try {
    const settingsEnvs = [
      join(claudeConfigDir(env), "settings.json"),
      join(MANAGED_SETTINGS_DIR, "managed-settings.json"),
      ...managedSettingsDropIns(),
    ].map(claudeSettingsEnv);
    if (
      USER_TEMP_DIR_KEYS.some(
        (key) =>
          env[key] ||
          settingsEnvs.some(
            (settings) => settings[key] != null && String(settings[key]) !== "",
          ),
      )
    )
      return undefined;
    // Sandboxed commands can write thread storage: check each folder before
    // making the next, so a symlink never points Claude's temp files (and
    // their write grant) elsewhere.
    const own = resolve(storage);
    mkdirSync(dirname(own), { recursive: true });
    if (!ownRealDir(own)) return undefined;
    const ownVolume = volume(own);
    const tmp = volume("/tmp");
    if (ownVolume.id === tmp.id || ownVolume.free <= tmp.free) return undefined;
    // Hidden, and `.cache` is skipped by the thread storage watcher, so
    // Claude's temp files stay out of the Thread Storage panel.
    const cache = join(own, ".cache");
    const dir = join(cache, "claude-tmp");
    if (!ownRealDir(cache) || !ownRealDir(dir, 0o700)) return undefined;
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    return dir;
  } catch {
    return undefined;
  }
}

// Makes one folder level (never following a symlink) and checks it is a real
// directory this user owns.
function ownRealDir(path: string, mode?: number): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode });
  const stats = lstatSync(path);
  return stats.isDirectory() && stats.uid === process.getuid?.();
}

// A temp dir in Claude's settings `env` would lose to ours. Throws on doubt.
function claudeSettingsEnv(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  return JSON.parse(text)?.env ?? {};
}

const MANAGED_SETTINGS_DIR = "/etc/claude-code";

// Claude also loads every non-hidden *.json in managed-settings.d.
function managedSettingsDropIns(): string[] {
  const dir = join(MANAGED_SETTINGS_DIR, "managed-settings.d");
  try {
    return (
      readdirSync(dir)
        .filter((name) => name.endsWith(".json") && !name.startsWith("."))
        .map((name) => join(dir, name))
        // Only regular files: a .json FIFO would hang the read.
        .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

// Our --settings outrank the user's own Claude settings. Add the trustd flag
// only when the user's settings file is absent or valid JSON and doesn't set
// sandbox.enableWeakerNetworkIsolation: false. Any doubt leaves it off. The
// sandbox runs only outside Full access, where Claude skips the folder's own
// settings, so only the user's file counts.
export function claudeSettingsAllowTrustd(env: NodeJS.ProcessEnv): boolean {
  let text: string;
  try {
    text = readFileSync(join(claudeConfigDir(env), "settings.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    return JSON.parse(text)?.sandbox?.enableWeakerNetworkIsolation !== false;
  } catch {
    return false;
  }
}

const claudeConfigDir = (env: NodeJS.ProcessEnv): string =>
  env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");

const keptTranscripts = new Set<string>();

/**
 * Claude Code deletes a session unused for `cleanupPeriodDays`, 30 by default,
 * and the thread can never resume. Any `claude` run deletes by the user's
 * settings, their terminal's too, so 3650 (10 years) goes there, in the
 * account's folder and in ~/.claude, unless the user chose a period
 * (ADR 20261127-220906). Never blocks a session.
 */
export function keepClaudeTranscripts(env: NodeJS.ProcessEnv): void {
  const home = join(env.HOME || homedir(), ".claude");
  for (const dir of new Set([claudeConfigDir(env), home])) {
    const file = join(dir, "settings.json");
    if (keptTranscripts.has(file)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
      let text = "{}";
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
      }
      const settings: unknown = JSON.parse(text);
      if (!settings || typeof settings !== "object" || Array.isArray(settings))
        continue;
      // In place, so a linked file (an account folder's, dotfiles) stays linked.
      if (!("cleanupPeriodDays" in settings)) {
        const next = { ...settings, cleanupPeriodDays: 3650 };
        writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
      }
      keptTranscripts.add(file);
    } catch {
      // A missing folder or a broken file: the next session tries again.
    }
  }
}

const INSTRUCTION_FILE_MAX_BYTES = 200_000;
const SKILL_FILE_HEAD_MAX_BYTES = 16_384;
const MAX_PROJECT_SKILLS = 200;
const MAX_SKILL_NAME_CHARS = 128;
const MAX_SKILL_DESCRIPTION_CHARS = 1_024;
const MAX_PROJECT_SKILLS_CHARS = 32_000;
const CLAUDE_PLUGIN_MANIFEST_PATH = join(".claude-plugin", "plugin.json");

function safeRealpath(target: string): string | null {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

function isPathWithin(parentDir: string, childPath: string): boolean {
  const rel = relative(parentDir, childPath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function buildPrivateDataPathChecker(
  env: NodeJS.ProcessEnv,
): (realPath: string) => boolean {
  const deniedPaths = new Set<string>();
  for (const rawPath of privateDataPaths(env.ROOM_DATA_DIR)) {
    const resolved = resolve(rawPath);
    deniedPaths.add(resolved);
    const real = safeRealpath(resolved);
    if (real !== null) deniedPaths.add(real);
  }
  return (realPath: string): boolean => {
    if (deniedPaths.has(realPath)) return true;
    for (const denied of deniedPaths) {
      if (isPathWithin(denied, realPath)) return true;
    }
    return false;
  };
}

function readBoundedRegularFile(
  realPath: string,
  maxBytes = INSTRUCTION_FILE_MAX_BYTES,
  allowTruncate = false,
): string | null {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(realPath, flags);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || (!allowTruncate && info.size > BigInt(maxBytes))) {
      return null;
    }
    // A hard link can point anywhere, including Cloudroom private data files
    // that a path check cannot see, so instruction files must have one link.
    if (info.nlink !== 1n) return null;
    const buffer = Buffer.alloc(allowTruncate ? maxBytes : maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const bytesRead = readSync(
        fd,
        buffer,
        total,
        buffer.length - total,
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (!allowTruncate && total > maxBytes) return null;
    return buffer.subarray(0, total).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Outside Full access Claude skips the folder's own settings, which also
 * skips its CLAUDE.md. This hands Claude those instructions as plain text,
 * found the way Claude finds them: CLAUDE.md, .claude/CLAUDE.md and
 * CLAUDE.local.md in the folder and each parent, and AGENTS.md where a folder
 * has no CLAUDE.md. Imports (`@file`) and .claude/rules are not followed.
 * Each file must resolve to a regular file inside its own directory and never
 * to a Cloudroom private data path (#2191). The AGENTS.md in the data folder
 * itself is skipped when `systemPrompt` holds the server's section with that
 * exact text: Personal workspaces live below that folder (#3005).
 */
export function readProjectInstructions(
  cwd: string,
  env: NodeJS.ProcessEnv,
  systemPrompt?: SdkSessionOptions["systemPrompt"],
): string {
  const given =
    typeof systemPrompt === "string"
      ? systemPrompt
      : Array.isArray(systemPrompt)
        ? systemPrompt.join("\n")
        : (systemPrompt?.append ?? "");
  const dataDir = env.ROOM_DATA_DIR
    ? safeRealpath(resolve(env.ROOM_DATA_DIR))
    : null;
  // Section headers as written by the server's thread-runtime-config.ts, user
  // section first. Only that first section counts; .bb/AGENTS.md may quote it.
  const sentByServer = (text: string): boolean => {
    const header = "The following user instructions come from <dataDir>/AGENTS.md:\n\n";
    const workspace = "The following workspace instructions come from .bb/AGENTS.md:\n\n";
    const at = given.indexOf(header);
    const workspaceAt = given.indexOf(workspace);
    if (at < 0 || (workspaceAt >= 0 && workspaceAt < at)) return false;
    const sent = given.slice(at + header.length);
    return sent === text || sent.startsWith(`${text}\n\n${workspace}`);
  };
  const userFiles = new Set<string>();
  for (const candidate of [
    join(claudeConfigDir(env), "CLAUDE.md"),
    join(env.HOME || homedir(), ".claude", "CLAUDE.md"),
  ]) {
    const resolved = resolve(candidate);
    userFiles.add(resolved);
    const real = safeRealpath(resolved);
    if (real !== null) userFiles.add(real);
  }
  const isDeniedPath = buildPrivateDataPathChecker(env);
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  const found: string[] = [];
  const shared = "project instructions, checked into the codebase";
  for (const dir of dirs) {
    const realDir = safeRealpath(dir);
    if (realDir === null) continue;
    const read = (name: string, label: string): string | null => {
      const path = join(dir, name);
      if (userFiles.has(path)) return null;
      const realPath = safeRealpath(path);
      if (
        realPath === null ||
        userFiles.has(realPath) ||
        !isPathWithin(realDir, realPath) ||
        isDeniedPath(realPath)
      ) {
        return null;
      }
      const raw = readBoundedRegularFile(realPath);
      if (raw === null) return null;
      const text = raw.trim();
      if (name === "AGENTS.md" && realDir === dataDir && sentByServer(text)) {
        return null;
      }
      return text ? `Contents of ${path} (${label}):\n\n${text}` : null;
    };
    const claudeMd = [
      read("CLAUDE.md", shared),
      read(join(".claude", "CLAUDE.md"), shared),
    ];
    for (const text of [
      ...(claudeMd.some(Boolean) ? claudeMd : [read("AGENTS.md", shared)]),
      read("CLAUDE.local.md", "user's private project instructions, not checked in"),
    ]) {
      if (text) found.push(text);
    }
  }
  return found.length === 0
    ? ""
    : [
        "Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.",
        ...found,
      ].join("\n\n");
}

function unescapeDoubleQuotedYaml(text: string): string {
  return text.replace(/\\(.)/gu, (_, escaped: string) => {
    switch (escaped) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case '"':
      case "\\":
      case "/":
      case "'":
        return escaped;
      default:
        return `\\${escaped}`;
    }
  });
}

function findUnescapedDoubleQuote(text: string, fromIndex: number): number {
  let escaped = false;
  for (let i = fromIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      return i;
    }
  }
  return -1;
}

function findClosingSingleQuote(text: string, fromIndex: number): number {
  for (let i = fromIndex; i < text.length; i += 1) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function parseSkillFrontmatterFields(
  lines: readonly string[],
): Map<string, string> {
  const fields = new Map<string, string>();
  let index = 0;
  while (index < lines.length) {
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))[ \t]*:(.*)$/u.exec(
      lines[index]!,
    );
    if (!match) {
      index += 1;
      continue;
    }
    const key = (match[1] ?? match[2] ?? match[3]!).trim();
    const rest = match[4]!.trim();
    index += 1;

    const blockMatch = /^([|>])(?:[+-]?\d*|\d*[+-]?)(?:[ \t]+#.*)?$/u.exec(
      rest,
    );
    if (blockMatch) {
      const blockLines: string[] = [];
      let blockIndent: number | null = null;
      while (index < lines.length) {
        const line = lines[index]!;
        if (line.trim() === "") {
          blockLines.push("");
          index += 1;
          continue;
        }
        const indentMatch = /^[ \t]+/u.exec(line);
        if (!indentMatch) break;
        const indent = indentMatch[0].length;
        if (blockIndent === null) blockIndent = indent;
        if (indent < blockIndent) break;
        blockLines.push(line.slice(blockIndent));
        index += 1;
      }
      fields.set(
        key,
        blockLines.join(blockMatch[1] === ">" ? " " : "\n").trim(),
      );
      continue;
    }

    if (rest.startsWith('"')) {
      let combined = rest;
      let end = findUnescapedDoubleQuote(combined, 1);
      while (
        end < 0 &&
        index < lines.length &&
        (lines[index]!.trim() === "" || /^[ \t]+/u.test(lines[index]!))
      ) {
        combined += `\n${lines[index]!.trim()}`;
        index += 1;
        end = findUnescapedDoubleQuote(combined, 1);
      }
      if (end >= 0) {
        fields.set(key, unescapeDoubleQuotedYaml(combined.slice(1, end)));
      }
      continue;
    }

    if (rest.startsWith("'")) {
      let combined = rest;
      let end = findClosingSingleQuote(combined, 1);
      while (
        end < 0 &&
        index < lines.length &&
        (lines[index]!.trim() === "" || /^[ \t]+/u.test(lines[index]!))
      ) {
        combined += `\n${lines[index]!.trim()}`;
        index += 1;
        end = findClosingSingleQuote(combined, 1);
      }
      if (end >= 0) {
        fields.set(key, combined.slice(1, end).replaceAll("''", "'"));
      }
      continue;
    }

    const parts = rest ? [rest] : [];
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.trim() === "") {
        // Keep consuming only if an indented continuation follows the blank line.
        let lookahead = index + 1;
        while (lookahead < lines.length && lines[lookahead]!.trim() === "") {
          lookahead += 1;
        }
        if (lookahead < lines.length && /^[ \t]+/u.test(lines[lookahead]!)) {
          index += 1;
          continue;
        }
        break;
      }
      if (!/^[ \t]+/u.test(line)) break;
      parts.push(line.trim());
      index += 1;
    }
    fields.set(key, parts.join(" ").trim());
  }
  return fields;
}

interface ParsedProjectSkill {
  disableModelInvocation: boolean;
  name?: string;
  description: string;
}

function parseProjectSkillMetadata(raw: string): ParsedProjectSkill | null {
  const normalized = raw.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  let fields = new Map<string, string>();
  let bodyLines = lines;

  if (/^---[ \t]*$/u.test(lines[0] ?? "")) {
    let closeIndex = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[i]!)) {
        closeIndex = i;
        break;
      }
    }
    if (closeIndex < 0) return null;
    fields = parseSkillFrontmatterFields(lines.slice(1, closeIndex));
    bodyLines = lines.slice(closeIndex + 1);
  }

  const disableModelInvocation =
    fields
      .get("disable-model-invocation")
      ?.replace(/[ \t]+#.*$/u, "")
      .trim()
      .toLowerCase() === "true";
  if (disableModelInvocation) {
    return { disableModelInvocation: true, description: "" };
  }

  const rawName = fields.get("name")?.replace(/\s+/gu, " ").trim();
  const name =
    rawName && rawName.length > 0
      ? rawName.slice(0, MAX_SKILL_NAME_CHARS)
      : undefined;

  let description = fields.get("description")?.replace(/\s+/gu, " ").trim();
  if (!description) {
    description = bodyLines
      .map((line) => line.replace(/\s+/gu, " ").trim())
      .find((line) => line.length > 0);
  }
  if (!description) return null;
  if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    description = `${description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).trimEnd()}…`;
  }

  return {
    disableModelInvocation: false,
    ...(name !== undefined ? { name } : {}),
    description,
  };
}

function projectSkillDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
        return dirs;
      }
    } catch {
      // Ignore non-ENOENT stat errors (e.g. EACCES/ENOTDIR/ELOOP) while walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return dirs.slice(0, 1);
  }
}

/**
 * Outside Full access Claude skips the folder's own settings (`settingSources: ["user"]`),
 * which also hides project skills in `.claude/skills/`. This surfaces read-only skill
 * metadata (name, description, and `SKILL.md` path) as plain text without loading
 * `.claude/settings.json`, hooks, `allowed-tools`, `!` shell commands, or MCP servers (#4149).
 * Walks `cwd` up to the `.git` root (or `cwd` alone outside Git), skips user skill roots
 * already loaded by Claude, and enforces the same intra-folder containment, single-link,
 * and private-data checks as `readProjectInstructions`. The repo's `.cloudroom/skills/` and
 * `.bb/skills/` in `cwd`, whose plugin loads only in Full access, are listed the same way (#4258).
 */
export function readProjectSkills(cwd: string, env: NodeJS.ProcessEnv): string {
  const userSkillDirs = new Set<string>();
  for (const candidate of [
    join(claudeConfigDir(env), "skills"),
    join(env.HOME || homedir(), ".claude", "skills"),
    // Cloudroom's user skills, still a plugin when the folder is home.
    join(env.HOME || homedir(), ".cloudroom", "skills"),
  ]) {
    const resolved = resolve(candidate);
    userSkillDirs.add(resolved);
    const real = safeRealpath(resolved);
    if (real !== null) userSkillDirs.add(real);
  }
  const isUserSkillPath = (
    candidatePath: string,
    realPath: string,
  ): boolean => {
    if (userSkillDirs.has(candidatePath) || userSkillDirs.has(realPath)) {
      return true;
    }
    for (const userDir of userSkillDirs) {
      if (isPathWithin(userDir, realPath)) return true;
    }
    return false;
  };
  const isDeniedPath = buildPrivateDataPathChecker(env);

  const seenRealFiles = new Set<string>();
  const lines: string[] = [];
  let totalChars = 0;
  let capped = false;

  // Claude takes the nearest .claude/skills copy of a name, and the server
  // takes .cloudroom's over .bb's.
  const claudeNames = new Set<string>();
  const cloudroomNames = new Set<string>();
  const folders = [
    ...projectSkillDirs(cwd).map((dir) => ({
      dir,
      skillsDir: join(dir, ".claude", "skills"),
      seenNames: claudeNames,
    })),
    ...[".cloudroom", ".bb"].map((name) => ({
      dir: resolve(cwd),
      skillsDir: join(resolve(cwd), name, "skills"),
      seenNames: cloudroomNames,
    })),
  ];
  for (const { dir, skillsDir, seenNames } of folders) {
    if (capped || lines.length >= MAX_PROJECT_SKILLS) break;
    const realDir = safeRealpath(dir);
    if (realDir === null) continue;
    const realSkillsDir = safeRealpath(skillsDir);
    if (
      realSkillsDir === null ||
      !isPathWithin(realDir, realSkillsDir) ||
      isDeniedPath(realSkillsDir) ||
      isUserSkillPath(skillsDir, realSkillsDir)
    ) {
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(realSkillsDir).sort((left, right) =>
        left.localeCompare(right),
      );
    } catch {
      continue;
    }
    for (const entryName of entries) {
      if (lines.length >= MAX_PROJECT_SKILLS) break;
      if (
        entryName.startsWith(".") ||
        /[\r\n]/u.test(entryName) ||
        seenNames.has(entryName)
      ) {
        continue;
      }
      const entryDir = join(skillsDir, entryName);
      const realEntryDir = safeRealpath(entryDir);
      if (
        realEntryDir === null ||
        !isPathWithin(realDir, realEntryDir) ||
        isDeniedPath(realEntryDir) ||
        isUserSkillPath(entryDir, realEntryDir)
      ) {
        continue;
      }
      try {
        if (!statSync(realEntryDir).isDirectory()) continue;
      } catch {
        continue;
      }
      try {
        if (
          lstatSync(join(realEntryDir, CLAUDE_PLUGIN_MANIFEST_PATH), {
            throwIfNoEntry: false,
          })?.isFile()
        ) {
          continue;
        }
      } catch {
        // Ignore non-ENOENT stat errors (e.g. a regular file named .claude-plugin).
      }
      const skillFile = join(entryDir, "SKILL.md");
      if (/[\r\n]/u.test(skillFile)) continue;
      const realSkillFile = safeRealpath(skillFile);
      if (
        realSkillFile === null ||
        seenRealFiles.has(realSkillFile) ||
        !isPathWithin(realDir, realSkillFile) ||
        isDeniedPath(realSkillFile) ||
        isUserSkillPath(skillFile, realSkillFile)
      ) {
        continue;
      }
      const raw = readBoundedRegularFile(
        realSkillFile,
        SKILL_FILE_HEAD_MAX_BYTES,
        true,
      );
      if (raw === null) continue;
      const parsed = parseProjectSkillMetadata(raw);
      if (parsed === null) continue;
      seenNames.add(entryName);
      seenRealFiles.add(realSkillFile);
      if (parsed.disableModelInvocation) continue;
      const label =
        parsed.name && parsed.name !== entryName
          ? `${entryName} (${parsed.name})`
          : entryName;
      const line = `- ${label}: ${parsed.description} (SKILL.md: ${skillFile})`;
      if (totalChars + line.length + 1 > MAX_PROJECT_SKILLS_CHARS) {
        capped = true;
        break;
      }
      lines.push(line);
      totalChars += line.length + 1;
    }
  }

  if (lines.length === 0) return "";
  return [
    "Project skills in .claude/skills/, .cloudroom/skills/ and .bb/skills/ are listed below (read-only metadata; project settings, hooks, and MCP servers are not loaded outside Full access). When the current task matches a listed skill, read its SKILL.md at the given path with the Read tool before proceeding instead of calling the Skill tool, and resolve relative paths from that skill's directory.",
    ...lines,
  ].join("\n");
}

export function withProjectInstructions(
  systemPrompt: SdkSessionOptions["systemPrompt"],
  instructions: string,
): SdkSessionOptions["systemPrompt"] {
  if (!instructions) return systemPrompt;
  if (typeof systemPrompt === "string") {
    return `${systemPrompt}\n\n${instructions}`;
  }
  if (Array.isArray(systemPrompt)) return [...systemPrompt, instructions];
  return {
    ...systemPrompt,
    append: systemPrompt.append
      ? `${systemPrompt.append}\n\n${instructions}`
      : instructions,
  };
}

function buildWorkspaceWriteSandbox(
  params: PermissionSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
): Options["sandbox"] | undefined {
  if (!usesWorkspaceSandbox(params) || !claudeSandboxCanStart()) {
    return undefined;
  }

  const allowWrite = [
    ...(params.additionalWorkspaceWriteRoots ?? []),
    ...macUserTempDirs(),
  ];
  return {
    enabled: true,
    failIfUnavailable: false,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: true,
    // macOS only: lets curl, gh, and Go tools reach the system trust service
    // (com.apple.trustd.agent) to verify TLS certificates (#1117).
    ...(claudeSettingsAllowTrustd(env)
      ? { enableWeakerNetworkIsolation: true }
      : {}),
    network: { allowLocalBinding: true },
    ...(allowWrite.length > 0 ? { filesystem: { allowWrite } } : {}),
  };
}

export function buildPermissionSessionOptions(
  params: PermissionSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
): Pick<
  SdkSessionOptions,
  | "additionalDirectories"
  | "approvedPlanPermissionMode"
  | "permissionMode"
  | "projectSettings"
  | "sandbox"
> {
  const sandbox = buildWorkspaceWriteSandbox(params, env);
  const additionalDirectories = usesWorkspaceSandbox(params)
    ? (params.additionalWorkspaceWriteRoots ?? [])
    : [];
  return {
    permissionMode: params.permissionMode,
    approvedPlanPermissionMode:
      params.approvedPlanPermissionMode ?? params.permissionMode,
    // A folder's .claude settings can run hooks, helper commands and MCP
    // servers as the user, outside the sandbox and before any approval. Only
    // Full access, where the agent may run anything anyway, loads them.
    projectSettings:
      (params.approvedPlanPermissionMode ?? params.permissionMode) ===
      "bypassPermissions",
    ...(sandbox ? { sandbox } : {}),
    ...(additionalDirectories.length > 0
      ? { additionalDirectories: [...additionalDirectories] }
      : {}),
  };
}

export function resolveClaudeCodeExecutable(
  args: ResolveClaudeCodeExecutableArgs,
): string | null {
  const explicitPath = args.env[CLAUDE_CODE_EXECUTABLE_ENV];
  const trimmedExplicitPath = explicitPath?.trim();
  if (trimmedExplicitPath && trimmedExplicitPath.length > 0) {
    try {
      accessSync(trimmedExplicitPath, constants.X_OK);
    } catch {
      throw new Error(
        `${CLAUDE_CODE_EXECUTABLE_ENV} must point to an executable Claude CLI path: ${trimmedExplicitPath}`,
      );
    }
    // npm's unfinished stub can't run Claude (#1148); say so at start.
    if (isClaudeNpmPlaceholder(trimmedExplicitPath)) {
      throw new Error(
        `${CLAUDE_CODE_EXECUTABLE_ENV} points to npm's unfinished Claude Code placeholder, not the Claude CLI: ${trimmedExplicitPath}. Reinstall Claude Code there, or point ${CLAUDE_CODE_EXECUTABLE_ENV} at a working claude.`,
      );
    }
    return trimmedExplicitPath;
  }

  return findCliExecutable("claude", args.env);
}

export function buildSessionOptions(
  params: BuildSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
): SdkSessionOptions {
  const systemPrompt: Exclude<Options["systemPrompt"], undefined> =
    params.instructionMode === "replace"
      ? (params.baseInstructions ?? "You are a helpful coding assistant.")
      : {
          type: "preset",
          preset: "claude_code",
          ...(params.baseInstructions && params.baseInstructions.length > 0
            ? { append: params.baseInstructions }
            : {}),
        };
  const model = params.model;
  keepClaudeTranscripts(env);
  const pathToClaudeCodeExecutable = resolveClaudeCodeExecutable({ env });
  const flagSettings = buildFlagSettings(params, env);
  const extraArgs = buildChromeExtraArgs(params.chromeEnabled);

  return {
    cwd: params.cwd,
    systemPrompt,
    model,
    env,
    ...buildPermissionSessionOptions(params, env),
    ...(params.reasoningLevel
      ? { effort: toSdkEffort(params.reasoningLevel) }
      : {}),
    ...(params.reasoningLevel
      ? { thinking: SUMMARIZED_ADAPTIVE_THINKING }
      : {}),
    settings: flagSettings,
    ...(extraArgs ? { extraArgs } : {}),
    ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
    ...(params.plugins ? { plugins: params.plugins } : {}),
    disallowedTools: buildDisallowedTools(params),
  };
}
