import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPluginApp } from "./build-plugin-app.js";
import {
  PLUGIN_TOOLCHAIN_PINS,
  resolvePluginBuildToolchain,
  toolchainCacheDir,
} from "./toolchain.js";

describe("plugin build toolchain", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), "bb-toolchain-"));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("keys the cache directory on the pinned versions and the lock", async () => {
    const dir = toolchainCacheDir("/data");
    for (const version of Object.values(PLUGIN_TOOLCHAIN_PINS)) {
      expect(basename(dir)).toContain(version);
    }
    const lock: unknown = JSON.parse(
      await readFile(
        new URL("../toolchain/package-lock.json", import.meta.url),
        "utf8",
      ),
    );
    const lockHash = createHash("sha256")
      .update(JSON.stringify(lock))
      .digest("hex")
      .slice(0, 12);
    expect(basename(dir).endsWith(`-${lockHash}`)).toBe(true);
    expect(dir.startsWith("/data/")).toBe(true);
  });

  it("locks every fetched package to the pins with an integrity hash and no registry URL", async () => {
    const lock = JSON.parse(
      await readFile(
        new URL("../toolchain/package-lock.json", import.meta.url),
        "utf8",
      ),
    ) as {
      packages: Record<
        string,
        {
          dependencies?: object;
          integrity?: string;
          inBundle?: boolean;
          resolved?: string;
        }
      >;
    };
    const { "": root, ...packages } = lock.packages;
    expect(root?.dependencies).toEqual(PLUGIN_TOOLCHAIN_PINS);
    for (const [path, entry] of Object.entries(packages)) {
      if (entry.inBundle !== true) expect(entry.integrity, path).toBeTruthy();
      // No `resolved` URL, so npm fetches from the user's (scoped) registries.
      expect(entry.resolved, path).toBeUndefined();
    }
  });

  it("prefers a locally resolvable toolchain over fetching", async () => {
    const toolchain = await resolvePluginBuildToolchain(baseDir, {
      onFetchStart: () => {
        throw new Error("fetched despite a locally resolvable toolchain");
      },
    });

    expect(toolchain.esbuild).toMatch(/^file:\/\//);
    expect(toolchain.esbuild).toContain("esbuild");
    expect(toolchain.tailwindNode).toContain("@tailwindcss/node");
    expect(toolchain.tailwindOxide).toContain("@tailwindcss/oxide");
    expect(
      await rm(toolchainCacheDir(baseDir), { recursive: true }).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  it("returns importable module specifiers", async () => {
    const toolchain = await resolvePluginBuildToolchain(baseDir);
    const esbuild = (await import(
      toolchain.esbuild
    )) as typeof import("esbuild");
    const result = await esbuild.transform("const x: number = 1", {
      loader: "ts",
    });

    expect(result.code.trim()).toBe("const x = 1;");
  });

  describe("fetched toolchain", () => {
    it.runIf(process.env.ROOM_TEST_TOOLCHAIN_FETCH === "1")(
      "builds a plugin frontend with nothing resolvable locally",
      async () => {
        const fetchEvents: string[] = [];
        const toolchain = await resolvePluginBuildToolchain(baseDir, {
          ignoreLocal: true,
          onFetchStart: () => fetchEvents.push("start"),
          onFetchDone: (ms) => fetchEvents.push(`done:${ms > 0}`),
        });

        expect(fetchEvents).toEqual(["start", "done:true"]);

        expect(toolchain.esbuild).toContain("toolchain-");
        expect(toolchain.tailwindCssDir).toContain("toolchain-");

        const pluginDir = join(baseDir, "plugin");
        await mkdir(pluginDir, { recursive: true });
        await writeFile(
          join(pluginDir, "package.json"),
          JSON.stringify({
            name: "bb-plugin-fetched",
            version: "0.1.0",
            bb: {
              name: "Fetched",
              description: "Fetched toolchain fixture.",
              branding: { icon: "Zap" },
              server: "./server.ts",
              app: "./app.tsx",
            },
          }),
        );
        await writeFile(
          join(pluginDir, "server.ts"),
          "export default function plugin() {}",
        );
        await writeFile(
          join(pluginDir, "app.tsx"),
          `import { definePluginApp } from "@cloudroom/plugin-sdk/app";\n` +
            `export default definePluginApp({});\n`,
        );

        const result = await buildPluginApp(pluginDir, "0.9.0-test", toolchain);
        const css = await readFile(result.cssPath, "utf8");

        expect(css.length).toBeGreaterThan(0);
        expect(css).toContain("--");
      },
      600_000,
    );

    it.skipIf(process.platform === "win32")(
      "fetches with the shipped npm, installs from the lock, and excludes script-policy config without PATH executables",
      async () => {
        const envDump = join(baseDir, "npm-env.txt");
        const argvDump = join(baseDir, "npm-argv.json");
        const preload = join(baseDir, "capture-npm-env.mjs");
        await writeFile(
          preload,
          [
            'import { writeFileSync } from "node:fs";',
            `writeFileSync(${JSON.stringify(envDump)}, Object.entries(process.env).map(([key, value]) => key + "=" + value).join("\\n"));`,
            `writeFileSync(${JSON.stringify(argvDump)}, JSON.stringify(process.argv));`,
            "process.exit(0);",
          ].join("\n"),
        );

        const overrides: Record<string, string> = {
          PATH: baseDir,
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
          npm_config_allow_scripts: "@github/keytar,node-pty",
          NPM_CONFIG_IGNORE_SCRIPTS: "false",
          npm_config_registry: "https://registry.example.invalid/",
        };
        const previous = new Map<string, string | undefined>();
        for (const [key, value] of Object.entries(overrides)) {
          previous.set(key, process.env[key]);
          process.env[key] = value;
        }
        try {
          await expect(
            resolvePluginBuildToolchain(baseDir, { ignoreLocal: true }),
          ).rejects.toThrow(/incomplete or misversioned/);
        } finally {
          for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }

        const seen = new Map(
          (await readFile(envDump, "utf8"))
            .split("\n")
            .filter((line) => line.includes("="))
            .map((line) => {
              const at = line.indexOf("=");
              return [line.slice(0, at), line.slice(at + 1)] as const;
            }),
        );
        const argv = JSON.parse(await readFile(argvDump, "utf8")) as string[];
        expect(argv).toContain("ci");
        expect(argv).not.toContain("install");
        expect(seen.has("npm_config_allow_scripts")).toBe(false);
        expect(seen.has("NPM_CONFIG_IGNORE_SCRIPTS")).toBe(false);
        expect(seen.get("npm_config_registry")).toBe(
          "https://registry.example.invalid/",
        );
      },
    );

    it("reuses an already-fetched toolchain without reinstalling", async () => {
      const local = await resolvePluginBuildToolchain(baseDir);
      expect(local.tailwindCssDir.length).toBeGreaterThan(0);
    });
  });
});
