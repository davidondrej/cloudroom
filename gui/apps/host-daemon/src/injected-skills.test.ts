import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { AgentRuntimeSkillRoot } from "@cloudroom/agent-runtime";
import type {
  HostDaemonInjectedSkillSource,
  HostDaemonSkillTree,
} from "@cloudroom/host-daemon-contract";
import {
  cleanupInjectedSkillStagingDirs,
  ensureUserSkillsRootPath,
  MAX_SKILL_STORE_TREES,
  stageInjectedSkillSources,
} from "./injected-skills.js";

interface WriteSkillArgs {
  body?: string;
  name: string;
  rootPath: string;
}

interface StageSourceArgs {
  dataDir: string;
  skillRootPath: string;
  skillName: string;
}

interface CapturedWarning {
  context: object;
  message: string;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "bb-host-skills-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function requireSkillRoot(
  roots: readonly AgentRuntimeSkillRoot[],
): AgentRuntimeSkillRoot {
  const [root, ...rest] = roots;
  if (root === undefined || rest.length > 0) {
    throw new Error(
      `Expected exactly one staged skill root, got ${roots.length}`,
    );
  }
  return root;
}

// Every stage gone, as cleanup leaves them once they are a week unused.
async function removeStages(dataDir: string): Promise<void> {
  await rm(path.join(dataDir, "runtime", "global-skills"), {
    recursive: true,
    force: true,
  });
}

async function writeSkill(args: WriteSkillArgs): Promise<string> {
  const skillRootPath = path.join(args.rootPath, args.name);
  await mkdir(path.join(skillRootPath, "references"), { recursive: true });
  await writeFile(
    path.join(skillRootPath, "SKILL.md"),
    [
      "---",
      `name: ${args.name}`,
      `description: Use ${args.name} when host staging tests run.`,
      "---",
      "",
      args.body ?? "# Skill",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(skillRootPath, "references", "notes.md"),
    "supporting notes\n",
    "utf8",
  );
  return skillRootPath;
}

function createDataDirSource(
  args: StageSourceArgs,
): HostDaemonInjectedSkillSource {
  return {
    kind: "workspace-path",
    sourceType: "project",
    name: args.skillName,
    description: `Use ${args.skillName} when host staging tests run.`,
    sourceRootPath: args.skillRootPath,
    skillFilePath: path.join(args.skillRootPath, "SKILL.md"),
  };
}

function createTreePayload(
  name: string,
  token = "tree bytes",
): HostDaemonSkillTree {
  const entries = [
    {
      path: "SKILL.md",
      mode: 0o644,
      contentBase64: Buffer.from(
        `---\nname: ${name}\ndescription: Use ${name} in pull tests.\n---\n\n${token}\n`,
      ).toString("base64"),
    },
    {
      path: "scripts/run.sh",
      mode: 0o755,
      contentBase64: Buffer.from("#!/bin/sh\necho synced\n").toString("base64"),
    },
  ];
  entries.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const hash = createHash("sha256");
  hash.update("room-skill-tree-v1");
  for (const entry of entries) {
    const bytes = Buffer.from(entry.contentBase64, "base64");
    hash.update("\0file\0");
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.mode.toString(8));
    hash.update("\0");
    hash.update(String(bytes.length));
    hash.update("\0");
    hash.update(bytes);
  }
  return { treeHash: hash.digest("hex"), entries };
}

async function seedStoredTree(
  dataDir: string,
  tree: HostDaemonSkillTree,
): Promise<string> {
  const treeRootPath = path.join(
    dataDir,
    "runtime",
    "skill-store",
    tree.treeHash,
  );
  const contentRootPath = path.join(treeRootPath, "content");
  await Promise.all(
    tree.entries.map(async (entry) => {
      const destinationPath = path.join(contentRootPath, entry.path);
      await mkdir(path.dirname(destinationPath), { recursive: true });
      await writeFile(
        destinationPath,
        Buffer.from(entry.contentBase64, "base64"),
        { mode: entry.mode },
      );
    }),
  );
  await Promise.all([
    writeFile(path.join(treeRootPath, ".complete"), "complete\n"),
    writeFile(path.join(treeRootPath, ".last-used"), ""),
  ]);
  return treeRootPath;
}

function countStoreReads(readSpy: MockInstance<typeof fs.readFile>): number {
  const count = readSpy.mock.calls.filter(([file]) =>
    String(file).includes("skill-store"),
  ).length;
  readSpy.mockClear();
  return count;
}

function storedTreeFile(dataDir: string, treeHash: string, file: string) {
  return path.join(
    dataDir,
    "runtime",
    "skill-store",
    treeHash,
    "content",
    file,
  );
}

function createTreeSource(
  name: string,
  treeHash: string,
): HostDaemonInjectedSkillSource {
  return {
    kind: "tree",
    sourceType: "data-dir",
    name,
    description: `Use ${name} in pull tests.`,
    treeHash,
    entryPath: "SKILL.md",
  };
}

describe("user skills root", () => {
  it("creates ~/.cloudroom/skills so the watcher can subscribe", async () => {
    const homeDir = await makeTempDir();

    const skillsRootPath = await ensureUserSkillsRootPath(homeDir);

    expect(skillsRootPath).toBe(path.join(homeDir, ".cloudroom", "skills"));
    await expect(
      lstat(skillsRootPath).then((stats) => stats.isDirectory()),
    ).resolves.toBe(true);
  });
});

describe("injected skill staging", () => {
  it("pulls a missing tree, stages identical bytes and modes, and reuses the store", async () => {
    const dataDir = await makeTempDir();
    const payload = createTreePayload("synced-skill");
    const fetchSkillTree = vi.fn(async () => payload);
    const source = createTreeSource("synced-skill", payload.treeHash);

    const first = await stageInjectedSkillSources({
      dataDir,
      fetchSkillTree,
      injectedSkillSources: [source],
    });
    await stageInjectedSkillSources({
      dataDir,
      fetchSkillTree,
      injectedSkillSources: [source],
    });

    const stagedScript = path.join(
      requireSkillRoot(first.skillRoots).path,
      "synced-skill",
      "scripts",
      "run.sh",
    );
    await expect(readFile(stagedScript, "utf8")).resolves.toBe(
      "#!/bin/sh\necho synced\n",
    );
    await expect(
      lstat(stagedScript).then((stat) => stat.mode & 0o777),
    ).resolves.toBe(0o755);
    expect(fetchSkillTree).toHaveBeenCalledTimes(1);
    expect(fetchSkillTree).toHaveBeenCalledWith(payload.treeHash);
  });

  it("reads an unchanged store tree once, and again only to rebuild its stage", async () => {
    const dataDir = await makeTempDir();
    const payload = createTreePayload("read-once");
    const args = {
      dataDir,
      fetchSkillTree: async () => payload,
      injectedSkillSources: [createTreeSource("read-once", payload.treeHash)],
    };
    const readSpy = vi.spyOn(fs, "readFile");
    try {
      const first = await stageInjectedSkillSources(args);
      expect(countStoreReads(readSpy)).toBe(2);
      await writeFile(
        storedTreeFile(dataDir, payload.treeHash, "scripts/run.sh"),
        "changed\n",
      );
      await expect(stageInjectedSkillSources(args)).resolves.toEqual(first);
      expect(countStoreReads(readSpy)).toBe(0);

      await removeStages(dataDir);
      const rebuilt = await stageInjectedSkillSources(args);
      expect(countStoreReads(readSpy)).toBe(2);
      expect(rebuilt.catalogHash).not.toBe(first.catalogHash);
      await expect(
        readFile(
          path.join(
            requireSkillRoot(rebuilt.skillRoots).path,
            "read-once/scripts/run.sh",
          ),
          "utf8",
        ),
      ).resolves.toBe("changed\n");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("reads an unchanged path skill once, and again after a file changes", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "path-once",
    });
    const args = {
      dataDir,
      injectedSkillSources: [
        createDataDirSource({ dataDir, skillName: "path-once", skillRootPath }),
      ],
    };
    const readSpy = vi.spyOn(fs, "readFile");
    const countSkillReads = () => {
      const count = readSpy.mock.calls.filter(([file]) =>
        String(file).startsWith(skillRootPath),
      ).length;
      readSpy.mockClear();
      return count;
    };
    let later: MockInstance<typeof Date.now> | undefined;
    let access: MockInstance<typeof fs.access> | undefined;
    try {
      // Just written: a same-tick write could keep the stats, so read again.
      const first = await stageInjectedSkillSources(args);
      await stageInjectedSkillSources(args);
      expect(countSkillReads()).toBe(4);
      later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      await stageInjectedSkillSources(args);
      expect(countSkillReads()).toBe(2);
      await expect(stageInjectedSkillSources(args)).resolves.toEqual(first);
      expect(countSkillReads()).toBe(0);

      await writeFile(
        path.join(skillRootPath, "references", "notes.md"),
        "changed\n",
      );
      const changed = await stageInjectedSkillSources(args);
      expect(countSkillReads()).toBe(2);
      expect(changed.catalogHash).not.toBe(first.catalogHash);

      await removeStages(dataDir);
      await expect(stageInjectedSkillSources(args)).resolves.toEqual(changed);
      expect(countSkillReads()).toBe(2);

      // Deleted after its stats matched, before the gone stage's reread.
      await removeStages(dataDir);
      const realAccess = fs.access.bind(fs);
      access = vi
        .spyOn(fs, "access")
        .mockImplementationOnce(async (target, mode) => {
          await rm(skillRootPath, { recursive: true, force: true });
          return realAccess(target, mode);
        });
      await expect(stageInjectedSkillSources(args)).resolves.toMatchObject({
        skillRoots: [],
      });
    } finally {
      readSpy.mockRestore();
      later?.mockRestore();
      access?.mockRestore();
    }
  });

  it("rebuilds a stage removed mid-call only from store bytes that still match it", async () => {
    const dataDir = await makeTempDir();
    const payload = createTreePayload("raced-stage");
    const args = {
      dataDir,
      fetchSkillTree: async () => payload,
      injectedSkillSources: [createTreeSource("raced-stage", payload.treeHash)],
    };
    const first = await stageInjectedSkillSources(args);
    const realAccess = fs.access.bind(fs);
    // The first stage check still sees the stage; it is gone by the write.
    const removeStageMidCall = async () => {
      await removeStages(dataDir);
      let seen = false;
      return vi.spyOn(fs, "access").mockImplementation(async (target, mode) => {
        if (seen || !String(target).endsWith("catalog.json")) {
          return realAccess(target, mode);
        }
        seen = true;
      });
    };
    let access = await removeStageMidCall();
    try {
      await expect(stageInjectedSkillSources(args)).resolves.toEqual(first);
      access.mockRestore();
      await writeFile(
        storedTreeFile(dataDir, payload.treeHash, "scripts/run.sh"),
        "changed\n",
      );
      access = await removeStageMidCall();
      await expect(stageInjectedSkillSources(args)).rejects.toThrow(
        "Stored skill tree changed on disk",
      );
    } finally {
      access.mockRestore();
    }
  });

  it("surfaces a failed required tree pull instead of silently skipping it", async () => {
    const dataDir = await makeTempDir();
    const payload = createTreePayload("failed-pull");
    const warnings: CapturedWarning[] = [];
    const failure = new Error("server unavailable");

    await expect(
      stageInjectedSkillSources({
        dataDir,
        fetchSkillTree: async () => Promise.reject(failure),
        injectedSkillSources: [
          createTreeSource("failed-pull", payload.treeHash),
        ],
        logger: {
          debug: () => undefined,
          warn: (context, message) => warnings.push({ context, message }),
        },
      }),
    ).rejects.toThrow("server unavailable");
    expect(warnings).toEqual([
      expect.objectContaining({
        message: "Failed to pull required injected skill tree",
      }),
    ]);
  });

  it("keeps a path skill's small dependencies, drops them only from a too-big tree, and names an oversized fetched skill", async () => {
    const dataDir = await makeTempDir();
    const sourceRoot = await makeTempDir();
    const smallRoot = await writeSkill({ rootPath: sourceRoot, name: "small" });
    const bigRoot = await writeSkill({
      rootPath: sourceRoot,
      name: "big-deps",
    });
    for (const root of [smallRoot, bigRoot]) {
      for (const dir of ["node_modules/pkg", ".git", "__pycache__"]) {
        await mkdir(path.join(root, dir), { recursive: true });
        await writeFile(path.join(root, dir, "file"), "x");
      }
    }
    // Sparse: over the byte limit without writing 10 MB.
    await writeFile(path.join(bigRoot, "node_modules/pkg/big.bin"), "");
    await fs.truncate(
      path.join(bigRoot, "node_modules/pkg/big.bin"),
      10 * 1024 * 1024,
    );
    const staged = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [
        createDataDirSource({
          dataDir,
          skillRootPath: smallRoot,
          skillName: "small",
        }),
        createDataDirSource({
          dataDir,
          skillRootPath: bigRoot,
          skillName: "big-deps",
        }),
      ],
    });
    const stagedNames = (name: string) =>
      readdir(path.join(requireSkillRoot(staged.skillRoots).path, name)).then(
        (names) => names.sort(),
      );
    await expect(stagedNames("small")).resolves.toEqual([
      "SKILL.md",
      "__pycache__",
      "node_modules",
      "references",
    ]);
    await expect(stagedNames("big-deps")).resolves.toEqual([
      "SKILL.md",
      "references",
    ]);

    const payload = createTreePayload("too-many");
    const entries = Array.from({ length: 1_001 }, (_, index) => ({
      path: `f${index}`,
      mode: 0o644,
      contentBase64: "",
    }));
    await expect(
      stageInjectedSkillSources({
        dataDir,
        fetchSkillTree: async () => ({ ...payload, entries }),
        injectedSkillSources: [createTreeSource("too-many", payload.treeHash)],
      }),
    ).rejects.toThrow(
      "Skill too-many has 1001 files, over the 1000 file limit",
    );
  });

  it("rejects fetched tree content that does not match its declared hash", async () => {
    const dataDir = await makeTempDir();
    const payload = createTreePayload("tampered-tree");
    const tampered = {
      ...payload,
      entries: payload.entries.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              contentBase64: Buffer.from("tampered\n").toString("base64"),
            }
          : entry,
      ),
    };

    await expect(
      stageInjectedSkillSources({
        dataDir,
        fetchSkillTree: async () => tampered,
        injectedSkillSources: [
          createTreeSource("tampered-tree", payload.treeHash),
        ],
      }),
    ).rejects.toThrow("Fetched skill tree content hash mismatch");
  });

  it.each([
    { code: "EPERM", peerPublishes: true, transient: false, ok: true },
    { code: "EBUSY", peerPublishes: true, transient: false, ok: true },
    { code: "EBUSY", peerPublishes: false, transient: true, ok: true },
    { code: "EPERM", peerPublishes: false, transient: false, ok: false },
  ])(
    "handles a $code store rename (peer published: $peerPublishes, transient: $transient)",
    async ({ code, peerPublishes, transient, ok }) => {
      const dataDir = await makeTempDir();
      const payload = createTreePayload("raced-tree");
      const realRename = fs.rename.bind(fs);
      let failures = 0;
      const rename = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (!String(to).includes("skill-store") || (transient && failures)) {
            return realRename(from, to);
          }
          failures += 1;
          if (peerPublishes) await seedStoredTree(dataDir, payload);
          throw Object.assign(new Error(`${code}: rename ${failures}`), {
            code,
          });
        });
      try {
        const staging = stageInjectedSkillSources({
          dataDir,
          fetchSkillTree: async () => payload,
          injectedSkillSources: [
            createTreeSource("raced-tree", payload.treeHash),
          ],
        });
        await (ok ? expect(staging).resolves : expect(staging).rejects).toEqual(
          ok
            ? expect.anything()
            : expect.objectContaining({ code, message: `${code}: rename 1` }),
        );
      } finally {
        rename.mockRestore();
      }
      await expect(
        readdir(path.join(dataDir, "runtime", "skill-store")),
      ).resolves.toEqual(ok ? [payload.treeHash] : []);
    },
  );

  it("verifies Unicode paths with locale-independent code-point ordering", async () => {
    const dataDir = await makeTempDir();
    const entries = ["ä", "z", "A", "a"].map((entryPath) => ({
      path: entryPath,
      mode: 0o644,
      contentBase64: Buffer.from(entryPath).toString("base64"),
    }));
    entries.push({
      path: "SKILL.md",
      mode: 0o644,
      contentBase64: Buffer.from(
        "---\nname: unicode-paths\ndescription: Use Unicode paths in tests.\n---\n",
      ).toString("base64"),
    });
    const hash = createHash("sha256");
    hash.update("room-skill-tree-v1");
    for (const entry of [...entries].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )) {
      const bytes = Buffer.from(entry.contentBase64, "base64");
      hash.update("\0file\0");
      hash.update(entry.path);
      hash.update("\0");
      hash.update(entry.mode.toString(8));
      hash.update("\0");
      hash.update(String(bytes.length));
      hash.update("\0");
      hash.update(bytes);
    }
    const payload = { treeHash: hash.digest("hex"), entries };

    await expect(
      stageInjectedSkillSources({
        dataDir,
        fetchSkillTree: async () => payload,
        injectedSkillSources: [
          createTreeSource("unicode-paths", payload.treeHash),
        ],
      }),
    ).resolves.toMatchObject({ skillRoots: expect.any(Array) });
  });

  it("garbage-collects the least-recently-used trees beyond the store cap", async () => {
    const dataDir = await makeTempDir();
    const residents = Array.from(
      { length: MAX_SKILL_STORE_TREES },
      (_, index) => {
        const name = `gc-skill-${index}`;
        return { name, payload: createTreePayload(name, `token-${index}`) };
      },
    );
    const residentRoots = await Promise.all(
      residents.map(({ payload }) => seedStoredTree(dataDir, payload)),
    );
    const oldestRoot = residentRoots[0];
    const oldestResident = residents[0];
    if (!oldestRoot || !oldestResident) {
      throw new Error("Expected an oldest resident tree");
    }
    const oldestArgs = {
      dataDir,
      fetchSkillTree: async () => oldestResident.payload,
      injectedSkillSources: [
        createTreeSource(oldestResident.name, oldestResident.payload.treeHash),
      ],
    };
    await stageInjectedSkillSources(oldestArgs);
    const oldest = new Date(1);
    await utimes(path.join(oldestRoot, ".last-used"), oldest, oldest);

    const name = "gc-newcomer";
    const payload = createTreePayload(name, "newcomer-token");
    await stageInjectedSkillSources({
      dataDir,
      fetchSkillTree: async () => payload,
      injectedSkillSources: [createTreeSource(name, payload.treeHash)],
    });

    const entries = await readdir(
      path.join(dataDir, "runtime", "skill-store"),
      {
        withFileTypes: true,
      },
    );
    expect(entries.filter((entry) => entry.isDirectory()).length).toBe(
      MAX_SKILL_STORE_TREES,
    );
    await expect(lstat(oldestRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      lstat(path.join(dataDir, "runtime", "skill-store", payload.treeHash)),
    ).resolves.toBeDefined();

    // Its cached digests went with it: a peer's new copy is read again.
    await seedStoredTree(dataDir, oldestResident.payload);
    const readSpy = vi.spyOn(fs, "readFile");
    try {
      await stageInjectedSkillSources(oldestArgs);
      expect(countStoreReads(readSpy)).toBe(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("exempts in-flight tree hashes from garbage collection", async () => {
    const dataDir = await makeTempDir();
    const storeRoot = path.join(dataDir, "runtime", "skill-store");
    const residents = Array.from(
      { length: MAX_SKILL_STORE_TREES },
      (_, index) => {
        const name = index === 0 ? "protected-skill" : `resident-${index}`;
        return {
          name,
          payload: createTreePayload(name, `resident-${index}`),
        };
      },
    );
    await Promise.all(
      residents.map(({ payload }) => seedStoredTree(dataDir, payload)),
    );
    const protectedTree = residents[0];
    if (!protectedTree) throw new Error("Expected a protected tree");
    const protectedRoot = path.join(storeRoot, protectedTree.payload.treeHash);
    const protectedContentRoot = path.join(protectedRoot, "content");
    let resumeCollection = (): void => undefined;
    const collectionBlocked = new Promise<void>((resolve) => {
      resumeCollection = resolve;
    });
    let reportCollectionBlocked = (): void => undefined;
    const collectionReached = new Promise<void>((resolve) => {
      reportCollectionBlocked = resolve;
    });
    const originalLstat = fs.lstat.bind(fs);
    const lstatSpy = vi
      .spyOn(fs, "lstat")
      .mockImplementation(async (targetPath) => {
        if (String(targetPath) === protectedContentRoot) {
          reportCollectionBlocked();
          await collectionBlocked;
        }
        return originalLstat(targetPath);
      });

    const protectedStage = stageInjectedSkillSources({
      dataDir,
      fetchSkillTree: async () => protectedTree.payload,
      injectedSkillSources: [
        createTreeSource(protectedTree.name, protectedTree.payload.treeHash),
      ],
    });
    try {
      await collectionReached;
      const oldest = new Date(1);
      await utimes(path.join(protectedRoot, ".last-used"), oldest, oldest);
      const newcomer = createTreePayload("newcomer");
      await stageInjectedSkillSources({
        dataDir,
        fetchSkillTree: async () => newcomer,
        injectedSkillSources: [createTreeSource("newcomer", newcomer.treeHash)],
      });
      resumeCollection();

      await expect(protectedStage).resolves.toMatchObject({
        skillRoots: expect.any(Array),
      });
      await expect(lstat(protectedRoot)).resolves.toBeDefined();
    } finally {
      resumeCollection();
      await protectedStage.catch(() => undefined);
      lstatSpy.mockRestore();
    }
  });

  it("creates a shared staged snapshot for Codex, Claude Code, Pi, and ACP", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "release-notes",
    });

    const staged = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [
        createDataDirSource({
          dataDir,
          skillName: "release-notes",
          skillRootPath,
        }),
      ],
    });

    const root = requireSkillRoot(staged.skillRoots);
    const stageRootPath = path.join(
      dataDir,
      "runtime",
      "global-skills",
      staged.catalogHash,
    );
    expect(root).toEqual({
      id: `project-skills:${staged.catalogHash}`,
      path: path.join(stageRootPath, "project-skills"),
      skills: [
        {
          description: "Use release-notes when host staging tests run.",
          name: "release-notes",
        },
      ],
    });
    await expect(
      readFile(path.join(root.path, "release-notes", "SKILL.md"), "utf8"),
    ).resolves.toContain("name: release-notes");
    await expect(
      readFile(
        path.join(root.path, "release-notes", "references", "notes.md"),
        "utf8",
      ),
    ).resolves.toBe("supporting notes\n");
    await expect(
      readdir(stageRootPath).then((entries) => entries.sort()),
    ).resolves.toEqual(["catalog.json", "project-skills", "skills"]);
  });

  it("stages workspace-path skill sources into the shared catalog", async () => {
    const dataDir = await makeTempDir();
    const bundledRoot = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: bundledRoot,
      name: "workflow-help",
    });

    const staged = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [
        {
          kind: "workspace-path",
          sourceType: "project",
          name: "workflow-help",
          description: "Use workflow-help when host staging tests run.",
          sourceRootPath: skillRootPath,
          skillFilePath: path.join(skillRootPath, "SKILL.md"),
        },
      ],
    });

    const root = requireSkillRoot(staged.skillRoots);
    await expect(
      readFile(path.join(root.path, "workflow-help", "SKILL.md"), "utf8"),
    ).resolves.toContain("name: workflow-help");
    await expect(
      readFile(path.join(path.dirname(root.path), "catalog.json"), "utf8").then(
        (content) => JSON.parse(content),
      ),
    ).resolves.toMatchObject({
      catalogHash: staged.catalogHash,
      skills: [
        {
          name: "workflow-help",
          sourceRootPath: skillRootPath,
          sourceType: "project",
        },
      ],
    });
  });

  it("stages a read-only shared host path for every provider", async () => {
    const dataDir = await makeTempDir();
    const sourceRoot = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: sourceRoot,
      name: "shared-review",
    });

    const staged = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [
        {
          kind: "host-path",
          sourceType: "shared-user",
          name: "shared-review",
          description: "Use shared-review when host staging tests run.",
          sourceRootPath: skillRootPath,
          skillFilePath: path.join(skillRootPath, "SKILL.md"),
        },
      ],
    });

    const root = requireSkillRoot(staged.skillRoots);
    expect(root.skills.map((skill) => skill.name)).toEqual(["shared-review"]);
    await expect(
      readFile(path.join(root.path, "shared-review", "SKILL.md"), "utf8"),
    ).resolves.toContain("name: shared-review");
  });

  it("stages a repo's skills in their own root, but not the user's skills when the workspace is home (#4258)", async () => {
    const dataDir = await makeTempDir();
    const home = await makeTempDir();
    vi.stubEnv("HOME", home);
    try {
      const repo = await writeSkill({
        rootPath: path.join(dataDir, "repo", ".agents", "skills"),
        name: "repo-skill",
      });
      const user = await writeSkill({
        rootPath: path.join(home, ".cloudroom", "skills"),
        name: "home-skill",
      });
      const staged = await stageInjectedSkillSources({
        dataDir,
        injectedSkillSources: [
          {
            kind: "host-path",
            sourceType: "shared-project",
            name: "repo-skill",
            description: "Repo skill.",
            sourceRootPath: repo,
            skillFilePath: path.join(repo, "SKILL.md"),
          },
          createDataDirSource({
            dataDir,
            skillName: "home-skill",
            skillRootPath: user,
          }),
        ],
      });
      expect(
        staged.skillRoots.map((root) => [
          root.id,
          path.basename(root.path),
          root.skills.map((skill) => skill.name),
        ]),
      ).toEqual([
        [`global-skills:${staged.catalogHash}`, "skills", ["home-skill"]],
        [
          `project-skills:${staged.catalogHash}`,
          "project-skills",
          ["repo-skill"],
        ],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("changes the catalog hash when skill content changes", async () => {
    const dataDir = await makeTempDir();
    const sourceRootPath = path.join(dataDir, "source-skills");
    const skillRootPath = await writeSkill({
      body: "first body",
      rootPath: sourceRootPath,
      name: "release-notes",
    });
    const source = createDataDirSource({
      dataDir,
      skillName: "release-notes",
      skillRootPath,
    });
    const first = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [source],
    });

    await writeFile(
      path.join(skillRootPath, "SKILL.md"),
      [
        "---",
        "name: release-notes",
        "description: Use release-notes when host staging tests run.",
        "---",
        "",
        "second body",
        "",
      ].join("\n"),
      "utf8",
    );
    const second = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [source],
    });

    expect(second.catalogHash).not.toBe(first.catalogHash);
  });

  it("stages the same catalog concurrently without sharing temp directories", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "release-notes",
    });
    const source = createDataDirSource({
      dataDir,
      skillName: "release-notes",
      skillRootPath,
    });
    const fixedTime = vi.spyOn(Date, "now").mockReturnValue(1_781_053_873_372);

    try {
      const staged = await Promise.all(
        Array.from({ length: 12 }, () =>
          stageInjectedSkillSources({
            dataDir,
            injectedSkillSources: [source],
          }),
        ),
      );

      const catalogHashes = new Set(staged.map((entry) => entry.catalogHash));
      expect(catalogHashes.size).toBe(1);
      const firstStaged = staged[0];
      if (!firstStaged) {
        throw new Error("Expected staged skill catalogs");
      }
      for (const entry of staged) {
        expect(requireSkillRoot(entry.skillRoots).path).toBe(
          path.join(
            dataDir,
            "runtime",
            "global-skills",
            entry.catalogHash,
            "project-skills",
          ),
        );
      }
      await expect(
        readFile(
          path.join(
            dataDir,
            "runtime",
            "global-skills",
            firstStaged.catalogHash,
            "project-skills",
            "release-notes",
            "SKILL.md",
          ),
          "utf8",
        ),
      ).resolves.toContain("Use release-notes");
    } finally {
      fixedTime.mockRestore();
    }
  });

  it("skips symlinked files during staging", async () => {
    const dataDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "release-notes",
    });
    await writeFile(path.join(outsideDir, "escape.md"), "escape\n", "utf8");
    await symlink(
      path.join(outsideDir, "escape.md"),
      path.join(skillRootPath, "references", "escape.md"),
    );
    const warnings: CapturedWarning[] = [];

    const staged = await stageInjectedSkillSources({
      dataDir,
      injectedSkillSources: [
        createDataDirSource({
          dataDir,
          skillName: "release-notes",
          skillRootPath,
        }),
      ],
      logger: {
        debug: () => undefined,
        warn: (context, message) => {
          warnings.push({ context, message });
        },
      },
    });

    expect(staged.skillRoots).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({
        message: "Skipping injected skill during staging",
      }),
    ]);
  });
});

describe("cleanupInjectedSkillStagingDirs", () => {
  async function makeStagingRoot(): Promise<{
    dataDir: string;
    stagingRootPath: string;
  }> {
    const dataDir = await makeTempDir();
    const stagingRootPath = path.join(dataDir, "runtime", "global-skills");
    await mkdir(stagingRootPath, { recursive: true });
    return { dataDir, stagingRootPath };
  }

  async function exists(targetPath: string): Promise<boolean> {
    try {
      await access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  it("keeps fresh .tmp- dirs that may belong to an in-flight staging", async () => {
    const { dataDir, stagingRootPath } = await makeStagingRoot();
    const inFlightTempPath = path.join(stagingRootPath, ".tmp-hash-123-456");
    await mkdir(path.join(inFlightTempPath, "skills"), { recursive: true });

    await cleanupInjectedSkillStagingDirs({ dataDir, keepCatalogHashes: [] });

    expect(await exists(inFlightTempPath)).toBe(true);
  });

  it("removes stale .tmp- dirs left behind by crashed stagings", async () => {
    const { dataDir, stagingRootPath } = await makeStagingRoot();
    const staleTempPath = path.join(stagingRootPath, ".tmp-hash-789-101");
    await mkdir(staleTempPath, { recursive: true });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(staleTempPath, twoHoursAgo, twoHoursAgo);

    await cleanupInjectedSkillStagingDirs({ dataDir, keepCatalogHashes: [] });

    expect(await exists(staleTempPath)).toBe(false);
  });

  it("removes unkept catalog dirs while keeping kept ones", async () => {
    const { dataDir, stagingRootPath } = await makeStagingRoot();
    const keptPath = path.join(stagingRootPath, "hash-keep");
    const unkeptPath = path.join(stagingRootPath, "hash-drop");
    await mkdir(keptPath, { recursive: true });
    await mkdir(unkeptPath, { recursive: true });

    await cleanupInjectedSkillStagingDirs({
      dataDir,
      keepCatalogHashes: ["hash-keep"],
    });

    expect(await exists(keptPath)).toBe(true);
    expect(await exists(unkeptPath)).toBe(false);
  });

  it("keeps an unused catalog for a week after its last use, the newest 16 at most (#4187)", async () => {
    const { dataDir, stagingRootPath } = await makeStagingRoot();
    const makeStage = async (name: string, ageMs: number) => {
      const catalogPath = path.join(stagingRootPath, name, "catalog.json");
      await mkdir(path.dirname(catalogPath));
      await writeFile(catalogPath, "{}\n");
      const usedAt = new Date(Date.now() - ageMs);
      await utimes(catalogPath, usedAt, usedAt);
      return path.dirname(catalogPath);
    };
    const recent = await makeStage("hash-recent", 60_000);
    const stale = await makeStage("hash-stale", 8 * 24 * 60 * 60 * 1000);
    await cleanupInjectedSkillStagingDirs({ dataDir, keepCatalogHashes: [] });
    expect(await exists(recent)).toBe(true);
    expect(await exists(stale)).toBe(false);

    for (let index = 0; index < 16; index += 1) {
      await makeStage(`hash-newer-${index}`, 1_000);
    }
    await cleanupInjectedSkillStagingDirs({ dataDir, keepCatalogHashes: [] });
    expect(await exists(recent)).toBe(false);
  });

  it("counts a staged-again catalog as used again (#4187)", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "reused",
    });
    const args = {
      dataDir,
      injectedSkillSources: [
        createDataDirSource({ dataDir, skillName: "reused", skillRootPath }),
      ],
    };
    const { catalogHash } = await stageInjectedSkillSources(args);
    const catalogPath = path.join(
      dataDir,
      "runtime",
      "global-skills",
      catalogHash,
      "catalog.json",
    );
    const weekAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await utimes(catalogPath, weekAgo, weekAgo);

    await stageInjectedSkillSources(args);
    await cleanupInjectedSkillStagingDirs({ dataDir, keepCatalogHashes: [] });
    expect(await exists(catalogPath)).toBe(true);
  });
});

describe("concurrent staging", () => {
  it("lets parallel stagings of the same catalog all succeed", async () => {
    const dataDir = await makeTempDir();
    const skillRootPath = await writeSkill({
      rootPath: path.join(dataDir, "source-skills"),
      name: "release-notes",
    });
    const source = createDataDirSource({
      dataDir,
      skillName: "release-notes",
      skillRootPath,
    });

    const staged = await Promise.all(
      Array.from({ length: 8 }, () =>
        stageInjectedSkillSources({
          dataDir,
          injectedSkillSources: [source],
        }),
      ),
    );

    const hashes = new Set(staged.map((result) => result.catalogHash));
    expect(hashes.size).toBe(1);
    const [catalogHash] = hashes;
    await expect(
      readFile(
        path.join(
          dataDir,
          "runtime",
          "global-skills",
          catalogHash ?? "",
          "catalog.json",
        ),
        "utf8",
      ).then((content) => JSON.parse(content)),
    ).resolves.toMatchObject({ catalogHash });
  });
});
