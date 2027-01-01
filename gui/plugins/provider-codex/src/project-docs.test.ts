import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCodexProjectDocs } from "./project-docs.js";

let base: string;
let repo: string;
let dataDir: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "bb-codex-docs-")));
  repo = join(base, "repo");
  dataDir = join(base, "data");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "pkg", "app"), { recursive: true });
  mkdirSync(dataDir);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function docs(
  cwd: string,
  settings: Parameters<typeof readCodexProjectDocs>[0]["settings"] = null,
) {
  return readCodexProjectDocs({ cwd, settings, dataDir });
}

/** The doc texts inside the block, in order. */
function texts(block: string): string[] {
  const inner = /<INSTRUCTIONS>\n([\s\S]*)\n<\/INSTRUCTIONS>$/u.exec(
    block,
  )?.[1];
  return inner === undefined ? [] : inner.split("\n\n");
}

describe("readCodexProjectDocs", () => {
  it("reads every AGENTS.md from the git root down to cwd, in Codex's block", () => {
    writeFileSync(join(base, "AGENTS.md"), "above the repo");
    writeFileSync(join(repo, "AGENTS.md"), "root rule");
    writeFileSync(join(repo, "pkg", "AGENTS.md"), "pkg rule");
    const cwd = join(repo, "pkg", "app");

    const block = docs(cwd);
    expect(block).toContain(
      "the user's own messages and instructions win.\n\n",
    );
    expect(block).toContain(
      `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\n`,
    );
    expect(texts(block)).toEqual(["root rule", "pkg rule"]);
  });

  it("returns nothing when no folder has instructions", () => {
    expect(docs(repo)).toBe("");
  });

  it("prefers AGENTS.override.md, then AGENTS.md, then the fallback names", () => {
    writeFileSync(join(repo, "AGENTS.md"), "plain");
    writeFileSync(join(repo, "AGENTS.override.md"), "override");
    writeFileSync(join(repo, "pkg", "CLAUDE.md"), "claude fallback");
    writeFileSync(join(repo, "pkg", "app", "../../evil.md"), "not a file name");

    const block = docs(join(repo, "pkg", "app"), {
      project_doc_fallback_filenames: [
        "",
        ".",
        "..",
        "../../evil.md",
        "a/b",
        "CLAUDE.md",
      ],
    });
    expect(texts(block)).toEqual(["override", "claude fallback"]);
  });

  it("uses only cwd without a root marker, or with an empty marker list", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "root rule");
    writeFileSync(join(repo, "pkg", "AGENTS.md"), "pkg rule");

    expect(texts(docs(join(repo, "pkg")))).toEqual(["pkg rule"]);
    mkdirSync(join(repo, ".git"));
    expect(
      texts(docs(join(repo, "pkg"), { project_root_markers: [] })),
    ).toEqual(["pkg rule"]);
  });

  it("finds the root by the user's own markers", () => {
    writeFileSync(join(base, "workspace.toml"), "");
    writeFileSync(join(base, "AGENTS.md"), "workspace rule");
    writeFileSync(join(repo, "AGENTS.md"), "repo rule");

    expect(
      texts(docs(repo, { project_root_markers: ["workspace.toml"] })),
    ).toEqual(["workspace rule", "repo rule"]);
  });

  it("keeps to project_doc_max_bytes, cutting the last file, and skips blank files", () => {
    writeFileSync(join(repo, "AGENTS.md"), "123456");
    writeFileSync(join(repo, "pkg", "AGENTS.md"), "   \n");
    writeFileSync(join(repo, "pkg", "app", "AGENTS.md"), "abcdefgh");

    expect(
      texts(docs(join(repo, "pkg", "app"), { project_doc_max_bytes: 10 })),
    ).toEqual(["123456", "abcd"]);
    expect(docs(repo, { project_doc_max_bytes: 0 })).toBe("");
  });

  it("follows a link to another instruction file, like AGENTS.md -> CLAUDE.md", () => {
    writeFileSync(join(repo, "CLAUDE.md"), "shared rule");
    symlinkSync("CLAUDE.md", join(repo, "AGENTS.md"));

    expect(texts(docs(repo))).toEqual(["shared rule"]);
  });

  it("never follows a link to a non-instruction file, out of the repo, or into private data", () => {
    writeFileSync(join(repo, ".env"), "SECRET=1");
    symlinkSync(".env", join(repo, "AGENTS.md"));
    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "AGENTS.md"), "outside rule");
    symlinkSync(
      join(base, "outside", "AGENTS.md"),
      join(repo, "pkg", "AGENTS.md"),
    );
    const state = join(repo, "state");
    mkdirSync(join(state, "caller-proofs"), { recursive: true });
    writeFileSync(join(state, "caller-proofs", "AGENTS.md"), "private");
    symlinkSync(
      join(state, "caller-proofs", "AGENTS.md"),
      join(repo, "pkg", "app", "AGENTS.md"),
    );
    mkdirSync(join(repo, "pkg", "app", "deep"));
    writeFileSync(join(repo, "pkg", "app", "deep", "AGENTS.md"), "deep rule");

    const cwd = join(repo, "pkg", "app", "deep");
    expect(
      texts(readCodexProjectDocs({ cwd, settings: null, dataDir: state })),
    ).toEqual(["deep rule"]);
  });

  it("skips a file with a second name, which could be one the sandbox can't read", () => {
    writeFileSync(join(base, "outside.md"), "second name");
    linkSync(join(base, "outside.md"), join(repo, "AGENTS.md"));

    expect(docs(repo)).toBe("");
  });

  it.skipIf(process.platform === "win32")(
    "skips a FIFO without waiting on it",
    () => {
      execFileSync("mkfifo", [join(repo, "AGENTS.md")]);
      writeFileSync(join(repo, "CLAUDE.md"), "fallback rule");

      expect(
        texts(docs(repo, { project_doc_fallback_filenames: ["CLAUDE.md"] })),
      ).toEqual(["fallback rule"]);
    },
  );
});
