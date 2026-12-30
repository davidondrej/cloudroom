// Enforces modularity and direct-import boundaries in the rewritten Cloudroom command stack.
// 1. Only host-bridge.ts in the command stack may directly import ../threads/, ../plugins/, ../system/, or ../lib/.
// 2. Every file in the command stack must exist and stay <= MAX_CODE_LINES non-comment, non-blank code lines.
// 3. Git and gh run programs that the folder's own Git config names, and agents and downloaded repos can write that config
//    (docs/scopes/security.md, #3721). So app code starts them with the guard in the call, or is in REVIEWED_GIT.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../apps/server/src/services/cloudroom", import.meta.url));
const MAX_CODE_LINES = 650;
const HOST_BRIDGE = "host-bridge.ts";
const MODULAR_FILES = [
  "commands.ts",
  "protocol.ts",
  "runtime.ts",
  "account-auth.ts",
  "status-previews.ts",
  "transfers.ts",
  "children.ts",
  "lifecycle.ts",
  "queue.ts",
  "messaging.ts",
  "stream.ts",
  "delivery.ts",
  "session-controls.ts",
];

const FORBIDDEN_IMPORT = /(?:from|import)\s*\(?\s*["']\.\.\/(?:threads|plugins|system|lib)\//g;

const GUI = fileURLToPath(new URL("..", import.meta.url));
/** Files with Git or gh starts that have no guard in the call: how many, and why the folder's config runs nothing there. */
const REVIEWED_GIT = {
  "apps/cli/src/commands/thread/worktree.ts": [2, "the user runs it, and it ends in `git worktree add`, hooks included"],
  "apps/host-daemon/src/environment-hook-scripts.ts": [1, "`cat-file` with every fetch and transport off"],
  "apps/server/src/assets/publish-site.mjs": [2, "runs only in a Cloud sandbox, as the agent"],
  "apps/server/src/services/machines/git-credentials.ts": [1, "`gh auth` and `gh api`, not in a project folder"],
  "apps/server/src/services/plugins/managed-plugin-artifacts.ts": [2, "a clone it just made: a repo can't bring its own .git/config"],
  "apps/server/src/services/plugins/update-resolver.ts": [3, "`ls-remote URL`, not in a project folder"],
  "packages/environment-provider-host/src/git.ts": [1, "the guard's own `git config`, which runs nothing"],
  "packages/host-watcher/src/workspace-status-watcher.ts": [1, "calls repoConfigSafety() first and sets the rest itself"],
  "packages/host-workspace/src/core-git.ts": [1, "`cloudroom git`: Core has its own guard"],
  "packages/host-workspace/src/git.ts": [4, "each builds its arguments with gitSafetyArgs() just above"],
  "packages/process-utils/src/index.ts": [1, "`git var` and `git --exec-path`, not in a project folder"],
  "plugins/automations/skills/cyber-scan/collect.py": [1, "the GIT settings all its Git calls use"],
  "plugins/github/src/gh.ts": [1, "`gh` with -R, not in a project folder"],
};
const GIT_START = /(?:[([]\s*|command:\s*)["'](?:git|gh)["']\s*,(?!\s*\{)|\bexec(?:Sync|Async)?\(\s*["'`](?:git|gh) /g;
const GUARDED = /gitSafetyArgs\(|ghEnv\(/;
/** These start no program from the config. */
const HARMLESS = /^[^"'`]*["'](?:git|gh)["']\s*,\s*\[?\s*(?:["']-C["']\s*,[^,]+,\s*)?["'](?:rev-parse|config|auth|api|remote["']\s*,\s*["']get-url)["']/;
/** Without --ignore-submodules, these start a Git in each submodule, under that submodule's own config. */
const GIT_COMPARE = /["'](?:status|diff(?:-index|-files)?)["']\s*,(?=[^;]{0,300}["'](?:--porcelain|--short|--name-only|--name-status|--numstat|--stat|--quiet|-z)\b)/g;
const SKIPS_SUBMODULES = /--ignore-submodules|--cached|--no-index/;

/** Count non-blank, non-comment code lines so preserving "why" comments never trips the file cap. */
function countCodeLines(source) {
  let codeLines = 0;
  let inBlockComment = false;
  for (const raw of source.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlockComment = false;
      line = line.slice(end + 2).trim();
      if (!line) continue;
    }
    while (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end === -1) {
        inBlockComment = true;
        line = "";
        break;
      }
      line = line.slice(end + 2).trim();
    }
    if (!line || line.startsWith("//")) continue;
    codeLines++;
  }
  return codeLines;
}

const errors = [];
const allFiles = [HOST_BRIDGE, ...MODULAR_FILES];

for (const name of allFiles) {
  const file = join(DIR, name);
  if (!existsSync(file)) {
    errors.push(`${file}: expected Cloudroom command-stack file is missing`);
    continue;
  }
  const text = readFileSync(file, "utf8");
  const codeLines = countCodeLines(text);
  if (codeLines > MAX_CODE_LINES) {
    errors.push(`${file}: ${codeLines} code lines exceeds max ${MAX_CODE_LINES} (split into smaller modules instead of growing a god file)`);
  }
  if (name === HOST_BRIDGE) continue;
  for (const match of text.matchAll(FORBIDDEN_IMPORT)) {
    const line = text.slice(0, match.index).split("\n").length;
    errors.push(`${file}:${line}: forbidden host-internal import (${match[0].trim()}). Route host access through host-bridge.ts.`);
  }
}

const sources = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "apps", "packages", "plugins"], { cwd: GUI, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n")
  .filter((file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file) && !/(?:^|\/)(?:tests?|fixtures|scripts)\/|\.(?:test|stories)\.|\/test_/.test(file) && existsSync(join(GUI, file)));
for (const file of new Set([...sources, ...Object.keys(REVIEWED_GIT)])) {
  const text = sources.includes(file) ? readFileSync(join(GUI, file), "utf8") : "";
  const after = (match, length) => text.slice(match.index, match.index + length);
  const lines = [
    ...[...text.matchAll(GIT_START)].filter((match) => !GUARDED.test(after(match, 400)) && !HARMLESS.test(after(match, 400))),
    ...[...text.matchAll(GIT_COMPARE)].filter((match) => !SKIPS_SUBMODULES.test(after(match, 500))),
  ].map((match) => text.slice(0, match.index).split("\n").length);
  const reviewed = REVIEWED_GIT[file]?.[0] ?? 0;
  if (lines.length !== reviewed)
    errors.push(`${file}: ${lines.length} unguarded Git or gh starts${lines.length ? ` (line ${lines.join(", ")})` : ""}, ${reviewed} reviewed. A project folder's own Git config can make them run a program: use runGit(), or gitSafetyArgs() with repoConfigSafety()'s env, and --ignore-submodules=dirty for a status or diff. If the folder's config can't matter there, update REVIEWED_GIT in this script with the reason.`);
}

if (errors.length > 0) {
  for (const err of errors) console.error(err);
  process.exit(1);
}
console.log(`cloudroom boundary: ${allFiles.length} command-stack files verified (${MODULAR_FILES.length} guarded against host-internal imports, 0 leaks, all <= ${MAX_CODE_LINES} code lines)`);
console.log(`git guard: ${sources.length} files checked, ${Object.keys(REVIEWED_GIT).length} with reviewed Git or gh starts`);
