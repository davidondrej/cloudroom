import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ClaudeSkillPluginRoot {
  id: string;
  path: string;
}

export const CLAUDE_SKILL_PLUGIN_NAME = "cloudroom";

const SCHEMA_URL = "https://anthropic.com/claude-code/plugin.schema.json";
const HEX_16_RE = /^[0-9a-f]{16}$/u;

function hashRootFolder(root: ClaudeSkillPluginRoot): string {
  return createHash("sha256")
    .update(`${root.id}\0${root.path}`)
    .digest("hex")
    .slice(0, 16);
}

function choosePluginName(
  root: ClaudeSkillPluginRoot,
  dirHash: string,
  taken: ReadonlyMap<string, string>,
): string {
  // Repo-local skills get their own plugin root and name (#4258).
  const preferred = root.id.startsWith("project-skills:")
    ? `${CLAUDE_SKILL_PLUGIN_NAME}-project`
    : CLAUDE_SKILL_PLUGIN_NAME;
  const owner = taken.get(preferred);
  if (owner === undefined || owner === dirHash) return preferred;
  return `${preferred}-${dirHash.slice(0, 8)}`;
}

function writeManifestIfChanged(
  pluginDir: string,
  name: string,
  rootId: string,
): void {
  const manifestDir = join(pluginDir, ".claude-plugin");
  mkdirSync(manifestDir, { recursive: true });
  const manifestFile = join(manifestDir, "plugin.json");
  const expected = `${JSON.stringify(
    {
      $schema: SCHEMA_URL,
      name,
      version: "0.1.0",
      description: `Skills injected by Cloudroom (${rootId}).`,
      author: { name: "Cloudroom" },
      skills: "./skills",
    },
    null,
    2,
  )}\n`;

  let existing: string | null = null;
  try {
    existing = readFileSync(manifestFile, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== expected) {
    writeFileSync(manifestFile, expected, "utf8");
  }
}

function syncSkillsSymlink(pluginDir: string, targetPath: string): void {
  const linkPath = join(pluginDir, "skills");
  let existingTarget: string | null = null;
  try {
    existingTarget = lstatSync(linkPath).isSymbolicLink()
      ? readlinkSync(linkPath)
      : "";
  } catch {
    existingTarget = null;
  }
  if (existingTarget === targetPath) return;

  if (existingTarget) {
    unlinkSync(linkPath);
  } else if (existingTarget === "") {
    rmSync(linkPath, { force: true, recursive: true });
  }

  try {
    // Use "junction" so Windows links directories without admin privileges.
    symlinkSync(targetPath, linkPath, "junction");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" || readlinkSync(linkPath) !== targetPath) {
      throw err;
    }
  }
}

export function ensureClaudeSkillPlugin(args: {
  pluginsRoot: string;
  root: ClaudeSkillPluginRoot;
  takenNames?: Map<string, string>;
}): string {
  const dirHash = hashRootFolder(args.root);
  const pluginDir = join(args.pluginsRoot, dirHash);
  const taken = args.takenNames ?? new Map<string, string>();
  const pluginName = choosePluginName(args.root, dirHash, taken);
  taken.set(pluginName, dirHash);

  writeManifestIfChanged(pluginDir, pluginName, args.root.id);
  syncSkillsSymlink(pluginDir, args.root.path);
  return pluginDir;
}

function isDanglingLink(linkPath: string): boolean {
  try {
    statSync(linkPath);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function pruneStaleWrappers(pluginsRoot: string): void {
  let entries: string[];
  try {
    entries = readdirSync(pluginsRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!HEX_16_RE.test(name)) continue;
    const wrapperDir = join(pluginsRoot, name);
    const linkPath = join(wrapperDir, "skills");
    try {
      if (
        lstatSync(wrapperDir).isDirectory() &&
        lstatSync(linkPath).isSymbolicLink() &&
        isDanglingLink(linkPath)
      ) {
        unlinkSync(linkPath);
        rmSync(wrapperDir, { force: true, recursive: true });
      }
    } catch {
      // Skip wrappers still in use or created concurrently by another bridge.
    }
  }
}

// Keep skill wrappers under `<dataDir>/skill-plugins` so resumed Claude
// sessions still resolve their script paths after bridge restarts (#3975).
export function createClaudeSkillPluginsRoot(dataDir?: string): string {
  if (dataDir === undefined) {
    return mkdtempSync(join(tmpdir(), "bb-claude-skill-plugins-"));
  }
  const rootDir = join(dataDir, "skill-plugins");
  mkdirSync(rootDir, { mode: 0o700, recursive: true });
  const stat = lstatSync(rootDir);
  const isPosix = process.platform !== "win32";
  if (!stat.isDirectory() || (isPosix && stat.uid !== process.getuid?.())) {
    throw new Error(`${rootDir} must be a folder owned by this account`);
  }
  if (isPosix && (stat.mode & 0o077) !== 0) {
    chmodSync(rootDir, 0o700);
  }
  pruneStaleWrappers(rootDir);
  return rootDir;
}
