import { mergeHostAndProviderEnvironment } from "../hosts/host-environment.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveGitCredentials,
  machineGitHealth,
  withAiCoAuthorStripping,
} from "./git-credentials.js";

const exec = promisify(execFile);
const [gitMajor = 0, gitMinor = 0] = execFileSync("git", ["version"], {
  encoding: "utf8",
})
  .match(/\d+/gu)!
  .map(Number);
const gitHasConfigHooks = gitMajor > 2 || (gitMajor === 2 && gitMinor >= 54);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function gh(email: string | null = null) {
  return vi.fn(async (args: string[]) =>
    args[0] === "auth"
      ? "test-private-token\n"
      : JSON.stringify({ login: "octocat", id: 123, email }),
  );
}

async function gitEnv(
  entries: Awaited<ReturnType<typeof resolveGitCredentials>> | null = null,
) {
  const home = await mkdtemp(join(tmpdir(), "bb-git-env-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  entries ??= await resolveGitCredentials(gh());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const entry of entries) {
    if (typeof entry.value !== "string") throw new Error("Unresolved entry");
    env[entry.name] = entry.value;
  }
  return { home, env };
}

function fill(
  env: NodeJS.ProcessEnv,
  input: string,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["credential", "fill"], { env });
    let stdout = "";
    child.stdout.on("data", (value: Buffer) => {
      stdout += value.toString();
    });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

describe("machine Git environment", () => {
  it.skipIf(!gitHasConfigHooks)(
    "strips AI co-author lines from commits and keeps human ones",
    async () => {
      const { home, env } = await gitEnv(
        withAiCoAuthorStripping(await resolveGitCredentials(gh())),
      );
      const repo = join(home, "repo");
      await exec("git", ["init", "-q", repo], { env });
      await writeFile(join(repo, "file.txt"), "content\n");
      await exec("git", ["add", "file.txt"], { cwd: repo, env });
      const commit = await exec(
        "git",
        [
          "commit",
          "-q",
          "--no-verify",
          "-m",
          "Add file",
          "-m",
          [
            "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
            "Co-authored-by: Cursor <cursoragent@cursor.com>",
            "Co-authored-by: Ada Lovelace <ada@example.com>",
          ].join("\n"),
        ],
        { cwd: repo, env },
      );
      const { stdout } = await exec("git", ["log", "-1", "--format=%B"], {
        cwd: repo,
        env,
      });
      expect(stdout.trim()).toBe(
        "Add file\n\nCo-authored-by: Ada Lovelace <ada@example.com>",
      );
      expect(commit.stderr).toBe(
        "Cloudroom removed AI Co-authored-by lines (turn off: room-cli settings general stripAiCoAuthorsEnabled false)\n",
      );
      const human = await exec(
        "git",
        ["commit", "-q", "--allow-empty", "-m", "Human only"],
        { cwd: repo, env },
      );
      expect(human.stderr).toBe("");
    },
  );

  it.skipIf(!gitHasConfigHooks)(
    "strips AI co-authors after a legacy-encoded line and after a 1 MiB line",
    async () => {
      const { home, env } = await gitEnv(withAiCoAuthorStripping([]));
      env.LC_ALL = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
      const repo = join(home, "repo");
      await exec("git", ["init", "-q", repo], { env });
      const trailer = "Co-authored-by: Claude <noreply@anthropic.com>\n";
      for (const body of [
        Buffer.from([0x63, 0x61, 0x66, 0xe9]),
        "a".repeat(1 << 20),
      ]) {
        const file = join(home, "message.txt");
        await writeFile(
          file,
          Buffer.concat([
            Buffer.from("x\n\n"),
            Buffer.from(body),
            Buffer.from(`\n${trailer}`),
          ]),
        );
        const started = Date.now();
        await exec("git", ["commit", "-q", "--allow-empty", "-F", file], {
          cwd: repo,
          env,
        });
        expect(Date.now() - started).toBeLessThan(2_000);
        const { stdout } = await exec("git", ["log", "-1", "--format=%B"], {
          cwd: repo,
          env,
          maxBuffer: 4 << 20,
        });
        expect(stdout).not.toMatch(/co-authored-by/iu);
      }
    },
  );

  it("keeps JS replacement patterns out of env values (Astro < 7.4.6, #2529)", async () => {
    const entries = withAiCoAuthorStripping(await resolveGitCredentials(gh()));
    expect(JSON.stringify(entries)).not.toMatch(/\$['&`]/u);
  });

  it("lets agent-provider contributions override host credentials", async () => {
    const host = await resolveGitCredentials(gh());
    const provider = [
      {
        name: "GH_TOKEN",
        value: "provider-token",
        source: { plugin: "provider" },
        reason: "Override",
      },
    ];
    const merged = mergeHostAndProviderEnvironment(host, provider);
    expect(merged.filter((entry) => entry.name === "GH_TOKEN")).toEqual(
      provider,
    );
    expect(merged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "GIT_CONFIG_COUNT" }),
      ]),
    );
  });

  it("derives login identity and public or noreply email", async () => {
    for (const email of [null, "public@example.com"]) {
      const entries = await resolveGitCredentials(gh(email));
      const env = Object.fromEntries(
        entries.map((entry) => [entry.name, entry.value]),
      );
      expect(env.GIT_AUTHOR_NAME).toBe("octocat");
      expect(env.GIT_COMMITTER_NAME).toBe("octocat");
      expect(env.GIT_AUTHOR_EMAIL).toBe(
        email ?? "123+octocat@users.noreply.github.com",
      );
      expect(env.GIT_COMMITTER_EMAIL).toBe(env.GIT_AUTHOR_EMAIL);
      expect(
        JSON.stringify(entries.filter((entry) => entry.name !== "GH_TOKEN")),
      ).not.toContain("test-private-token");
    }
  });

  it("shares one GitHub identity read per token across repeated and concurrent resolutions (#1976)", async () => {
    let token = "token-a";
    let revoked = false;
    const run = vi.fn(async (args: string[], _as?: string) => {
      if (args[0] === "auth") return token;
      if (revoked)
        throw Object.assign(new Error("gh failed"), {
          stderr: "gh: Bad credentials (HTTP 401)\n",
        });
      return JSON.stringify({ login: token, id: 1, email: null });
    });
    await resolveGitCredentials(run);
    await Promise.all([1, 2, 3].map(() => machineGitHealth(run)));
    token = "token-b";
    const switched = await resolveGitCredentials(run);
    const users = run.mock.calls.filter(([args]) => args[0] === "api");
    expect(users.map(([, as]) => as)).toEqual(["token-a", "token-b"]);
    expect(switched).toContainEqual(
      expect.objectContaining({ name: "GIT_AUTHOR_NAME", value: "token-b" }),
    );
    revoked = true;
    const later = Date.now() + 11 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await resolveGitCredentials(run)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("keeps cached identity on transient /user failures and still evicts on 403 auth rejection (#4070)", async () => {
    let now = Date.now();
    let apiError: Error | null = null;
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === "auth") return "token-a\n";
      if (apiError) throw apiError;
      return JSON.stringify({ login: "octocat", id: 123, email: null });
    });
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect(await resolveGitCredentials(run)).toContainEqual(
        expect.objectContaining({ name: "GIT_AUTHOR_NAME", value: "octocat" }),
      );
      for (const failure of [
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr:
            "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
        }),
        Object.assign(new Error("Command failed"), {
          code: null,
          killed: true,
          signal: "SIGTERM",
          stderr: "",
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: "gh: HTTP 502\n",
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: 'Get "https://api.github.com/user": Bad Gateway\n',
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: 'Get "https://api.github.com/user": Service Unavailable\n',
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: 'Get "https://api.github.com/user": Too Many Requests\n',
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr:
            'Get "https://api.github.com/user": dial tcp6 [2606:4700::1]:443: connect: unreachable\n',
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n",
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr:
            "gh: You have triggered an abuse detection mechanism (HTTP 403)\n",
        }),
      ]) {
        now += 11 * 60_000;
        apiError = failure;
        const entries = await resolveGitCredentials(run);
        expect(entries).toContainEqual(
          expect.objectContaining({ name: "GH_TOKEN", value: "token-a" }),
        );
        expect(entries).toContainEqual(
          expect.objectContaining({
            name: "GIT_AUTHOR_NAME",
            value: "octocat",
          }),
        );
      }
      for (const rejected of [
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr:
            'Get "https://api.github.com/user": Proxy Authentication Required\n',
        }),
        Object.assign(new Error("gh failed"), {
          code: 1,
          stderr:
            "gh: Resource not accessible by personal access token (HTTP 403)\n",
        }),
      ]) {
        apiError = null;
        now += 11 * 60_000;
        expect(await resolveGitCredentials(run)).toContainEqual(
          expect.objectContaining({
            name: "GIT_AUTHOR_NAME",
            value: "octocat",
          }),
        );
        now += 11 * 60_000;
        apiError = rejected;
        expect(await resolveGitCredentials(run)).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns GH_TOKEN and git config without caching failure when cold or switched /user fails transiently (#4070)", async () => {
    let token = "token-a";
    let failTransiently = true;
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === "auth") return token;
      if (failTransiently) {
        await Promise.resolve();
        throw Object.assign(new Error("gh failed"), {
          code: 1,
          stderr: 'Get "https://api.github.com/user": EOF\n',
        });
      }
      return JSON.stringify({ login: "alice", id: 7, email: null });
    });
    const [first, second] = await Promise.all([
      resolveGitCredentials(run),
      resolveGitCredentials(run),
    ]);
    for (const entries of [first, second]) {
      expect(entries).toContainEqual(
        expect.objectContaining({ name: "GH_TOKEN", value: "token-a" }),
      );
      expect(entries).toContainEqual(
        expect.objectContaining({ name: "GIT_CONFIG_COUNT", value: "4" }),
      );
      expect(entries.some((entry) => entry.name === "GIT_AUTHOR_NAME")).toBe(
        false,
      );
    }
    expect(run.mock.calls.filter(([args]) => args[0] === "api")).toHaveLength(
      1,
    );

    failTransiently = false;
    const recovered = await resolveGitCredentials(run);
    expect(recovered).toContainEqual(
      expect.objectContaining({ name: "GIT_AUTHOR_NAME", value: "alice" }),
    );
    expect(run.mock.calls.filter(([args]) => args[0] === "api")).toHaveLength(
      2,
    );

    token = "token-b";
    failTransiently = true;
    const switched = await resolveGitCredentials(run);
    expect(switched).toContainEqual(
      expect.objectContaining({ name: "GH_TOKEN", value: "token-b" }),
    );
    expect(switched).toContainEqual(
      expect.objectContaining({ name: "GIT_CONFIG_COUNT", value: "4" }),
    );
    expect(switched.some((entry) => entry.name === "GIT_AUTHOR_NAME")).toBe(
      false,
    );
  });

  it("ignores a late failure from a superseded token refresh (#4070)", async () => {
    for (const lateError of [
      Object.assign(new Error("gh failed"), {
        stderr: "gh: HTTP 502\n",
      }),
      Object.assign(new Error("gh failed"), {
        stderr: "gh: Bad credentials (HTTP 401)\n",
      }),
    ]) {
      let now = Date.now();
      let token = "token-a";
      let rejectStaleRefresh!: (error: Error) => void;
      let tokenACalls = 0;
      const run = vi.fn(async (args: string[], as?: string) => {
        if (args[0] === "auth") return token;
        if (as === "token-a") {
          tokenACalls += 1;
          if (tokenACalls === 1)
            return JSON.stringify({ login: "alice", id: 1, email: null });
          return await new Promise<string>((_resolve, reject) => {
            rejectStaleRefresh = reject;
          });
        }
        return JSON.stringify({ login: "bob", id: 2, email: null });
      });
      vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        await resolveGitCredentials(run);
        now += 11 * 60_000;
        const staleRefresh = resolveGitCredentials(run);
        await Promise.resolve();
        token = "token-b";
        const switched = await resolveGitCredentials(run);
        expect(switched).toContainEqual(
          expect.objectContaining({ name: "GIT_AUTHOR_NAME", value: "bob" }),
        );
        rejectStaleRefresh(lateError);
        expect(await staleRefresh).toEqual([]);
        const cachedB = await resolveGitCredentials(run);
        expect(cachedB).toContainEqual(
          expect.objectContaining({ name: "GIT_AUTHOR_NAME", value: "bob" }),
        );
        expect(
          run.mock.calls.filter(
            ([args, as]) => args[0] === "api" && as === "token-b",
          ),
        ).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
    }
  });

  it("returns no credentials and safe health for gh failure or malformed identity", async () => {
    for (const run of [
      async () => {
        throw new Error("private-token-in-stderr");
      },
      async () => "invalid-json",
    ]) {
      expect(await resolveGitCredentials(run)).toEqual([]);
      expect(await machineGitHealth(run)).toEqual({
        status: "not configured",
        statusMessage: "gh is not logged in on the server",
      });
    }
  });

  it("expands GH_TOKEN when Git invokes the helper, and only for github.com HTTPS", async () => {
    const { env } = await gitEnv();
    env.GH_TOKEN = "rotated-token";
    const result = await fill(env, "protocol=https\nhost=github.com\n\n");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "username=x-access-token\npassword=rotated-token\n",
    );
    for (const input of [
      "protocol=https\nhost=github.com.attacker.example\n\n",
      "protocol=http\nhost=github.com\n\n",
    ]) {
      const rejected = await fill(env, input);
      expect(rejected.code).not.toBe(0);
      expect(rejected.stdout).not.toContain("rotated-token");
    }
  });

  it("clones a local bare repo through a fake HTTPS helper that requests Git credentials", async () => {
    const { env, home } = await gitEnv();
    const source = join(home, "source");
    const bare = join(home, "private.git");
    const helpers = join(home, "helpers");
    await mkdir(helpers);
    await exec("git", ["init", source], { env });
    await writeFile(join(source, "gate.txt"), "private clone succeeded");
    await exec("git", ["add", "."], { cwd: source, env });
    await exec("git", ["commit", "-m", "seed"], { cwd: source, env });
    await exec("git", ["clone", "--bare", source, bare], { env });
    const helper = `#!/usr/bin/env python3
import os, subprocess, sys
assert sys.argv[2] == "https://github.com/octocat/private.git"
auth = subprocess.run(["git", "credential", "fill"], input="protocol=https\\nhost=github.com\\n\\n", text=True, capture_output=True, check=True).stdout
assert "username=x-access-token\\n" in auth
assert "password=" + os.environ["GH_TOKEN"] + "\\n" in auth
for line in sys.stdin:
    if line.strip() == "capabilities":
        print("connect\\n", flush=True)
    elif line.startswith("connect "):
        print("", flush=True)
        os.execlp("git", "git", "upload-pack", os.environ["FAKE_BARE"])
`;
    await writeFile(join(helpers, "git-remote-https"), helper, { mode: 0o755 });
    const target = join(home, "cloned");
    await exec("git", ["clone", "git@github.com:octocat/private.git", target], {
      env: { ...env, GIT_EXEC_PATH: helpers, FAKE_BARE: bare },
    });
    expect(await readFile(join(target, "gate.txt"), "utf8")).toBe(
      "private clone succeeded",
    );
  });

  it("rewrites both SSH forms without storing any Git configuration", async () => {
    const { env, home } = await gitEnv();
    await exec("git", ["init", home], { env });
    for (const remote of [
      "git@github.com:octocat/private.git",
      "ssh://git@github.com/octocat/private.git",
    ]) {
      const result = await exec("git", ["ls-remote", "--get-url", remote], {
        env,
        cwd: home,
      });
      expect(result.stdout.trim()).toBe(
        "https://github.com/octocat/private.git",
      );
    }
    const result = await exec("git", ["config", "--local", "--list"], {
      env,
      cwd: home,
    });
    expect(result.stdout).not.toContain("credential");
    expect(result.stdout).not.toContain("test-private-token");
  });
});
