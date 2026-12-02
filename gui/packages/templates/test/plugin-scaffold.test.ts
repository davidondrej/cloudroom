import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_SDK_NPM_VERSION, PLUGIN_SDK_VERSION } from "@cloudroom/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolvePluginSdkLayout,
  scaffoldPlugin,
  syncPluginTypes,
} from "../src/plugin-scaffold.js";

describe("scaffoldPlugin SDK dependency", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "bb-scaffold-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("pins @cloudroom-dev/plugin-sdk exactly and vendors no declarations", async () => {
    const targetDir = join(workDir, "bb-plugin-todo");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-todo",
      roomVersion: "0.9.0",
    });

    await expect(access(join(targetDir, "types"))).rejects.toThrow();

    const tsconfig = JSON.parse(
      await readFile(join(targetDir, "tsconfig.json"), "utf8"),
    );
    expect(tsconfig.compilerOptions.paths).toEqual({ "@/*": ["./*"] });
    expect(tsconfig.compilerOptions.skipLibCheck).toBe(false);
    expect(tsconfig.include).toEqual([
      "server.ts",
      "app.tsx",
      "components",
      "lib",
      "hooks",
    ]);

    const pkg = JSON.parse(
      await readFile(join(targetDir, "package.json"), "utf8"),
    );
    expect(pkg.devDependencies["@cloudroom-dev/plugin-sdk"]).toBe(
      PLUGIN_SDK_NPM_VERSION,
    );
    expect(pkg.dependencies["@cloudroom-dev/plugin-sdk"]).toBeUndefined();
    expect(pkg.engines).toEqual({
      room: ">=0.9",
      roomPluginSdk: `>=${PLUGIN_SDK_VERSION}`,
    });
    expect(pkg.room).toMatchObject({
      name: "Todo",
      branding: { icon: "ListTodo" },
      server: "./server.ts",
      app: "./app.tsx",
    });
    expect(pkg.devDependencies["@types/react"]).toBeDefined();
    expect(pkg.dependencies.zod).toBeDefined();
    expect(pkg.devDependencies.zod).toBeUndefined();

    const readme = await readFile(join(targetDir, "README.md"), "utf8");
    expect(readme).toContain(
      "node_modules/@cloudroom-dev/plugin-sdk/bundled-types/room-plugin-sdk.d.ts",
    );
    expect(readme).toContain(
      "sync this plugin's SDK surface to the running Cloudroom",
    );
    expect(readme).not.toContain("rewrite types/");
    expect(readme).toContain("https://github.com/davidondrej/cloudroom");

    const components = JSON.parse(
      await readFile(join(targetDir, "components.json"), "utf8"),
    );
    expect(components.registries["@cloudroom"]).toBe(
      "https://www.cloudroom.dev/marketplace/registry/{name}.json",
    );
    expect(components.registries["@bb"]).toBe(
      "https://www.cloudroom.dev/marketplace/registry/{name}.json",
    );
    expect(pkg.dependencies["@radix-ui/react-slot"]).toBeUndefined();
    expect(pkg.dependencies["@radix-ui/react-checkbox"]).toBeUndefined();
    await access(join(targetDir, "components", "ui", "checkbox.tsx"));
    await access(join(targetDir, "components", "ui", "slot.tsx"));
  });

  it("writes a store overview that follows the marketplace content rules", async () => {
    const targetDir = join(workDir, "bb-plugin-todo");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-todo",
      roomVersion: "0.9.0",
    });

    const overview = await readFile(
      join(targetDir, "PLUGIN_OVERVIEW.md"),
      "utf8",
    );
    expect(overview).toContain("room-cli todo list");
    expect(overview).toMatch(/^[^#]/u);
    expect([...overview].length).toBeGreaterThan(700);
    expect([...overview].length).toBeLessThanOrEqual(4000);
    const prose = overview
      .replace(/```[\s\S]*?```/gu, "")
      .replace(/`[^`]*`/gu, "");
    expect(prose).not.toMatch(/<[A-Za-z!/?]|!\[/u);

    const readme = await readFile(join(targetDir, "README.md"), "utf8");
    expect(readme).toContain("## Store listing");
    expect(readme).toContain("The submission to the public marketplace requires the file");
  });

  it("uses the canonical id in a scoped package scaffold", async () => {
    const targetDir = join(workDir, "room-plugin-scoped");
    await scaffoldPlugin({
      targetDir,
      packageName: "@acme/room-plugin-scoped",
      roomVersion: "0.9.0",
    });

    const pkg = JSON.parse(
      await readFile(join(targetDir, "package.json"), "utf8"),
    );
    expect(pkg.name).toBe("@acme/room-plugin-scoped");
    expect(pkg.room.name).toBe("Scoped");

    const readme = await readFile(join(targetDir, "README.md"), "utf8");
    expect(readme).toContain("room-cli plugin reload scoped");
    expect(readme).toContain("room-cli plugin config scoped");

    const server = await readFile(join(targetDir, "server.ts"), "utf8");
    expect(server).toContain("room-cli plugin config scoped");
    expect(server).not.toContain("room-cli plugin config @acme/");
    expect(server).toContain('name: "scoped"');
    expect(server).toContain("room-cli scoped list");
    const app = await readFile(join(targetDir, "app.tsx"), "utf8");
    expect(app).toContain("room-cli scoped add");
    const skill = await readFile(
      join(targetDir, "skills", "example-todos", "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("room-cli scoped list");
    expect(skill).not.toContain("@acme/");
  });
});

describe("resolvePluginSdkLayout", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "bb-layout-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("reports the npm layout with its exact pin for a fresh scaffold", async () => {
    const targetDir = join(workDir, "bb-plugin-new-style");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-new-style",
      roomVersion: "0.9.0",
    });

    await expect(resolvePluginSdkLayout(targetDir)).resolves.toEqual({
      kind: "package",
      packageName: "@cloudroom-dev/plugin-sdk",
      pin: PLUGIN_SDK_NPM_VERSION,
    });
  });

  it("reports the vendored layout for a legacy plugin, which still refreshes", async () => {
    const targetDir = join(workDir, "bb-plugin-legacy");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-legacy",
      roomVersion: "0.9.0",
    });
    const pkgPath = join(targetDir, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    delete pkg.devDependencies["@cloudroom-dev/plugin-sdk"];
    delete pkg.devDependencies["@cloudroom/plugin-sdk"];
    delete pkg.devDependencies["@get-bb/plugin-sdk"];
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const tsconfigPath = join(targetDir, "tsconfig.json");
    const tsconfig = JSON.parse(await readFile(tsconfigPath, "utf8"));
    tsconfig.compilerOptions.paths = {
      "@cloudroom/plugin-sdk": ["./types/bb-plugin-sdk.d.ts"],
    };
    await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);

    await expect(resolvePluginSdkLayout(targetDir)).resolves.toEqual({
      kind: "vendored",
      packageName: null,
      pin: null,
    });

    const files = await syncPluginTypes({ rootDir: targetDir, app: false });
    expect(files).toEqual([
      { path: "types/room-plugin-sdk.d.ts", outcome: "written" },
    ]);
    const vendored = await readFile(
      join(targetDir, "types", "room-plugin-sdk.d.ts"),
      "utf8",
    );
    expect(vendored).toContain("interface RoomPluginApi");
  });

  it("stays vendored while declarations exist but the path map is gone", async () => {
    const targetDir = join(workDir, "bb-plugin-half-migrated");
    await scaffoldPlugin({
      targetDir,
      packageName: "bb-plugin-half-migrated",
      roomVersion: "0.9.0",
    });
    await syncPluginTypes({ rootDir: targetDir, app: false });

    const layout = await resolvePluginSdkLayout(targetDir);
    expect(layout.kind).toBe("vendored");
    expect(layout.pin).toBe(PLUGIN_SDK_NPM_VERSION);
  });
});
