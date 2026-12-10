import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import { z } from "zod";

const exec = promisify(execFile);

const githubCredentialHelper =
  '!f() { test "$1" = get || exit 0; protocol=; host=; while IFS= read -r line && test -n "$line"; do case "$line" in protocol=*) protocol=${line#protocol=} ;; host=*) host=${line#host=} ;; esac; done; if test "$protocol" = https && test "$host" = github.com && test -n "$GH_TOKEN"; then printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; fi; }; f';

const gitConfig = [
  ["credential.helper", ""],
  ["credential.helper", githubCredentialHelper],
  ["url.https://github.com/.insteadOf", "git@github.com:"],
  ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
] as const;

const aiCoAuthorPattern =
  "^co-authored-by:.*(claude|anthropic|cursor|codex|openai|chatgpt|copilot|gemini|aider\\.chat|devin-ai|factory-droid|windsurf|codeium)";
// Applies machine-wide: Local builds this env without a session's project path (Core scopes Cloud's hook, #811).
// Both events are needed (--no-verify/cherry-pick vs editor/reword). In bash (Git for Windows' sh), one byte-wise
// (LC_ALL=C) read of a message under 1 KB skips grep when no line starts with Co-authored-by: one shell start per
// hook instead of two processes (#1873). A NUL, 1 KB or more, a read error or another shell take the grep path.
// No $', $& or $` anywhere: tools that paste env into a JS string.replace() expand them (Astro < 7.4.6, #2529).
const stripAiCoAuthorsHook = `cloudroom_maybe_co_author() { [ -n "\${BASH_VERSION-}" ] || return 0; local LC_ALL=C m=; IFS= read -r -d '' -n 1025 m < "$1" 2>/dev/null; [ $? -eq 1 ] && [ "\${#m}" -lt 1025 ] || return 0; case "$m" in [Cc][Oo]-[Aa][Uu][Tt][Hh][Oo][Rr][Ee][Dd]-[Bb][Yy]:*|*"\n"[Cc][Oo]-[Aa][Uu][Tt][Hh][Oo][Rr][Ee][Dd]-[Bb][Yy]:*) return 0 ;; esac; return 1; }; cloudroom_strip_ai_co_authors() { cloudroom_maybe_co_author "$1" || return 0; grep -qiE '${aiCoAuthorPattern}' "$1" || return 0; t=$(mktemp) || return 0; grep -viE '${aiCoAuthorPattern}' "$1" > "$t"; [ $? -le 1 ] && cat "$t" > "$1" && echo 'Cloudroom removed AI Co-authored-by lines (turn off: room-cli settings general stripAiCoAuthorsEnabled false)' >&2; rm -f "$t"; return 0; }; cloudroom_strip_ai_co_authors`;
const stripAiCoAuthorsConfig = [
  ["hook.cloudroom-strip-ai-co-authors.command", stripAiCoAuthorsHook],
  ["hook.cloudroom-strip-ai-co-authors.event", "prepare-commit-msg"],
  ["hook.cloudroom-strip-ai-co-authors.event", "commit-msg"],
] as const;
const identitySchema = z.object({
  login: z.string().regex(/^[a-zA-Z0-9-]+$/u),
  id: z.number().int().positive(),
  email: z.email().nullable(),
});

type GhRunner = (args: string[], token?: string) => Promise<string>;
type Identity = z.infer<typeof identitySchema>;
type IdentityCacheEntry = {
  token: string;
  at: number;
  user: Promise<Identity | null>;
  resolved?: Identity;
};
const identityTtlMs = 10 * 60_000;
const transientErrorCodes = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
]);
const transientMessagePattern =
  /\b(?:rate[- ]limit|abuse detection|too many requests|bad gateway|service unavailable|internal server error|error connecting to|check your internet connection|timed?\s*out|timeout|context deadline exceeded|no such host|temporary failure in name resolution|connection\s+(?:refused|reset|aborted|closed|lost)|forcibly closed|actively refused|(?:network|host)\s+is\s+(?:unreachable|down)|unreachable network|no route to host|broken pipe|socket hang up|server sent goaway|eof|etimedout|econnreset|econnrefused|econnaborted|enotfound|eai_again|ehostunreach|enetunreach|enetdown|epipe)\b|\b(?:dial|proxyconnect|read|write)\s+tcp[46]?\b|\b(?:http2|stream error):/iu;

function isTransientGithubError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: unknown;
    killed?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  const stderr =
    typeof err.stderr === "string" || Buffer.isBuffer(err.stderr)
      ? String(err.stderr)
      : "";
  const message = typeof err.message === "string" ? err.message : "";
  const detail = `${stderr}\n${message}`;
  const httpStatus = /\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/iu.exec(detail)?.[1];
  if (httpStatus !== undefined) {
    const status = Number(httpStatus);
    if (status === 408 || status === 429 || (status >= 500 && status <= 599))
      return true;
    if (status === 403)
      return /\b(?:rate[- ]limit|abuse detection)\b/iu.test(detail);
    return false;
  }
  if (err.killed === true && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return true;
  if (typeof err.code === "string" && transientErrorCodes.has(err.code))
    return true;
  return transientMessagePattern.test(detail);
}

// One /user read per gh token per 10 minutes, shared by concurrent callers: every turn, terminal and live command on
// a machine host resolves credentials, and each read spent the account's REST quota (#1976). Keyed by runner so
// tests stay isolated. A transient /user failure (network, timeout, 5xx, rate limit) keeps the token's last verified
// identity or degrades to token-only without caching the failure (#4070); auth rejections (401, non-rate-limit 403)
// and malformed replies still evict and drop credentials. The read runs as that token (GH_TOKEN), so a gh account
// switch mid-call can't pair one account's token with another's name.
const identities = new WeakMap<GhRunner, IdentityCacheEntry>();

function githubIdentity(
  run: GhRunner,
  token: string,
): Promise<Identity | null> {
  const cached = identities.get(run);
  if (cached?.token === token && Date.now() - cached.at < identityTtlMs)
    return cached.user;
  const previous = cached?.token === token ? cached.resolved : undefined;
  const entry: IdentityCacheEntry = {
    token,
    at: Date.now(),
    user: Promise.resolve(null),
    ...(previous !== undefined ? { resolved: previous } : {}),
  };
  const user = run(["api", "--hostname", "github.com", "user"], token)
    .then(
      (stdout) => {
        const identity = identitySchema.parse(JSON.parse(stdout));
        entry.resolved = identity;
        return identity;
      },
      (error: unknown) => {
        if (!isTransientGithubError(error)) throw error;
        const current = identities.get(run);
        if (current?.token !== token) throw error;
        if (previous !== undefined) return previous;
        if (current.user === user) identities.delete(run);
        return null;
      },
    )
    .catch((error: unknown) => {
      if (identities.get(run)?.user === user) identities.delete(run);
      throw error;
    });
  entry.user = user;
  identities.set(run, entry);
  return user;
}

async function runGh(args: string[], token?: string): Promise<string> {
  const { stdout } = await exec("gh", args, {
    ...(token && { env: { ...process.env, GH_TOKEN: token } }),
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

function gitConfigEnvironment(
  pairs: ReadonlyArray<readonly [string, string]>,
  reason: string,
  existing: readonly HostDaemonContributedEnvEntry[] = [],
): HostDaemonContributedEnvEntry[] {
  const offset = Number(
    existing.find((entry) => entry.name === "GIT_CONFIG_COUNT")?.value ?? 0,
  );
  const configEnv: Record<string, string> = {
    GIT_CONFIG_COUNT: String(offset + pairs.length),
  };
  pairs.forEach(([key, value], index) => {
    configEnv[`GIT_CONFIG_KEY_${offset + index}`] = key;
    configEnv[`GIT_CONFIG_VALUE_${offset + index}`] = value;
  });
  return [
    ...existing.filter((entry) => entry.name !== "GIT_CONFIG_COUNT"),
    ...Object.entries(configEnv).map<HostDaemonContributedEnvEntry>(
      ([name, value]) => ({
        name,
        value,
        source: { core: "machine-git" },
        reason,
      }),
    ),
  ];
}

export function githubGitConfiguration(): HostDaemonContributedEnvEntry[] {
  return gitConfigEnvironment(gitConfig, "GitHub HTTPS authentication");
}

export function withAiCoAuthorStripping(
  entries: readonly HostDaemonContributedEnvEntry[],
): HostDaemonContributedEnvEntry[] {
  return gitConfigEnvironment(
    stripAiCoAuthorsConfig,
    "Remove AI co-author lines from commits",
    entries,
  );
}

export async function resolveGitCredentials(
  run: GhRunner = runGh,
): Promise<HostDaemonContributedEnvEntry[]> {
  try {
    const token = z
      .string()
      .trim()
      .min(1)
      .regex(/^[^\s\x00]+$/u)
      .parse(await run(["auth", "token", "--hostname", "github.com"]));
    const user = await githubIdentity(run, token);
    const identityEntries = user
      ? {
          GIT_AUTHOR_NAME: user.login,
          GIT_AUTHOR_EMAIL:
            user.email ?? `${user.id}+${user.login}@users.noreply.github.com`,
          GIT_COMMITTER_NAME: user.login,
          GIT_COMMITTER_EMAIL:
            user.email ?? `${user.id}+${user.login}@users.noreply.github.com`,
        }
      : {};
    return [
      ...githubGitConfiguration(),
      ...Object.entries({
        GH_TOKEN: token,
        ...identityEntries,
      }).map<HostDaemonContributedEnvEntry>(([name, value]) => ({
        name,
        value,
        source: { core: "machine-git" },
        reason: "GitHub credentials from the server gh login",
      })),
    ];
  } catch {
    return [];
  }
}

export async function machineGitHealth(run: GhRunner = runGh) {
  const entries = await resolveGitCredentials(run);
  return {
    status: entries.length ? ("ready" as const) : ("not configured" as const),
    statusMessage: entries.length
      ? "Generated using gh auth token --hostname github.com."
      : "gh is not logged in on the server",
  };
}
