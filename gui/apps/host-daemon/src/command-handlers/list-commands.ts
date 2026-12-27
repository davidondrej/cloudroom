import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ProviderNativeRoot,
  ProviderNativeRootSet,
  ProviderResolvedNativeRoot,
} from "@cloudroom/domain";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import {
  CommandDispatchError,
  type CommandOf,
} from "../command-dispatch-support.js";
import {
  discoverProviderCommands,
  type CommandScanRoot,
} from "../command-discovery.js";

export interface DeclaredScanRootResolution {
  cwd: string | null;
  homeDir: string;
  providerId: string;
  nativeRoots: ProviderNativeRootSet;
}

type DiscoveryCategory = "skills" | "commands";

interface RepoAncestry {
  readonly orderedDirs: readonly string[];
  readonly repoRoot: string;
}

async function walkToGitRoot(startDir: string): Promise<RepoAncestry> {
  const chain: string[] = [];
  let dir = startDir;
  let foundGit = false;

  while (true) {
    chain.push(dir);
    try {
      await fs.lstat(path.join(dir, ".git"));
      foundGit = true;
      break;
    } catch {
      const upper = path.dirname(dir);
      if (upper === dir) break;
      dir = upper;
    }
  }

  const ordered = foundGit ? [...chain].reverse() : [startDir];
  return { orderedDirs: ordered, repoRoot: ordered[0]! };
}

function toPosixRelativePath(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

class ScanRootBuilder {
  private readonly ordered: CommandScanRoot[] = [];
  private readonly seenKeys = new Set<string>();
  private ancestryPromise: Promise<RepoAncestry> | null = null;

  constructor(private readonly input: DeclaredScanRootResolution) {}

  async build(): Promise<CommandScanRoot[]> {
    const categories: readonly DiscoveryCategory[] = ["skills", "commands"];
    for (const category of categories) {
      const group = this.input.nativeRoots[category];
      await this.addDeclaredProjectRoots(category, group.project);
      this.addDeclaredUserRoots(category, group.user);
    }
    for (const category of categories) {
      await this.addResolvedRoots(
        category,
        this.input.nativeRoots.resolved[category],
      );
    }
    return this.ordered;
  }

  private getAncestry(): Promise<RepoAncestry> {
    if (this.ancestryPromise === null) {
      this.ancestryPromise = walkToGitRoot(this.input.cwd!);
    }
    return this.ancestryPromise;
  }

  private pushUnique(root: CommandScanRoot): void {
    const key = "rootPath" in root ? root.rootPath : root.filePath;
    if (this.seenKeys.has(key)) return;
    this.seenKeys.add(key);
    this.ordered.push(root);
  }

  private createDirRoot(
    category: DiscoveryCategory,
    origin: "project" | "user",
    rootPath: string,
    identity: string,
    boundaryPath: string | null,
    spec: Pick<
      ProviderNativeRoot,
      "namePrefix" | "recursive" | "skipIfManifest"
    >,
  ): CommandScanRoot {
    const boundary = boundaryPath === null ? {} : { boundaryPath };
    if (category === "commands") {
      return {
        ...boundary,
        rootPath,
        shape: "command",
        namePrefix: spec.namePrefix,
        source: "command",
        origin,
      };
    }
    const seed =
      spec.namePrefix.length === 0
        ? {
            skillIdentitySeed: `${this.input.providerId}:provider-${origin}:${identity}`,
          }
        : {};
    const manifest =
      spec.skipIfManifest !== undefined
        ? { skipIfManifest: spec.skipIfManifest }
        : {};
    return {
      ...boundary,
      ...manifest,
      ...seed,
      rootPath,
      shape: spec.recursive ? "skill-recursive" : "skill",
      namePrefix: spec.namePrefix,
      source: "skill",
      origin,
    };
  }

  private async addAncestorExpandedRoots(
    category: DiscoveryCategory,
    relativeDir: string,
    spec: Pick<
      ProviderNativeRoot,
      "namePrefix" | "recursive" | "skipIfManifest"
    >,
  ): Promise<void> {
    const { orderedDirs, repoRoot } = await this.getAncestry();
    for (const dir of orderedDirs) {
      const identity = `${relativeDir}:${toPosixRelativePath(repoRoot, dir)}`;
      this.pushUnique(
        this.createDirRoot(
          category,
          "project",
          path.join(dir, relativeDir),
          identity,
          repoRoot,
          spec,
        ),
      );
    }
  }

  private async addDeclaredProjectRoots(
    category: DiscoveryCategory,
    roots: readonly ProviderNativeRoot[],
  ): Promise<void> {
    const cwd = this.input.cwd;
    if (cwd === null) return;
    for (const spec of roots) {
      if (spec.ancestors) {
        await this.addAncestorExpandedRoots(category, spec.path, spec);
      } else {
        this.pushUnique(
          this.createDirRoot(
            category,
            "project",
            path.resolve(cwd, spec.path),
            spec.path,
            cwd,
            spec,
          ),
        );
      }
    }
  }

  private addDeclaredUserRoots(
    category: DiscoveryCategory,
    roots: readonly ProviderNativeRoot[],
  ): void {
    for (const spec of roots) {
      this.pushUnique(
        this.createDirRoot(
          category,
          "user",
          path.resolve(this.input.homeDir, spec.path),
          spec.path,
          null,
          spec,
        ),
      );
    }
  }

  private async addResolvedRoots(
    category: DiscoveryCategory,
    roots: readonly ProviderResolvedNativeRoot[],
  ): Promise<void> {
    for (const item of roots) {
      if (this.tryAddLeafRoot(item)) continue;

      const isProject = item.origin === "project" && this.input.cwd !== null;
      if (
        item.ancestors &&
        isProject &&
        isPathWithinDirectory(this.input.cwd!, item.path)
      ) {
        await this.addAncestorExpandedRoots(
          category,
          toPosixRelativePath(this.input.cwd!, item.path),
          item,
        );
        continue;
      }

      const boundary = isProject ? (await this.getAncestry()).repoRoot : null;
      this.pushUnique(
        this.createDirRoot(
          category,
          item.origin,
          item.path,
          item.path,
          boundary,
          item,
        ),
      );
    }
  }

  private tryAddLeafRoot(item: ProviderResolvedNativeRoot): boolean {
    const seed =
      item.namePrefix.length === 0
        ? {
            skillIdentitySeed: `${this.input.providerId}:provider-${item.origin}:${item.path}`,
          }
        : {};
    switch (item.shape) {
      case "skill":
        this.pushUnique({
          rootPath: item.path,
          shape: "skill-directory",
          namePrefix: item.namePrefix,
          source: "skill",
          origin: item.origin,
          ...seed,
        });
        return true;
      case "skill-file":
        this.pushUnique({
          filePath: item.path,
          fallbackName:
            item.fallbackName ?? path.basename(path.dirname(item.path)),
          shape: "skill-file",
          namePrefix: item.namePrefix,
          source: "skill",
          origin: item.origin,
          ...seed,
        });
        return true;
      case "command-file":
        this.pushUnique({
          filePath: item.path,
          shape: "command-file",
          namePrefix: item.namePrefix,
          source: "command",
          origin: item.origin,
        });
        return true;
      default:
        return false;
    }
  }
}

export async function resolveDeclaredScanRoots(
  resolution: DeclaredScanRootResolution,
): Promise<CommandScanRoot[]> {
  return new ScanRootBuilder(resolution).build();
}

export async function listHostCommands(
  command: CommandOf<"host.list_commands">,
): Promise<HostDaemonOnlineRpcResult<"host.list_commands">> {
  if (command.cwd !== null && !path.isAbsolute(command.cwd)) {
    throw new CommandDispatchError("invalid_path", "cwd must be absolute");
  }
  const roots = await resolveDeclaredScanRoots({
    cwd: command.cwd,
    homeDir: os.homedir(),
    providerId: command.providerId,
    nativeRoots: command.nativeRoots,
  });
  return { commands: await discoverProviderCommands({ roots }) };
}
