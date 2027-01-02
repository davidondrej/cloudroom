import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { experimental_privateDataPaths as privateDataPaths } from "@cloudroom/plugin-sdk/provider-bridge";
import type { SdkSessionOptions } from "./sdk-session.js";

const MAX_INSTRUCTION_BYTES = 200_000;
const MAX_SKILL_HEADER_BYTES = 16_384;
const MAX_SKILL_COUNT = 200;
const MAX_SKILL_NAME_LEN = 128;
const MAX_SKILL_DESC_LEN = 1_024;
const MAX_SKILLS_PROMPT_CHARS = 32_000;
const PLUGIN_MANIFEST_REL = join(".claude-plugin", "plugin.json");

const SERVER_USER_HEADER =
  "The following user instructions come from <dataDir>/AGENTS.md:\n\n";
const SERVER_WORKSPACE_HEADER =
  "The following workspace instructions come from .bb/AGENTS.md:\n\n";

export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

function tryRealpath(target: string): string | null {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

export function isStrictDescendant(
  parentDir: string,
  candidate: string,
): boolean {
  const rel = relative(parentDir, candidate);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function createPathSetWithRealpaths(paths: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of paths) {
    const abs = resolve(raw);
    out.add(abs);
    const real = tryRealpath(abs);
    if (real !== null) out.add(real);
  }
  return out;
}

export function createDeniedPathMatcher(
  env: NodeJS.ProcessEnv,
): (realPath: string) => boolean {
  const denied = createPathSetWithRealpaths(
    privateDataPaths(env.ROOM_DATA_DIR),
  );
  return (realPath: string) => {
    if (denied.has(realPath)) return true;
    for (const root of denied) {
      if (isStrictDescendant(root, realPath)) return true;
    }
    return false;
  };
}

function readSingleLinkRegularFile(
  realPath: string,
  maxBytes = MAX_INSTRUCTION_BYTES,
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
    const stat = fstatSync(fd, { bigint: true });
    // Reject non-regular files, oversized files, and hard links (#2191).
    if (!stat.isFile() || stat.nlink !== 1n) return null;
    if (!allowTruncate && stat.size > BigInt(maxBytes)) return null;

    const buf = Buffer.alloc(allowTruncate ? maxBytes : maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (!allowTruncate && offset > maxBytes) return null;
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function flattenSystemPrompt(
  prompt: SdkSessionOptions["systemPrompt"] | undefined,
): string {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) return prompt.join("\n");
  return prompt?.append ?? "";
}

function ancestorDirsRootFirst(cwd: string): string[] {
  const dirs: string[] = [];
  for (let cur = resolve(cwd); ; cur = dirname(cur)) {
    dirs.unshift(cur);
    if (dirname(cur) === cur) break;
  }
  return dirs;
}

function serverAlreadySentDataDirAgents(
  promptText: string,
  agentsText: string,
): boolean {
  const userIdx = promptText.indexOf(SERVER_USER_HEADER);
  const wsIdx = promptText.indexOf(SERVER_WORKSPACE_HEADER);
  if (userIdx < 0 || (wsIdx >= 0 && wsIdx < userIdx)) return false;
  const tail = promptText.slice(userIdx + SERVER_USER_HEADER.length);
  return (
    tail === agentsText ||
    tail.startsWith(`${agentsText}\n\n${SERVER_WORKSPACE_HEADER}`)
  );
}

/**
 * Outside Full access Claude skips project settings (and thus CLAUDE.md), so
 * hand ancestor CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md (or AGENTS.md
 * when a folder lacks CLAUDE.md) to Claude as plain text without loading hooks
 * or `@file` imports. Every file must stay a single-link regular file inside
 * its folder and outside Cloudroom private data paths (#2191); data-dir
 * AGENTS.md is skipped when already injected into `systemPrompt` (#3005).
 */
export function readProjectInstructions(
  cwd: string,
  env: NodeJS.ProcessEnv,
  systemPrompt?: SdkSessionOptions["systemPrompt"],
): string {
  const promptText = flattenSystemPrompt(systemPrompt);
  const dataDirReal = env.ROOM_DATA_DIR
    ? tryRealpath(resolve(env.ROOM_DATA_DIR))
    : null;
  const userFiles = createPathSetWithRealpaths([
    join(claudeConfigDir(env), "CLAUDE.md"),
    join(env.HOME || homedir(), ".claude", "CLAUDE.md"),
  ]);
  const isDenied = createDeniedPathMatcher(env);
  const sharedLabel = "project instructions, checked into the codebase";
  const privateLabel = "user's private project instructions, not checked in";

  const sections: string[] = [];
  for (const dir of ancestorDirsRootFirst(cwd)) {
    const realDir = tryRealpath(dir);
    if (realDir === null) continue;

    const readDoc = (relName: string, label: string): string | null => {
      const fullPath = join(dir, relName);
      if (userFiles.has(fullPath)) return null;
      const realPath = tryRealpath(fullPath);
      if (
        realPath === null ||
        userFiles.has(realPath) ||
        !isStrictDescendant(realDir, realPath) ||
        isDenied(realPath)
      ) {
        return null;
      }
      const raw = readSingleLinkRegularFile(realPath);
      const text = raw?.trim() ?? "";
      if (!text) return null;
      if (
        relName === "AGENTS.md" &&
        realDir === dataDirReal &&
        serverAlreadySentDataDirAgents(promptText, text)
      ) {
        return null;
      }
      return `Contents of ${fullPath} (${label}):\n\n${text}`;
    };

    const claudeDocs = [
      readDoc("CLAUDE.md", sharedLabel),
      readDoc(join(".claude", "CLAUDE.md"), sharedLabel),
    ];
    const picked = claudeDocs.some(Boolean)
      ? claudeDocs
      : [readDoc("AGENTS.md", sharedLabel)];
    for (const block of [...picked, readDoc("CLAUDE.local.md", privateLabel)]) {
      if (block) sections.push(block);
    }
  }

  if (sections.length === 0) return "";
  return [
    "Codebase instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.",
    ...sections,
  ].join("\n\n");
}

// ---------------------------------------------------------------------------
// Project skills frontmatter reader (#4149, #4258)
// ---------------------------------------------------------------------------

function unescapeDoubleQuoted(raw: string): string {
  const escapes: Readonly<Record<string, string>> = {
    '"': '"',
    "'": "'",
    "/": "/",
    "\\": "\\",
    n: "\n",
    r: "\r",
    t: "\t",
  };
  return raw.replace(/\\(.)/gu, (_, ch: string) => escapes[ch] ?? `\\${ch}`);
}

function scanDoubleQuoteEnd(text: string): number {
  let escaped = false;
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) escaped = false;
    else if (ch === "\\") escaped = true;
    else if (ch === '"') return i;
  }
  return -1;
}

function scanSingleQuoteEnd(text: string): number {
  for (let i = 1; i < text.length; i += 1) {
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

function readBlockScalar(
  lines: readonly string[],
  startIdx: number,
  style: "|" | ">",
): { nextIdx: number; value: string } {
  const collected: string[] = [];
  let baseIndent: number | null = null;
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      collected.push("");
      i += 1;
      continue;
    }
    const indentMatch = /^[ \t]+/u.exec(line);
    if (!indentMatch) break;
    const indent = indentMatch[0].length;
    baseIndent ??= indent;
    if (indent < baseIndent) break;
    collected.push(line.slice(baseIndent));
    i += 1;
  }
  return {
    nextIdx: i,
    value: collected.join(style === ">" ? " " : "\n").trim(),
  };
}

function readQuotedScalar(
  lines: readonly string[],
  startIdx: number,
  initial: string,
  quote: '"' | "'",
): { nextIdx: number; value: string | null } {
  const findEnd = quote === '"' ? scanDoubleQuoteEnd : scanSingleQuoteEnd;
  let combined = initial;
  let end = findEnd(combined);
  let i = startIdx;
  while (
    end < 0 &&
    i < lines.length &&
    (lines[i]!.trim() === "" || /^[ \t]+/u.test(lines[i]!))
  ) {
    combined += `\n${lines[i]!.trim()}`;
    i += 1;
    end = findEnd(combined);
  }
  if (end < 0) return { nextIdx: i, value: null };
  const inner = combined.slice(1, end);
  return {
    nextIdx: i,
    value:
      quote === '"' ? unescapeDoubleQuoted(inner) : inner.replaceAll("''", "'"),
  };
}

function readPlainScalar(
  lines: readonly string[],
  startIdx: number,
  initial: string,
): { nextIdx: number; value: string } {
  const parts = initial ? [initial] : [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      let next = i + 1;
      while (next < lines.length && lines[next]!.trim() === "") next += 1;
      if (next < lines.length && /^[ \t]+/u.test(lines[next]!)) {
        i += 1;
        continue;
      }
      break;
    }
    if (!/^[ \t]+/u.test(line)) break;
    parts.push(line.trim());
    i += 1;
  }
  return { nextIdx: i, value: parts.join(" ").trim() };
}

function parseFrontmatterFields(lines: readonly string[]): Map<string, string> {
  const fields = new Map<string, string>();
  let idx = 0;
  while (idx < lines.length) {
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))[ \t]*:(.*)$/u.exec(
      lines[idx]!,
    );
    if (!match) {
      idx += 1;
      continue;
    }
    const key = (match[1] ?? match[2] ?? match[3]!).trim();
    const rest = match[4]!.trim();
    idx += 1;

    const blockHeader = /^([|>])(?:[+-]?\d*|\d*[+-]?)(?:[ \t]+#.*)?$/u.exec(
      rest,
    );
    if (blockHeader) {
      const parsed = readBlockScalar(lines, idx, blockHeader[1] as "|" | ">");
      idx = parsed.nextIdx;
      fields.set(key, parsed.value);
    } else if (rest.startsWith('"') || rest.startsWith("'")) {
      const parsed = readQuotedScalar(lines, idx, rest, rest[0] as '"' | "'");
      idx = parsed.nextIdx;
      if (parsed.value !== null) fields.set(key, parsed.value);
    } else {
      const parsed = readPlainScalar(lines, idx, rest);
      idx = parsed.nextIdx;
      fields.set(key, parsed.value);
    }
  }
  return fields;
}

function parseSkillFrontmatter(raw: string): {
  description: string;
  disableModelInvocation: boolean;
  name?: string;
} | null {
  const lines = raw
    .replace(/^\uFEFF/u, "")
    .replaceAll("\r\n", "\n")
    .split("\n");
  let fields = new Map<string, string>();
  let body = lines;

  if (/^---[ \t]*$/u.test(lines[0] ?? "")) {
    const closeIdx = lines.findIndex(
      (line, pos) => pos > 0 && /^(?:---|\.\.\.)[ \t]*$/u.test(line),
    );
    if (closeIdx < 0) return null;
    fields = parseFrontmatterFields(lines.slice(1, closeIdx));
    body = lines.slice(closeIdx + 1);
  }

  const disabled =
    fields
      .get("disable-model-invocation")
      ?.replace(/[ \t]+#.*$/u, "")
      .trim()
      .toLowerCase() === "true";
  if (disabled) return { description: "", disableModelInvocation: true };

  const cleanName = fields.get("name")?.replace(/\s+/gu, " ").trim();
  const name = cleanName ? cleanName.slice(0, MAX_SKILL_NAME_LEN) : undefined;
  let description = fields.get("description")?.replace(/\s+/gu, " ").trim();
  if (!description) {
    description = body
      .map((line) => line.replace(/\s+/gu, " ").trim())
      .find((line) => line.length > 0);
  }
  if (!description) return null;
  if (description.length > MAX_SKILL_DESC_LEN) {
    description = `${description.slice(0, MAX_SKILL_DESC_LEN - 1).trimEnd()}…`;
  }
  return {
    description,
    disableModelInvocation: false,
    ...(name !== undefined ? { name } : {}),
  };
}

function walkDirsToGitRoot(cwd: string): string[] {
  const out: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    out.push(dir);
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return out;
    } catch {
      // Ignore stat errors while searching ancestors for .git.
    }
    const parent = dirname(dir);
    if (parent === dir) return out.slice(0, 1);
  }
}

function createUserSkillMatcher(env: NodeJS.ProcessEnv) {
  const home = env.HOME || homedir();
  const roots = createPathSetWithRealpaths([
    join(claudeConfigDir(env), "skills"),
    join(home, ".claude", "skills"),
    join(home, ".cloudroom", "skills"),
  ]);
  return (candidatePath: string, realPath: string): boolean => {
    if (roots.has(candidatePath) || roots.has(realPath)) return true;
    for (const root of roots) {
      if (isStrictDescendant(root, realPath)) return true;
    }
    return false;
  };
}

function isSkillFolderValid(args: {
  entryDir: string;
  realDir: string;
  isDenied: (p: string) => boolean;
  isUserSkill: (p: string, real: string) => boolean;
}): string | null {
  const realEntryDir = tryRealpath(args.entryDir);
  if (
    realEntryDir === null ||
    !isStrictDescendant(args.realDir, realEntryDir) ||
    args.isDenied(realEntryDir) ||
    args.isUserSkill(args.entryDir, realEntryDir)
  ) {
    return null;
  }
  try {
    if (!statSync(realEntryDir).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    if (
      lstatSync(join(realEntryDir, PLUGIN_MANIFEST_REL), {
        throwIfNoEntry: false,
      })?.isFile()
    ) {
      return null;
    }
  } catch {
    // Ignore non-ENOENT errors such as a file named .claude-plugin.
  }
  return realEntryDir;
}

interface SkillScanState {
  capped: boolean;
  charBudget: number;
  isDenied: (p: string) => boolean;
  isUserSkill: (p: string, real: string) => boolean;
  lines: string[];
  seenFiles: Set<string>;
}

interface SkillScanSpec {
  baseDir: string;
  seenNames: Set<string>;
  skillsDir: string;
}

function scanSkillDirectory(spec: SkillScanSpec, state: SkillScanState): void {
  const realBase = tryRealpath(spec.baseDir);
  const realSkills = realBase ? tryRealpath(spec.skillsDir) : null;
  if (
    realBase === null ||
    realSkills === null ||
    !isStrictDescendant(realBase, realSkills) ||
    state.isDenied(realSkills) ||
    state.isUserSkill(spec.skillsDir, realSkills)
  ) {
    return;
  }
  let children: string[];
  try {
    children = readdirSync(realSkills).sort((a, b) => a.localeCompare(b));
  } catch {
    return;
  }
  for (const name of children) {
    if (state.lines.length >= MAX_SKILL_COUNT) break;
    if (
      name.startsWith(".") ||
      /[\r\n]/u.test(name) ||
      spec.seenNames.has(name)
    ) {
      continue;
    }
    const entryDir = join(spec.skillsDir, name);
    if (
      !isSkillFolderValid({
        entryDir,
        isDenied: state.isDenied,
        isUserSkill: state.isUserSkill,
        realDir: realBase,
      })
    ) {
      continue;
    }
    const skillFile = join(entryDir, "SKILL.md");
    if (/[\r\n]/u.test(skillFile)) continue;
    const realSkill = tryRealpath(skillFile);
    if (
      realSkill === null ||
      state.seenFiles.has(realSkill) ||
      !isStrictDescendant(realBase, realSkill) ||
      state.isDenied(realSkill) ||
      state.isUserSkill(skillFile, realSkill)
    ) {
      continue;
    }
    const raw = readSingleLinkRegularFile(
      realSkill,
      MAX_SKILL_HEADER_BYTES,
      true,
    );
    const parsed = raw !== null ? parseSkillFrontmatter(raw) : null;
    if (!parsed) continue;
    spec.seenNames.add(name);
    state.seenFiles.add(realSkill);
    if (parsed.disableModelInvocation) continue;

    const label =
      parsed.name && parsed.name !== name ? `${name} (${parsed.name})` : name;
    const row = `- ${label}: ${parsed.description} (SKILL.md: ${skillFile})`;
    if (state.charBudget + row.length + 1 > MAX_SKILLS_PROMPT_CHARS) {
      state.capped = true;
      break;
    }
    state.lines.push(row);
    state.charBudget += row.length + 1;
  }
}

/**
 * Surfaces read-only project skill metadata outside Full access without
 * loading project settings, hooks, or MCP servers (#4149, #4258).
 */
export function readProjectSkills(cwd: string, env: NodeJS.ProcessEnv): string {
  const claudeSeen = new Set<string>();
  const roomSeen = new Set<string>();
  const rootAbs = resolve(cwd);
  const scanSpecs: SkillScanSpec[] = [
    ...walkDirsToGitRoot(cwd).map((dir) => ({
      baseDir: dir,
      seenNames: claudeSeen,
      skillsDir: join(dir, ".claude", "skills"),
    })),
    ...[".cloudroom", ".bb"].map((folder) => ({
      baseDir: rootAbs,
      seenNames: roomSeen,
      skillsDir: join(rootAbs, folder, "skills"),
    })),
  ];

  const state: SkillScanState = {
    capped: false,
    charBudget: 0,
    isDenied: createDeniedPathMatcher(env),
    isUserSkill: createUserSkillMatcher(env),
    lines: [],
    seenFiles: new Set(),
  };

  for (const spec of scanSpecs) {
    if (state.capped || state.lines.length >= MAX_SKILL_COUNT) break;
    scanSkillDirectory(spec, state);
  }

  if (state.lines.length === 0) return "";
  return [
    "Project skills in .claude/skills/, .cloudroom/skills/ and .bb/skills/ are listed below (read-only metadata; project settings, hooks, and MCP servers are not loaded outside Full access). When the current task matches a listed skill, read its SKILL.md at the given path with the Read tool before proceeding instead of calling the Skill tool, and resolve relative paths from that skill's directory.",
    ...state.lines,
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
