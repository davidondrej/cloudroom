import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createAutomation, createManualRun, getAutomationRun, migrations, type Db } from "./data.js";
import { executeAgentRun } from "./run.js";

// A Local loop's --if-changed gate runs Git in the project on every tick, outside any sandbox. The checkout's own config
// is untrusted (docs/scopes/security.md, #3721): an agent or a downloaded folder can write it, so it must run nothing.
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

async function repo() {
  const folder = await mkdtemp(join(tmpdir(), "loop-if-changed-"));
  folders.push(folder);
  const path = join(folder, "project");
  execFileSync("git", ["init", "-q", path]);
  git(path, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  return { folder, path, head: git(path, "rev-parse", "HEAD") };
}

async function tick(path: string, lastSha: string) {
  const db: Db = new Database(":memory:");
  for (const migration of migrations) db.exec(migration);
  const execution = {
    mode: "agent" as const,
    prompt: "Review new commits.",
    providerId: "codex",
    model: "gpt-5",
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    environment: { type: "host", hostId: "host_a", workspace: { type: "unmanaged", path } },
    ifChanged: { lastSha },
  };
  const automation = createAutomation(db, {
    id: "auto_git",
    projectId: "proj_test",
    name: "If changed",
    enabled: true,
    trigger: { triggerType: "schedule", cron: "0 * * * *", timezone: "UTC" },
    runMode: "agent",
    execution,
    origin: "human",
    createdByThreadId: null,
    nextRunAt: 0,
  } as never);
  const { run } = createManualRun(db, { automationId: automation.id, runMode: "agent", now: 1 });
  const log = { info() {}, warn() {}, error() {} };
  await executeAgentRun({ log, realtime: { publish() {} }, sdk: {} } as never, db, {
    automation,
    run: { ...run, trigger: "schedule" },
    execution: execution as never,
    onFailure: () => {},
  });
  return getAutomationRun(db, run.id);
}

describe("Local loop --if-changed gate", () => {
  it("runs no upload pack the checkout's own config names", async () => {
    const { folder, path, head } = await repo();
    const marker = join(folder, "upload-pack-ran");
    git(path, "config", "remote.origin.url", path);
    git(path, "config", "remote.origin.uploadpack", `touch '${marker}'; git-upload-pack`);
    await tick(path, head);
    expect(existsSync(marker)).toBe(false);
  });

  it("runs no SSH command the checkout's own config names", async () => {
    const { folder, path, head } = await repo();
    const marker = join(folder, "ssh-command-ran");
    git(path, "config", "remote.origin.url", "ssh://127.0.0.1:1/project.git");
    git(path, "config", "core.sshCommand", `touch '${marker}'; false`);
    await tick(path, head);
    expect(existsSync(marker)).toBe(false);
  });

  it("still reads origin's HEAD from a plain local remote", async () => {
    const { path, head } = await repo();
    git(path, "config", "remote.origin.url", path);
    expect(await tick(path, head)).toMatchObject({ status: "skipped", skipReason: "no new commits on HEAD" });
  });
});
