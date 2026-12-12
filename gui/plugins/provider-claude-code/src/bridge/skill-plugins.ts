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

interface ClaudePluginManifest {
  $schema: string;
  name: string;
  version: string;
  description: string;
  author: { name: string };
  skills: string;
}

const MANIFEST_SCHEMA = "https://anthropic.com/claude-code/plugin.schema.json";

function pluginDirectoryName(root: ClaudeSkillPluginRoot): string {
  return createHash("sha256")
    .update(`${root.id}\0${root.path}`)
    .digest("hex")
    .slice(0, 16);
}

export const CLAUDE_SKILL_PLUGIN_NAME = "cloudroom";

function pluginNameFor(
  root: ClaudeSkillPluginRoot,
  takenBy: ReadonlyMap<string, string>,
): string {
  const directory = pluginDirectoryName(root);
  // A repo's own skills, a root of their own (#4258), keep one name too.
  const name = root.id.startsWith("project-skills:")
    ? `${CLAUDE_SKILL_PLUGIN_NAME}-project`
    : CLAUDE_SKILL_PLUGIN_NAME;
  const owner = takenBy.get(name);
  if (owner === undefined || owner === directory) {
    return name;
  }
  return `${name}-${directory.slice(0, 8)}`;
}

export function ensureClaudeSkillPlugin(args: {
  pluginsRoot: string;
  root: ClaudeSkillPluginRoot;
  takenNames?: Map<string, string>;
}): string {
  const directory = pluginDirectoryName(args.root);
  const pluginPath = join(args.pluginsRoot, directory);
  const takenNames = args.takenNames ?? new Map<string, string>();
  const name = pluginNameFor(args.root, takenNames);
  takenNames.set(name, directory);
  mkdirSync(join(pluginPath, ".claude-plugin"), { recursive: true });
  const manifest: ClaudePluginManifest = {
    $schema: MANIFEST_SCHEMA,
    name,
    version: "0.1.0",
    description: `Skills injected by Cloudroom (${args.root.id}).`,
    author: { name: "Cloudroom" },
    skills: "./skills",
  };
  const manifestPath = join(pluginPath, ".claude-plugin", "plugin.json");
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  let currentManifest: string | null = null;
  try {
    currentManifest = readFileSync(manifestPath, "utf8");
  } catch {}
  // Another bridge's Claude may be reading it: rewrite only a changed one.
  if (currentManifest !== manifestText) {
    writeFileSync(manifestPath, manifestText, "utf8");
  }
  const skillsLink = join(pluginPath, "skills");
  let current: string | null = null;
  try {
    current = lstatSync(skillsLink).isSymbolicLink()
      ? readlinkSync(skillsLink)
      : "";
  } catch {
    current = null;
  }
  if (current !== args.root.path) {
    // Unlink an old link so removal never reaches the skills it points to.
    if (current) unlinkSync(skillsLink);
    else rmSync(skillsLink, { recursive: true, force: true });
    try {
      // Windows needs admin or Developer Mode for a "dir" symlink, not a junction. Other platforms ignore the type.
      symlinkSync(args.root.path, skillsLink, "junction");
    } catch (error) {
      // Another bridge process made the same link first.
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        readlinkSync(skillsLink) !== args.root.path
      ) {
        throw error;
      }
    }
  }
  return pluginPath;
}

function linkTargetIsGone(link: string): boolean {
  try {
    statSync(link);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// Removes wrappers whose skills folder is gone: the host daemon removes a
// catalog's stage only once no runtime uses it, and a bridge given that catalog
// again rebuilds the same wrapper. Only folders named like ours whose link
// dangles, and the link first, so nothing it pointed to is reached.
function removeUnusedSkillPlugins(pluginsRoot: string): void {
  try {
    for (const name of readdirSync(pluginsRoot)) {
      if (!/^[0-9a-f]{16}$/u.test(name)) continue;
      const pluginPath = join(pluginsRoot, name);
      const skillsLink = join(pluginPath, "skills");
      try {
        if (
          lstatSync(pluginPath).isDirectory() &&
          lstatSync(skillsLink).isSymbolicLink() &&
          linkTargetIsGone(skillsLink)
        ) {
          unlinkSync(skillsLink);
          rmSync(pluginPath, { recursive: true, force: true });
        }
      } catch {
        // Not ours, half made by another bridge, or busy: left for a later start.
      }
    }
  } catch {
    // Cleanup never stops skills from loading.
  }
}

/**
 * `<dataDir>/skill-plugins`, not the bridge's temp folder: a resumed Claude
 * session still runs scripts from the skill base folders it was given, so
 * they must outlive the bridge process (#3975). Wrapper names come from their
 * root, so a restarted bridge rebuilds the same paths.
 */
export function createClaudeSkillPluginsRoot(dataDir?: string): string {
  if (dataDir === undefined) {
    return mkdtempSync(join(tmpdir(), "bb-claude-skill-plugins-"));
  }
  const pluginsRoot = join(dataDir, "skill-plugins");
  mkdirSync(pluginsRoot, { recursive: true, mode: 0o700 });
  // Claude runs these wrappers' scripts outside any sandbox: like the bridge's
  // temp folder, only this account may write them.
  const info = lstatSync(pluginsRoot);
  const posix = process.platform !== "win32";
  if (!info.isDirectory() || (posix && info.uid !== process.getuid?.())) {
    throw new Error(`${pluginsRoot} must be a folder owned by this account`);
  }
  if (posix && (info.mode & 0o077) !== 0) chmodSync(pluginsRoot, 0o700);
  removeUnusedSkillPlugins(pluginsRoot);
  return pluginsRoot;
}
