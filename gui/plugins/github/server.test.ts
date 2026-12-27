import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import registerGithubPlugin from "./server.js";
import { parseGithubRemote, parsePullUrl, splitExtraRepos, type CommandRunner } from "./src/gh.js";
import { GITHUB_MIGRATIONS } from "./src/store.js";

const LEGACY_MIGRATION_0_SHA256 = "9beeea87205b5295c19299c1b1d5d9828ad4a6b67534bb2098bdc9d232aab47d";

describe("github server", () => {
  it("preserves exact Migration 0 SHA-256 hash for existing database upgrades", () => {
    const hash = createHash("sha256").update(GITHUB_MIGRATIONS[0]!).digest("hex");
    expect(hash).toBe(LEGACY_MIGRATION_0_SHA256);
  });

  it("parses SSH/HTTPS remotes, PR URLs, and validates extraRepos", () => {
    expect(parseGithubRemote("git@github.com:acme/app.git")).toBe("acme/app");
    expect(parseGithubRemote("https://github.com/acme/app.git")).toBe("acme/app");
    expect(parseGithubRemote("https://gitlab.com/acme/app")).toBeNull();
    expect(parsePullUrl("https://github.com/acme/app/pull/19")).toEqual({ repo: "acme/app", number: 19 });
    expect(parsePullUrl("https://github.com/acme/app/issues/19")).toBeNull();
    expect(splitExtraRepos("acme/one, bad*, acme/ONE, foo/bar")).toEqual({
      valid: ["acme/one", "foo/bar"],
      invalid: ["bad*"],
    });
  });

  it("syncs via GraphQL (no unsupported CLI authorAssociation), links threads, and preserves remote PR context", async () => {
    const cliCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runner: CommandRunner = vi.fn(async (cmd, args) => {
      cliCalls.push({ cmd, args });
      if (cmd === "git" && args[0] === "remote") return { stdout: "git@github.com:acme/demo.git\n", stderr: "" };
      if (cmd === "gh" && args[0] === "auth") return { stdout: "Logged in", stderr: "" };
      if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                openIssues: {
                  nodes: [
                    {
                      number: 42,
                      title: "Fix login race",
                      state: "OPEN",
                      author: { login: "alice" },
                      authorAssociation: "MEMBER",
                      labels: { nodes: [{ name: "bug" }] },
                      assignees: { nodes: [{ login: "bob" }] },
                      url: "https://github.com/acme/demo/issues/42",
                      body: "Details",
                      updatedAt: "2026-11-27T10:00:00Z",
                    },
                  ],
                },
                closedIssues: { nodes: [] },
                openPrs: { nodes: [] },
                closedPrs: { nodes: [] },
                issue: { authorAssociation: "MEMBER" },
                pullRequest: { authorAssociation: "CONTRIBUTOR" },
              },
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "gh" && args[0] === "issue" && args[1] === "view") {
        expect(args.join(" ")).not.toContain("authorAssociation");
        return {
          stdout: JSON.stringify({
            number: 42,
            title: "Fix login race",
            state: "OPEN",
            author: { login: "alice" },
            body: "Details",
            labels: [{ name: "bug" }],
            assignees: [{ login: "bob" }],
            url: "https://github.com/acme/demo/issues/42",
            updatedAt: "2026-11-27T10:00:00Z",
            comments: [],
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    const spawnThread = vi.fn(async () => ({ id: "thr_gh_1" }));
    const { bb, harness } = createFakePluginHost({
      pluginId: "github",
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_1", sources: [{ path: "/repo", isDefault: true }] }]) },
        threads: {
          spawn: spawnThread,
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({ id: threadId, environmentId: "env_remote_1" })),
        },
        environments: {
          pullRequest: vi.fn(async () => ({
            outcome: "available",
            pullRequest: {
              url: "https://github.com/acme/demo/pull/77",
              number: 77,
              title: "Remote PR",
              state: "open",
              updatedAt: "2026-11-27T10:00:00Z",
            },
          })),
        },
      },
    });
    // Pre-seed legacy sync-cursor format and verify compatibility
    await bb.storage.kv.set("sync-cursor", { lastSyncedAt: "2026-11-20T00:00:00.000Z" });
    await registerGithubPlugin(bb, { runner });

    const beforeStatus = (await harness.callRpc("status", null)) as { lastSyncedAt: string | null };
    expect(beforeStatus.lastSyncedAt).toBe("2026-11-20T00:00:00.000Z");

    const synced = await harness.callRpc("refresh", null);
    expect(synced).toEqual({ repos: 1, items: 1 });
    const storedCursor = await bb.storage.kv.get<{ lastSyncedAt?: string }>("sync-cursor");
    expect(typeof storedCursor?.lastSyncedAt).toBe("string");

    const detail = (await harness.callRpc("getIssue", { repo: "acme/demo", number: 42 })) as {
      issue: { authorAssociation: string };
    };
    expect(detail.issue.authorAssociation).toBe("MEMBER");

    const spawned = await harness.callRpc("startWork", { repo: "acme/demo", number: 42 });
    expect(spawned).toEqual({ threadId: "thr_gh_1" });

    // Remote thread resolves PR through sdk.environments.pullRequest without running local git
    const prTab = (await harness.callRpc("pullForThread", { threadId: "thr_remote_pr" })) as {
      pull: { repo: string; number: number; environmentId: string | null } | null;
    };
    expect(prTab.pull).toEqual({ repo: "acme/demo", number: 77, environmentId: "env_remote_1" });

    // Stored PR link preserves thread's environmentId
    await bb.storage.kv.set("link:pr:acme/demo#88", [
      { kind: "pr", repo: "acme/demo", number: 88, threadId: "thr_linked", createdAt: "2026-11-27T10:00:00Z" },
    ]);
    const linkedTab = (await harness.callRpc("pullForThread", { threadId: "thr_linked" })) as {
      pull: { repo: string; number: number; environmentId: string | null } | null;
    };
    expect(linkedTab.pull).toEqual({ repo: "acme/demo", number: 88, environmentId: "env_remote_1" });

    // Mention resolver rejects malformed/shell-injection repository strings
    const issueMention = harness.registrations.mentionProviders.find((p) => p.id === "issue")!;
    expect(() => issueMention.resolve("acme/demo; rm -rf /#42")).toThrow(/Invalid GitHub mention id/);
    expect(() => issueMention.resolve("acme/demo#0")).toThrow(/Invalid GitHub mention id/);
    expect(() => issueMention.resolve("acme/demo#42#extra")).toThrow(/Invalid GitHub mention id/);
    expect((await issueMention.resolve("acme/demo#42")).context).toContain("gh issue view 42 -R acme/demo");

    // Ensure no gh CLI invocation passed unsupported authorAssociation in --json
    for (const c of cliCalls) {
      if (c.cmd === "gh" && c.args.includes("--json")) {
        expect(c.args.join(" ")).not.toContain("authorAssociation");
      }
    }
  });
});
