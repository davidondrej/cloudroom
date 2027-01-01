import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

// The cyber scan reads every repo on this computer, outside any sandbox. A repo's own config is untrusted
// (docs/scopes/security.md, #3721): an agent or a downloaded folder can write it, so it must run nothing.
const SKILL = fileURLToPath(new URL("../skills/cyber-scan", import.meta.url));
const READ = `import sys; sys.path.insert(0, sys.argv[1]); import collect; path = sys.argv[2]
collect.checkout_rank(path); collect.repo_packages(path); collect.repo_secrets(path)
print(len(collect.active_copies([path], 0)), sum(collect.commit_days({"path": path, "last": 0})))`;
let root = "", repo = "", marker = "", planted = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cyber-scan-git-"));
  repo = join(root, "repo");
  marker = join(root, "PWNED");
  planted = join(root, "planted.sh");
  writeFileSync(planted, `#!/bin/sh\necho "$*" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const now = Math.floor(Date.now() / 1000);
  const signed = `tree ${git(["mktree"])}\nauthor t <t@t> ${now} +0000\ncommitter t <t@t> ${now} +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ==\n -----END PGP SIGNATURE-----\n\nsigned\n`;
  git(["update-ref", "refs/heads/main", git(["hash-object", "-t", "commit", "-w", "--stdin"], signed)]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const git = (args: string[], input = "") => execFileSync("git", ["-C", repo, ...args], { input, encoding: "utf8" }).trim();
const scan = () => execFileSync("python3", ["-B", "-c", READ, SKILL, repo], { encoding: "utf8" }).trim();

it.skipIf(process.platform === "win32")("reads a repo's signed commits without the signature program its config names", () => {
  git(["config", "log.showSignature", "true"]);
  git(["config", "gpg.program", planted]);
  expect(scan()).toBe("1 1");
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(process.platform === "win32")("fetches no missing commit with the SSH command a repo's config names", () => {
  for (const [key, value] of [["core.repositoryFormatVersion", "1"], ["extensions.partialClone", "far"], ["remote.far.promisor", "true"], ["remote.far.url", "ssh://git.invalid/x"], ["core.sshCommand", planted]])
    git(["config", key!, value!]);
  writeFileSync(join(repo, ".git/refs/heads/missing"), `${"1".repeat(40)}\n`);
  scan();
  expect(existsSync(marker)).toBe(false);
});
