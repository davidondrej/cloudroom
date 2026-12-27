import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const GH_EXEC_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER_BYTES = 1024 * 1024;
const IDENTITY_CACHE_TTL_MS = 10 * 60_000;

const GITHUB_HTTPS_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || exit 0; protocol=; host=; while IFS= read -r line && test -n "$line"; do case "$line" in protocol=*) protocol=${line#protocol=} ;; host=*) host=${line#host=} ;; esac; done; if test "$protocol" = https && test "$host" = github.com && test -n "$GH_TOKEN"; then printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; fi; }; f';

const GITHUB_GIT_CONFIG_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["credential.helper", ""],
  ["credential.helper", GITHUB_HTTPS_CREDENTIAL_HELPER],
  ["url.https://github.com/.insteadOf", "git@github.com:"],
  ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
];

const AI_COAUTHOR_REGEX =
  "^co-authored-by:.*(claude|anthropic|cursor|codex|openai|chatgpt|copilot|gemini|aider\\.chat|devin-ai|factory-droid|windsurf|codeium)";

// Applies machine-wide: Local builds this env without a session's project path (Core scopes Cloud's hook, #811).
// Both events are needed (--no-verify/cherry-pick vs editor/reword). In bash (Git for Windows' sh), one byte-wise
// (LC_ALL=C) read of a message under 1 KB skips grep when no line starts with Co-authored-by: one shell start per
// hook instead of two processes (#1873). A NUL, 1 KB or more, a read error or another shell take the grep path.
// No $', $& or $` anywhere: tools that paste env into a JS string.replace() expand them (Astro < 7.4.6, #2529).
const STRIP_AI_COAUTHORS_HOOK = `cloudroom_maybe_co_author() { [ -n "\${BASH_VERSION-}" ] || return 0; local LC_ALL=C m=; IFS= read -r -d '' -n 1025 m < "$1" 2>/dev/null; [ $? -eq 1 ] && [ "\${#m}" -lt 1025 ] || return 0; case "$m" in [Cc][Oo]-[Aa][Uu][Tt][Hh][Oo][Rr][Ee][Dd]-[Bb][Yy]:*|*"\n"[Cc][Oo]-[Aa][Uu][Tt][Hh][Oo][Rr][Ee][Dd]-[Bb][Yy]:*) return 0 ;; esac; return 1; }; cloudroom_strip_ai_co_authors() { cloudroom_maybe_co_author "$1" || return 0; grep -qiE '${AI_COAUTHOR_REGEX}' "$1" || return 0; t=$(mktemp) || return 0; grep -viE '${AI_COAUTHOR_REGEX}' "$1" > "$t"; [ $? -le 1 ] && cat "$t" > "$1" && echo 'Cloudroom removed AI Co-authored-by lines (turn off: room-cli settings general stripAiCoAuthorsEnabled false)' >&2; rm -f "$t"; return 0; }; cloudroom_strip_ai_co_authors`;

const STRIP_AI_COAUTHORS_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["hook.cloudroom-strip-ai-co-authors.command", STRIP_AI_COAUTHORS_HOOK],
  ["hook.cloudroom-strip-ai-co-authors.event", "prepare-commit-msg"],
  ["hook.cloudroom-strip-ai-co-authors.event", "commit-msg"],
];

const ghTokenSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\s\x00]+$/u);

const githubUserSchema = z.object({
  login: z.string().regex(/^[a-zA-Z0-9-]+$/u),
  id: z.number().int().positive(),
  email: z.email().nullable(),
});

type GhCommandRunner = (args: string[], token?: string) => Promise<string>;
type GithubUserIdentity = z.infer<typeof githubUserSchema>;

interface CachedIdentityState {
  token: string;
  fetchedAt: number;
  inFlight: Promise<GithubUserIdentity | null>;
  lastVerified?: GithubUserIdentity;
}

const TRANSIENT_SYSCALL_CODES = new Set([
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

const HTTP_STATUS_PATTERN = /\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/iu;
const RATE_LIMIT_PATTERN = /\b(?:rate[- ]limit|abuse detection)\b/iu;
const TRANSIENT_DETAIL_PATTERN =
  /\b(?:rate[- ]limit|abuse detection|too many requests|bad gateway|service unavailable|internal server error|error connecting to|check your internet connection|timed?\s*out|timeout|context deadline exceeded|no such host|temporary failure in name resolution|connection\s+(?:refused|reset|aborted|closed|lost)|forcibly closed|actively refused|(?:network|host)\s+is\s+(?:unreachable|down)|unreachable network|no route to host|broken pipe|socket hang up|server sent goaway|eof|etimedout|econnreset|econnrefused|econnaborted|enotfound|eai_again|ehostunreach|enetunreach|enetdown|epipe)\b|\b(?:dial|proxyconnect|read|write)\s+tcp[46]?\b|\b(?:http2|stream error):/iu;

// One /user read per gh token per 10 minutes, shared by concurrent callers: every turn, terminal and live command on
// a machine host resolves credentials, and each read spent the account's REST quota (#1976). Keyed by runner so
// tests stay isolated. A transient /user failure (network, timeout, 5xx, rate limit) keeps the token's last verified
// identity or degrades to token-only without caching the failure (#4070); auth rejections (401, non-rate-limit 403)
// and malformed replies still evict and drop credentials. The read runs as that token (GH_TOKEN), so a gh account
// switch mid-call can't pair one account's token with another's name.
const identityCacheByRunner = new WeakMap<
  GhCommandRunner,
  CachedIdentityState
>();

function extractErrorDetail(error: unknown): {
  code?: string;
  killed?: boolean;
  detail: string;
} {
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
  return {
    ...(typeof err.code === "string" ? { code: err.code } : {}),
    ...(typeof err.killed === "boolean" ? { killed: err.killed } : {}),
    detail: `${stderr}\n${message}`,
  };
}

function isTransientGithubApiFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const { code, killed, detail } = extractErrorDetail(error);
  const statusMatch = HTTP_STATUS_PATTERN.exec(detail)?.[1];
  if (statusMatch !== undefined) {
    const status = Number(statusMatch);
    if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
      return true;
    }
    return status === 403 && RATE_LIMIT_PATTERN.test(detail);
  }
  if (killed === true && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return true;
  }
  if (code !== undefined && TRANSIENT_SYSCALL_CODES.has(code)) {
    return true;
  }
  return TRANSIENT_DETAIL_PATTERN.test(detail);
}

function fetchGithubIdentityCached(
  runner: GhCommandRunner,
  token: string,
): Promise<GithubUserIdentity | null> {
  const existing = identityCacheByRunner.get(runner);
  if (
    existing !== undefined &&
    existing.token === token &&
    Date.now() - existing.fetchedAt < IDENTITY_CACHE_TTL_MS
  ) {
    return existing.inFlight;
  }

  const priorVerified =
    existing?.token === token ? existing.lastVerified : undefined;

  const state: CachedIdentityState = {
    token,
    fetchedAt: Date.now(),
    inFlight: Promise.resolve(null),
    ...(priorVerified !== undefined ? { lastVerified: priorVerified } : {}),
  };

  const request = runner(["api", "--hostname", "github.com", "user"], token)
    .then(
      (stdout) => {
        const parsed = githubUserSchema.parse(JSON.parse(stdout));
        state.lastVerified = parsed;
        return parsed;
      },
      (err: unknown) => {
        if (!isTransientGithubApiFailure(err)) {
          throw err;
        }
        const active = identityCacheByRunner.get(runner);
        if (active?.token !== token) {
          throw err;
        }
        if (priorVerified !== undefined) {
          return priorVerified;
        }
        if (active.inFlight === request) {
          identityCacheByRunner.delete(runner);
        }
        return null;
      },
    )
    .catch((err: unknown) => {
      if (identityCacheByRunner.get(runner)?.inFlight === request) {
        identityCacheByRunner.delete(runner);
      }
      throw err;
    });

  state.inFlight = request;
  identityCacheByRunner.set(runner, state);
  return request;
}

async function execGhCommand(args: string[], token?: string): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    ...(token ? { env: { ...process.env, GH_TOKEN: token } } : {}),
    timeout: GH_EXEC_TIMEOUT_MS,
    maxBuffer: GH_MAX_BUFFER_BYTES,
    windowsHide: true,
  });
  return stdout;
}

function appendGitConfigEnvEntries(
  pairs: ReadonlyArray<readonly [string, string]>,
  reason: string,
  base: readonly HostDaemonContributedEnvEntry[] = [],
): HostDaemonContributedEnvEntry[] {
  const existingCount = Number(
    base.find((entry) => entry.name === "GIT_CONFIG_COUNT")?.value ?? 0,
  );
  const preserved = base.filter((entry) => entry.name !== "GIT_CONFIG_COUNT");
  const added: HostDaemonContributedEnvEntry[] = [
    {
      name: "GIT_CONFIG_COUNT",
      value: String(existingCount + pairs.length),
      source: { core: "machine-git" },
      reason,
    },
  ];
  for (let i = 0; i < pairs.length; i += 1) {
    const [key, value] = pairs[i]!;
    const slot = existingCount + i;
    added.push(
      {
        name: `GIT_CONFIG_KEY_${slot}`,
        value: key,
        source: { core: "machine-git" },
        reason,
      },
      {
        name: `GIT_CONFIG_VALUE_${slot}`,
        value,
        source: { core: "machine-git" },
        reason,
      },
    );
  }
  return [...preserved, ...added];
}

export function githubGitConfiguration(): HostDaemonContributedEnvEntry[] {
  return appendGitConfigEnvEntries(
    GITHUB_GIT_CONFIG_PAIRS,
    "GitHub HTTPS authentication",
  );
}

export function withAiCoAuthorStripping(
  entries: readonly HostDaemonContributedEnvEntry[],
): HostDaemonContributedEnvEntry[] {
  return appendGitConfigEnvEntries(
    STRIP_AI_COAUTHORS_PAIRS,
    "Remove AI co-author lines from commits",
    entries,
  );
}

export async function resolveGitCredentials(
  run: GhCommandRunner = execGhCommand,
): Promise<HostDaemonContributedEnvEntry[]> {
  try {
    const rawToken = await run(["auth", "token", "--hostname", "github.com"]);
    const token = ghTokenSchema.parse(rawToken);
    const identity = await fetchGithubIdentityCached(run, token);

    const vars: Array<[string, string]> = [["GH_TOKEN", token]];
    if (identity !== null) {
      const email =
        identity.email ??
        `${identity.id}+${identity.login}@users.noreply.github.com`;
      vars.push(
        ["GIT_AUTHOR_NAME", identity.login],
        ["GIT_AUTHOR_EMAIL", email],
        ["GIT_COMMITTER_NAME", identity.login],
        ["GIT_COMMITTER_EMAIL", email],
      );
    }

    const credEntries: HostDaemonContributedEnvEntry[] = vars.map(
      ([name, value]) => ({
        name,
        value,
        source: { core: "machine-git" },
        reason: "GitHub credentials from the server gh login",
      }),
    );
    return [...githubGitConfiguration(), ...credEntries];
  } catch {
    return [];
  }
}

export async function machineGitHealth(run: GhCommandRunner = execGhCommand) {
  const resolved = await resolveGitCredentials(run);
  if (resolved.length > 0) {
    return {
      status: "ready" as const,
      statusMessage: "Generated using gh auth token --hostname github.com.",
    };
  }
  return {
    status: "not configured" as const,
    statusMessage: "gh is not logged in on the server",
  };
}
