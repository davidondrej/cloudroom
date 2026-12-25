// The one reading of a Git remote as a github.com repo, so a project the app shows as a GitHub repo is one the server
// treats as one: the Loops picker once showed a GitHub logo for remotes the server then refused as "not on GitHub".
// `git+ssh:` and `ssh+git:` are Git's old names for `ssh:`.
const PROTOCOLS = new Set(["https:", "http:", "ssh:", "git+ssh:", "ssh+git:", "git:"]);
// ssh.github.com is GitHub's SSH host on port 443, for networks that block port 22.
const HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const NAME = /^[A-Za-z0-9_.-]+$/;

/** `owner/name` of the github.com repo a Git remote points to, with the remote's letter case, or null for any other
 *  remote. Reads `https://`, `http://`, `ssh://`, `git://`, and `git@github.com:` remotes, with or without a user,
 *  credentials, a port, `www.`, a trailing `.git` or `/`, in any letter case. Credentials never reach the result. */
export function parseGithubRemote(remote: string | null | undefined): string | null {
  const text = remote?.trim() ?? "";
  // The URL parser drops tabs and newlines and reads `\` as `/`, so it would accept remotes Git reads differently.
  if (/[\s\\]/.test(text)) return null;
  let host: string, path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { return null; }
    if (!PROTOCOLS.has(url.protocol) || url.search || url.hash) return null;
    host = url.hostname;
    path = url.pathname;
  } else {
    // scp-like `[user@]host:path`: Git reads a remote this way only when no `/` comes before the first `:`.
    const scp = /^(?:[^@/:]+@)?([^@/:]+):(.*)$/.exec(text);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
  }
  // `ssh://` and `git://` URLs keep the host's letter case.
  if (!HOSTS.has(host.toLowerCase())) return null;
  const parts = path.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2 || !parts.every((part) => NAME.test(part) && part !== "." && part !== "..")) return null;
  return parts.join("/");
}
