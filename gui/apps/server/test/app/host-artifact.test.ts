import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRoomAppArtifactService,
  packHostPackage,
  resolveRoomAppPackage,
  type RoomAppArtifactCommandRunner,
} from "../../src/services/install/host-artifact.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const ARTIFACT_LIFECYCLE_TIMEOUT_MS = 15_000;
const MODES = ["repo-src", "repo-dist", "packaged"] as const;
const packageJson = {
  name: "room-runtime",
  version: "1.2.3-test",
  type: "module",
  os: ["darwin", "linux"],
  engines: { node: ">=22.19.0" },
  dependencies: {
    "@parcel/watcher": "2.5.6",
    "fs-native-extensions": "1.5.0",
    "node-pty": "1.2.0-beta.15",
  },
  bin: {
    "room-cli": "dist/room-cli.js",
    "room-runtime": "dist/room-runtime.js",
  },
  files: ["dist", "host-daemon", "README.md"],
};
// What the room-runtime build locks: dist/host-dependencies.json in a packaged
// app, host-package/package.json in the repo.
const hostDependencies = {
  dependencies: { ...packageJson.dependencies, picomatch: "4.0.4" },
  optionalDependencies: { "@parcel/watcher-linux-x64-glibc": "2.5.6" },
};
const integrity = { "node-pty": "sha512-pty==", picomatch: "sha512-pm==" };

type Mode = (typeof MODES)[number];

function isRepoMode(mode: Mode): boolean {
  return mode !== "packaged";
}

async function writeHostPackage(
  root: string,
  readme: string,
  manifest: object = packageJson,
): Promise<void> {
  await mkdir(join(root, "dist"), { recursive: true });
  await mkdir(join(root, "host-daemon/dist/room-cli-chunks"), {
    recursive: true,
  });
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  await writeFile(join(root, "dist/room-runtime.js"), "#!/usr/bin/env node\n");
  await writeFile(join(root, "dist/room-cli.js"), "#!/usr/bin/env node\n");
  await writeFile(join(root, "dist/install-locked.mjs"), "// installer\n");
  await writeFile(join(root, "README.md"), readme);
  for (const fileName of [
    "room-cli",
    "room-parcel-watcher-child.mjs",
    "room-plugin-host-worker.mjs",
    "room-provider-bridge-worker.mjs",
    "daemon-bundle.mjs",
  ]) {
    await writeFile(join(root, "host-daemon/dist", fileName), fileName);
  }
  await writeFile(
    join(root, "host-daemon/dist/room-cli-chunks/chunk-TEST.js"),
    "export {};\n",
  );
}

async function fixture(mode: Mode) {
  const root = await mkdtemp(join(tmpdir(), `room-artifact-${mode}-`));
  roots.push(root);
  const packageRoot = isRepoMode(mode) ? join(root, "packages/room-runtime") : root;
  const serverEntry =
    mode === "repo-src"
      ? join(root, "apps/server/src/server.ts")
      : mode === "repo-dist"
        ? join(root, "apps/server/dist/server.js")
        : join(root, "server/dist/server.js");
  await mkdir(dirname(serverEntry), { recursive: true });
  await writeFile(serverEntry, "");
  await writeHostPackage(packageRoot, "fixture\n");
  await writeFile(join(packageRoot, "private.txt"), "must not ship\n");
  if (!isRepoMode(mode)) {
    await writeFile(
      join(packageRoot, "dist/host-dependencies.json"),
      JSON.stringify({ ...hostDependencies, integrity }),
    );
  }

  const refreshHostPackage = async (): Promise<void> => {
    if (!isRepoMode(mode)) return;
    await writeHostPackage(
      join(packageRoot, "host-package"),
      await readFile(join(packageRoot, "README.md"), "utf8"),
      { ...packageJson, ...hostDependencies, dependencyIntegrity: integrity },
    );
  };
  await refreshHostPackage();
  return { packageRoot, refreshHostPackage, root, serverEntry };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

// Each packed path's mode, read from the tar headers: a pax `path` record names
// long and UTF-8 paths. `tar -tv` would print those per locale.
async function packedEntries(
  hostPackageRoot: string,
): Promise<Record<string, string>> {
  const bytes = await packHostPackage(hostPackageRoot);
  await writeFile(join(dirname(hostPackageRoot), "packed.tgz"), bytes);
  const tar = gunzipSync(bytes);
  const entries: Record<string, string> = {};
  let paxPath: string | undefined;
  for (let offset = 0; offset < tar.length && tar[offset] !== 0;) {
    const field = (start: number, length: number) =>
      tar
        .toString("utf8", offset + start, offset + start + length)
        .replace(/\0.*/su, "");
    let sum = 8 * 0x20;
    for (let i = 0; i < 512; i++) {
      if (i < 148 || i >= 156) sum += tar[offset + i]!;
    }
    expect(parseInt(field(148, 8), 8)).toBe(sum);
    const size = parseInt(field(124, 12), 8);
    if (field(156, 1) === "x") {
      const pax = tar.toString("utf8", offset + 512, offset + 512 + size);
      paxPath = /^\d+ path=(.*)$/mu.exec(pax)?.[1];
    } else {
      const prefix = field(345, 155);
      const path = paxPath ?? (prefix ? `${prefix}/` : "") + field(0, 100);
      entries[path] = parseInt(field(100, 8), 8).toString(8);
      paxPath = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

async function packageRootFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "room-artifact-pack-"));
  roots.push(root);
  const hostPackageRoot = join(root, "host-package");
  await writeHostPackage(hostPackageRoot, "fixture\n");
  return hostPackageRoot;
}

describe("packHostPackage", () => {
  it("sets executable modes that survive Windows", async () => {
    const hostPackageRoot = await packageRootFixture();
    for (const file of ["host-daemon/dist/room-cli", "dist/room-cli.js"]) {
      await chmod(join(hostPackageRoot, file), 0o644);
    }
    expect(await packedEntries(hostPackageRoot)).toEqual({
      "package/README.md": "644",
      "package/dist/room-runtime.js": "755",
      "package/dist/room-cli.js": "755",
      "package/dist/install-locked.mjs": "644",
      "package/host-daemon/dist/room-parcel-watcher-child.mjs": "644",
      "package/host-daemon/dist/room-plugin-host-worker.mjs": "644",
      "package/host-daemon/dist/room-provider-bridge-worker.mjs": "644",
      "package/host-daemon/dist/daemon-bundle.mjs": "644",
      "package/host-daemon/dist/room-cli": "755",
      "package/host-daemon/dist/room-cli-chunks/chunk-TEST.js": "644",
      "package/package.json": "644",
    });
  });

  it.each([
    ["LICENSE", true],
    ["README.txt", true],
    ["host-daemon/dist/room-cli-chunks/secret", true],
    ["CHANGELOG.md", false],
    [".npmrc", false],
    ["dist/.NPMRC", false],
    ["dist/.git/HEAD", false],
    ["dist/node_modules/dep/index.js", false],
  ])("packs %s: %s", async (file, shipped) => {
    const hostPackageRoot = await packageRootFixture();
    await mkdir(dirname(join(hostPackageRoot, file)), { recursive: true });
    await writeFile(join(hostPackageRoot, file), file);
    expect(`package/${file}` in (await packedEntries(hostPackageRoot))).toBe(
      shipped,
    );
  });

  it.each(["dist/.npmignore", "host-daemon/dist/room-cli-chunks/.GITIGNORE"])(
    "refuses the nested ignore file %s",
    async (file) => {
      const hostPackageRoot = await packageRootFixture();
      await writeFile(join(hostPackageRoot, file), "secret\n");
      await expect(packHostPackage(hostPackageRoot)).rejects.toThrow(
        `unsupported ignore file: ${file}`,
      );
    },
  );

  it("packs long and UTF-8 paths", async () => {
    const hostPackageRoot = await packageRootFixture();
    const files = [
      `host-daemon/dist/room-cli-chunks/${"n".repeat(120)}.js`,
      `host-daemon/dist/room-cli-chunks/${"é".repeat(60)}.js`,
      `host-daemon/dist/${"d".repeat(90)}/${"e".repeat(90)}/chunk.js`,
    ];
    for (const file of files) {
      await mkdir(dirname(join(hostPackageRoot, file)), { recursive: true });
      await writeFile(join(hostPackageRoot, file), file);
    }
    const entries = await packedEntries(hostPackageRoot);
    const extracted = join(dirname(hostPackageRoot), "extracted");
    await mkdir(extracted);
    await execFileAsync("tar", [
      "-xzf",
      join(dirname(hostPackageRoot), "packed.tgz"),
      "-C",
      extracted,
    ]);
    for (const file of files) {
      expect(entries[`package/${file}`]).toBe("644");
      expect(await readFile(join(extracted, "package", file), "utf8")).toBe(
        file,
      );
    }
  });
});

describe("room-runtime artifact service (desktop packaging)", () => {
  it(
    "packs the runtime when Electron Builder omits the README",
    async () => {
      const test = await fixture("packaged");
      await rm(join(test.packageRoot, "README.md"));
      const service = createRoomAppArtifactService({
        dataDir: join(test.root, "data"),
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
      });

      await expect(service.getVersion()).resolves.toBe("1.2.3-test");
      const artifact = await service.getArtifact();
      const listing = (
        await execFileAsync("tar", ["-tzf", artifact.path])
      ).stdout.split("\n");
      expect(listing).toEqual(
        expect.arrayContaining([
          "package/package.json",
          "package/dist/room-runtime.js",
          "package/dist/room-cli.js",
          "package/dist/install-locked.mjs",
          "package/host-daemon/dist/room-cli",
          "package/host-daemon/dist/room-cli-chunks/chunk-TEST.js",
          "package/host-daemon/dist/room-parcel-watcher-child.mjs",
          "package/host-daemon/dist/room-plugin-host-worker.mjs",
          "package/host-daemon/dist/room-provider-bridge-worker.mjs",
          "package/host-daemon/dist/daemon-bundle.mjs",
        ]),
      );
      expect(listing).not.toContain("package/README.md");
      expect(listing).not.toContain("package/private.txt");
      expect(artifact.size).toBeGreaterThan(0);
      await expect(service.getArtifact()).resolves.toEqual(artifact);
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );

  it("rejects missing runtime files even when the README is absent", async () => {
    const test = await fixture("packaged");
    const runtimePath = join(
      test.packageRoot,
      "host-daemon/dist/daemon-bundle.mjs",
    );
    await rm(join(test.packageRoot, "README.md"));
    await rm(runtimePath);
    const service = createRoomAppArtifactService({
      dataDir: join(test.root, "data"),
      serverEntryUrl: pathToFileURL(test.serverEntry).href,
    });

    await expect(service.getArtifact()).rejects.toMatchObject({
      code: "ENOENT",
      path: runtimePath,
    });
  });

  it("rejects a locked tree that no longer matches room-runtime's dependencies", async () => {
    const test = await fixture("packaged");
    await writeFile(
      join(test.packageRoot, "dist/host-dependencies.json"),
      JSON.stringify({
        ...hostDependencies,
        integrity,
        dependencies: { ...hostDependencies.dependencies, "node-pty": "1.1.0" },
      }),
    );
    const service = createRoomAppArtifactService({
      dataDir: join(test.root, "data"),
      serverEntryUrl: pathToFileURL(test.serverEntry).href,
    });

    await expect(service.getArtifact()).rejects.toThrow(
      "don't lock node-pty@1.2.0-beta.15",
    );
    expect(await readdir(join(test.root, "data/install-cache"))).toEqual([]);
  });

  it("rejects a locked tree without the lock's sha512 hashes", async () => {
    const test = await fixture("packaged");
    await writeFile(
      join(test.packageRoot, "dist/host-dependencies.json"),
      JSON.stringify(hostDependencies),
    );
    const service = createRoomAppArtifactService({
      dataDir: join(test.root, "data"),
      serverEntryUrl: pathToFileURL(test.serverEntry).href,
    });

    await expect(service.getArtifact()).rejects.toThrow(
      "Expected room-runtime's host dependencies",
    );
  });

  it("propagates README copy failures other than a missing file", async () => {
    const test = await fixture("packaged");
    const readmePath = join(test.packageRoot, "README.md");
    await rm(readmePath);
    await mkdir(readmePath);
    const service = createRoomAppArtifactService({
      dataDir: join(test.root, "data"),
      serverEntryUrl: pathToFileURL(test.serverEntry).href,
    });

    await expect(service.getArtifact()).rejects.toMatchObject({
      code: expect.stringMatching(/^(EISDIR|ENOTSUP)$/u),
      path: readmePath,
    });
  });
});

describe.each(MODES)("room-runtime artifact service (%s)", (mode) => {
  it(
    "packs only the enrolled host runtime as an exact-version npm package",
    async () => {
      const test = await fixture(mode);
      const calls: Array<{
        command: string;
        args: readonly string[];
        cwd: string;
      }> = [];
      const runner: RoomAppArtifactCommandRunner = async (command, args, cwd) => {
        calls.push({ command, args, cwd });
        if (command === "pnpm") {
          await test.refreshHostPackage();
          return "built";
        }
        return (await execFileAsync(command, [...args], { cwd })).stdout;
      };
      const resolved = await resolveRoomAppPackage(
        pathToFileURL(test.serverEntry).href,
      );
      expect(resolved.root).toBe(test.packageRoot);
      expect(resolved.layout).toBe(isRepoMode(mode) ? "repo" : "packaged");
      const service = createRoomAppArtifactService({
        dataDir: join(test.root, "data"),
        commandRunner: runner,
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
      });

      const artifact = await service.getArtifact();
      await expect(service.getVersion()).resolves.toBe("1.2.3-test");
      const listing = (
        await execFileAsync("tar", ["-tzf", artifact.path])
      ).stdout.split("\n");
      expect(listing).toContain("package/package.json");
      expect(listing).toContain("package/dist/room-runtime.js");
      expect(listing).toContain("package/dist/room-cli.js");
      expect(listing).toContain("package/host-daemon/dist/daemon-bundle.mjs");
      expect(listing).toContain("package/host-daemon/dist/room-cli");
      expect(listing).not.toContain("package/private.txt");
      expect(listing.some((entry) => entry.startsWith("package/app/"))).toBe(
        false,
      );
      expect(listing.some((entry) => entry.startsWith("package/server/"))).toBe(
        false,
      );
      const packedPackageJson = JSON.parse(
        (
          await execFileAsync("tar", [
            "-xOzf",
            artifact.path,
            "package/package.json",
          ])
        ).stdout,
      );
      expect(packedPackageJson).toMatchObject({
        name: "room-runtime",
        version: "1.2.3-test",
        bin: {
          "room-cli": "dist/room-cli.js",
          "room-runtime": "dist/room-runtime.js",
        },
      });
      expect(packedPackageJson).toMatchObject({
        ...hostDependencies,
        dependencyIntegrity: integrity,
      });
      expect(listing).toContain("package/dist/install-locked.mjs");
      expect(artifact.digest).toMatch(/^[a-f0-9]{64}$/u);
      expect(artifact.path).toContain(artifact.digest);
      expect(artifact.size).toBeGreaterThan(0);
      expect(calls.filter((call) => call.command === "pnpm")).toHaveLength(
        isRepoMode(mode) ? 1 : 0,
      );
      await expect(service.getArtifact()).resolves.toEqual(artifact);
      expect(calls.filter((call) => call.command === "npm")).toHaveLength(0);
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "content-addresses rebuilds when package contents change",
    async () => {
      const test = await fixture(mode);
      const calls: Array<{ command: string }> = [];
      const runner: RoomAppArtifactCommandRunner = async (command, args, cwd) => {
        calls.push({ command });
        if (command === "pnpm") {
          await test.refreshHostPackage();
          return "built";
        }
        return (await execFileAsync(command, [...args], { cwd })).stdout;
      };
      const options = {
        dataDir: join(test.root, "data"),
        commandRunner: runner,
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
        protocolVersion: 51,
      };

      const first = await createRoomAppArtifactService(options).getArtifact();
      await writeFile(join(test.packageRoot, "README.md"), "updated\n");
      const second = await createRoomAppArtifactService(options).getArtifact();

      expect(second.path).not.toBe(first.path);
      expect(second.digest).not.toBe(first.digest);
      expect(
        (
          await execFileAsync("tar", [
            "-xOzf",
            second.path,
            "package/README.md",
          ])
        ).stdout,
      ).toBe("updated\n");
      expect(calls.filter((call) => call.command === "pnpm")).toHaveLength(
        isRepoMode(mode) ? 2 : 0,
      );
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "separates protocol cache keys without changing identical content digests",
    async () => {
      const test = await fixture(mode);
      const runner: RoomAppArtifactCommandRunner = async (command, args, cwd) => {
        if (command === "pnpm") {
          await test.refreshHostPackage();
          return "built";
        }
        return (await execFileAsync(command, [...args], { cwd })).stdout;
      };
      const baseOptions = {
        dataDir: join(test.root, "data"),
        commandRunner: runner,
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
      };

      const first = await createRoomAppArtifactService({
        ...baseOptions,
        protocolVersion: 51,
      }).getArtifact();
      const second = await createRoomAppArtifactService({
        ...baseOptions,
        protocolVersion: 52,
      }).getArtifact();

      expect(second.path).not.toBe(first.path);
      expect(second.digest).toBe(first.digest);
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "keeps the previous content-addressed artifact when a rebuild fails",
    async () => {
      const test = await fixture(mode);
      let failNextBuild = false;
      const runner: RoomAppArtifactCommandRunner = async (command, args, cwd) => {
        if (failNextBuild) throw new Error("host build exploded");
        if (command === "pnpm") {
          await test.refreshHostPackage();
          return "built";
        }
        return (await execFileAsync(command, [...args], { cwd })).stdout;
      };
      const runtimePath = join(
        test.packageRoot,
        "host-daemon/dist/daemon-bundle.mjs",
      );
      const options = {
        dataDir: join(test.root, "data"),
        commandRunner: runner,
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
        protocolVersion: 51,
      };

      const first = await createRoomAppArtifactService(options).getArtifact();
      failNextBuild = isRepoMode(mode);
      if (!isRepoMode(mode)) await rm(runtimePath);
      await writeFile(join(test.packageRoot, "README.md"), "updated\n");
      const service = createRoomAppArtifactService(options);
      await expect(service.getArtifact()).rejects.toThrow(
        isRepoMode(mode) ? "host build exploded" : "ENOENT",
      );
      expect(
        (await execFileAsync("tar", ["-xOzf", first.path, "package/README.md"]))
          .stdout,
      ).toBe("fixture\n");

      failNextBuild = false;
      await writeFile(runtimePath, "daemon-bundle.mjs");
      const second = await service.getArtifact();
      expect(second.path).not.toBe(first.path);
      expect(
        (
          await execFileAsync("tar", [
            "-xOzf",
            second.path,
            "package/README.md",
          ])
        ).stdout,
      ).toBe("updated\n");
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );

  it(
    "packs the legacy bb-app variant with package name bb-app and a bb-app bin alias",
    async () => {
      const test = await fixture(mode);
      const service = createRoomAppArtifactService({
        dataDir: join(test.root, "data"),
        commandRunner: async (command, args, cwd) => {
          if (command === "pnpm") {
            await test.refreshHostPackage();
            return "built";
          }
          return (await execFileAsync(command, [...args], { cwd })).stdout;
        },
        serverEntryUrl: pathToFileURL(test.serverEntry).href,
        protocolVersion: 51,
      });

      const primary = await service.getArtifact("room-runtime");
      const legacy = await service.getArtifact("bb-app");
      expect(legacy.digest).not.toBe(primary.digest);
      const legacyPkg = JSON.parse(
        (await execFileAsync("tar", ["-xOzf", legacy.path, "package/package.json"]))
          .stdout,
      ) as { name: string; bin: Record<string, string> };
      expect(legacyPkg.name).toBe("bb-app");
      expect(legacyPkg).toMatchObject({
        ...hostDependencies,
        dependencyIntegrity: integrity,
      });
      expect(legacyPkg.bin).toEqual({
        "bb-app": "dist/room-runtime.js",
        "room-runtime": "dist/room-runtime.js",
        "room-cli": "dist/room-cli.js",
      });
    },
    ARTIFACT_LIFECYCLE_TIMEOUT_MS,
  );
});
