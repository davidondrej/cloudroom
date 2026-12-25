import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveUserSkillsRootPath } from "@cloudroom/config/skill-storage-paths";
import type {
  HostDaemonOnlineRpcResult,
  SkillRootKind,
} from "@cloudroom/host-daemon-contract";
import {
  CommandDispatchError,
  ExpectedCommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import {
  discoverSkills,
  SKILL_FILE_NAME,
  type CommandScanRoot,
  type SkillScanRoot,
} from "../command-discovery.js";
import {
  safeRemoveInsideRoot,
  UnsafeRemovePathError,
} from "../safe-fs-remove.js";
import { writeHostFile } from "./files.js";
import {
  resolveDeclaredScanRoots,
  type DeclaredScanRootResolution,
} from "./list-commands.js";

const PROJECT_SKILL_SUBDIRS = [
  [".cloudroom", "skills"],
  [".bb", "skills"],
] as const;

class SkillDirectoryLocator {
  static validateSkillSegment(name: string): void {
    const valid =
      name.length > 0 &&
      name !== "." &&
      name !== ".." &&
      !/[/\\\0]/u.test(name) &&
      path.basename(name) === name;
    if (!valid) {
      throw new CommandDispatchError(
        "invalid_skill_name",
        "Skill name must be a single path segment",
      );
    }
  }

  static candidateRoots(input: {
    scope: CommandOf<"host.delete_skill">["scope"];
    cwd: string | null;
    rootPath: string | null;
  }): string[] {
    switch (input.scope) {
      case "room-user":
        return [resolveUserSkillsRootPath(os.homedir())];
      case "room-project": {
        if (input.cwd === null) {
          throw new CommandDispatchError(
            "invalid_path",
            "cwd is required for a room-project skill",
          );
        }
        if (!path.isAbsolute(input.cwd)) {
          throw new CommandDispatchError(
            "invalid_path",
            "cwd must be absolute",
          );
        }
        const projectDirs = PROJECT_SKILL_SUBDIRS.map((parts) =>
          path.join(input.cwd!, ...parts),
        );
        return input.rootPath !== null && projectDirs.includes(input.rootPath)
          ? [input.rootPath]
          : projectDirs;
      }
      default:
        if (input.rootPath === null || !path.isAbsolute(input.rootPath)) {
          throw new CommandDispatchError(
            "invalid_path",
            "rootPath must be absolute for a provider skill",
          );
        }
        return [input.rootPath];
    }
  }

  static async findContainedSkillDir(args: {
    roots: readonly string[];
    skillName: string;
    outsideRootMessage: string;
  }): Promise<{ realRoot: string; realSkillDir: string }> {
    for (const candidateRoot of args.roots) {
      const realRoot = await fs.realpath(candidateRoot).catch(() => null);
      if (realRoot === null) continue;
      const realSkillDir = await fs
        .realpath(path.join(candidateRoot, args.skillName))
        .catch(() => null);
      if (realSkillDir === null) continue;
      if (realSkillDir !== path.join(realRoot, args.skillName)) {
        throw new CommandDispatchError(
          "skill_outside_root",
          args.outsideRootMessage,
        );
      }
      return { realRoot, realSkillDir };
    }
    throw new ExpectedCommandDispatchError(
      "skill_not_found",
      `Skill "${args.skillName}" not found`,
    );
  }
}

function classifySkillRoot(
  root: CommandScanRoot,
  providerId: string,
): Pick<SkillScanRoot, "identitySeed" | "rootKind"> | null {
  if (root.source !== "skill") return null;
  if (root.namePrefix.length > 0) {
    const target = "rootPath" in root ? root.rootPath : root.filePath;
    return {
      identitySeed: `plugin:${providerId}:${root.namePrefix}:${target}`,
      rootKind: "plugin",
    };
  }
  if (root.skillIdentitySeed === undefined) return null;

  const rootKindMap: Record<string, SkillRootKind> = {
    "shared:project": "shared-project",
    "shared:user": "shared-user",
    "provider:project": "provider-project",
    "provider:user": "provider-user",
  };
  const group = providerId === "bb-shared" ? "shared" : "provider";
  const scope = root.origin === "project" ? "project" : "user";
  return {
    identitySeed: root.skillIdentitySeed,
    rootKind: rootKindMap[`${group}:${scope}`]!,
  };
}

export async function resolveSkillScanRoots(
  resolution: DeclaredScanRootResolution,
): Promise<SkillScanRoot[]> {
  const projectRoots: SkillScanRoot[] =
    resolution.cwd === null
      ? []
      : PROJECT_SKILL_SUBDIRS.map((parts) => ({
          identitySeed: "room-project",
          namePrefix: "",
          origin: "project" as const,
          rootKind: "room-project" as const,
          rootPath: path.join(resolution.cwd!, ...parts),
          shape: "skill" as const,
          source: "skill" as const,
        }));

  const providerRoots = await resolveDeclaredScanRoots(resolution);
  const classified: SkillScanRoot[] = [...projectRoots];
  for (const root of providerRoots) {
    const details = classifySkillRoot(root, resolution.providerId);
    if (details) classified.push({ ...root, ...details });
  }
  return classified;
}

export async function listHostSkills(
  command: CommandOf<"host.list_skills">,
  _options: { dataDir: string },
): Promise<HostDaemonOnlineRpcResult<"host.list_skills">> {
  if (command.cwd !== null && !path.isAbsolute(command.cwd)) {
    throw new CommandDispatchError("invalid_path", "cwd must be absolute");
  }
  const roots = await resolveSkillScanRoots({
    cwd: command.cwd,
    homeDir: os.homedir(),
    nativeRoots: command.nativeRoots,
    providerId: command.providerId,
  });
  return { skills: await discoverSkills({ roots }) };
}

export async function deleteHostSkill(
  command: CommandOf<"host.delete_skill">,
  _options: { dataDir: string },
): Promise<HostDaemonOnlineRpcResult<"host.delete_skill">> {
  SkillDirectoryLocator.validateSkillSegment(command.name);
  const roots = SkillDirectoryLocator.candidateRoots({
    cwd: command.cwd,
    rootPath: command.rootPath,
    scope: command.scope,
  });
  const { realRoot, realSkillDir } =
    await SkillDirectoryLocator.findContainedSkillDir({
      outsideRootMessage:
        "Refusing to delete a skill that resolves outside its skill root",
      roots,
      skillName: command.name,
    });

  const [dirEntry, skillFile] = await Promise.all([
    fs.stat(realSkillDir).catch(() => null),
    fs.stat(path.join(realSkillDir, SKILL_FILE_NAME)).catch(() => null),
  ]);
  if (!dirEntry?.isDirectory()) {
    throw new ExpectedCommandDispatchError(
      "skill_not_found",
      `Skill "${command.name}" not found`,
    );
  }
  if (!skillFile?.isFile()) {
    throw new CommandDispatchError(
      "not_a_skill",
      `"${command.name}" is not a skill directory`,
    );
  }

  try {
    await safeRemoveInsideRoot({
      force: false,
      rootDir: realRoot,
      targetPath: realSkillDir,
    });
  } catch (caught) {
    if (caught instanceof UnsafeRemovePathError) {
      throw new CommandDispatchError("skill_outside_root", caught.message);
    }
    throw caught;
  }
  return { deletedPath: realSkillDir };
}

export async function writeHostSkill(
  command: CommandOf<"host.write_skill">,
  _options: { dataDir: string },
): Promise<HostDaemonOnlineRpcResult<"host.write_skill">> {
  SkillDirectoryLocator.validateSkillSegment(command.name);
  const roots = SkillDirectoryLocator.candidateRoots({
    cwd: command.cwd,
    rootPath: null,
    scope: command.scope,
  });
  const { realSkillDir } = await SkillDirectoryLocator.findContainedSkillDir({
    outsideRootMessage:
      "Refusing to edit a skill that resolves outside its skill root",
    roots,
    skillName: command.name,
  });

  const manifestPath = path.join(realSkillDir, SKILL_FILE_NAME);
  const manifestInfo = await fs.stat(manifestPath).catch(() => null);
  if (!manifestInfo?.isFile()) {
    throw new ExpectedCommandDispatchError(
      "skill_not_found",
      `Skill "${command.name}" not found`,
    );
  }

  const outcome = await writeHostFile({
    content: command.content,
    contentEncoding: "utf8",
    createParents: false,
    expectedSha256: command.expectedSha256,
    path: manifestPath,
    rootPath: realSkillDir,
    type: "host.write_file",
  });
  return outcome.outcome === "conflict"
    ? outcome
    : {
        filePath: manifestPath,
        outcome: "written",
        sha256: outcome.sha256,
      };
}
