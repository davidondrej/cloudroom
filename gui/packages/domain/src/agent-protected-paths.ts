/**
 * Names that a Manual, Auto, or Plan agent's sandbox never lets it write, at any depth of its folder, because
 * programs outside the sandbox read them and run what they say: Git's folder (its config, hooks, and a worktree's or
 * submodule's `.git` pointer file), agent and editor settings, and files Git, shells, ripgrep, and MCP clients read.
 * Mirrors Claude Code's sandbox (sandbox-runtime's dangerous files and folders, plus `.git/config` and `.git/hooks`)
 * and Codex's read-only `.git`, `.codex`, and `.agents`, as whole folders. Cloudroom code that writes into such a
 * thread's folder outside the sandbox, like `room-cli gpu pull`, must leave these out, or it does what the sandbox
 * forbids. Settings can also sit under other names (`.git` holding `gitdir: ./.bare`, or `.git/hooks -> ../githooks`),
 * and the sandboxes protect those places too: such code must resolve them itself.
 */
export const AGENT_PROTECTED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".agents",
  ".claude",
  ".codex",
  ".vscode",
  ".idea",
  ".gitconfig",
  ".gitmodules",
  ".mcp.json",
  ".ripgreprc",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
]);

// Code points macOS's HFS+ ignores in names, as Git's `is_hfs_dotgit` does.
const HFS_IGNORABLE = /[‌-‏‪-‮⁪-⁯﻿]/gu;

/** One name as macOS and Windows match it: NFC, any case, no HFS+ ignorables, no NTFS stream (`:`), no trailing dots or spaces. */
function foldName(name: string): string {
  const [base = ""] = name.normalize("NFC").replace(HFS_IGNORABLE, "").toLowerCase().split(":");
  return base.replace(/[. ]+$/u, "");
}

/**
 * Whether a path relative to a thread's folder is, or lies inside, one of AGENT_PROTECTED_NAMES, in any spelling the
 * file system treats as the same name. A name with `~` and a digit counts too, since an NTFS short name like `GIT~1`
 * reaches `.git`. Same rule on every platform, like Git's `core.protectNTFS`.
 */
export function isAgentProtectedPath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/u)
    .some((name) => AGENT_PROTECTED_NAMES.has(foldName(name)) || /~\d/u.test(name));
}
