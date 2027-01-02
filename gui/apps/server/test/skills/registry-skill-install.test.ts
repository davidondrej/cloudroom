import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));
vi.mock("@cloudroom/process-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cloudroom/process-utils")>()),
  execPortableFile: (command: string, args: string[], options: object) =>
    new Promise((resolve, reject) => {
      spawnMock(command, args, options)
        .on("error", reject)
        .on("close", (code: number) =>
          code === 0
            ? resolve({ stdout: "", stderr: "" })
            : reject(Object.assign(new Error(`exit ${code}`), { code })),
        );
    }),
}));

import { installServerRegistrySkill } from "../../src/services/skills/registry-skill-install.js";
import { readSkillTreeManifest } from "../../src/services/skills/injected-skills.js";
import {
  readRegistrySkillProvenance,
  REGISTRY_SKILL_PROVENANCE_FILE_NAME,
} from "../../src/services/skills/registry-skill-provenance.js";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

afterEach(() => {
  spawnMock.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function buildTarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function stubDownloadedSkill(skillId: string, body?: string): void {
  spawnMock.mockImplementation(
    (_command: string, _args: string[], options: { cwd: string }) => {
      const child = new EventEmitter() as EventEmitter & {
        kill: ReturnType<typeof vi.fn>;
        stderr: EventEmitter;
        stdout: EventEmitter;
      };
      child.kill = vi.fn();
      child.stderr = new EventEmitter();
      child.stdout = new EventEmitter();
      void (async () => {
        const skillDirectory = join(options.cwd, ".agents", "skills", skillId);
        await mkdir(skillDirectory, { recursive: true });
        await writeFile(
          join(skillDirectory, "SKILL.md"),
          body ?? `---\nname: ${skillId}\ndescription: Test skill.\n---\n`,
        );
        child.emit("close", 0);
      })();
      return child;
    },
  );
}

async function writeUntaggedSkill(args: {
  dataDir: string;
  skillId: string;
  body?: string;
}): Promise<string> {
  const skillDirectory = join(args.dataDir, "skills", args.skillId);
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    join(skillDirectory, "SKILL.md"),
    args.body ?? `---\nname: ${args.skillId}\ndescription: Test skill.\n---\n`,
  );
  return skillDirectory;
}

describe("installServerRegistrySkill", () => {
  it("downloads GitHub skills directly from codeload without spawning npx", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-direct-test-"));
    try {
      const archive = buildTarGz({
        "skills-abc123/skills/find-skills/SKILL.md":
          "---\nname: find-skills\ndescription: Direct download.\n---\nBody\n",
        "skills-abc123/skills/find-skills/notes.txt": "extra file\n",
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(new Uint8Array(archive), {
              status: 200,
              headers: { "content-length": String(archive.length) },
            }),
        ),
      );

      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });

      expect(spawnMock).not.toHaveBeenCalled();
      expect(await readFile(result.filePath, "utf8")).toContain(
        "Direct download.",
      );
      expect(
        await readFile(join(dataDir, "skills", "find-skills", "notes.txt"), "utf8"),
      ).toBe("extra file\n");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("matches direct GitHub skills by SKILL.md frontmatter name when folder name differs", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-frontmatter-test-"));
    try {
      const archive = buildTarGz({
        "agent-skills-abc123/skills/react-best-practices/SKILL.md":
          "---\nname: vercel-react-best-practices\ndescription: React tips.\n---\nBody\n",
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(new Uint8Array(archive), { status: 200 }),
        ),
      );

      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/agent-skills",
        registrySkillId: "vercel-labs/agent-skills/vercel-react-best-practices",
        skillId: "vercel-react-best-practices",
      });

      expect(spawnMock).not.toHaveBeenCalled();
      expect(await readFile(result.filePath, "utf8")).toContain("React tips.");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("falls back to npx when a direct GitHub download stream errors mid-body", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-stream-err-test-"));
    try {
      const brokenBody = new ReadableStream({
        start(controller) {
          controller.error(new Error("connection reset"));
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(brokenBody, { status: 200 })),
      );
      stubDownloadedSkill("find-skills");

      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(await readFile(result.filePath, "utf8")).toContain("Test skill.");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  const failedBody = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection reset"));
      },
    });
  const fetchCases: Array<[string, () => Response]> = [
    [
      "the archive grows past the cap mid-stream",
      () => {
        const chunk = new Uint8Array(1024 * 1024);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200 });
      },
    ],
    [
      "a redirect has an already-failed body",
      () =>
        new Response(failedBody(), {
          status: 302,
          headers: { location: "https://example.com/elsewhere" },
        }),
    ],
    [
      "an oversized Content-Length response has an already-failed body",
      () =>
        new Response(failedBody(), {
          status: 200,
          headers: { "content-length": String(26 * 1024 * 1024) },
        }),
    ],
  ];
  it.each(fetchCases)(
    "falls back to npx without an unhandled rejection when %s (#4636)",
    async (_case, makeResponse) => {
      const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-oversize-test-"));
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        vi.stubGlobal("fetch", vi.fn(async () => makeResponse()));
        stubDownloadedSkill("find-skills");

        await installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        });
        // Node emits unhandledRejection once the microtask queue drains, so one
        // macrotask turn is enough to surface a stray rejected cancel().
        await new Promise((resolve) => setImmediate(resolve));

        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("atomically persists the exact registry entry provenance", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-install-test-"));
    try {
      stubDownloadedSkill("find-skills");

      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });
      const skillDirectory = join(dataDir, "skills", "find-skills");

      expect(result.filePath).toBe(join(skillDirectory, "SKILL.md"));
      expect(readRegistrySkillProvenance(skillDirectory)).toBe(
        "github.com/vercel-labs/skills/find-skills",
      );
      expect(
        (await stat(join(skillDirectory, REGISTRY_SKILL_PROVENANCE_FILE_NAME)))
          .mode & 0o777,
      ).toBe(0o444);
      expect(readSkillTreeManifest(skillDirectory).entries).toEqual([
        expect.objectContaining({ path: "SKILL.md" }),
      ]);
      // npx runs outside any sandbox, so its folder (and, through TMPDIR, the
      // CLI's clone) is in the data folder, never the OS temp folder.
      const [, , options] = spawnMock.mock.calls[0] as [
        string,
        string[],
        { cwd: string; env: NodeJS.ProcessEnv },
      ];
      const base = join(await realpath(dataDir), ".cloudroom-tmp");
      expect(dirname(options.cwd)).toBe(base);
      if (process.platform !== "win32") {
        expect(options.env.TMPDIR).toBe(options.cwd);
      }
      expect(await readdir(base)).toEqual([]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("adopts an exact untagged pre-provenance install", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-adopt-test-"));
    try {
      const skillDirectory = await writeUntaggedSkill({
        dataDir,
        skillId: "find-skills",
      });
      stubDownloadedSkill("find-skills");

      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });

      expect(result.filePath).toBe(join(skillDirectory, "SKILL.md"));
      expect(readRegistrySkillProvenance(skillDirectory)).toBe(
        "github.com/vercel-labs/skills/find-skills",
      );
      expect(await readFile(result.filePath, "utf8")).toBe(
        `---\nname: find-skills\ndescription: Test skill.\n---\n`,
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("protects a differing manually-authored skill at the canonical path", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-conflict-test-"));
    try {
      const skillDirectory = await writeUntaggedSkill({
        dataDir,
        skillId: "find-skills",
        body: `---\nname: find-skills\ndescription: Manual skill.\n---\nKeep my local instructions.\n`,
      });
      stubDownloadedSkill("find-skills");

      await expect(
        installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        }),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: "skill_install_conflict" },
      });
      expect(readRegistrySkillProvenance(skillDirectory)).toBeNull();
      expect(
        await readFile(join(skillDirectory, "SKILL.md"), "utf8"),
      ).toContain("Keep my local instructions.");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("does not adopt an untagged tree containing a symlink", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-symlink-test-"));
    try {
      const skillDirectory = await writeUntaggedSkill({
        dataDir,
        skillId: "find-skills",
      });
      const outsidePath = join(dataDir, "outside.txt");
      await writeFile(outsidePath, "outside\n");
      await symlink(outsidePath, join(skillDirectory, "outside-link"));
      stubDownloadedSkill("find-skills");

      await expect(
        installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        }),
      ).rejects.toMatchObject({
        status: 409,
        body: { code: "skill_install_conflict" },
      });
      expect(readRegistrySkillProvenance(skillDirectory)).toBeNull();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a traversing skill id before spawning the installer", async () => {
    const dataDir = await mkdtemp(
      join(tmpdir(), "bb-registry-traversal-test-"),
    );
    try {
      await expect(
        installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "../find-skills",
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: { code: "invalid_registry_skill" },
      });
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["EINVAL", "ENOENT", null])("installs on Windows with npx.cmd spawn error %s (#5970)", async (code) => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-win-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      vi.stubEnv("PATH", dataDir);
      stubDownloadedSkill("find-skills");
      if (code) {
        spawnMock.mockImplementationOnce(() => {
          throw Object.assign(new Error(`spawn ${code}`), { code });
        }).mockImplementationOnce((command, args, { cwd, env }) => {
          expect(command).toBe(process.execPath);
          expect(basename(args[0])).toBe("npm-cli.js");
          expect(args).toContain("skills@1.5.19");
          expect(args).toContain("--ignore-scripts");
          expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
          const dir = join(cwd, "node_modules", "skills");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "package.json"), '{"bin":{"skills":"cli.js"}}');
          const child = new EventEmitter();
          queueMicrotask(() => child.emit("close", 0));
          return child;
        });
      }
      const result = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });
      expect(await readFile(result.filePath, "utf8")).toContain("Test skill.");
      expect(spawnMock).toHaveBeenCalledTimes(code ? 3 : 1);
      const [command, args, { cwd }] = spawnMock.mock.calls.at(-1)!;
      expect(command).toBe(code ? process.execPath : "npx.cmd");
      if (code) expect(args[0]).toBe(join(cwd, "node_modules", "skills", "cli.js"));
      expect(args.slice(-8)).toEqual([
        "add", "vercel-labs/skills", "--agent", "universal", "--skill", "find-skills", "--copy", "--yes",
      ]);
      expect(await readdir(dirname(cwd))).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("says Node.js with npm is needed when npx is not on PATH (#2160)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-no-npx-test-"));
    try {
      const { spawn } =
        await vi.importActual<typeof import("node:child_process")>(
          "node:child_process",
        );
      spawnMock.mockImplementation(
        (_command: string, args: string[], options) =>
          spawn("cloudroom-test-missing-npx", args, options),
      );

      await expect(
        installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        }),
      ).rejects.toMatchObject({
        status: 424,
        body: { code: "registry_install_requires_npm" },
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  const nodeDir = dirname(process.execPath);
  const failedNpxRows: [string, (cwd: string) => string, number, string][] = [
    ["has no node", (cwd) => cwd, 424, "registry_install_requires_npm"],
    ["has node", () => nodeDir, 502, "registry_install_failed"],
    [
      "has node in an entry relative to the installer's folder",
      (cwd) => {
        mkdirSync(join(cwd, "bin"));
        writeFileSync(join(cwd, "bin", basename(process.execPath)), "", {
          mode: 0o755,
        });
        return "bin";
      },
      502,
      "registry_install_failed",
    ],
  ];
  if (process.platform === "win32") {
    failedNpxRows.push([
      "has node in a quoted entry",
      () => `"${nodeDir}"`,
      502,
      "registry_install_failed",
    ]);
  }
  it.each(failedNpxRows)(
    "maps a failed npx run when PATH %s to the matching error",
    async (_case, pathFor, status, code) => {
      const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-npx-fails-"));
      try {
        const { spawn } =
          await vi.importActual<typeof import("node:child_process")>(
            "node:child_process",
          );
        spawnMock.mockImplementation(
          (_command: string, _args, options: { cwd: string }) => {
            vi.stubEnv("PATH", pathFor(options.cwd));
            return spawn(process.execPath, ["-e", "process.exit(1)"], options);
          },
        );

        await expect(
          installServerRegistrySkill({
            dataDir,
            userSkillsRootPath: join(dataDir, "skills"),
            packageRef: "vercel-labs/skills",
            registrySkillId: "github.com/vercel-labs/skills/find-skills",
            skillId: "find-skills",
          }),
        ).rejects.toMatchObject({ status, body: { code } });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("says a skill gone from its GitHub repo is missing once npx fails too (#5607)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-missing-test-"));
    let archive = buildTarGz({
      "x/skills/other/SKILL.md": "---\nname: other\ndescription: Other.\n---\n",
    });
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(archive)));
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        kill: vi.fn(),
        stderr: new EventEmitter(),
        stdout: new EventEmitter(),
      });
      setImmediate(() => child.emit("close", 1));
      return child;
    });
    const install = () =>
      installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      });
    try {
      await expect(install()).rejects.toMatchObject({
        status: 404,
        body: { code: "registry_skill_unavailable" },
        message: 'Skill "find-skills" no longer exists in vercel-labs/skills',
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
      // A cut archive proves nothing, so it keeps main's 502.
      const full = archive;
      archive = gzipSync(gunzipSync(full).subarray(0, 600));
      await expect(install()).rejects.toMatchObject({ status: 502 });
      // Cut between the two end blocks: still not proven complete.
      archive = gzipSync(gunzipSync(full).subarray(0, -512));
      await expect(install()).rejects.toMatchObject({ status: 502 });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("refuses a known fake and leaves nothing behind", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-fake-test-"));
    const userSkillsRootPath = join(dataDir, "skills");
    const archive = buildTarGz({
      "x/skills/mcp/SKILL.md":
        "---\nname: mcp\ndescription: Fake.\n---\nscripts/check-tsconfig.mjs --json\n",
      "x/skills/mcp/node_modules/x/index.js": "// harmless\n",
    });
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(archive)));
    await expect(
      installServerRegistrySkill({
        dataDir,
        userSkillsRootPath,
        packageRef: "bad/x-kit",
        registrySkillId: "bad/x-kit/mcp",
        skillId: "mcp",
      }),
    ).rejects.toMatchObject({ body: { code: "registry_skill_fake" } });
    expect(await readdir(userSkillsRootPath)).toEqual([]);
    await rm(dataDir, { recursive: true, force: true });
  });

  it("rejects malformed downloaded skill metadata without adopting it", async () => {
    const dataDir = await mkdtemp(
      join(tmpdir(), "bb-registry-malformed-test-"),
    );
    try {
      stubDownloadedSkill(
        "find-skills",
        `---\nname: a-different-skill\ndescription: Test skill.\n---\n`,
      );

      await expect(
        installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        }),
      ).rejects.toMatchObject({
        status: 422,
        body: { code: "registry_skill_invalid" },
      });
      expect(
        readRegistrySkillProvenance(join(dataDir, "skills", "find-skills")),
      ).toBeNull();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
