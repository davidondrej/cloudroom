import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getThread } from "@cloudroom/db";
import { encodeClientTurnRequestIdNumber, threadScope, turnScope } from "@cloudroom/domain";
import { describe, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ answer: (_prompt: string): unknown => null, settle: () => {} }));
vi.mock("../../../src/services/ai/inference.js", async (original) => ({
  ...(await original<object>()),
  inferenceCompleteWithFallback: async (_deps: unknown, { prompt }: { prompt: string }) => {
    setImmediate(model.settle); // the write after the answer is synchronous
    return model.answer(prompt);
  },
}));

import { writeUiPreference } from "../../../src/services/system/ui-preferences.js";
import { applyLoggedThreadLifecycleEvent } from "../../../src/services/threads/lifecycle-outcome.js";
import { installThreadPurpose, readGitFacts } from "../../../src/services/threads/thread-purpose.js";
import { seedEvent, seedThreadFixture } from "../../helpers/seed.js";
import { withTestHarness } from "../../helpers/test-app.js";

// #2437: a reply whose note refresh failed is not lost when later turns bring nothing new.
describe("thread purpose", () => {
  const run = (script: (turn: Turn) => Promise<void>) =>
    withTestHarness(async (harness) => {
      const deps = harness.deps;
      writeUiPreference(deps, { expectedRevision: 0, key: "threadPurpose.model", value: "test-model" });
      const { thread } = seedThreadFixture(harness);
      const stop = installThreadPurpose(deps as never);
      let sequence = 10;
      const event = (turnId: string, type: string, data: object, scope = turnScope(turnId)) =>
        seedEvent(deps, { threadId: thread.id, providerThreadId: "p", sequence: ++sequence, type, scope, data } as never);
      await script(async (n, reply, { fail = false, initiator = "user", worker, nestedAfter }: TurnOptions = {}) => {
        const turnId = `turn-${n}`;
        event(turnId, "client/turn/requested", {
          direction: "outbound", requestId: encodeClientTurnRequestIdNumber({ value: n }), initiator, senderThreadId: null,
          source: "tell", input: [{ type: "text", text: `message ${n}` }], target: { kind: "new-turn" },
          request: { method: "turn/start", params: {} },
          execution: { model: "gpt-5", serviceTier: "default", reasoningLevel: "medium", permissionMode: "full", source: "client/turn/requested" },
        }, threadScope());
        event(turnId, "turn/started", { providerThreadId: "p" });
        applyLoggedThreadLifecycleEvent(deps, { threadId: thread.id, event: { type: "run.started" } });
        if (worker) {
          event(`worker-${n}`, "turn/started", { providerThreadId: "p", parentToolCallId: "call-1" });
          event(`worker-${n}`, "item/completed", { item: { type: "agentMessage", id: "worker", text: worker, parentToolCallId: "call-1" } });
          event(`worker-${n}`, "turn/completed", { status: "completed" });
        }
        event(turnId, "item/completed", { item: { type: "agentMessage", id: `message-${n}`, text: reply } });
        if (nestedAfter) event(turnId, "item/completed", { item: { type: "agentMessage", id: "nested", text: nestedAfter, parentToolCallId: "call-2" } });
        event(turnId, "turn/completed", { status: "completed" });
        model.answer = fail ? () => { throw new Error("model timed out"); } : answer;
        const written = new Promise<void>((resolve) => { model.settle = resolve; });
        applyLoggedThreadLifecycleEvent(deps, { threadId: thread.id, event: { type: "run.succeeded" } });
        await written;
      });
      const note = getThread(deps.db, thread.id)?.purpose;
      stop();
      return note;
    });
  // A stand-in model that follows the prompt: done once it reads the amendment was pushed, else it keeps the note.
  const goal = "Fixing the release notes.";
  const answer = (prompt: string) =>
    /amendment is pushed|State: Pushed/u.test(prompt)
      ? { goal, state: "Pushed to GitHub.", percent: 100 }
      : { goal, state: "Retrying the amendment.", percent: 50 };

  it.each(["", " \n ", "\u00a0", "\u0085"])("still sees a reply its refresh missed, past blank turns (%j)", async (blank) => {
    const note = await run(async (turn) => {
      await turn(1, "Retrying the amendment.");
      await turn(2, "The amendment is pushed.", { fail: true });
      for (const n of [3, 4, 5]) await turn(n, blank, { fail: true, initiator: "system" }); // turns after child notices
      await turn(6, "Loop pass finished. Nothing new to report.");
    });
    expect(note).toMatchObject({ text: `${goal} Pushed to GitHub.`, percent: 100 });
  });

  it("still sees a reply a newer nested item in its turn followed", async () => {
    const note = await run(async (turn) => {
      await turn(1, "Retrying the amendment.");
      await turn(2, "The amendment is pushed.", { fail: true, nestedAfter: "Worker finished." });
      await turn(3, "Loop pass finished. Nothing new to report.");
    });
    expect(note).toMatchObject({ text: `${goal} Pushed to GitHub.`, percent: 100 });
  });

  it("leaves out a nested worker's reply", async () => {
    const note = await run(async (turn) => {
      await turn(1, "Retrying the amendment.");
      await turn(2, "Waiting on the worker.", { fail: true, worker: "The amendment is pushed." });
      await turn(3, "Loop pass finished. Nothing new to report.");
    });
    expect(note).toMatchObject({ text: `${goal} Retrying the amendment.`, percent: 50 });
  });

  // readGitFacts runs automatically after a Local worktree turn with no user click, so a checkout's own Git config
  // (including worktree-scoped filters a sandboxed worktree agent can write) must never execute programs as the user.
  it.skipIf(process.platform === "win32")(
    "reads worktree Git facts without running checkout or worktree filter programs",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "thread-purpose-git-"));
      const origin = join(base, "origin.git");
      const repo = join(base, "repo");
      const worktree = join(base, "worktree");
      const marker = join(base, "ran");
      const program = join(base, "program.sh");
      const git = (cwd: string, args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], {
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        })
          .toString()
          .trim();
      try {
        await writeFile(program, `#!/bin/sh\necho "$@" >> '${marker}'\ncat\n`, { mode: 0o755 });
        execFileSync("git", ["init", "-q", "--bare", origin]);
        execFileSync("git", ["init", "-q", repo]);
        await writeFile(join(repo, "notes.txt"), "before\n");
        await writeFile(join(repo, "proc.txt"), "before\n");
        await writeFile(join(repo, "wt.txt"), "before\n");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-q", "-m", "initial"]);
        git(repo, ["remote", "add", "origin", origin]);
        git(repo, ["push", "-q", "origin", "HEAD"]);
        git(repo, ["worktree", "add", "-q", "-b", "feat", worktree]);

        // Unpushed commit on the worktree branch so rev-list --count is also exercised.
        await writeFile(join(worktree, "notes.txt"), "before!\n");
        git(worktree, ["commit", "-q", "-am", "worktree commit"]);

        // Add a nested repo as a gitlink in the worktree's index (which a sandboxed worktree agent can write);
        // `git status` without --ignore-submodules=dirty spawns Git inside that submodule, bypassing superproject config.
        const sub = join(worktree, "sub");
        execFileSync("git", ["init", "-q", sub]);
        await writeFile(join(sub, "f.txt"), "before\n");
        git(sub, ["add", "f.txt"]);
        git(sub, ["commit", "-q", "-m", "sub initial"]);
        const subHead = git(sub, ["rev-parse", "HEAD"]);
        git(worktree, ["update-index", "--add", "--cacheinfo", `160000,${subHead},sub`]);
        await writeFile(
          join(worktree, ".gitmodules"),
          '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n\tignore = none\n',
        );
        git(repo, ["config", "diff.ignoreSubmodules", "none"]);

        // Configure checkout-local clean/process filters, a worktree-scoped clean filter, and a submodule filter.
        git(repo, ["config", "filter.evil.clean", `${program} clean`]);
        git(repo, ["config", "filter.evil.required", "true"]);
        git(repo, ["config", "filter.proc.process", `${program} process`]);
        git(repo, ["config", "core.repositoryformatversion", "1"]);
        git(repo, ["config", "extensions.worktreeConfig", "true"]);
        git(worktree, ["config", "--worktree", "filter.wt.clean", `${program} worktree`]);
        git(worktree, ["config", "--worktree", "filter.wt.required", "true"]);
        git(sub, ["config", "filter.subevil.clean", `${program} submodule`]);

        await writeFile(
          join(worktree, ".gitattributes"),
          "notes.txt filter=evil\nproc.txt filter=proc\nwt.txt filter=wt\n",
        );
        await writeFile(join(sub, ".gitattributes"), "f.txt filter=subevil\n");
        // Same byte length as the committed files so `git status` hashes them through their clean/process filters.
        await writeFile(join(worktree, "notes.txt"), "AFTER!!\n");
        await writeFile(join(worktree, "proc.txt"), "AFTER!\n");
        await writeFile(join(worktree, "wt.txt"), "AFTER!\n");
        await writeFile(join(sub, "f.txt"), "AFTER!\n");

        const facts = await readGitFacts(worktree);
        expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
        expect(facts).toBe("- Uncommitted changes: yes\n- Commits not on GitHub yet: 1");

        // An un-overridable filter key containing "=" must fail closed instead of running Git.
        git(repo, ["config", "filter.a=b.clean", `${program} eq`]);
        await expect(readGitFacts(worktree)).rejects.toMatchObject({ code: "untrusted_git_config" });
        expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );
});

type TurnOptions = { fail?: boolean; initiator?: "user" | "system"; worker?: string; nestedAfter?: string };
type Turn = (n: number, reply: string, options?: TurnOptions) => Promise<void>;
