import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./repository-upstream-preflight.mjs", import.meta.url));
const reportPath = "gui/plugins/github/report form.ts";
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "agency-upstream-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "agency");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@invalid.example");
  git("config", "commit.gpgsign", "false");
  function put(path, value) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  const commit = (message) => { git("add", "-A"); git("commit", "-m", message); };
  put(reportPath, "base\n");
  commit("base");
  git("branch", "upstream");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  return { git, commit, put, run };
}

test("reports a real conflict and leaves tracked and dirty files alone", (t) => {
  const { git, commit, put, run } = fixture(t);
  put(reportPath, "agency\n"); commit("agency report");
  git("switch", "upstream"); put(reportPath, "upstream\n"); commit("upstream report");
  git("switch", "agency"); put("scratch.txt", "not staged\n");
  const status = git("status", "--porcelain");
  const head = git("rev-parse", "HEAD");
  const result = run("agency", "upstream");
  assert.equal(result.status, 1, result.stderr);
  const x = JSON.parse(result.stdout);
  assert.deepEqual([x.ahead, x.behind, x.clean], [1, 1, false]);
  assert.deepEqual(x.conflicts, [reportPath]);
  assert.deepEqual(x.overlappingPaths, [reportPath]);
  assert.deepEqual(x.reviewPaths, [reportPath]);
  assert.equal(git("status", "--porcelain"), status);
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("flags protected upstream changes even with a clean merge", (t) => {
  const { git, commit, put, run } = fixture(t);
  git("switch", "upstream"); put("deploy/sample.yml", "upstream:\n"); commit("change deployment");
  const result = run("agency", "upstream");
  assert.equal(result.status, 0, result.stderr);
  const x = JSON.parse(result.stdout);
  assert.deepEqual([x.ahead, x.behind, x.clean], [0, 1, true]);
  assert.deepEqual(x.reviewPaths, ["deploy/sample.yml"]);
  assert.deepEqual(x.conflicts, []);
  assert.equal(run("agency", "--not-a-ref").status, 2);
});
