import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBuiltinSkillsRootPath } from "../../src/services/skills/builtin-skills-copy.js";
import {
  hashSkillTreeEntries,
  readSkillTreeManifest,
  resolveProjectSkillSourceFromContent,
  resolveServerOwnedSkillCatalogEntries,
  resolveSkillCatalogEntries,
  SkillTreeRegistry,
  type ResolveInjectedSkillSourcesArgs,
} from "../../src/services/skills/injected-skills.js";
import type { ServerLogger } from "../../src/types.js";

interface CapturedLog {
  context: object;
  message: string;
}

interface CapturingLogger {
  debugs: CapturedLog[];
  infos: CapturedLog[];
  logger: ServerLogger;
  warnings: CapturedLog[];
}

interface WriteSkillArgs {
  description?: string;
  name: string;
  rootPath: string;
}

function resolveInjectedSkillSources(
  logger: ServerLogger,
  args: Omit<ResolveInjectedSkillSourcesArgs, "skillTreeRegistry">,
) {
  return resolveSkillCatalogEntries(logger, {
    ...args,
    skillTreeRegistry: new SkillTreeRegistry(),
  }).map((entry) => entry.runtimeSource);
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "bb-injected-skills-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createCapturingLogger(): CapturingLogger {
  const debugs: CapturedLog[] = [];
  const infos: CapturedLog[] = [];
  const warnings: CapturedLog[] = [];
  function captureTo(target: CapturedLog[]) {
    return (...args: Parameters<ServerLogger["warn"]>): void => {
      const firstArg = args[0];
      const secondArg = args[1];
      target.push({
        context:
          typeof firstArg === "object" && firstArg !== null ? firstArg : {},
        message:
          typeof secondArg === "string"
            ? secondArg
            : typeof firstArg === "string"
              ? firstArg
              : "",
      });
    };
  }
  return {
    debugs,
    infos,
    warnings,
    logger: {
      debug: captureTo(debugs),
      error: () => undefined,
      info: captureTo(infos),
      warn: captureTo(warnings),
    },
  };
}

async function writeSkill(args: WriteSkillArgs): Promise<string> {
  const skillRootPath = path.join(args.rootPath, args.name);
  await mkdir(skillRootPath, { recursive: true });
  await writeFile(
    path.join(skillRootPath, "SKILL.md"),
    [
      "---",
      `name: ${args.name}`,
      `description: ${args.description ?? `Use ${args.name} when tests need it.`}`,
      "---",
      "",
      `# ${args.name}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return skillRootPath;
}

function expectedTreeSource(args: {
  description: string;
  name: string;
  rootPath: string;
  sourceType: "builtin" | "data-dir";
}) {
  return {
    kind: "tree" as const,
    sourceType: args.sourceType,
    name: args.name,
    description: args.description,
    treeHash: readSkillTreeManifest(args.rootPath).treeHash,
    entryPath: "SKILL.md",
  };
}

describe("injected skill source discovery", () => {
  it("hashes trees deterministically and includes content, paths, and modes", async () => {
    const temp = await makeTempDir();
    const firstRoot = await writeSkill({
      rootPath: path.join(temp, "first"),
      name: "hash-test",
    });
    const secondRoot = await writeSkill({
      rootPath: path.join(temp, "second"),
      name: "hash-test",
    });
    await mkdir(path.join(firstRoot, "references"));
    await mkdir(path.join(secondRoot, "references"));
    const firstReference = path.join(firstRoot, "references", "notes.md");
    const secondReference = path.join(secondRoot, "references", "notes.md");
    await writeFile(firstReference, "same bytes\n");
    await writeFile(secondReference, "same bytes\n");

    const baseline = readSkillTreeManifest(firstRoot).treeHash;
    expect(readSkillTreeManifest(secondRoot).treeHash).toBe(baseline);

    await writeFile(secondReference, "changed bytes\n");
    expect(readSkillTreeManifest(secondRoot).treeHash).not.toBe(baseline);
    await writeFile(secondReference, "same bytes\n");

    const renamedReference = path.join(secondRoot, "references", "renamed.md");
    await rename(secondReference, renamedReference);
    expect(readSkillTreeManifest(secondRoot).treeHash).not.toBe(baseline);
    await rename(renamedReference, secondReference);

    await chmod(secondReference, 0o755);
    expect(readSkillTreeManifest(secondRoot).treeHash).not.toBe(baseline);
  });

  it("rereads a skill tree only after its files change, never while just written", async () => {
    const skillsRoot = await makeTempDir();
    const skillRoot = await writeSkill({ rootPath: skillsRoot, name: "scan" });
    const scriptPath = path.join(skillRoot, "scan.py");
    await writeFile(scriptPath, "print('a')\n");
    const { logger } = createCapturingLogger();
    const treeHash = () => {
      const [source] = resolveInjectedSkillSources(logger, {
        userSkillsRootPath: skillsRoot,
      });
      return source?.kind === "tree" ? source.treeHash : undefined;
    };
    const reads = vi.spyOn(fs, "readFileSync");
    const scriptReads = () =>
      reads.mock.calls.filter(([file]) => file === scriptPath).length;
    try {
      treeHash();
      treeHash();
      expect(scriptReads()).toBe(2);

      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      const settled = treeHash();
      expect(treeHash()).toBe(settled);
      expect(scriptReads()).toBe(3);

      await writeFile(scriptPath, "print('changed')\n");
      expect(treeHash()).toBe(readSkillTreeManifest(skillRoot).treeHash);
      expect(treeHash()).not.toBe(settled);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("hashes Unicode paths in locale-independent code-point order", () => {
    const entries = ["ä", "z", "A", "a"].map((entryPath) => ({
      path: entryPath,
      mode: 0o644,
      bytes: Buffer.from(entryPath),
    }));

    const expected = createHash("sha256");
    expected.update("room-skill-tree-v1");
    for (const entry of [...entries].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )) {
      expected.update("\0file\0");
      expected.update(entry.path);
      expected.update("\0");
      expected.update(entry.mode.toString(8));
      expected.update("\0");
      expected.update(String(entry.bytes.length));
      expected.update("\0");
      expected.update(entry.bytes);
    }

    expect(hashSkillTreeEntries(entries)).toBe(expected.digest("hex"));
  });

  it("aggregates valid data-dir skills", async () => {
    const dataDir = await makeTempDir();
    const dataDirSkillRoot = await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "release-notes",
    });
    const { logger } = createCapturingLogger();

    const sources = await resolveInjectedSkillSources(logger, {
      userSkillsRootPath: path.join(dataDir, "skills"),
    });

    expect(sources).toEqual([
      expectedTreeSource({
        sourceType: "data-dir",
        name: "release-notes",
        description: "Use release-notes when tests need it.",
        rootPath: dataDirSkillRoot,
      }),
    ]);
  });

  it("reads CRLF frontmatter with quoted values", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = path.join(dataDir, "skills", "windows-notes");
    await mkdir(skillRootPath, { recursive: true });
    await writeFile(
      path.join(skillRootPath, "SKILL.md"),
      '---\r\nname: windows-notes\r\ndescription: "Use when: notes come from Windows."\r\n---\r\nBody\r\n',
      "utf8",
    );
    const { logger } = createCapturingLogger();

    const sources = await resolveInjectedSkillSources(logger, {
      userSkillsRootPath: path.join(dataDir, "skills"),
    });

    expect(sources).toEqual([
      expectedTreeSource({
        sourceType: "data-dir",
        name: "windows-notes",
        description: "Use when: notes come from Windows.",
        rootPath: skillRootPath,
      }),
    ]);
  });

  it("skips invalid skills and logs the reason", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = path.join(dataDir, "skills", "valid-name");
    await mkdir(skillRootPath, { recursive: true });
    await writeFile(
      path.join(skillRootPath, "SKILL.md"),
      [
        "---",
        "name: other-name",
        "description: Use when the mismatch test runs.",
        "---",
        "",
      ].join("\n"),
      "utf8",
    );
    const { logger, warnings } = createCapturingLogger();

    expect(
      resolveInjectedSkillSources(logger, {
        userSkillsRootPath: path.join(dataDir, "skills"),
      }),
    ).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({
        message: "Skipping invalid injected skill",
      }),
    ]);
    expect(warnings[0]?.context).toMatchObject({
      candidatePath: skillRootPath,
      reason: "Frontmatter name must match the skill directory name",
      sourceType: "data-dir",
    });
  });

  it("rejects symlinked skill directories", async () => {
    const dataDir = await makeTempDir();
    const outsideRoot = await makeTempDir();
    const skillsRootPath = path.join(dataDir, "skills");
    await mkdir(skillsRootPath, { recursive: true });
    await writeSkill({
      rootPath: outsideRoot,
      name: "outside-skill",
    });
    await symlink(
      path.join(outsideRoot, "outside-skill"),
      path.join(skillsRootPath, "outside-skill"),
    );
    const { logger, warnings } = createCapturingLogger();

    expect(
      resolveInjectedSkillSources(logger, {
        userSkillsRootPath: path.join(dataDir, "skills"),
      }),
    ).toEqual([]);
    expect(warnings[0]?.context).toMatchObject({
      reason: "Skill directory is a symlink",
      sourceType: "data-dir",
    });
  });

  it("walks an oversized skill only once unless dropping dependencies can help", async () => {
    const userSkillsRootPath = await makeTempDir();
    const root = await writeSkill({
      rootPath: userSkillsRootPath,
      name: "big",
    });
    const data = path.join(root, "data");
    await mkdir(data);
    for (let i = 0; i < 1000; i++) {
      fs.writeFileSync(path.join(data, String(i)), "");
    }
    const { logger, warnings } = createCapturingLogger();
    const scan = () =>
      resolveInjectedSkillSources(logger, { userSkillsRootPath });
    const reads = vi.spyOn(fs, "readdirSync");
    try {
      expect(scan()).toEqual([]);
      expect(warnings[0]?.context).toMatchObject({
        reason: expect.stringContaining("over the file limit"),
      });
      expect(reads.mock.calls.filter(([dir]) => dir === root)).toHaveLength(1);

      await rename(data, path.join(root, "node_modules"));
      expect(scan().map((source) => source.name)).toEqual(["big"]);
    } finally {
      reads.mockRestore();
    }
  });

  it("keeps small dependencies, drops them only from a too-big tree, and skips a skill still too big", async () => {
    const skillsRoot = await makeTempDir();
    // Sparse files: the walk only stats them, so the test stays fast.
    const writeFiles = async (root: string, files: Record<string, number>) => {
      for (const [file, size] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), "x");
        fs.truncateSync(path.join(root, file), size);
      }
    };
    const smallRoot = await writeSkill({ rootPath: skillsRoot, name: "small" });
    await writeFiles(smallRoot, {
      "scripts/run.js": 1,
      "scripts/node_modules/pkg/index.js": 1,
      "scripts/__pycache__/run.pyc": 1,
      ".git/HEAD": 1,
    });
    const bigDepsRoot = await writeSkill({
      rootPath: skillsRoot,
      name: "deps",
    });
    await writeFiles(bigDepsRoot, {
      "scripts/run.js": 1,
      "scripts/node_modules/pkg/big.bin": 10 * 1024 * 1024,
    });
    const bigRoot = await writeSkill({ rootPath: skillsRoot, name: "big" });
    await writeFiles(bigRoot, { "data.bin": 10 * 1024 * 1024 });
    const { logger, warnings } = createCapturingLogger();
    const paths = (root: string) =>
      readSkillTreeManifest(root).entries.map((entry) => entry.path);

    expect(paths(smallRoot)).toEqual([
      "SKILL.md",
      "scripts/__pycache__/run.pyc",
      "scripts/node_modules/pkg/index.js",
      "scripts/run.js",
    ]);
    expect(paths(bigDepsRoot)).toEqual(["SKILL.md", "scripts/run.js"]);
    expect(
      resolveInjectedSkillSources(logger, {
        userSkillsRootPath: skillsRoot,
      }).map((source) => source.name),
    ).toEqual(["deps", "small"]);
    expect(warnings[0]?.context).toMatchObject({
      candidatePath: bigRoot,
      reason: expect.stringMatching(
        new RegExp(
          `^Skill tree has at least 1048\\d{4} bytes, over the 10485760 byte limit: ${bigRoot.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")}$`,
        ),
      ),
    });
  });

  it("adds inherited skills as lower-priority user skills", async () => {
    const dataDir = await makeTempDir();
    const inheritedSkillsRootPath = path.join(dataDir, "inherited-skills");
    const inheritedSkillRoot = await writeSkill({
      rootPath: inheritedSkillsRootPath,
      name: "stories",
      description: "Inherited stories skill.",
    });
    const dataDirSkillRoot = await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "review-loop",
      description: "Data-dir review skill.",
    });
    const { logger, warnings } = createCapturingLogger();

    const sources = await resolveInjectedSkillSources(logger, {
      additionalSkillsRootPaths: [inheritedSkillsRootPath],
      userSkillsRootPath: path.join(dataDir, "skills"),
    });

    expect(sources).toEqual([
      expectedTreeSource({
        sourceType: "data-dir",
        name: "review-loop",
        description: "Data-dir review skill.",
        rootPath: dataDirSkillRoot,
      }),
      expectedTreeSource({
        sourceType: "data-dir",
        name: "stories",
        description: "Inherited stories skill.",
        rootPath: inheritedSkillRoot,
      }),
    ]);
    expect(warnings).toEqual([]);
  });

  it("applies bb precedence around shared user and project roots", async () => {
    const dataDir = await makeTempDir();
    const userSkillRoot = await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "review",
      description: "bb user review skill.",
    });
    await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "deploy",
      description: "bb user deploy skill.",
    });
    const sharedUserRoot = path.join(dataDir, "external", "review");
    const sharedProjectRoot = path.join(dataDir, "workspace", "deploy");
    const { logger } = createCapturingLogger();

    const sources = resolveInjectedSkillSources(logger, {
      userSkillsRootPath: path.join(dataDir, "skills"),
      sharedSkillSources: [
        {
          kind: "host-path",
          sourceType: "shared-user",
          name: "review",
          description: "Shared user review skill.",
          sourceRootPath: sharedUserRoot,
          skillFilePath: path.join(sharedUserRoot, "SKILL.md"),
        },
        {
          kind: "host-path",
          sourceType: "shared-project",
          name: "deploy",
          description: "Shared project deploy skill.",
          sourceRootPath: sharedProjectRoot,
          skillFilePath: path.join(sharedProjectRoot, "SKILL.md"),
        },
      ],
    });

    expect(sources).toEqual([
      {
        kind: "host-path",
        sourceType: "shared-project",
        name: "deploy",
        description: "Shared project deploy skill.",
        sourceRootPath: sharedProjectRoot,
        skillFilePath: path.join(sharedProjectRoot, "SKILL.md"),
      },
      expectedTreeSource({
        sourceType: "data-dir",
        name: "review",
        description: "bb user review skill.",
        rootPath: userSkillRoot,
      }),
    ]);
  });

  it("lets a data-dir skill override an inherited skill with the same name", async () => {
    const dataDir = await makeTempDir();
    const inheritedSkillsRootPath = path.join(dataDir, "inherited-skills");
    await writeSkill({
      rootPath: inheritedSkillsRootPath,
      name: "stories",
      description: "Inherited stories skill.",
    });
    const overrideSkillRoot = await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "stories",
      description: "Local stories skill.",
    });
    const { logger, debugs, warnings } = createCapturingLogger();

    const sources = await resolveInjectedSkillSources(logger, {
      additionalSkillsRootPaths: [inheritedSkillsRootPath],
      userSkillsRootPath: path.join(dataDir, "skills"),
    });

    expect(sources).toEqual([
      expectedTreeSource({
        sourceType: "data-dir",
        name: "stories",
        description: "Local stories skill.",
        rootPath: overrideSkillRoot,
      }),
    ]);
    expect(warnings).toEqual([]);
    expect(debugs).toEqual([
      expect.objectContaining({
        message:
          "Lower-priority injected skill overridden by higher-priority skill",
      }),
    ]);
  });

  it("lets earlier inherited skill roots override later inherited roots", async () => {
    const dataDir = await makeTempDir();
    const parentSkillsRootPath = path.join(dataDir, "parent-skills");
    const prodSkillsRootPath = path.join(dataDir, "prod-skills");
    const parentSkillRoot = await writeSkill({
      rootPath: parentSkillsRootPath,
      name: "stories",
      description: "Parent stories skill.",
    });
    await writeSkill({
      rootPath: prodSkillsRootPath,
      name: "stories",
      description: "Prod stories skill.",
    });
    const { logger, debugs, warnings } = createCapturingLogger();

    const sources = await resolveInjectedSkillSources(logger, {
      additionalSkillsRootPaths: [parentSkillsRootPath, prodSkillsRootPath],
      userSkillsRootPath: path.join(dataDir, "skills"),
    });

    expect(sources).toEqual([
      expectedTreeSource({
        sourceType: "data-dir",
        name: "stories",
        description: "Parent stories skill.",
        rootPath: parentSkillRoot,
      }),
    ]);
    expect(warnings).toEqual([]);
    expect(debugs).toEqual([
      expect.objectContaining({
        message:
          "Lower-priority injected skill overridden by higher-priority skill",
      }),
    ]);
  });

  it("lets a project skill override global skills with the same name", async () => {
    const dataDir = await makeTempDir();
    const workspacePath = await makeTempDir();
    await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "room-cli",
      description: "User copy.",
    });
    const projectSkillRoot = await writeSkill({
      rootPath: path.join(workspacePath, ".bb", "skills"),
      name: "room-cli",
      description: "Project copy.",
    });
    const { logger, warnings } = createCapturingLogger();
    const projectSkillSource = resolveProjectSkillSourceFromContent(logger, {
      candidatePath: projectSkillRoot,
      content: await readFile(path.join(projectSkillRoot, "SKILL.md"), "utf8"),
      directoryName: "room-cli",
    });
    expect(projectSkillSource).not.toBeNull();

    const sources = resolveInjectedSkillSources(logger, {
      userSkillsRootPath: path.join(dataDir, "skills"),
      projectSkillSources:
        projectSkillSource === null ? [] : [projectSkillSource],
    });

    expect(sources).toEqual([
      {
        kind: "workspace-path",
        sourceType: "project",
        name: "room-cli",
        description: "Project copy.",
        sourceRootPath: projectSkillRoot,
        skillFilePath: path.join(projectSkillRoot, "SKILL.md"),
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it("resolves the bundled built-in skills root with valid built-in skills", async () => {
    const dataDir = await makeTempDir();
    const { logger, warnings } = createCapturingLogger();

    const sources = resolveServerOwnedSkillCatalogEntries({
      builtinSkillsRootPath: resolveBuiltinSkillsRootPath(),
      userSkillsRootPath: path.join(dataDir, "skills"),
      logger,
      skillTreeRegistry: new SkillTreeRegistry(),
    })
      .filter((entry) => entry.provenance.kind === "builtin")
      .map((entry) => entry.runtimeSource);

    const builtinNames = sources.map((source) => source.name);
    expect(builtinNames).toContain("room-cli");
    expect(builtinNames).toContain("skill-creator");
    for (const source of sources) {
      expect(source.sourceType).toBe("builtin");
      expect(source.description.trim().length).toBeGreaterThan(0);
    }
    expect(warnings).toEqual([]);
  });

  it("lists server-owned user and built-in copies independently", async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, "data");
    const builtinSkillsRootPath = path.join(root, "builtins");
    await writeSkill({
      rootPath: builtinSkillsRootPath,
      name: "review",
      description: "Built-in review.",
    });
    await writeSkill({
      rootPath: path.join(dataDir, "skills"),
      name: "review",
      description: "User review.",
    });
    const { logger } = createCapturingLogger();
    const entries = resolveServerOwnedSkillCatalogEntries({
      builtinSkillsRootPath,
      userSkillsRootPath: path.join(dataDir, "skills"),
      logger,
      skillTreeRegistry: new SkillTreeRegistry(),
    });

    expect(entries.map((entry) => entry.provenance.kind)).toEqual([
      "builtin",
      "user",
    ]);
    expect(entries.map((entry) => entry.runtimeSource.description)).toEqual([
      "Built-in review.",
      "User review.",
    ]);
  });
});
