import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPluginServer,
  HOST_ZOD_SPECIFIER,
  PLUGIN_SERVER_EXTERNALS,
} from "./build-plugin-server.js";
import { resolvePluginBuildToolchain } from "./toolchain.js";

function testToolchain() {
  return resolvePluginBuildToolchain(join(tmpdir(), "bb-toolchain-unused"));
}

describe("plugin server build", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("keeps both the current and the pre-rename SDK specifier external", () => {
    expect(PLUGIN_SERVER_EXTERNALS).toContain("@cloudroom/plugin-sdk");
    expect(PLUGIN_SERVER_EXTERNALS).toContain("@bb/plugin-sdk");
  });

  it("builds a pre-rename source importing bare @bb/plugin-sdk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-server-legacy-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-legacy-sdk-fixture",
        version: "0.0.0",
        bb: {
          name: "Legacy SDK fixture",
          description: "Verifies the pre-rename SDK specifier stays external.",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(
      join(dir, "server.ts"),
      [
        'import type { RoomPluginApi } from "@bb/plugin-sdk";',
        'import { defineRpcContract } from "@bb/plugin-sdk";',
        "export default function plugin(bb: RoomPluginApi) {",
        "  void defineRpcContract;",
        "  void bb;",
        "}",
        "",
      ].join("\n"),
    );

    const { jsPath } = await buildPluginServer(
      dir,
      "0.0.0-test",
      await testToolchain(),
    );

    const bundle = await readFile(jsPath, "utf8");
    expect(bundle).toContain('from "@bb/plugin-sdk"');
  });

  it("imports the host's zod instead of bundling it, only when asked to", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-plugin-server-host-zod-"));
    tempDirs.push(dir);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-host-zod-fixture",
        version: "0.0.0",
        bb: {
          name: "Host zod fixture",
          description: "Verifies a built-in plugin shares the host's zod.",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(
      join(dir, "server.ts"),
      'import { z } from "zod";\nexport default () => z.string();\n',
    );
    const domainDir = resolve(import.meta.dirname, "../../domain");
    await mkdir(join(dir, "node_modules"));
    await symlink(
      join(domainDir, "node_modules", "zod"),
      join(dir, "node_modules", "zod"),
      "dir",
    );

    const shared = await buildPluginServer(
      dir,
      "0.0.0-test",
      await testToolchain(),
      { shareZodWith: domainDir },
    );
    const sharedBundle = await readFile(shared.jsPath, "utf8");
    expect(sharedBundle).toContain(`from "${HOST_ZOD_SPECIFIER}"`);
    expect(sharedBundle).not.toContain("zod/v4/classic/");

    const own = await buildPluginServer(dir, "0.0.0-test", await testToolchain());
    expect(await readFile(own.jsPath, "utf8")).toContain("zod/v4/classic/");
  });

  describe("SDK subpath imports", () => {
    const manifest = {
      name: "bb-plugin-server-subpath-fixture",
      version: "1.0.0",
      engines: { bb: ">=0.0" },
      bb: {
        name: "Server subpath fixture",
        description: "Imports a host contract from the SDK in server code.",
        branding: { icon: "Cpu" },
        server: "./server.ts",
      },
    };
    const serverSource = [
      'import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";',
      'import { experimental_nativeRootsHostContract } from "@cloudroom/plugin-sdk/host";',
      "export const contract = defineRpcContract(experimental_nativeRootsHostContract);",
      "export default function plugin(bb: RoomPluginApi) {",
      "  void bb;",
      "}",
      "",
    ].join("\n");

    async function writeFixture(dir: string): Promise<void> {
      await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
      await writeFile(join(dir, "server.ts"), serverSource);
    }

    it("keeps the bare specifier external and bundles the subpath from the plugin's SDK", async () => {
      const dir = await mkdtemp(join(tmpdir(), "bb-plugin-server-subpath-"));
      tempDirs.push(dir);
      await writeFixture(dir);
      await mkdir(join(dir, "node_modules", "@cloudroom"), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, "../../plugin-sdk"),
        join(dir, "node_modules", "@cloudroom", "plugin-sdk"),
        "dir",
      );

      const { jsPath } = await buildPluginServer(
        dir,
        "0.0.0-test",
        await testToolchain(),
      );

      const bundle = await readFile(jsPath, "utf8");
      expect(bundle).toContain('from "@cloudroom/plugin-sdk"');
      expect(bundle).not.toContain('"@cloudroom/plugin-sdk/host"');
      expect(bundle).toContain("resolveNativeRoots");
    });

    it("names the missing SDK dependency when the plugin has no node_modules", async () => {
      const dir = await mkdtemp(join(tmpdir(), "bb-plugin-server-no-sdk-"));
      tempDirs.push(dir);
      await writeFixture(dir);

      await expect(
        buildPluginServer(dir, "0.0.0-test", await testToolchain()),
      ).rejects.toThrow(
        '"@cloudroom/plugin-sdk/host" is not installed for this plugin (no node_modules/@cloudroom/plugin-sdk); a server entry\'s "@cloudroom/plugin-sdk/host" import is bundled from the plugin\'s own SDK install (Cloudroom serves only the bare "@cloudroom/plugin-sdk" at load time), so the plugin needs the SDK as a dependency',
      );
    });

    it("names the unbuilt SDK dist when the package is installed without it", async () => {
      const dir = await mkdtemp(
        join(tmpdir(), "bb-plugin-server-unbuilt-sdk-"),
      );
      tempDirs.push(dir);
      await writeFixture(dir);
      const sdkDir = join(dir, "node_modules", "@cloudroom", "plugin-sdk");
      await mkdir(sdkDir, { recursive: true });
      await writeFile(
        join(sdkDir, "package.json"),
        JSON.stringify({
          name: "@cloudroom/plugin-sdk",
          version: "0.0.0-test",
          type: "module",
          exports: {
            ".": { import: "./dist/index.js", default: "./dist/index.js" },
            "./host": { import: "./dist/host.js", default: "./dist/host.js" },
          },
        }),
      );

      await expect(
        buildPluginServer(dir, "0.0.0-test", await testToolchain()),
      ).rejects.toThrow(
        `"@cloudroom/plugin-sdk/host" is installed for this plugin but its dist is not built: run the SDK build (${join(await realpath(sdkDir), "dist", "host.js")} is missing)`,
      );
    });
  });
});
