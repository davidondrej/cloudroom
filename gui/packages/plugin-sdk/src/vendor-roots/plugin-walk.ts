import fs from "node:fs/promises";
import path from "node:path";
import type {
  ExperimentalVendorPlugin,
  ExperimentalVendorPluginRoots,
  ExperimentalVendorPluginRootsArgs,
} from "../vendor-plugin-roots.js";

export type VendorRootOrigin = "user" | "project";
type VendorRootSide = "skills" | "commands";
type EntryKind = "file" | "directory" | "none";
type VendorResolvedRoot = ExperimentalVendorPluginRoots["skills"][number];

export function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveContainedPath(
  pluginDir: string,
  entryPath: string,
): string | null {
  if (path.isAbsolute(entryPath)) {
    return null;
  }
  const absolute = path.resolve(pluginDir, entryPath);
  return isInsideRoot(pluginDir, absolute) ? absolute : null;
}

function toStringList(
  value: string | readonly string[] | undefined,
): readonly string[] {
  if (value === undefined) {
    return [];
  }
  return typeof value === "string" ? [value] : value;
}

async function inspectSkillTarget(
  targetPath: string,
  origin: VendorRootOrigin,
): Promise<EntryKind> {
  try {
    const linkInfo = await fs.lstat(targetPath);
    if (linkInfo.isFile()) return "file";
    if (linkInfo.isDirectory()) return "directory";
    if (!linkInfo.isSymbolicLink() || origin !== "user") {
      return "none";
    }
    const resolvedInfo = await fs.stat(targetPath);
    if (resolvedInfo.isFile()) return "file";
    if (resolvedInfo.isDirectory()) return "directory";
    return "none";
  } catch {
    return "none";
  }
}

async function inspectCommandTargetNoFollow(
  targetPath: string,
): Promise<EntryKind> {
  try {
    const linkInfo = await fs.lstat(targetPath);
    if (linkInfo.isFile()) return "file";
    if (linkInfo.isDirectory()) return "directory";
    return "none";
  } catch {
    return "none";
  }
}

interface UniqueRootAccumulator {
  readonly skills: VendorResolvedRoot[];
  readonly commands: VendorResolvedRoot[];
  record(side: VendorRootSide, entry: VendorResolvedRoot): void;
}

function createRootAccumulator(): UniqueRootAccumulator {
  const skills: VendorResolvedRoot[] = [];
  const commands: VendorResolvedRoot[] = [];
  const claimedSkills = new Set<string>();
  const claimedCommands = new Set<string>();

  return {
    skills,
    commands,
    record(side, entry) {
      const claimed = side === "skills" ? claimedSkills : claimedCommands;
      if (claimed.has(entry.path)) {
        return;
      }
      claimed.add(entry.path);
      if (side === "skills") {
        skills.push(entry);
      } else {
        commands.push(entry);
      }
    },
  };
}

async function collectDefaultClaudeLayoutRoots(
  acc: UniqueRootAccumulator,
  plugin: ExperimentalVendorPlugin,
  prefix: string,
): Promise<void> {
  const rootSkill = path.join(plugin.rootPath, "SKILL.md");
  if ((await inspectSkillTarget(rootSkill, plugin.origin)) === "file") {
    acc.record("skills", {
      path: rootSkill,
      origin: plugin.origin,
      namePrefix: prefix,
      shape: "skill-file",
      fallbackName: plugin.name,
    });
  }

  const skillsDir = path.join(plugin.rootPath, "skills");
  if ((await inspectSkillTarget(skillsDir, plugin.origin)) === "directory") {
    acc.record("skills", {
      path: skillsDir,
      origin: plugin.origin,
      namePrefix: prefix,
      shape: "skills",
    });
  }

  const commandsDir = path.join(plugin.rootPath, "commands");
  if ((await inspectCommandTargetNoFollow(commandsDir)) === "directory") {
    acc.record("commands", {
      path: commandsDir,
      origin: plugin.origin,
      namePrefix: prefix,
      shape: "commands",
    });
  }
}

async function collectDeclaredSkillRoots(
  acc: UniqueRootAccumulator,
  plugin: ExperimentalVendorPlugin,
  prefix: string,
  recursiveMode: boolean,
): Promise<void> {
  for (const relPath of toStringList(plugin.skills)) {
    const resolved = resolveContainedPath(plugin.rootPath, relPath);
    if (resolved === null) continue;

    const kind = await inspectSkillTarget(resolved, plugin.origin);
    if (kind === "file" && path.basename(resolved) === "SKILL.md") {
      acc.record("skills", {
        path: resolved,
        origin: plugin.origin,
        namePrefix: prefix,
        shape: "skill-file",
      });
      continue;
    }
    if (kind !== "directory") continue;

    if (recursiveMode) {
      acc.record("skills", {
        path: resolved,
        origin: plugin.origin,
        recursive: true,
        namePrefix: prefix,
        shape: "skills",
      });
      continue;
    }

    const nestedSkill = await inspectSkillTarget(
      path.join(resolved, "SKILL.md"),
      plugin.origin,
    );
    acc.record("skills", {
      path: resolved,
      origin: plugin.origin,
      namePrefix: prefix,
      shape: nestedSkill === "file" ? "skill" : "skills",
    });
  }
}

async function collectDeclaredCommandRoots(
  acc: UniqueRootAccumulator,
  plugin: ExperimentalVendorPlugin,
  prefix: string,
): Promise<void> {
  for (const relPath of toStringList(plugin.commands)) {
    const resolved = resolveContainedPath(plugin.rootPath, relPath);
    if (resolved === null) continue;

    const kind = await inspectCommandTargetNoFollow(resolved);
    if (kind === "file" && resolved.endsWith(".md")) {
      acc.record("commands", {
        path: resolved,
        origin: plugin.origin,
        namePrefix: prefix,
        shape: "command-file",
      });
    } else if (kind === "directory") {
      acc.record("commands", {
        path: resolved,
        origin: plugin.origin,
        namePrefix: prefix,
        shape: "commands",
      });
    }
  }
}

export async function walkVendorPluginRoots(
  args: ExperimentalVendorPluginRootsArgs,
): Promise<ExperimentalVendorPluginRoots> {
  const acc = createRootAccumulator();
  const isRecursive = args.layout === "grok";

  for (const plugin of args.plugins) {
    const prefix = `${plugin.name}:`;
    if (args.layout === "claude") {
      await collectDefaultClaudeLayoutRoots(acc, plugin, prefix);
    }
    await collectDeclaredSkillRoots(acc, plugin, prefix, isRecursive);
    await collectDeclaredCommandRoots(acc, plugin, prefix);
  }

  return { skills: acc.skills, commands: acc.commands };
}
