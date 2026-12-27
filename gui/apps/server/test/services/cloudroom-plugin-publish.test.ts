import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { packPlugin } from "../../src/services/cloudroom/plugin-publish.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readTarEntries(tgz: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(tgz);
  const files = new Map<string, Buffer>();
  for (let at = 0; at + 512 <= tar.length;) {
    const rawName = tar
      .toString("utf8", at, at + 100)
      .replace(/\0[\s\S]*$/, "");
    if (!rawName) break;
    const prefix = tar
      .toString("utf8", at + 345, at + 500)
      .replace(/\0[\s\S]*$/, "");
    const size = parseInt(
      tar.toString("utf8", at + 124, at + 136).replace(/\0[\s\S]*$/, ""),
      8,
    );
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    if (tar[at + 156] === 48 || tar[at + 156] === 0) {
      files.set(fullName, tar.subarray(at + 512, at + 512 + size));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function createMinimalPlugin(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "room-plugin-demo", version: "1.0.0" }),
  );
  await writeFile(join(dir, "index.js"), "export default () => {};\n");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("packPlugin", () => {
  it("refuses a symlinked dist directory pointing outside the plugin root", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const secretDir = join(base, "secrets");
    const pluginDir = join(base, "plugin");
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "id_rsa"), "PRIVATE-KEY-DO-NOT-PUBLISH\n");
    await createMinimalPlugin(pluginDir);
    await symlink(secretDir, join(pluginDir, "dist"));

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });
  });

  it("refuses a nested directory symlink inside dist pointing outside the plugin root", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const secretDir = join(base, "secrets");
    const pluginDir = join(base, "plugin");
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "id_rsa"), "PRIVATE-KEY-DO-NOT-PUBLISH\n");
    await createMinimalPlugin(pluginDir);
    await mkdir(join(pluginDir, "dist"), { recursive: true });
    await writeFile(join(pluginDir, "dist", "server.js"), "export {};\n");
    await symlink(secretDir, join(pluginDir, "dist", "assets"));

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });
  });

  it("refuses a file symlink inside dist", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const secretDir = join(base, "secrets");
    const pluginDir = join(base, "plugin");
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "id_rsa"), "PRIVATE-KEY-DO-NOT-PUBLISH\n");
    await createMinimalPlugin(pluginDir);
    await mkdir(join(pluginDir, "dist"), { recursive: true });
    await symlink(
      join(secretDir, "id_rsa"),
      join(pluginDir, "dist", "leak.txt"),
    );

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });
  });

  it("refuses a symlink inside dist pointing to a gitignored file or parent inside rootDir", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const pluginDir = join(base, "plugin");
    await createMinimalPlugin(pluginDir);
    await writeFile(join(pluginDir, ".npmignore"), ".env\ndist/\n");
    await writeFile(join(pluginDir, ".env"), "SECRET_TOKEN=keep-out\n");
    await mkdir(join(pluginDir, "dist"), { recursive: true });
    await symlink(join("..", ".env"), join(pluginDir, "dist", "env.txt"));

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });

    await rm(join(pluginDir, "dist", "env.txt"));
    await symlink("..", join(pluginDir, "dist", "loop"));

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });
  });

  it("refuses unpacked files exceeding the 32 MB uncompressed tarball limit", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const pluginDir = join(base, "plugin");
    await createMinimalPlugin(pluginDir);
    await writeFile(join(pluginDir, ".npmignore"), "dist/\n");
    await mkdir(join(pluginDir, "dist"), { recursive: true });
    const hugePath = join(pluginDir, "dist", "huge.bin");
    await writeFile(hugePath, "");
    await truncate(hugePath, 33 * 1024 * 1024);

    await expect(packPlugin(pluginDir)).rejects.toMatchObject({
      status: 400,
      body: { code: "cloud_plugins" },
    });
  });

  it("packs cleanly when rootDir is reached through a symlinked parent directory", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const realParent = join(base, "real-parent");
    const linkParent = join(base, "link-parent");
    const pluginDir = join(realParent, "plugin");
    await createMinimalPlugin(pluginDir);
    await mkdir(join(pluginDir, "dist"), { recursive: true });
    await writeFile(join(pluginDir, "dist", "server.js"), "export {};\n");
    await symlink(realParent, linkParent);

    const tgz = await packPlugin(join(linkParent, "plugin"));
    const files = readTarEntries(tgz);
    expect([...files.keys()]).toEqual([
      "package/dist/server.js",
      "package/index.js",
      "package/package.json",
    ]);
  });

  it("refuses non-directory, relative, flag-like, and URL rootDir inputs", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const plainFile = join(base, "not-a-dir.tgz");
    await writeFile(plainFile, "not a directory\n");

    for (const invalid of [
      plainFile,
      join(base, "does-not-exist"),
      "relative-plugin-dir",
      "--help",
      "https://example.invalid/plugin.tgz",
    ]) {
      const error = await packPlugin(invalid).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(400);
      expect((error as ApiError).body.code).toBe("cloud_plugins");
    }
  });

  it("packs npm-selected files and real dist files deterministically while respecting .npmignore", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const pluginDir = join(base, "plugin");
    await createMinimalPlugin(pluginDir);
    await writeFile(join(pluginDir, ".npmignore"), ".env\ndist/\n");
    await writeFile(join(pluginDir, ".env"), "SECRET_TOKEN=keep-out\n");
    await mkdir(join(pluginDir, "dist", "assets"), { recursive: true });
    await writeFile(
      join(pluginDir, "dist", "server.js"),
      "export const ok = true;\n",
    );
    await writeFile(
      join(pluginDir, "dist", "assets", "icon.svg"),
      "<svg></svg>\n",
    );

    const first = await packPlugin(pluginDir);
    const second = await packPlugin(pluginDir);
    expect(first.equals(second)).toBe(true);

    const files = readTarEntries(first);
    expect([...files.keys()]).toEqual([
      "package/dist/assets/icon.svg",
      "package/dist/server.js",
      "package/index.js",
      "package/package.json",
    ]);
    expect(files.get("package/dist/server.js")?.toString("utf8")).toBe(
      "export const ok = true;\n",
    );
    expect(files.has("package/.env")).toBe(false);
  });

  it("packs a plugin folder that has no dist directory", async () => {
    const base = await makeTempDir("cloudroom-pack-plugin-");
    const pluginDir = join(base, "plugin-no-dist");
    await createMinimalPlugin(pluginDir);

    const tgz = await packPlugin(pluginDir);
    const files = readTarEntries(tgz);
    expect([...files.keys()]).toEqual([
      "package/index.js",
      "package/package.json",
    ]);
  });
});
