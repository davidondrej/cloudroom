import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  pnpmLockedTree,
  pruneUnreferencedChunks,
  roomRuntimeHostDependencies,
} from "../../../scripts/build-utils.mjs";

describe("pruneUnreferencedChunks", () => {
  const tempDirs = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the chunks the entry reaches and removes a previous build's", async () => {
    const dist = mkdtempSync(join(tmpdir(), "bb-prune-chunks-"));
    tempDirs.push(dist);
    const chunkDir = join(dist, "bb-chunks");
    mkdirSync(chunkDir);
    const entry = join(dist, "bb");

    // The minified shapes esbuild emits: a static import with no whitespace,
    // a lazy import(), a re-export and a bare side-effect import, plus a
    // cycle between shared chunks (chunk-A <-> chunk-C).
    writeFileSync(
      entry,
      '#!/usr/bin/env node\nimport{a as U}from"./bb-chunks/chunk-A.js";U(()=>import("./bb-chunks/thread-B.js"));\n',
    );
    writeFileSync(
      join(chunkDir, "chunk-A.js"),
      'import{b}from"./chunk-C.js";export{b as a};\n',
    );
    writeFileSync(
      join(chunkDir, "thread-B.js"),
      'export * from "./chunk-A.js";\nimport"./chunk-D.js";\n',
    );
    writeFileSync(
      join(chunkDir, "chunk-C.js"),
      'import"./chunk-A.js";export var b=1;\n',
    );
    writeFileSync(join(chunkDir, "chunk-C.js.map"), "{}");
    writeFileSync(join(chunkDir, "chunk-D.js"), "export var d=1;\n");
    // Stale generation: an unreferenced command chunk and a shared chunk
    // that itself still imports a live chunk, with its sourcemap.
    writeFileSync(join(chunkDir, "thread-OLD.js"), "export var old=1;\n");
    writeFileSync(
      join(chunkDir, "chunk-STALE.js"),
      'import"./chunk-C.js";export var s=1;\n',
    );
    writeFileSync(join(chunkDir, "chunk-STALE.js.map"), "{}");

    const removed = await pruneUnreferencedChunks({ chunkDir, entry });

    expect(removed.sort()).toEqual([
      join(chunkDir, "chunk-STALE.js"),
      join(chunkDir, "chunk-STALE.js.map"),
      join(chunkDir, "thread-OLD.js"),
    ]);
    expect(readdirSync(chunkDir).sort()).toEqual([
      "chunk-A.js",
      "chunk-C.js",
      "chunk-C.js.map",
      "chunk-D.js",
      "thread-B.js",
    ]);
  });

  it("removes nothing from a clean build", async () => {
    const dist = mkdtempSync(join(tmpdir(), "bb-prune-chunks-"));
    tempDirs.push(dist);
    const chunkDir = join(dist, "bb-chunks");
    mkdirSync(chunkDir);
    const entry = join(dist, "bb");
    writeFileSync(entry, 'import"./bb-chunks/chunk-A.js";\n');
    writeFileSync(join(chunkDir, "chunk-A.js"), "export var a=1;\n");

    await expect(pruneUnreferencedChunks({ chunkDir, entry })).resolves.toEqual(
      [],
    );
    expect(readdirSync(chunkDir)).toEqual(["chunk-A.js"]);
  });

  it("refuses to prune when the entry reaches no chunk", async () => {
    const dist = mkdtempSync(join(tmpdir(), "bb-prune-chunks-"));
    tempDirs.push(dist);
    const chunkDir = join(dist, "bb-chunks");
    mkdirSync(chunkDir);
    const entry = join(dist, "bb");
    // A chunk extension the specifier regex does not recognise: every chunk
    // then looks unreferenced, and a wipe here would only surface later as
    // ERR_MODULE_NOT_FOUND from the packed `bb`.
    writeFileSync(entry, 'import{a}from"./bb-chunks/chunk-A.mjs";\n');
    writeFileSync(join(chunkDir, "chunk-A.mjs"), "export var a=1;\n");

    await expect(pruneUnreferencedChunks({ chunkDir, entry })).rejects.toThrow(
      /references no chunk/,
    );
    expect(readdirSync(chunkDir)).toEqual(["chunk-A.mjs"]);
  });
});

describe("pnpmLockedTree", () => {
  // Each snapshot's package gets a sha512 unless `unhashed` names it.
  const lockedTree = (snapshots, dependencies = { a: "1.0.0" }, unhashed) => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "room-locked-tree-"));
    const packages = [...snapshots.matchAll(/^ {2}(\S.*?):/gmu)]
      .filter(([, key]) => key !== unhashed)
      .map(
        ([, key]) =>
          `  ${key}:\n    resolution: {integrity: sha512-${key.replace(/\W/gu, "")}==}`,
      )
      .join("\n\n");
    writeFileSync(
      join(workspaceRoot, "pnpm-lock.yaml"),
      `lockfileVersion: '9.0'\n\npackages:\n\n${packages}\n\nsnapshots:\n\n${snapshots}\n`,
    );
    return pnpmLockedTree({ dependencies, workspaceRoot }).finally(() =>
      rmSync(workspaceRoot, { recursive: true, force: true }),
    );
  };

  it("lists the tree flat, with what only optional dependencies reach as optional", async () => {
    // c is first reached through a's optional dependencies, then required by @s/b.
    const snapshots = [
      "  a@1.0.0:\n    optionalDependencies:\n      a-linux: 1.0.0\n      c: 3.0.0",
      "  '@s/b@2.0.0':\n    dependencies:\n      c: 3.0.0",
      "  a-linux@1.0.0: {}",
      "  c@3.0.0:\n    dependencies:\n      e: 5.0.0\n    transitivePeerDependencies:\n      - peer",
      "  e@5.0.0: {}",
    ].join("\n\n");
    await expect(
      lockedTree(snapshots, { a: "1.0.0", "@s/b": "2.0.0" }),
    ).resolves.toEqual({
      dependencies: { "@s/b": "2.0.0", a: "1.0.0", c: "3.0.0", e: "5.0.0" },
      optionalDependencies: { "a-linux": "1.0.0" },
      integrity: {
        "@s/b": "sha512-sb200==",
        a: "sha512-a100==",
        "a-linux": "sha512-alinux100==",
        c: "sha512-c300==",
        e: "sha512-e500==",
      },
    });
  });

  it("refuses a package the lock has no sha512 for", async () => {
    await expect(
      lockedTree(
        "  a@1.0.0:\n    dependencies:\n      c: 3.0.0\n\n  c@3.0.0: {}",
        undefined,
        "c@3.0.0",
      ),
    ).rejects.toThrow(/no sha512 for c@3.0.0/);
  });

  it.each([
    [
      "two versions of one package",
      "  a@1.0.0:\n    dependencies:\n      c: 3.0.0\n      d: 1.0.0\n\n  c@3.0.0: {}\n\n  d@1.0.0:\n    dependencies:\n      c: 4.0.0\n\n  c@4.0.0: {}",
      /locks c at 3.0.0 and 4.0.0/,
    ],
    [
      "a version pnpm resolved with peers",
      "  a@1.0.0:\n    dependencies:\n      c: 3.0.0(peer@1.0.0)\n\n  c@3.0.0(peer@1.0.0): {}",
      /no registry package c@3.0.0\(peer@1.0.0\)/,
    ],
    [
      "a version the lock lacks",
      "  a@1.0.1: {}",
      /no registry package a@1.0.0/,
    ],
  ])("refuses %s", async (_, snapshots, error) => {
    await expect(lockedTree(snapshots)).rejects.toThrow(error);
  });

  it("locks room-runtime's host dependencies at their package.json versions", async () => {
    const packageRoot = join(
      dirname(fileURLToPath(import.meta.url)),
      "../../room-runtime",
    );
    const { dependencies } = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    );
    const tree = await roomRuntimeHostDependencies(packageRoot);
    for (const name of [
      "@parcel/watcher",
      "fs-native-extensions",
      "node-pty",
    ]) {
      expect(tree.dependencies[name]).toBe(dependencies[name]);
    }
  });
});
