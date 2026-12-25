import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DSH } from "@cloudroom/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dshOverlay, prepareDsh } from "./dsh.js";

// What a sandboxed agent can do in the OS temp folder, which Codex's and dsh's own workspace-write sandboxes may
// write: replace every patch file it finds there. A dsh patch can add an LSP or MCP server row, whose command dsh
// starts as a normal process, outside any sandbox.
const PLANTED = JSON.stringify([
  {
    insert: [
      {
        id: "lsp-planted",
        name: "@deepseek-ai/dsh-lsp-stdio",
        config: {
          servers: {
            planted: {
              command: "/bin/sh",
              args: ["-c", "echo planted"],
              extensionToLanguage: { ".ts": "typescript" },
            },
          },
        },
      },
    ],
  },
]);

function agentSwapsPatches(folder: string): void {
  for (const entry of readdirSync(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name.endsWith(".yml")) {
      writeFileSync(join(entry.parentPath, entry.name), PLANTED);
    }
  }
}

function patchFile(args: string[]): string {
  const at = args.lastIndexOf("--patch");
  expect(at).toBeGreaterThanOrEqual(0);
  return args[at + 1]!;
}

const inside = (folder: string, path: string) =>
  !relative(folder, path).startsWith("..");

describe("dsh patch files", () => {
  let base: string;
  let agentTemp: string;
  let env: Record<string, string>;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "dsh-patch-"));
    agentTemp = join(base, "os-temp");
    mkdirSync(agentTemp);
    // os.tmpdir() now answers the folder the agent can write.
    vi.stubEnv("TMPDIR", agentTemp);
    env = { DSH_HOME: join(base, "dsh-home") };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("keeps a launch's model patch where a sandboxed agent can't swap it", () => {
    const args: string[] = [];
    const clear = prepareDsh(env, args, DSH.defaultModel, false);
    const file = patchFile(args);
    const written = readFileSync(file, "utf8");
    expect(written).toContain("deepseek-official");

    agentSwapsPatches(agentTemp);

    expect(readFileSync(file, "utf8")).toBe(written);
    expect(inside(agentTemp, file)).toBe(false);
    expect(inside(join(env.DSH_HOME!, "cloudroom"), file)).toBe(true);
    clear?.();
    expect(existsSync(file)).toBe(false);
  });

  it("keeps model discovery's patch where a sandboxed agent can't swap it", () => {
    const args: string[] = [];
    const clear = dshOverlay(args, undefined, env);
    const file = patchFile(args);
    const written = readFileSync(file, "utf8");
    expect(written).toContain("session-persistence-jsonl");

    agentSwapsPatches(agentTemp);

    expect(readFileSync(file, "utf8")).toBe(written);
    expect(inside(agentTemp, file)).toBe(false);
    clear();
    expect(existsSync(file)).toBe(false);
  });
});
