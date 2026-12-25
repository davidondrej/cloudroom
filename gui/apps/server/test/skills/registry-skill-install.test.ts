import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("@cloudroom/process-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cloudroom/process-utils")>()),
  spawnPortableOutputProcess: (request: {
    command: string;
    args: string[];
    cwd?: string;
    detached?: boolean;
    env?: NodeJS.ProcessEnv;
  }) =>
    spawnMock(request.command, request.args, {
      cwd: request.cwd,
      detached: request.detached,
      env: request.env,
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

function fakeSkillsCliSource(): string {
  return [
    "#!/usr/bin/env node",
    'import { mkdir, writeFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    "const args = process.argv.slice(2);",
    'const index = args.indexOf("--skill");',
    'const skillId = index === -1 ? "" : args[index + 1];',
    'if (!skillId) { process.stderr.write("missing --skill\\n"); process.exit(2); }',
    'const directory = join(process.cwd(), ".agents", "skills", skillId);',
    "await mkdir(directory, { recursive: true });",
    'await writeFile(join(directory, "SKILL.md"), `---\\nname: ${skillId}\\ndescription: Bundled CLI skill.\\n---\\n`);',
    "process.stdout.write(`installed ${skillId}\\n`);",
  ].join("\n");
}

async function startFakeNpmRegistry(args: {
  packageName: string;
  version: string;
  tarball: Buffer;
}): Promise<{ origin: string; close: () => Promise<void> }> {
  const tarballPath = `/${args.packageName}/-/${args.packageName}-${args.version}.tgz`;
  const server = createServer((request, response) => {
    const url = decodeURIComponent(request.url ?? "");
    if (url === tarballPath) {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
      });
      response.end(args.tarball);
      return;
    }
    if (url === `/${args.packageName}`) {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          _id: args.packageName,
          name: args.packageName,
          "dist-tags": { latest: args.version },
          versions: {
            [args.version]: {
              name: args.packageName,
              version: args.version,
              bin: { [args.packageName]: "./bin/skills.mjs" },
              dist: {
                tarball: `${origin}${tarballPath}`,
                shasum: createHash("sha1").update(args.tarball).digest("hex"),
                integrity: `sha512-${createHash("sha512")
                  .update(args.tarball)
                  .digest("base64")}`,
              },
            },
          },
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** Proves the command is absent from the exact PATH the install receives. */
function expectCommandMissing(command: string, pathValue: string): void {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    env: { PATH: pathValue },
  });
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe(
    "ENOENT",
  );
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

  it.skipIf(process.platform === "win32")(
    "installs a registry skill with npm/npx stripped from PATH using the bundled CLI",
    { timeout: 60_000 },
    async () => {
      const dataDir = await mkdtemp(
        join(tmpdir(), "bb-registry-bundled-test-"),
      );
      const toolRoot = await mkdtemp(
        join(tmpdir(), "bb-registry-bundled-path-"),
      );
      let registry: { origin: string; close: () => Promise<void> } | undefined;
      try {
        const home = join(toolRoot, "home");
        const bin = join(toolRoot, "bin");
        await mkdir(home, { recursive: true });
        await mkdir(bin, { recursive: true });
        // The bundled npx runs through sh and starts package bins through env node.
        await symlink("/bin/sh", join(bin, "sh"));
        await symlink(process.execPath, join(bin, "node"));

        const tarball = buildTarGz({
          "package/package.json": JSON.stringify({
            name: "skills",
            version: "1.5.19",
            bin: { skills: "./bin/skills.mjs" },
          }),
          "package/bin/skills.mjs": fakeSkillsCliSource(),
        });
        registry = await startFakeNpmRegistry({
          packageName: "skills",
          version: "1.5.19",
          tarball,
        });
        await writeFile(
          join(home, ".npmrc"),
          [
            `registry=${registry.origin}/`,
            `cache=${join(toolRoot, "npm-cache")}`,
            "fetch-retries=0",
            "audit=false",
            "fund=false",
            "progress=false",
            "",
          ].join("\n"),
        );

        const { spawnPortableOutputProcess } = await vi.importActual<
          typeof import("@cloudroom/process-utils")
        >("@cloudroom/process-utils");
        spawnMock.mockImplementation(
          (
            command: string,
            args: string[],
            options: {
              cwd?: string;
              detached?: boolean;
              env?: NodeJS.ProcessEnv;
            },
          ) =>
            spawnPortableOutputProcess({
              command,
              args,
              cwd: options.cwd,
              detached: options.detached,
              env: options.env,
            }),
        );
        vi.stubEnv("PATH", bin);
        vi.stubEnv("HOME", home);
        expectCommandMissing("npm", bin);
        expectCommandMissing("npx", bin);

        const result = await installServerRegistrySkill({
          dataDir,
          userSkillsRootPath: join(dataDir, "skills"),
          packageRef: "vercel-labs/skills",
          registrySkillId: "github.com/vercel-labs/skills/find-skills",
          skillId: "find-skills",
        });

        expect(await readFile(result.filePath, "utf8")).toContain(
          "Bundled CLI skill.",
        );
        expect(spawnMock).toHaveBeenCalledTimes(1);
        const [command, args, options] = spawnMock.mock.calls[0] as [
          string,
          string[],
          { env: NodeJS.ProcessEnv },
        ];
        expect(command).toBe(process.execPath);
        expect(args[0]).toMatch(/[\\/]npm[\\/]bin[\\/]npx-cli\.js$/u);
        expect(args).toContain("skills@1.5.19");
        expect(options.env.PATH).toBe(bin);
        expect(options.env.HOME).toBe(home);
      } finally {
        await registry?.close();
        await rm(dataDir, { recursive: true, force: true });
        await rm(toolRoot, { recursive: true, force: true });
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
      const [, args, options] = spawnMock.mock.calls[0] as [
        string,
        string[],
        { cwd: string; env: NodeJS.ProcessEnv },
      ];
      expect(args.slice(-10)).toEqual([
        "-y",
        "skills@1.5.19",
        "add",
        "vercel-labs/skills",
        "--agent",
        "universal",
        "--skill",
        "find-skills",
        "--copy",
        "--yes",
      ]);
      expect(options).not.toHaveProperty("shell");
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

  it("says npm/npx is missing from this install when the bundle and PATH both fail (#2160)", async () => {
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
        body: {
          code: "registry_install_requires_npm",
          message:
            "npm/npx is missing from this install: no bundled npm/npx and none on PATH. Reinstall Cloudroom or install Node.js with npm, then try again.",
        },
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports a failed npx run as a registry failure, not a missing Node install", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-registry-npx-fails-"));
    try {
      const { spawn } =
        await vi.importActual<typeof import("node:child_process")>(
          "node:child_process",
        );
      spawnMock.mockImplementation((_command: string, _args, options) =>
        spawn(
          process.execPath,
          [
            "-e",
            "process.stderr.write('registry unavailable'); process.exit(1)",
          ],
          options,
        ),
      );

      const error = await installServerRegistrySkill({
        dataDir,
        userSkillsRootPath: join(dataDir, "skills"),
        packageRef: "vercel-labs/skills",
        registrySkillId: "github.com/vercel-labs/skills/find-skills",
        skillId: "find-skills",
      }).catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        status: 502,
        body: {
          code: "registry_install_failed",
          message: "registry unavailable",
        },
      });
      const message = (error as { body: { message: string } }).body.message;
      expect(message).not.toContain("missing from this install");
      expect(message).not.toContain("Install Node.js");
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
