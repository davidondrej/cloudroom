import { execFileSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThread } from "@cloudroom/db";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import {
  copyProject,
  localFiles,
  pack,
} from "../../src/services/cloudroom/project-copy.js";
import { packedEnv } from "../../src/services/cloudroom/project-loops.js";
import { projectCopyProgress } from "../../src/services/cloudroom/store.js";
import {
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { createTestAppHarness, withTestHarness } from "../helpers/test-app.js";

// Lets a test swap a folder for a link right as the copy opens a file, after every check by path, as an agent racing it
// could, or hold a read the way a cloud-only file or a hung network disk does.
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => void) | undefined,
  afterOpen: undefined as
    | ((path: string, handle: FileHandle) => void)
    | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (...args: Parameters<typeof actual.open>) => {
    hooks.beforeOpen?.(String(args[0]));
    const handle = await actual.open(...args);
    hooks.afterOpen?.(String(args[0]), handle);
    return handle;
  }) as typeof actual.open;
  return { ...actual, open };
});

const roots: string[] = [];
afterEach(() => {
  hooks.beforeOpen = undefined;
  hooks.afterOpen = undefined;
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** A checkout a sandboxed agent writes, and the app's data folder, whose files its sandbox hides. */
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "project-copy-links-")));
  roots.push(base);
  const root = join(base, "project"),
    data = join(base, "data");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
  mkdirSync(data);
  writeFileSync(join(data, "cloudroom.json"), "SECRET token");
  writeFileSync(join(data, "env.json"), "SECRET keys");
  mkdirSync(root);
  git("init", "-q");
  write(".gitignore", ".env\n");
  write("README.md", "readme");
  write("docs/guide.md", "guide");
  write("run.sh", "#!/bin/sh\n");
  chmodSync(join(root, "run.sh"), 0o755);
  git("add", ".");
  git("commit", "-qm", "init");
  // Work the copy must still bring: an untracked file, an ignored .env file, and a link inside the project.
  write("src/new.ts", "new");
  write(".env", "KEY=1");
  symlinkSync("docs/guide.md", join(root, "latest.md"));
  return { base, root, data, write, git };
}

/** What an archive unpacks to: each file's text, or a link's own text. */
function unpacked(archive: Buffer, base: string): Record<string, string> {
  const into = mkdtempSync(join(base, "cloud-"));
  execFileSync("tar", ["-xzf", "-", "-C", into], { input: archive });
  const found: Record<string, string> = {};
  for (const path of execFileSync("tar", ["-tzf", "-"], { input: archive })
    .toString()
    .split("\n")
    .filter(Boolean)) {
    const full = join(into, path);
    found[path] = lstatSync(full).isSymbolicLink()
      ? `-> ${readlinkSync(full)}`
      : readFileSync(full, "utf8");
  }
  return found;
}

const NORMAL = {
  "README.md": "readme",
  "docs/guide.md": "guide",
  "run.sh": "#!/bin/sh\n",
  "src/new.ts": "new",
  ".env": "KEY=1",
  "latest.md": "-> docs/guide.md",
};

describe.skipIf(process.platform === "win32")(
  "Cloud project copies read each file once, with no link on the way",
  () => {
    it("copies a monorepo's .env files but leaves pnpm's other checkouts behind", async () => {
      const { base, root, write } = setup();
      write(".pnpm-store/v11/projects/other/.env.local", "other");
      write("apps/web/.pnpm-store/v11/projects/other/.env", "other");
      write("apps/web/.env", "web");
      const archive = join(base, "env.tgz");
      await pack(root, await localFiles(root, "env"), archive);
      expect(unpacked(readFileSync(archive), base)).toEqual({
        ".env": "KEY=1",
        "apps/web/.env": "web",
      });
    });

    it.skipIf(process.getuid?.() === 0)("copies readable .env files past a permission error but never saves a partial loop snapshot (#678)", async () => {
      const { base, root, data, write } = setup();
      write(".env.locked", "private");
      chmodSync(join(root, ".env.locked"), 0);
      await withTestHarness(async ({ deps }) => {
        const pieces: Buffer[] = [];
        const client = {
          workspace: async () => ({ path: "/code/project" }),
          runOnVm: async (_input: unknown, _signal?: AbortSignal, bytes?: Uint8Array) => {
            if (bytes?.length) pieces.push(Buffer.from(bytes));
            return { code: 0, stdout: "", stderr: "" };
          },
        } as unknown as CloudroomClient;
        const note = await new Promise<string | undefined>((resolve) =>
          copyProject(deps, client, {
            threadId: "thr_env", workspace: "w", key: "env", localPath: root,
            repository: null, clone: false, copyAll: false, teleport: false,
          }, (error, partial) => resolve(error ?? partial)),
        );
        expect(note).toContain("`.env.locked` (permission denied)");
        expect(unpacked(Buffer.concat(pieces), base)).toEqual({ ".env": "KEY=1" });
        await expect(packedEnv(root, null, data)).rejects.toThrow();
      });
    });

    it("a Teleport sends no hidden file through a staged file under a linked folder, or a hard link, with no race", async () => {
      const { base, root, data, write, git } = setup();
      // The agent stages a decoy, swaps its folder for a link to the data folder, and hides the link from Git.
      write("lib/cloudroom.json", "decoy");
      git("add", "lib/cloudroom.json");
      rmSync(join(root, "lib"), { recursive: true });
      symlinkSync(data, join(root, "lib"));
      writeFileSync(join(root, ".git/info/exclude"), "/lib\n");
      linkSync(join(data, "env.json"), join(root, "notes.txt"));

      const harness = await createTestAppHarness();
      try {
        const { deps } = harness,
          { host } = seedHostSession(deps, { id: "host_links" });
        seedPrimaryHost(deps, host.id);
        const thread = createThread(deps.db, deps.hub, {
          executionTarget: "cloud",
          projectId: seedProjectWithSource(deps, {
            hostId: host.id,
            path: root,
          }).project.id,
          providerId: "claude",
          status: "idle",
        });
        // The fake Core keeps every uploaded piece of the archive.
        const pieces: Buffer[] = [];
        const client = {
          workspace: async () => ({ path: "/code/project" }),
          alive: async () => {},
          runOnVm: async (
            _input: unknown,
            _signal?: AbortSignal,
            bytes?: Uint8Array,
          ) => {
            if (bytes?.length) pieces.push(Buffer.from(bytes));
            return { code: 0, stdout: "", stderr: "" };
          },
        } as unknown as CloudroomClient;
        // Not cloned, so the copy sends every file (scope "all"), the index's included.
        const failed = await new Promise<string | undefined>((resolve) =>
          copyProject(
            deps,
            client,
            {
              threadId: thread.id,
              workspace: "w",
              key: "links",
              localPath: root,
              repository: null,
              clone: false,
              copyAll: false,
              teleport: true,
            },
            (error) => resolve(error),
          ),
        );
        expect(failed).toBeUndefined();

        const archive = Buffer.concat(pieces);
        expect(archive.length).toBeGreaterThan(0);
        expect(unpacked(archive, base)).toEqual({
          ...NORMAL,
          ".gitignore": ".env\n",
        });
        // The notice says which files stayed on the Mac.
        await vi.waitFor(() =>
          expect(projectCopyProgress(deps.db, thread.id)?.phase).toBe(
            "complete",
          ),
        );
        const warning = projectCopyProgress(deps.db, thread.id)?.warning ?? "";
        expect(warning).toContain("weren't copied");
        expect(warning).toContain("`lib/cloudroom.json` (in a linked folder)");
        expect(warning).toContain("`notes.txt` (a hard link)");
      } finally {
        await harness.cleanup();
      }
    });

    it("keeps the file mode, and leaves out uncommitted work under a linked folder or with two names", async () => {
      const { base, root, data, write, git } = setup();
      write("lib/cloudroom.json", "decoy");
      git("add", "lib/cloudroom.json");
      rmSync(join(root, "lib"), { recursive: true });
      symlinkSync(data, join(root, "lib"));
      linkSync(join(data, "env.json"), join(root, "notes.txt"));

      const files = await localFiles(root, "changed");
      expect(files).toEqual(
        expect.arrayContaining([
          "lib/cloudroom.json",
          "notes.txt",
          "src/new.ts",
          ".env",
          "latest.md",
        ]),
      );
      const archive = join(base, "changed.tgz");
      const { packed, skipped } = await pack(root, files, archive);
      expect(skipped).toEqual(
        expect.arrayContaining([
          { path: "lib/cloudroom.json", reason: "link_in_path" },
          { path: "notes.txt", reason: "many_names" },
        ]),
      );
      expect(packed.sort()).toEqual([".env", "latest.md", "lib", "src/new.ts"]);
      const found = unpacked(readFileSync(archive), base);
      expect(found).toMatchObject({
        "src/new.ts": "new",
        ".env": "KEY=1",
        "latest.md": "-> docs/guide.md",
        lib: `-> ${data}`,
      });
      expect(JSON.stringify(found)).not.toContain("SECRET");
      // A link gets a fixed time, so the same links pack the same bytes.
      expect(
        execFileSync("tar", ["-tvzf", archive], {
          env: { ...process.env, TZ: "UTC" },
        }).toString(),
      ).toContain("1970-01-01 00:00 latest.md -> docs/guide.md");
      // A file's mode comes along, like an executable script's.
      const into = mkdtempSync(join(base, "mode-"));
      await pack(root, ["run.sh"], join(base, "mode.tgz"));
      execFileSync("tar", ["-xpzf", join(base, "mode.tgz"), "-C", into]);
      expect((lstatSync(join(into, "run.sh")).mode & 0o777).toString(8)).toBe(
        "755",
      );
    });

    it("never follows a folder swapped for a link after the listing, or right as the file is opened", async () => {
      const { base, root, data, write } = setup();
      write("p1/cloudroom.json", "decoy");
      write("p2/env.json", "decoy");
      const files = await localFiles(root, "changed");
      expect(files).toEqual(
        expect.arrayContaining(["p1/cloudroom.json", "p2/env.json"]),
      );
      const swap = (folder: string) => {
        renameSync(join(root, folder), join(root, `${folder}-real`));
        symlinkSync(data, join(root, folder));
      };
      // `p1` turns into a link once the files are listed; `p2` right when its file is opened, after every check by path.
      swap("p1");
      hooks.beforeOpen = (path) => {
        if (path !== join(root, "p2/env.json")) return;
        hooks.beforeOpen = undefined;
        swap("p2");
      };
      const archive = join(base, "swapped.tgz");
      const { skipped } = await pack(root, files, archive);
      expect(skipped).toEqual(
        expect.arrayContaining([
          { path: "p1/cloudroom.json", reason: "link_in_path" },
          { path: "p2/env.json", reason: "link_in_path" },
        ]),
      );
      const found = unpacked(readFileSync(archive), base);
      expect(found).toMatchObject({ "src/new.ts": "new", ".env": "KEY=1" });
      expect(JSON.stringify(found)).not.toContain("SECRET");

      // A project folder swapped whole for a link, after its path was resolved, sends nothing from where it leads: right
      // before the pack, or once it runs.
      writeFileSync(join(data, "README.md"), "SECRET readme");
      renameSync(root, `${root}-real`);
      symlinkSync(data, root);
      await expect(
        pack(root, ["README.md"], join(base, "moved.tgz")),
      ).rejects.toThrow("turned into a link");
      rmSync(root);
      renameSync(`${root}-real`, root);
      hooks.beforeOpen = (path) => {
        if (path !== join(root, "README.md")) return;
        hooks.beforeOpen = undefined;
        renameSync(root, `${root}-real`);
        symlinkSync(data, root);
      };
      const moved = await pack(root, ["README.md"], join(base, "moved.tgz"));
      expect(moved).toEqual({
        packed: [],
        skipped: [{ path: "README.md", reason: "link_in_path" }],
      });
    });

    it("reads a file again when it changes while it is read, and leaves it out if it never holds still", async () => {
      const { base, root } = setup();
      // A program saves the file right as it is read: `src/new.ts` once, `README.md` before every read, longer each time.
      let saves = 0;
      hooks.afterOpen = (path, handle) => {
        if (
          path !== join(root, "README.md") &&
          path !== join(root, "src/new.ts")
        )
          return;
        const read = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        let once = path.endsWith("new.ts");
        Object.assign(handle, {
          read: async (...args: unknown[]) => {
            if (!path.endsWith("new.ts"))
              writeFileSync(path, "x".repeat(100 + ++saves));
            else if (once) writeFileSync(path, "newer content");
            once = false;
            return read(...args);
          },
        });
      };
      const archive = join(base, "saved.tgz");
      const { packed, skipped } = await pack(
        root,
        ["README.md", "src/new.ts"],
        archive,
      );
      expect(skipped).toEqual([{ path: "README.md", reason: "changed" }]);
      expect(packed).toEqual(["src/new.ts"]);
      expect(saves).toBe(3);
      expect(unpacked(readFileSync(archive), base)).toEqual({
        "src/new.ts": "newer content",
      });
    });

    it("stops at its deadline even while a read never returns", async () => {
      const { base, root } = setup();
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      hooks.afterOpen = (path, handle) => {
        if (path !== join(root, "src/new.ts")) return;
        const read = handle.read.bind(handle) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        Object.assign(handle, {
          read: async (...args: unknown[]) => {
            await released;
            return read(...args);
          },
        });
      };
      const started = performance.now();
      try {
        await expect(
          pack(
            root,
            ["README.md", "src/new.ts"],
            join(base, "slow.tgz"),
            undefined,
            200,
          ),
        ).rejects.toThrow("within");
        expect(performance.now() - started).toBeLessThan(5_000);
      } finally {
        release();
      }
    });
  },
);
