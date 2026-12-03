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
const identityTtlMs = 10 * 60_000;
// One /user read per gh token per 10 minutes, shared by concurrent callers: every turn, terminal and live command on
// a machine host resolves credentials, and each read spent the account's REST quota (#1976). Keyed by runner so
// tests stay isolated. Only a rate-limited refresh keeps the token's last identity; any other failure (401, 403,
// malformed reply) evicts it, as on main. A failed first read is not cached. The read runs as that token
// (GH_TOKEN), so a gh account switch mid-call can't pair one account's token with another's name.
const identities = new WeakMap<
  GhRunner,
  { token: string; at: number; user: Promise<Identity> }
>();

function githubIdentity(run: GhRunner, token: string): Promise<Identity> {
  const cached = identities.get(run);
  if (cached?.token === token && Date.now() - cached.at < identityTtlMs)
    return cached.user;
  const user = run(["api", "--hostname", "github.com", "user"], token)
    .then((stdout) => identitySchema.parse(JSON.parse(stdout)))
    .catch((error: unknown) => {
      const rateLimited = /rate limit|\(HTTP 429\)/iu.test(
        String((error as { stderr?: unknown }).stderr),
      );
      if (cached?.token === token && rateLimited) return cached.user;
      if (identities.get(run)?.user === user) identities.delete(run);
      throw error;
    });
  identities.set(run, { token, at: Date.now(), user });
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
    const email =
      user.email ?? `${user.id}+${user.login}@users.noreply.github.com`;
    return [
      ...githubGitConfiguration(),
      ...Object.entries({
        GH_TOKEN: token,
        GIT_AUTHOR_NAME: user.login,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: user.login,
        GIT_COMMITTER_EMAIL: email,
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
