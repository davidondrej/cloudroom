import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import {
  CommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import {
  copyInjectedSkillSource,
  ensureStoredSkillTree,
  hashInstalledSkillDirectory,
} from "../injected-skills.js";
import { safeRemoveInsideRoot } from "../safe-fs-remove.js";
import type { FetchSkillTree } from "../skill-trees.js";

const TARGET_RELATIVE_ROOTS = [
  path.join(".agents", "skills"),
  path.join(".claude", "skills"),
] as const;

const FORBIDDEN_SKILL_NAME_CHARS = /[/\\\0]/u;

function assertSafeSkillName(name: string): void {
  const invalid =
    name.trim().length === 0 ||
    name === "." ||
    name === ".." ||
    FORBIDDEN_SKILL_NAME_CHARS.test(name) ||
    path.basename(name) !== name;
  if (invalid) {
    throw new CommandDispatchError(
      "invalid_path",
      `Invalid skill name: "${name}"`,
    );
  }
}

function resolveValidatedEntryPath(
  treeRoot: string,
  relativeEntry: string,
): string {
  const candidate = path.resolve(treeRoot, relativeEntry);
  const rel = path.relative(treeRoot, candidate);
  const escapes =
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel);
  if (escapes) {
    throw new CommandDispatchError(
      "invalid_path",
      `Skill entry path escapes its tree: ${relativeEntry}`,
    );
  }
  return candidate;
}

function enumerateGlobalRoots(homeDir: string): readonly string[] {
  return TARGET_RELATIVE_ROOTS.map((rel) => path.join(homeDir, rel));
}

async function replaceSkillAtomically(
  rootDir: string,
  skillName: string,
  sourceRootPath: string,
  skillFilePath: string,
): Promise<string> {
  await fs.mkdir(rootDir, { recursive: true });
  const destination = path.join(rootDir, skillName);
  const staged = path.join(
    rootDir,
    `.room-tmp-${skillName}-${process.pid}-${randomUUID()}`,
  );
  try {
    await copyInjectedSkillSource({
      destinationPath: staged,
      name: skillName,
      skillFilePath,
      sourceRootPath,
    });
    await safeRemoveInsideRoot({
      rootDir,
      targetPath: destination,
      allowSymlinkLeaf: true,
      force: true,
    });
    await fs.rename(staged, destination);
    return destination;
  } finally {
    await safeRemoveInsideRoot({
      rootDir,
      targetPath: staged,
      force: true,
    });
  }
}

export async function readGlobalSkillsStatus(
  command: CommandOf<"host.global_skills_status">,
  options: { homeDir?: string },
): Promise<HostDaemonOnlineRpcResult<"host.global_skills_status">> {
  const roots = enumerateGlobalRoots(options.homeDir ?? os.homedir());
  const tasks: Array<
    Promise<{ name: string; path: string; treeHash: string | null }>
  > = [];

  for (const name of command.names) {
    for (const rootDir of roots) {
      const skillDirectoryPath = path.join(rootDir, name);
      tasks.push(
        hashInstalledSkillDirectory({ name, skillDirectoryPath }).then(
          (treeHash) => ({ name, path: skillDirectoryPath, treeHash }),
        ),
      );
    }
  }
  return { entries: await Promise.all(tasks) };
}

export async function installGlobalSkills(
  command: CommandOf<"host.install_global_skills">,
  options: {
    dataDir: string;
    fetchSkillTree?: FetchSkillTree;
    homeDir?: string;
  },
): Promise<HostDaemonOnlineRpcResult<"host.install_global_skills">> {
  if (options.fetchSkillTree === undefined) {
    throw new CommandDispatchError(
      "skill_tree_transport_unavailable",
      "Skill tree fetch transport is unavailable",
    );
  }

  const fetchSkillTree = options.fetchSkillTree;
  const globalRoots = enumerateGlobalRoots(options.homeDir ?? os.homedir());
  const installations: Array<{ name: string; path: string }> = [];

  for (const spec of command.skills) {
    assertSafeSkillName(spec.name);
    const cachedRoot = await ensureStoredSkillTree({
      dataDir: options.dataDir,
      fetchSkillTree,
      name: spec.name,
      treeHash: spec.treeHash,
    });
    const entryPath = resolveValidatedEntryPath(cachedRoot, spec.entryPath);

    for (const rootDir of globalRoots) {
      const installedPath = await replaceSkillAtomically(
        rootDir,
        spec.name,
        cachedRoot,
        entryPath,
      );
      installations.push({ name: spec.name, path: installedPath });
    }
  }

  return { installations };
}
