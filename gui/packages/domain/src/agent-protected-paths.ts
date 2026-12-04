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

// Invisible code points (Default_Ignorable_Code_Point). Linux's case-insensitive folders drop them all from names, and
// macOS's HFS+ drops some (as Git's `is_hfs_dotgit` knows).
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * One file name as the file systems Cloudroom runs on match it, so that names any of them treats as one fold the same:
 * full Unicode case folding as APFS and Linux's case-insensitive folders do it (`.vſcode` is `.vscode`, `.proﬁle` is
 * `.profile`, `µ` is `μ`), NFD, no invisible code points, and Windows' NTFS rules (no `:stream`, no trailing dots or
 * spaces). Look-alikes they keep apart stay apart: `.gıt` (dotless i) and full-width `.ｇｉｔ` are not `.git`.
 */
export function foldFileName(name: string): string {
  // Lowercase, uppercase, then lowercase again is full case folding (`ß` to `ss`, `ﬁ` to `fi`, `ſ` to `s`), checked
  // against Unicode 17's CaseFolding.txt for every code point, except two letters that get their case folding here: the
  // dotless `ı` skips the uppercase, which would make it `i`, and the final `ς` is `σ` wherever it stands.
  const folded = name
    .normalize("NFD")
    .toLowerCase()
    .replace(/[^\u0131]+/gu, (run) => run.toUpperCase())
    .toLowerCase()
    .replaceAll("\u03c2", "\u03c3")
    .replace(IGNORABLE, "")
    .normalize("NFD");
  const [base = ""] = folded.split(":");
  return base.replace(/[. ]+$/u, "");
}

/**
 * Whether a path relative to a thread's folder is, or lies inside, one of AGENT_PROTECTED_NAMES, in any spelling the
 * file system treats as the same name (foldFileName). A name with `~` and a digit counts too, since an NTFS short name
 * like `GIT~1` reaches `.git`. Same rule on every platform, like Git's `core.protectNTFS`.
 */
export function isAgentProtectedPath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/u)
    .some((name) => AGENT_PROTECTED_NAMES.has(foldFileName(name)) || /~\d/u.test(name));
}
