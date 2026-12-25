import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPackageToolResolver, resolvePackageTool } from "./npm-cli.js";

describe("resolvePackageTool", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempRoots
        .splice(0)
        .map((root) => rm(root, { recursive: true, force: true })),
    );
  });

  async function fakeNpmRoot(
    bin: Record<string, string> = {
      npm: "bin/npm-cli.js",
      npx: "bin/npx-cli.js",
    },
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "room-npm-cli-"));
    tempRoots.push(root);
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify({ name: "npm", version: "11.21.2", bin })}\n`,
    );
    for (const relative of Object.values(bin)) {
      const file = join(root, relative);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "");
    }
    return root;
  }

  it("resolves the bundled npm CLI", async () => {
    const root = await fakeNpmRoot();
    const resolve = createPackageToolResolver({
      probeBundled: () => root,
      platform: "linux",
    });

    expect(resolve("npm")).toEqual({
      command: process.execPath,
      argsPrefix: [join(root, "bin", "npm-cli.js")],
      source: "bundled",
    });
  });

  it("resolves the bundled npx CLI", async () => {
    const root = await fakeNpmRoot();
    const resolve = createPackageToolResolver({
      probeBundled: () => root,
      platform: "linux",
    });

    expect(resolve("npx")).toEqual({
      command: process.execPath,
      argsPrefix: [join(root, "bin", "npx-cli.js")],
      source: "bundled",
    });
  });

  it("falls back to the PATH command without a bundle", () => {
    const resolve = createPackageToolResolver({
      probeBundled: () => null,
      platform: "linux",
    });

    expect(resolve("npm")).toEqual({
      command: "npm",
      argsPrefix: [],
      source: "path",
    });
    expect(resolve("npx")).toEqual({
      command: "npx",
      argsPrefix: [],
      source: "path",
    });
  });

  it("uses the .cmd suffix for the Windows PATH fallback", () => {
    const resolve = createPackageToolResolver({
      probeBundled: () => null,
      platform: "win32",
    });

    expect(resolve("npm")).toEqual({
      command: "npm.cmd",
      argsPrefix: [],
      source: "path",
    });
    expect(resolve("npx")).toEqual({
      command: "npx.cmd",
      argsPrefix: [],
      source: "path",
    });
  });

  it("falls back when the bundled package has no CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "room-npm-cli-"));
    tempRoots.push(root);
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify({ name: "npm", bin: { npm: "bin/missing-cli.js" } })}\n`,
    );
    const resolve = createPackageToolResolver({
      probeBundled: () => root,
      platform: "linux",
    });

    expect(resolve("npm")).toEqual({
      command: "npm",
      argsPrefix: [],
      source: "path",
    });
  });

  it("caches the bundled probe and each tool resolution", async () => {
    const root = await fakeNpmRoot();
    let probes = 0;
    const resolve = createPackageToolResolver({
      probeBundled: () => {
        probes += 1;
        return root;
      },
      platform: "linux",
    });

    const firstNpm = resolve("npm");
    expect(resolve("npm")).toBe(firstNpm);
    resolve("npx");
    expect(probes).toBe(1);
  });

  it("finds the bundled npm in the installed workspace", () => {
    expect(resolvePackageTool("npm")).toEqual({
      command: process.execPath,
      argsPrefix: [expect.stringMatching(/[\\/]npm[\\/]bin[\\/]npm-cli\.js$/u)],
      source: "bundled",
    });
  });
});
