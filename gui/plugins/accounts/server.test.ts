import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  makeTurnFailedEvent,
} from "@cloudroom/plugin-sdk/testing";
import plugin from "./server.js";
import * as agy from "./src/antigravity.js";
import { AntigravityLogin, readAgyLogin } from "./src/antigravity.js";
import { ClaudeLogin, profilePlan, profileUsage } from "./src/claude.js";
import { limitMark } from "./src/limit-mark.js";

const dirs: string[] = [];
afterEach(() =>
  Promise.all(
    // A background profile write can finish during teardown (ENOTEMPTY).
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })),
  ),
);

const account = (id: string) => ({
  id,
  provider: "claude-code" as const,
  email: `${id}@example.com`,
  plan: null,
  accountKey: null,
  createdAt: 0,
});

// A turn starts on account A, the user picks B, then the turn's rate limit lands (#1151). Host "h" is this computer.
it.each([
  {
    name: "Local turn that ran on A",
    target: "local",
    ranOnA: true,
    limited: ["claude-code:a"],
  },
  {
    name: "Local turn on A that a message joined after the switch (#1300)",
    target: "joined",
    ranOnA: true,
    limited: ["claude-code:a"],
  },
  {
    name: "Local turn this plugin never saw start",
    target: "local",
    ranOnA: false,
    limited: [],
  },
  {
    name: "Cloud turn, which uses the selected account",
    target: "cloud",
    ranOnA: false,
    limited: ["claude-code:b"],
  },
  {
    name: "Cloud turn started on A before the switch to B",
    target: "started-cloud",
    ranOnA: false,
    limited: ["claude-code:a"],
  },
  {
    name: "turn on another machine with no saved token, which runs on its own login (#531)",
    target: "machine-own",
    ranOnA: true,
    limited: [],
  },
  {
    name: "turn on another machine with a profile account that gets A's saved one-year token",
    target: "machine",
    ranOnA: true,
    limited: ["claude-code:a"],
  },
  {
    name: "turn on another machine that got A's one-year token",
    target: "machine-token",
    ranOnA: true,
    limited: ["claude-code:a"],
  },
  {
    name: "machine thread moved to Cloud, as before #531",
    target: "machine-cloud",
    ranOnA: true,
    limited: ["claude-code:a"],
  },
] as const)("a rate limit on a $name", async ({ target, ranOnA, limited }) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  let status: "idle" | "active" = "idle";
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            providerId: "claude-code",
            executionTarget: target.endsWith("cloud") ? "cloud" : "local",
            status,
          }),
      },
    },
  });
  await fs.writeFile(path.join(dataDir, "host-id"), "h\n");
  // A has a saved one-year token except in the machine-own row; profile rows also have a local folder.
  const secrets = path.join(dataDir, "plugins", "accounts", "secrets");
  await fs.mkdir(secrets, { recursive: true });
  if (target !== "machine-own")
    await fs.writeFile(
      path.join(secrets, "a.json"),
      JSON.stringify({ accessToken: "t", refreshToken: "", expiresAt: null }),
    );
  const profile = ["machine", "machine-own", "machine-cloud"].includes(target) ? "pa" : null;
  // B, and Cursor C in the joined row, have no saved login on this computer.
  await bb.storage.kv.set("accounts:v1", [
    { ...account("a"), profile },
    account("b"),
    ...(target === "joined"
      ? [{ ...account("c"), provider: "acp-cursor" }]
      : []),
  ]);
  await bb.storage.kv.set("order:v1", {
    "claude-code": ["a", "b"],
    "acp-cursor": ["c"],
  });
  await plugin(bb);
  if (target === "started-cloud") {
    await harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "t", providerId: "claude-code", executionTarget: "cloud" }),
    });
  }
  if (ranOnA)
    await harness.resolveProviderEnv("claude-code", {
      threadId: "t",
      projectId: "p",
      hostId: target.startsWith("machine") ? "m" : "h",
    });
  status = "active";
  await harness.callRpc("accounts.use", { provider: "claude-code", id: "b" });
  // A message joining the running turn asks for the env again; the turn stays on A, so B's and C's missing logins
  // don't stop it (#1190).
  const turn = { threadId: "t", projectId: "p", hostId: "h" };
  if (target === "joined")
    for (const provider of ["claude-code", "acp-cursor"])
      await expect(harness.resolveProviderEnv(provider, turn)).resolves.toEqual(
        [],
      );
  await harness.emitThreadEvent(
    "turn.failed",
    makeTurnFailedEvent({
      threadId: "t",
      errorInfo: {
        category: "rate-limit",
        providerCode: null,
        httpStatusCode: 429,
      },
    }),
  );
  expect(Object.keys((await bb.storage.kv.get("limits:v1")) ?? {})).toEqual(
    limited,
  );
  // Once the turn ends, a new one on B or C stops instead.
  status = "idle";
  if (target === "joined")
    for (const provider of ["claude-code", "acp-cursor"])
      await expect(harness.resolveProviderEnv(provider, turn)).rejects.toThrow(
        "can't be read",
      );
});

it.each([true, false])("a Cloud Claude limit leaves the selected local login healthy (saw start: %s)", async (sawStart) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-cloud-"));
  dirs.push(dataDir);
  const thread = makeThreadResponse({ id: "t", providerId: "claude-code", executionTarget: "cloud" });
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: { threads: { get: async () => thread } },
  });
  await fs.writeFile(path.join(dataDir, ".claude.json"), JSON.stringify({
    oauthAccount: { emailAddress: "local@example.com" },
  }));
  await bb.storage.kv.set("accounts:v1", [account("added")]);
  await bb.storage.kv.set("mac-login:v1", true);
  await bb.storage.kv.set("order:v1", { "claude-code": ["local", "added"] });
  await bb.storage.kv.set("cloud:v1", "added");
  const reset = Date.now() + 3 * 86_400_000;
  vi.stubEnv("CLAUDE_CONFIG_DIR", dataDir);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  try {
    await plugin(bb);
    if (sawStart) await harness.emitThreadEvent("thread.active", { thread });
    await harness.emitThreadEvent("turn.failed", makeTurnFailedEvent({
      threadId: thread.id,
      errorInfo: { category: "rate-limit", providerCode: "cloud_plan_limit", httpStatusCode: 429 },
      rateLimits: {
        providerId: "claude-code",
        kind: "subscription-window",
        status: "blocked",
        windows: [{ providerKey: "seven_day", label: null, status: "blocked", resetsAtMs: reset }],
        reachedReason: "seven_day",
        overageStatus: null,
        overageReason: null,
      },
    }));
    expect(await harness.callRpc("accounts.list", { provider: "claude-code" })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "local", inUse: true, limitedUntil: null }),
        expect.objectContaining({ id: "added", limitedUntil: reset }),
      ]),
    );
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it(
  "Antigravity rejects a malformed token file with many braces without hanging",
  { timeout: 1_000 },
  () => {
    expect(() => readAgyLogin("}".repeat(1_000_000))).toThrow(
      "saved Antigravity login can't be read",
    );
  },
);

// If agy's Keychain fallback or an SSH login overwrites ~/.gemini/antigravity-cli/antigravity-oauth-token while an
// added account is active, Cloudroom backs it up, places the selected account back, and restores the backup on This Mac.
it("Antigravity self-heals when a foreign token overwrites the shared file and restores it on This Mac", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": {
              status: "ok",
              accountEmail: "mac@example.com",
              planLabel: null,
              windows: [],
            },
          }),
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              providerId: "acp-antigravity",
              executionTarget: "local",
            }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    const login = (grant: string, email: string) =>
      JSON.stringify({
        token: { access_token: "fake", refresh_token: grant },
        id_token_email: email,
      });
    const file = (home: string) =>
      path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const added = file(
      path.join(dataDir, "plugins", "accounts", "antigravity", "b"),
    );
    await fs.mkdir(path.dirname(added), { recursive: true });
    await fs.writeFile(added, login("grant-b", "b@example.com"));
    await bb.storage.kv.set("accounts:v1", [
      { ...account("b"), provider: "acp-antigravity", email: "b@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["local", "b"],
    });
    await plugin(bb);
    const turn = (threadId: string) =>
      harness.resolveProviderEnv("acp-antigravity", {
        threadId,
        projectId: "p",
        hostId: "h",
      });
    await harness.callRpc("accounts.use", {
      provider: "acp-antigravity",
      id: "b",
    });
    // agy rewrites in place, so two refreshes at once can leave a longer login's tail after this one (#3996): still
    // ours, so cut clean for agy and never backed up as another login (the restore below gets This Mac's).
    await fs.appendFile(file(dataDir), 'ken_email":"b@example.com"}');
    await turn("after-tail");
    expect(await fs.readFile(file(dataDir), "utf8")).toBe(
      login("grant-b", "b@example.com"),
    );
    // Simulate agy falling back from Keychain and overwriting the shared file with This Mac's token.
    await fs.writeFile(file(dataDir), login("grant-mac", "mac@example.com"));
    const env = await turn("after-clobber");
    expect(env).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "true" }),
        expect.objectContaining({ name: "CLOUDROOM_ANTIGRAVITY_ACCOUNT", value: "b" }),
      ]),
    );
    expect(JSON.parse(await fs.readFile(file(dataDir), "utf8"))).toMatchObject({
      token: { refresh_token: "grant-b" },
    });
    // A second unrecognized overwrite must not clobber the first saved backup.
    await fs.writeFile(file(dataDir), login("grant-second-unknown", "other@example.com"));
    await turn("after-second-clobber");
    // Returning to This Mac restores the original backed-up token file instead of deleting it.
    await harness.callRpc("accounts.use", {
      provider: "acp-antigravity",
      id: "local",
    });
    expect(JSON.parse(await fs.readFile(file(dataDir), "utf8"))).toMatchObject({
      token: { refresh_token: "grant-mac" },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

// If the selected added account's own saved login is missing or corrupt, never silently fall back to This Mac.
it("Antigravity fails closed with ProviderLoginError when the selected account login is broken", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": { status: "unauthenticated" },
          }),
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              providerId: "acp-antigravity",
              executionTarget: "local",
            }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    await bb.storage.kv.set("accounts:v1", [
      { ...account("b"), provider: "acp-antigravity", email: "b@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["b", "local"],
    });
    await plugin(bb);
    let thrown: unknown;
    try {
      await harness.resolveProviderEnv("acp-antigravity", {
        threadId: "t1",
        projectId: "p",
        hostId: "h",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe("ProviderLoginError");
    expect((thrown as Error).message).toContain("b@example.com");
    expect((thrown as Error).message).toContain("login can't be read");
    const listed = (await harness.callRpc("accounts.list", {
      provider: "acp-antigravity",
    })) as Array<{ id: string; error: string | null }>;
    expect(listed.find((entry) => entry.id === "b")?.error).toBeTruthy();
    // A tail a longer login left after this one (agy rewrites in place) is cut off, in the account's own file too.
    // A login that really is broken still says so plainly, never a JSON.parse position (#3996).
    const turn = (threadId: string) =>
      harness.resolveProviderEnv("acp-antigravity", {
        threadId,
        projectId: "p",
        hostId: "h",
      });
    const token = ".gemini/antigravity-cli/antigravity-oauth-token";
    const own = path.join(dataDir, "plugins/accounts/antigravity/b", token);
    const login = JSON.stringify({
      token: { access_token: "fake", refresh_token: "grant-b" },
    });
    await fs.mkdir(path.dirname(own), { recursive: true });
    await fs.writeFile(own, `${login}ant-b"}}`);
    await turn("t2");
    expect(await fs.readFile(own, "utf8")).toBe(login);
    expect(await fs.readFile(path.join(dataDir, token), "utf8")).toBe(login);
    await fs.writeFile(own, login.slice(0, 30));
    await expect(turn("t3")).rejects.toThrow("login can't be read");
  } finally {
    vi.unstubAllEnvs();
  }
});

// Reload reads the added Antigravity account in use again, keeping a quota agy prints after the email and buckets
// under agy's own names. An account agy reports no limits for says so, even when not in use (#3647). The fake agy runs
// the session's statusLine hook as agy does, with the quota in the account's HOME.
it("Antigravity Reload reads the added account in use again, and every account shows a late quota or why it has none", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const bin = path.join(dataDir, "bin");
  const home = path.join(dataDir, "plugins", "accounts", "antigravity", "b");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "agy"),
    [
      "#!/usr/bin/env python3",
      "import json, os, subprocess, sys, time",
      'hook = json.loads(sys.argv[2])["statusLine"]["command"]',
      'quota = os.path.join(os.environ["HOME"], "quota.json")',
      "def say(status):",
      '    subprocess.run(["/bin/sh", "-c", hook], input=json.dumps(status).encode())',
      '    print("ok", flush=True)',
      'say({"email": "b@example.com"})',
      "if not os.path.exists(quota):",
      "    time.sleep(0.5)",
      "    sys.exit()",
      "time.sleep(2.5)",
      'say({"email": "b@example.com", "quota": json.load(open(quota))})',
      "time.sleep(30)",
    ].join("\n"),
    { mode: 0o755 },
  );
  const left = (fraction: number) =>
    fs.writeFile(
      path.join(home, "quota.json"),
      JSON.stringify({ "gemini-3-pro": { remaining_fraction: fraction } }),
    );
  vi.stubEnv("HOME", dataDir);
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": { status: "unauthenticated" },
          }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    const login = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    await fs.mkdir(path.dirname(login), { recursive: true });
    await fs.writeFile(
      login,
      JSON.stringify({
        token: { access_token: "fake", refresh_token: "grant-b" },
      }),
    );
    await left(0.75);
    await bb.storage.kv.set("accounts:v1", [
      { ...account("b"), provider: "acp-antigravity", email: "b@example.com" },
      { ...account("c"), provider: "acp-antigravity", email: "c@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["b", "c", "local"],
    });
    await plugin(bb);
    const reload = async () =>
      (await harness.callRpc("accounts.list", {
        provider: "acp-antigravity",
        refresh: true,
      })) as Array<{ id: string; error: string | null; windows: unknown[] }>;
    expect(
      (await reload()).find((entry) => entry.id === "b")?.windows,
    ).toMatchObject([{ label: "gemini-3-pro", usedPercent: 25 }]);
    await left(0.5);
    expect(await reload()).toMatchObject([
      {
        id: "b",
        error: null,
        windows: [{ label: "gemini-3-pro", usedPercent: 50 }],
      },
      {
        id: "c",
        error:
          "Antigravity didn't report this account's limits. Reload to try again.",
        windows: [],
      },
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
}, 20_000);

// Cloud's Antigravity login moved without this computer (Cloud's own Google sign-in, another computer). Picking the
// account this computer last placed there moves Cloud back instead of being skipped.
it("Antigravity: picking the account Cloud last had syncs again once Cloud moved", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  try {
    const synced: string[] = [];
    let cloudEmail = "b@example.com";
    let failCloud = false;
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: { usageLimits: async () => ({}) },
        cloudroom: {
          antigravityAccount: async (input: { oauth: Record<string, unknown> }) => {
            if (failCloud) throw Object.assign(new Error("cloud down"), { status: 503 });
            cloudEmail = String(input.oauth.id_token_email);
            synced.push(cloudEmail);
            return { connected: true, email: cloudEmail };
          },
          antigravityStatus: async () => ({ connected: true, email: cloudEmail }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    const target = path.join(dataDir, "plugins", "accounts", "antigravity", "b", ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      JSON.stringify({ token: { access_token: "a", refresh_token: "grant-b" }, id_token_email: "b@example.com" }),
    );
    await bb.storage.kv.set("accounts:v1", [
      { ...account("b"), provider: "acp-antigravity", email: "b@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", { "claude-code": ["local"], "acp-antigravity": ["b", "local"] });
    await bb.storage.kv.set("antigravity-cloud:v1", "b");
    await plugin(bb);

    // Cloud still on b: nothing to upload.
    await harness.callRpc("accounts.use", { provider: "acp-antigravity", id: "b", cloud: true });
    expect(synced).toEqual([]);
    // Cloud moved to an account this computer doesn't have: picking b again uploads it.
    cloudEmail = "x@example.com";
    await harness.callRpc("accounts.use", { provider: "acp-antigravity", id: "b", cloud: true });
    expect(synced).toEqual(["b@example.com"]);
    expect(await bb.storage.kv.get("antigravity-cloud:v1")).toBe("b");
    // A failed re-upload no longer marks b as in Cloud, so the usual retries pick it up.
    cloudEmail = "x@example.com";
    failCloud = true;
    await expect(
      harness.callRpc("accounts.use", { provider: "acp-antigravity", id: "b", cloud: true }),
    ).rejects.toThrow("Cloud didn't switch accounts");
    expect(await bb.storage.kv.get("antigravity-cloud:v1")).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

// Picking an added Antigravity account syncs its OAuth login to Cloud and reports failures when cloud: true.
it("Antigravity accounts.use syncs the selected account to Cloud", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  try {
    const synced: Array<{ oauth: Record<string, unknown> }> = [];
    let failCloud = false;
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({}),
        },
        cloudroom: {
          antigravityAccount: async (input: { oauth: Record<string, unknown> }) => {
            if (failCloud) throw new Error("cloud down");
            synced.push(input);
            return { connected: true, email: "b@example.com", catalog: "gemini-4-neon\tGemini\thigh\thigh" };
          },
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    const file = (home: string) =>
      path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const login = (grant: string, email: string) =>
      JSON.stringify({
        token: { access_token: "fresh-access", refresh_token: grant },
        id_token_email: email,
      });
    for (const id of ["b", "c"]) {
      const target = file(path.join(dataDir, "plugins", "accounts", "antigravity", id));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, login(`grant-${id}`, `${id}@example.com`));
    }
    await bb.storage.kv.set("accounts:v1", [
      { ...account("b"), provider: "acp-antigravity", email: "b@example.com" },
      { ...account("c"), provider: "acp-antigravity", email: "c@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["local", "b", "c"],
    });
    await plugin(bb);
    await harness.callRpc("accounts.use", {
      provider: "acp-antigravity",
      id: "b",
      cloud: true,
    });
    expect(synced).toHaveLength(1);
    expect(synced[0]?.oauth).toMatchObject({
      token: { refresh_token: "grant-b" },
      id_token_email: "b@example.com",
    });
    expect(await bb.storage.kv.get("antigravity-cloud:v1")).toBe("b");

    failCloud = true;
    await expect(
      harness.callRpc("accounts.use", {
        provider: "acp-antigravity",
        id: "c",
        cloud: true,
      }),
    ).rejects.toThrow("Cloud didn't switch accounts: cloud down");

    // Removing c succeeds while b is still in Cloud; removing b (now the last added account in Cloud) is blocked.
    await harness.callRpc("accounts.remove", { provider: "acp-antigravity", id: "c" });
    await expect(
      harness.callRpc("accounts.remove", { provider: "acp-antigravity", id: "b" }),
    ).rejects.toThrow("Cloud still runs on this account");

    // Disconnect clears Antigravity's Cloud tracking state too.
    await harness.callRpc("accounts.clear", { provider: "acp-antigravity" });
    expect(await bb.storage.kv.get("antigravity-cloud:v1")).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

// This computer's Antigravity login, also added as an account in another case, shows once (#3707): the copy takes over
// from This Mac in use (not the next account), Cloud follows it, and removing it brings This Mac back.
it("Antigravity hides This Mac while an added account has its email, and shows it again once that account is removed", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  try {
    const retried: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": {
              status: "ok",
              accountEmail: "Mac@Example.com",
              planLabel: null,
              windows: [],
            },
          }),
        },
        cloudroom: { antigravityAccount: async () => ({ connected: true }) },
        threads: {
          retry: async ({ threadId }: { threadId: string }) =>
            void retried.push(threadId),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    // The same login takes over, so a thread limited on This Mac doesn't continue on it.
    await bb.storage.kv.set("limited-threads:v1", {
      t: { provider: "acp-antigravity", account: "local" },
    });
    const login = path.join(dataDir, "plugins", "accounts", "antigravity", "b");
    await fs.mkdir(path.join(login, ".gemini", "antigravity-cli"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(login, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({
        token: { access_token: "a", refresh_token: "grant-b" },
      }),
    );
    await bb.storage.kv.set("accounts:v1", [
      { ...account("c"), provider: "acp-antigravity", email: "c@example.com" },
      {
        ...account("b"),
        provider: "acp-antigravity",
        email: "mac@example.com",
        createdAt: 1,
      },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["local", "c", "b"],
    });
    await plugin(bb);
    const list = () =>
      harness.callRpc("accounts.list", { provider: "acp-antigravity" });
    expect(await list()).toMatchObject([
      { id: "c", inUse: false },
      { id: "b", inUse: true },
    ]);
    await vi.waitFor(async () =>
      expect(await bb.storage.kv.get("antigravity-cloud:v1")).toBe("b"),
    );
    // This Mac, hidden, can't be approved for Cloud first: its copy still goes, and This Mac asks for that approval.
    for (const id of ["c", "b"])
      await harness.callRpc("accounts.remove", {
        provider: "acp-antigravity",
        id,
      });
    expect(await list()).toMatchObject([
      { id: "local", inUse: true, needsSignIn: true },
    ]);
    expect(retried).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

// Adding this computer's own Antigravity login while This Mac is in use keeps the selection on the copy, not the next
// account; the same email in another case is refused (#3707). Each fake sign-in's id is its email.
it("Antigravity adding This Mac's own login moves the selection to the copy", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  const emails = ["mac@example.com", "MAC@example.com"];
  vi.spyOn(AntigravityLogin.prototype, "start").mockImplementation(
    async () => ({ sessionId: emails.shift()!, authorizeUrl: "" }),
  );
  vi.spyOn(AntigravityLogin.prototype, "complete").mockImplementation(
    async (email) => ({
      home: "",
      login: JSON.stringify({
        token: { access_token: "a", refresh_token: email },
        id_token_email: email,
      }),
    }),
  );
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": {
              status: "ok",
              accountEmail: "Mac@Example.com",
              planLabel: null,
              windows: [],
            },
          }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    await bb.storage.kv.set("accounts:v1", [
      { ...account("c"), provider: "acp-antigravity", email: "c@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["local", "c"],
    });
    await plugin(bb);
    const list = () =>
      harness.callRpc("accounts.list", { provider: "acp-antigravity" });
    const add = async () => {
      const { sessionId } = (await harness.callRpc(
        "antigravity.start",
        null,
      )) as {
        sessionId: string;
      };
      await harness.callRpc("antigravity.complete", { sessionId, code: "c" });
    };
    expect(await list()).toMatchObject([
      { id: "local", inUse: true },
      { id: "c", inUse: false },
    ]);
    await add();
    expect(await list()).toMatchObject([
      { id: "c", inUse: false },
      { email: "mac@example.com", inUse: true },
    ]);
    await expect(add()).rejects.toThrow("MAC@example.com is already added.");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

// Without a Keychain, agy's status names whichever login sits in the shared file, so once an added account is placed
// there it names that account. This Mac's own login (backed up) is still another one and stays selectable (#3707).
it("Antigravity keeps This Mac while a file-backed status names the added account placed in its file", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  const file = (home: string) =>
    path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const login = (email: string) =>
    JSON.stringify({
      token: { access_token: "a", refresh_token: `grant-${email}` },
      id_token_email: email,
    });
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        system: {
          usageLimits: async () => ({
            "acp-antigravity": {
              status: "ok",
              accountEmail: JSON.parse(await fs.readFile(file(dataDir), "utf8"))
                .id_token_email,
              planLabel: null,
              windows: [],
            },
          }),
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    const added = file(
      path.join(dataDir, "plugins", "accounts", "antigravity", "c"),
    );
    await fs.mkdir(path.dirname(added), { recursive: true });
    await fs.writeFile(added, login("c@example.com"));
    await fs.mkdir(path.dirname(file(dataDir)), { recursive: true });
    await fs.writeFile(file(dataDir), login("mac@example.com"));
    await bb.storage.kv.set("accounts:v1", [
      { ...account("c"), provider: "acp-antigravity", email: "c@example.com" },
    ]);
    await bb.storage.kv.set("order:v1", {
      "claude-code": ["local"],
      "acp-antigravity": ["local", "c"],
    });
    await plugin(bb);
    const use = (id: string) =>
      harness.callRpc("accounts.use", { provider: "acp-antigravity", id });
    await use("c");
    expect(
      await harness.callRpc("accounts.list", { provider: "acp-antigravity" }),
    ).toMatchObject([
      { id: "c", inUse: true },
      { id: "local", inUse: false },
    ]);
    await use("local");
    expect(JSON.parse(await fs.readFile(file(dataDir), "utf8"))).toMatchObject({
      id_token_email: "mac@example.com",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("switches local turns to the next Antigravity account despite cached pre-logout usage", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-agy-logout-"));
  dirs.push(dataDir);
  vi.stubEnv("HOME", dataDir);
  const { bb, harness } = createFakePluginHost({ pluginId: "accounts", dataDir });
  const usage = vi.spyOn(agy, "agyUsage").mockResolvedValue({ plan: null, windows: [] });
  try {
    let nativeState = "connected";
    harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { action?: string } }) => {
      if (method !== "antigravityAccount") return null;
      if (input.action === "logout") nativeState = "missing";
      return { state: nativeState, message: null };
    });
    harness.sdk.stub("system.usageLimits", async () => ({
      "acp-antigravity": { status: "ok", accountEmail: "local@example.com", windows: [] },
    }));
    const provider = "acp-antigravity";
    const file = path.join(dataDir, "plugins", "accounts", "antigravity", "b", agy.AGY_TOKEN);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ token: { access_token: "fake", refresh_token: "grant-b" } }));
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    await bb.storage.kv.set("accounts:v1", [{ ...account("b"), provider }]);
    await bb.storage.kv.set("order:v1", { "claude-code": [], [provider]: ["local", "b"] });
    await plugin(bb);
    expect(await harness.callRpc("accounts.list", { provider })).toMatchObject([
      { id: "local", inUse: true }, { id: "b", inUse: false },
    ]);
    await harness.callRpc("antigravity.logout", null);
    expect(await bb.storage.kv.get("order:v1")).toMatchObject({ [provider]: ["b"] });
    expect(await harness.resolveProviderEnv(provider, { hostId: "h", projectId: "p", threadId: "t" }))
      .toContainEqual(expect.objectContaining({ name: "CLOUDROOM_ANTIGRAVITY_ACCOUNT", value: "b" }));
    expect(await harness.callRpc("accounts.list", { provider, refresh: true })).toMatchObject([
      { id: "b", inUse: true },
    ]);
    // Signing in again restores the Local row without changing the account running threads.
    nativeState = "connected";
    expect(await harness.callRpc("accounts.list", { provider, refresh: true })).toMatchObject([
      { id: "b", inUse: true }, { id: "local", inUse: false },
    ]);
  } finally {
    await harness.dispose();
    usage.mockRestore();
    vi.unstubAllEnvs();
  }
});

// Each Keychain call takes 2 s: the MCP sign-in copy makes up to 4, past the env's 5 s deadline.
it(
  "a slow Keychain never holds up the account's CLAUDE_CONFIG_DIR",
  { timeout: 15_000 },
  async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
    dirs.push(dataDir);
    const bin = path.join(dataDir, "bin");
    const keychain = path.join(dataDir, "keychain");
    await fs.mkdir(bin);
    await fs.mkdir(keychain);
    await fs.writeFile(
      path.join(bin, "security"),
      `#!/bin/sh
sleep 2
[ "$1" = find-generic-password ] || { cat >/dev/null; exit 0; }
while [ $# -gt 0 ]; do [ "$1" = -s ] && s="$2"; shift; done
[ -f "${keychain}/$s" ] && cat "${keychain}/$s" || exit 44
`,
      { mode: 0o755 },
    );
    const fakeToken = {
      accessToken: "fake",
      expiresAt: Date.now() + 3_600_000,
    };
    await fs.writeFile(
      path.join(keychain, "Claude Code-credentials"),
      Buffer.from(JSON.stringify({ mcpOAuth: { linear: fakeToken } })).toString(
        "hex",
      ),
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    vi.stubEnv("HOME", dataDir);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "darwin",
    });
    try {
      const { bb, harness } = createFakePluginHost({
        pluginId: "accounts",
        dataDir,
      });
      await fs.writeFile(path.join(dataDir, "host-id"), "h");
      await bb.storage.kv.set("accounts:v1", [
        { ...account("a"), profile: "pa" },
      ]);
      await bb.storage.kv.set("order:v1", { "claude-code": ["a"] });
      await plugin(bb);
      const started = Date.now();
      const env = await harness.resolveProviderEnv("claude-code", {
        threadId: "t",
        projectId: "p",
        hostId: "h",
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(
        env.find((entry) => entry.name === "CLAUDE_CONFIG_DIR")?.value,
      ).toBe(path.join(dataDir, "plugins", "accounts", "profiles", "pa"));
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
    }
  },
);

// This computer is the server's host-id file, never the only connected host: until it reads, another machine gets
// no folder that exists only here; a failed read keeps a known id; a one-year token never waits for it (#2758).
it("an SSH host keeps its own login while this computer is unknown", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  // The server's fallback would name the only connected host, the SSH one.
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: { system: { config: async () => ({ primaryHostId: "m" }) as never } },
  });
  const secrets = path.join(dataDir, "plugins", "accounts", "secrets");
  await fs.mkdir(secrets, { recursive: true });
  await fs.writeFile(
    path.join(secrets, "b.json"),
    JSON.stringify({ accessToken: "fake", refreshToken: "", expiresAt: null }),
  );
  await bb.storage.kv.set("accounts:v1", [
    { ...account("a"), profile: "pa" },
    account("b"),
  ]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["a", "b"] });
  await plugin(bb);
  // Reads of host-id wait for the test while any are queued; otherwise the real file (never written) is missing.
  const pending: ((id: string | Error) => void)[] = [];
  const queued: Promise<string>[] = [];
  let hostIdReads = 0;
  const readFile = fs.readFile;
  vi.spyOn(fs, "readFile").mockImplementation(((file: string, ...rest: []) => {
    if (!String(file).endsWith("host-id")) return readFile(file, ...rest);
    hostIdReads++;
    return queued.shift() ?? readFile(file, ...rest);
  }) as typeof fs.readFile);
  const queueRead = () =>
    queued.push(
      new Promise<string>((resolve, reject) =>
        pending.push((id) => (typeof id === "string" ? resolve(id) : reject(id))),
      ),
    );
  const env = async (hostId: string, name: string) =>
    (await harness.resolveProviderEnv("claude-code", { projectId: "p", hostId }))
      .some((entry) => entry.name === name && entry.value !== "");
  const folder = (hostId: string) => env(hostId, "CLAUDE_CONFIG_DIR");
  expect(await folder("m")).toBe(false);
  expect(await folder("h")).toBe(false);
  // A failed read that started first lands right after a read that found this computer.
  queueRead();
  queueRead();
  const turns = [folder("h"), folder("h")];
  await vi.waitFor(() => expect(queued).toHaveLength(0));
  pending[1]!("h");
  pending[0]!(new Error("EIO"));
  await Promise.all(turns);
  expect(await folder("m")).toBe(false);
  expect(await folder("h")).toBe(true);
  // A one-year token never waits for host-id.
  await harness.callRpc("accounts.use", { provider: "claude-code", id: "b" });
  const reads = hostIdReads;
  expect(await env("m", "CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);
  expect(hostIdReads).toBe(reads);
  vi.restoreAllMocks();
});

// Usage lived only in memory, so a restart emptied every account that isn't in use: those are not checked again.
it("accounts not in use keep their usage bars and reset times across a restart", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
  });
  const home = path.join(dataDir, "plugins", "accounts");
  await fs.mkdir(path.join(home, "secrets"), { recursive: true });
  for (const id of ["a", "b", "c", "d"])
    await fs.writeFile(
      path.join(home, "secrets", `${id}.json`),
      JSON.stringify({ accessToken: id, refreshToken: "", expiresAt: null }),
    );
  // D has a full login, so its usage is read without a reply.
  await fs.mkdir(path.join(home, "profiles", "pd"), { recursive: true });
  await fs.writeFile(
    path.join(home, "profiles", "pd", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "d-full" } }),
  );
  await bb.storage.kv.set("accounts:v1", [
    account("a"),
    account("b"),
    account("c"),
    { ...account("d"), profile: "pd" },
  ]);
  await bb.storage.kv.set("order:v1", {
    "claude-code": ["a", "b", "c", "d"],
  });
  // C was last read before its weekly limit reset.
  await bb.storage.kv.set("usage:v1", {
    c: [{ label: "Weekly limit", usedPercent: 90, resetsAt: Date.now() - 1 }],
  });
  const reset = Math.floor(Date.now() / 1_000) + 2 * 86_400;
  const weekly = (
    usedPercent: number,
    resetsAt: number | null = reset * 1_000,
  ) => [{ label: "Weekly limit", usedPercent, resetsAt }];
  const fullWeekly = (percent: number) => [
    { label: "Five-hour limit", usedPercent: 0, resetsAt: null }, ...weekly(percent),
  ];
  const asked: string[] = [];
  let online = true;
  let full = 40;
  // While set, D's read waits for it.
  let hold: Promise<void> | null = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/oauth/profile"))
      return new Response(null, { status: 503 });
    // A, B and C have no `org`: each start reads their token's organization (#748), which spends no usage.
    if (url.includes("/v1/models")) return new Response(null);
    const token = new Headers(init.headers).get("authorization")!.slice(7);
    asked.push(token);
    if (token === "d-full") await hold;
    if (!online) throw new Error("offline");
    if (url.endsWith("/api/oauth/usage"))
      return Response.json({
        seven_day: {
          utilization: full,
          resets_at: new Date(reset * 1_000).toISOString(),
        },
      });
    throw new Error(`Unexpected Anthropic request: ${url}`);
  });
  const rows = async (host: typeof harness) =>
    Object.fromEntries(
      (
        (await host.callRpc("accounts.list", { provider: "claude-code" })) as {
          id: string;
          windows: unknown;
          error: string | null;
        }[]
      ).map((row) => [row.id, row.error ?? row.windows]),
    );
  // When each of D's bars was last confirmed by a read.
  const checked = async (host: typeof harness) =>
    (
      (await host.callRpc("accounts.list", { provider: "claude-code" })) as {
        id: string;
        windows: { checkedAt?: number | null }[];
      }[]
    )
      .find((row) => row.id === "d")!
      .windows.map((window) => window.checkedAt);
  try {
    await plugin(bb);
    // Only D (full login) calls /api/oauth/usage; token-only accounts (A, B, C) never ping /v1/messages.
    await vi.waitFor(async () =>
      expect(await rows(harness)).toMatchObject({
        a: [],
        b: [],
        c: weekly(0, null),
        d: fullWeekly(40),
      }),
    );
    expect(asked).toEqual(["d-full"]);

    // A restart while D's read is still waiting: the old run's read ends quietly, the new run's lands.
    asked.length = 0;
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    let next = await harness.lifecycle.reload(plugin);
    await vi.waitFor(() => expect(asked).toContain("d-full"));
    next = await next.harness.lifecycle.reload(plugin);
    full = 55;
    release();
    await vi.waitFor(async () =>
      expect(await rows(next.harness)).toMatchObject({ d: fullWeekly(55) }),
    );
    const lastRead = await checked(next.harness);
    expect(lastRead.every((at) => at! > Date.now() - 60_000)).toBe(true);

    // Offline after a restart: every saved bar stays, and D shows no error.
    asked.length = 0;
    hold = null;
    online = false;
    next = await next.harness.lifecycle.reload(plugin);
    await vi.waitFor(() => expect(asked).toEqual(["d-full"]));
    expect(await rows(next.harness)).toMatchObject({
      a: [],
      b: [],
      c: weekly(0, null),
      d: fullWeekly(55),
    });
    // D's full login ended and Claude Code can't renew it (#1979): Sign in again, even after a restart.
    await fs.writeFile(
      path.join(home, "profiles", "pd", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "d-full",
          refreshToken: "r",
          expiresAt: 1,
          refreshTokenExpiresAt: 1,
        },
      }),
    );
    next = await next.harness.lifecycle.reload(plugin);
    await vi.waitFor(async () =>
      expect((await rows(next.harness)).d).toMatch(/Sign in again/),
    );
    // Its bars can't be read now: they keep the last read's time, so the page greys them once it's old.
    expect(await checked(next.harness)).toEqual(lastRead);
    // Removing an account drops its saved bars.
    await next.harness.callRpc("accounts.remove", {
      provider: "claude-code",
      id: "c",
    });
    expect(
      Object.keys((await next.bb.storage.kv.get("usage:v1")) ?? {}).sort(),
    ).toEqual(["d"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["added", "local"])("reconciles %s Claude warnings on Reload", async (login) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-recovery-"));
  dirs.push(dataDir);
  const home = path.join(dataDir, "plugins/accounts");
  const profile = path.join(home, "profiles/added");
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(path.join(home, "secrets"));
  await fs.writeFile(
    path.join(home, "secrets/added.json"),
    JSON.stringify({ accessToken: "fixture", refreshToken: "", expiresAt: null }),
  );
  const native = path.join(dataDir, "native");
  await fs.mkdir(native);
  await fs.writeFile(
    path.join(native, ".claude.json"),
    JSON.stringify({
      oauthAccount: { emailAddress: "mac@example.com", organizationUuid: "mac-org" },
    }),
  );
  for (const dir of [native, profile])
    await fs.writeFile(
      path.join(dir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: path.basename(dir) },
      }),
    );
  vi.stubEnv("CLAUDE_CONFIG_DIR", native);
  if (process.platform === "darwin") {
    await fs.writeFile(path.join(dataDir, "security"), "#!/bin/sh\nexit 44\n", { mode: 0o700 });
    vi.stubEnv("PATH", `${dataDir}:${process.env.PATH}`);
  }
  // Plans Cloud was sent.
  const sent: (string | undefined)[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({ providerId: "claude-code", executionTarget: "cloud" }),
      },
      cloudroom: {
        claudeAuth: async (input) => {
          sent.push(input?.plan);
          return { state: "connected" } as never;
        },
      },
    },
  });
  const reset = Date.now() + 3_600_000;
  const window = (utilization: number) => ({
    utilization,
    resets_at: new Date(reset).toISOString(),
  });
  const usage: Record<string, unknown> = { five_hour: window(98), seven_day: null };
  let replyProbes = 0;
  let offline = false;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/api/oauth/profile"))
      return Response.json({
        organization: {
          organization_type: "claude_max",
          rate_limit_tier: "default_claude_max_5x",
        },
      });
    if (!url.endsWith("/api/oauth/usage")) {
      replyProbes++;
      throw new Error("unexpected inference request");
    }
    return offline ? new Response(null, { status: 503 }) : Response.json(usage);
  });
  const current = async (refresh = false) => {
    const rows = (await harness.callRpc("accounts.list", {
      provider: "claude-code",
      refresh,
    })) as Array<{
      id: string;
      limitedUntil: number | null;
      windows: { label: string; usedPercent: number }[];
    }>;
    return rows.find((row) => row.id === login)!;
  };
  const block = async (key: string) => {
    const { errors } = await harness.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "t",
        errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
        rateLimits: {
          providerId: "claude-code",
          kind: "subscription-window",
          status: "blocked",
          windows: [{ providerKey: key, label: null, status: "blocked", resetsAtMs: reset }],
          reachedReason: key,
          overageStatus: null,
          overageReason: null,
        },
      }),
    );
    expect(errors).toEqual([]);
    expect((await current(true)).limitedUntil).toBe(reset);
  };
  try {
    await bb.storage.kv.set("accounts:v1", [
      { ...account("added"), profile: "added", plan: "pro", tier: "pro" },
    ]);
    await bb.storage.kv.set("cloud:v1", login);
    await bb.storage.kv.set("order:v1", {
      "claude-code": login === "local" ? ["local", "added"] : ["added", "local"],
    });
    await bb.storage.kv.set("mac-login:v1", true);
    await plugin(bb);
    // Saved as Pro, Max on Claude's side: the page and Cloud get Max (#2534).
    await vi.waitFor(async () => {
      const rows = (await harness.callRpc("accounts.list", {
        provider: "claude-code",
      })) as { id: string; plan: string | null }[];
      expect(rows.find((row) => row.id === "added")?.plan).toBe("Max");
      expect(sent).toEqual(login === "added" ? ["max"] : []);
    });
    await current(true);
    await block("five_hour");
    offline = true;
    delete usage.five_hour;
    expect((await current(true)).limitedUntil).toBe(reset);
    offline = false;
    expect(await current(true)).toMatchObject({
      limitedUntil: null,
      windows: [
        { label: "Five-hour limit", usedPercent: 0 },
        { label: "Weekly limit", usedPercent: 0 },
      ],
    });
    expect(replyProbes).toBe(0);

    usage.five_hour = window(98);
    await block("five_hour");
    usage.five_hour = {
      utilization: 98,
      resets_at: new Date(Date.now() + 5 * 3_600_000 + 5_000).toISOString(),
    };
    expect((await current(true)).limitedUntil).toBeNull();

    usage.limits = [
      {
        kind: "weekly_scoped",
        scope: { model: { display_name: "Fable" } },
        percent: 100,
        resets_at: new Date(reset).toISOString(),
      },
    ];
    await block("seven_day_fable");
    delete usage.limits;
    expect((await current(true)).limitedUntil).toBe(reset);
    usage.limits = [];
    const removed = await current(true);
    expect(removed.limitedUntil).toBeNull();
    expect(removed.windows.some((w) => w.label.includes("Fable"))).toBe(false);

    usage.seven_day_overage_included = window(100);
    await block("seven_day_overage_included");
    usage.extra_usage = { is_enabled: true, used_credits: 1, monthly_limit: 100 };
    expect((await current(true)).limitedUntil).toBe(reset);
    usage.seven_day_overage_included = window(10);
    expect((await current(true)).limitedUntil).toBeNull();

    usage.extra_usage = { is_enabled: true, used_credits: 100, monthly_limit: 100 };
    await block("overage");
    usage.extra_usage = { is_enabled: true, used_credits: 100, monthly_limit: 200 };
    expect((await current(true)).limitedUntil).toBeNull();
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// Codex's last reading in a turn can predate the rejection, so no window reads 100%: a 5-hour hit then marked the
// weekly reset (#4450). Full windows still all have to reset. A guess skips past resets and holds at least 5 minutes.
it("a limit with no full window waits for a near-full window or the soonest reset ahead, 5 minutes at least", () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const [hour, week] = [now + 3_600_000, now + 6 * 86_400_000];
  const limits = (...windows: ["allowed" | "warning" | "blocked", number][]) =>
    limitMark({
      providerId: "codex",
      status: "blocked",
      kind: "subscription-window",
      windows: windows.map(([status, resetsAtMs], i) => ({
        providerKey: `w${i}`,
        label: null,
        status,
        resetsAtMs,
      })),
      reachedReason: null,
      overageStatus: null,
      overageReason: null,
    });
  try {
    expect(limits(["warning", hour], ["allowed", week])).toBe(hour);
    expect(limits(["blocked", hour], ["blocked", week])).toBe(week);
    expect(limits(["allowed", hour], ["warning", week])).toBe(week);
    expect(limits(["allowed", now - 1_000], ["allowed", hour])).toBe(hour);
    expect(limits(["warning", now + 20_000], ["allowed", week])).toBe(
      now + 5 * 60_000,
    );
  } finally {
    clock.mockRestore();
  }
});

// A Local thread A's limit stopped never continues on B after the user picks B when B's last read said a Local turn there
// fails: its key was rejected (401), or its full login can't be renewed. It keeps waiting for the next switch (#2678).
// A rejected one-year token alone doesn't count when the Local turn runs on a full login Claude Code renews.
it.each([
  { b: "rejected", retries: 0 },
  { b: "login ended", retries: 0 },
  { b: "rejected, login ended", retries: 0 },
  { b: "rejected, full login renews", retries: 1 },
  { b: "fine", retries: 1 },
])(
  "a limited thread on a switch to an account that is $b",
  async ({ b, retries }) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
    dirs.push(dataDir);
    const retried: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "accounts",
      dataDir,
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ providerId: "claude-code" }),
          retry: async (input) => {
            retried.push(input);
            return {} as never;
          },
        },
      },
    });
    await fs.writeFile(path.join(dataDir, "host-id"), "h\n");
    const home = path.join(dataDir, "plugins", "accounts");
    await fs.mkdir(path.join(home, "secrets"), { recursive: true });
    for (const id of ["a", "b"])
      await fs.writeFile(
        path.join(home, "secrets", `${id}.json`),
        JSON.stringify({ accessToken: id, refreshToken: "", expiresAt: null }),
      );
    await fs.mkdir(path.join(home, "profiles", "pb"), { recursive: true });
    await fs.writeFile(
      path.join(home, "profiles", "pb", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "b",
          refreshToken: "r",
          expiresAt: 1,
          refreshTokenExpiresAt: b.endsWith("login ended") ? 1 : null,
        },
      }),
    );
    await bb.storage.kv.set("accounts:v1", [
      account("a"),
      { ...account("b"), profile: b.includes("login") ? "pb" : null },
    ]);
    // B is in use first, so its own read runs at start.
    await bb.storage.kv.set("order:v1", { "claude-code": ["b", "a"] });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/messages"))
        throw new Error("Never call /v1/messages for usage");
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await plugin(bb);
      // For a token-only account, rejection comes from a real unauthorized turn instead of a fake /v1/messages ping.
      if (b === "rejected") {
        await harness.resolveProviderEnv("claude-code", {
          threadId: "t-auth",
          projectId: "p",
          hostId: "h",
        });
        await harness.emitThreadEvent(
          "turn.failed",
          makeTurnFailedEvent({
            threadId: "t-auth",
            errorInfo: {
              category: "unauthorized",
              providerCode: null,
              httpStatusCode: 401,
            },
          }),
        );
      }
      await vi.waitFor(async () => {
        const rows = (await harness.callRpc("accounts.list", {
          provider: "claude-code",
        })) as { id: string; signedOut: boolean; localSignedOut: boolean }[];
        expect(rows.find((row) => row.id === "b")).toMatchObject({
          signedOut: b !== "fine" && b !== "rejected, full login renews",
          localSignedOut: retries === 0,
        });
      });
      await harness.callRpc("accounts.use", {
        provider: "claude-code",
        id: "a",
      });
      await harness.resolveProviderEnv("claude-code", {
        threadId: "t",
        projectId: "p",
        hostId: "h",
      });
      await harness.emitThreadEvent(
        "turn.failed",
        makeTurnFailedEvent({
          threadId: "t",
          errorInfo: {
            category: "rate-limit",
            providerCode: null,
            httpStatusCode: 429,
          },
        }),
      );
      await harness.callRpc("accounts.use", {
        provider: "claude-code",
        id: "b",
      });
      expect(retried).toHaveLength(retries);
    } finally {
      await harness.dispose();
      vi.unstubAllGlobals();
    }
  },
);

// The usage box hears only its own plugin's signals, so a switch from Settings or a thread's limit card left it on the
// old account until its next poll (#2261).
it("a switch tells the usage box to read again", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const callRpc = vi.fn(async () => null);
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: { plugins: { callRpc } },
  });
  vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
  await bb.storage.kv.set("accounts:v1", [account("a"), account("b")]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["a", "b"] });
  try {
    await plugin(bb);
    callRpc.mockClear();
    await harness.callRpc("accounts.use", { provider: "claude-code", id: "b" });
    expect(callRpc).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "provider-usage", method: "accountsChanged" }),
    );
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
  }
});

// Unnamed, a Codex usage read answers with the saved account in use, so This Mac's bars name this computer once its
// host-id is known (#3759).
it("This Mac's Codex bars read this computer's own login, never the saved account in use", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("CODEX_HOME", dataDir);
  const email = Buffer.from('{"email":"mac@example.com"}').toString(
    "base64url",
  );
  await fs.writeFile(
    path.join(dataDir, "auth.json"),
    JSON.stringify({ tokens: { id_token: `x.${email}.x` } }),
  );
  const bars = (usedPercent: number) => [
    { label: "Weekly limit", usedPercent, resetsAt: null },
  ];
  const usageLimits = vi.fn(async (query?: { hostId?: string }) => ({
    codex: {
      status: "ok",
      accountEmail: null,
      planLabel: null,
      windows: bars(query?.hostId ? 5 : 80),
    },
  }));
  const work = {
    id: "w",
    name: null,
    email: "w@example.com",
    plan: "Pro",
    inUse: true,
    error: null,
    credits: null,
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      system: { usageLimits },
      cloudroom: {
        codexAccounts: async () => ({
          signedIn: true,
          accounts: [{ ...work, windows: bars(80) }],
        }),
      },
      plugins: { callRpc: async () => null },
    },
  });
  const thisMac = async () =>
    (
      (await harness.callRpc("accounts.list", { provider: "codex" })) as {
        id: string;
        windows: unknown;
      }[]
    ).find((entry) => entry.id === "local")?.windows;
  try {
    await plugin(bb);
    await thisMac();
    // Every read, before and after the host-id exists, shows in the calls checked below: none is ever unnamed.
    await fs.writeFile(path.join(dataDir, "host-id"), "h");
    await thisMac();
    await vi.waitFor(async () =>
      expect(await thisMac()).toMatchObject(bars(5)),
    );
    expect(usageLimits.mock.calls).toEqual([
      [{ providerId: "codex", hostId: "h" }],
    ]);
  } finally {
    await harness.dispose();
    vi.unstubAllEnvs();
  }
});

// A Local Codex turn on an added account can fail on a token OpenAI stopped accepting: a check reads the login that
// turn used, and the Cloudroom service renews it on a 401 (#4704). Plan limits, other failures, restarts, Cloud
// threads, and This Mac aren't checked. The thread is read once, as before.
it("a failed Local Codex turn checks the added account it ran on", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  let executionTarget: "local" | "cloud" = "local",
    inUse = true;
  let reads = 0;
  const codexAccounts = vi.fn(async (_input: { action: string }) => ({
    signedIn: true,
    accounts: [
      {
        id: "w",
        name: null,
        email: "w@example.com",
        plan: "Go",
        inUse,
        error: null,
        credits: null,
        windows: [],
      },
    ],
  }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          reads++;
          return makeThreadResponse({
            id: threadId,
            providerId: "codex",
            executionTarget,
          });
        },
      },
      cloudroom: { codexAccounts },
      plugins: { callRpc: async () => null },
    },
  });
  const fail = async (
    category:
      | "stream-disconnected"
      | "rate-limit"
      | "unauthorized"
      | "context-window-exceeded",
    interruptionReason: "host-daemon-restarted" | null = null,
    httpStatusCode: number | null = null,
  ) => {
    codexAccounts.mockClear();
    reads = 0;
    await harness.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "t",
        errorInfo: { category, providerCode: null, httpStatusCode },
        interruptionReason,
      }),
    );
    return codexAccounts.mock.calls.flatMap(([input]) =>
      input.action === "check" ? [input] : [],
    );
  };
  const turn = () =>
    harness.resolveProviderEnv("codex", {
      threadId: "t",
      projectId: "p",
      hostId: "h",
    });
  try {
    await plugin(bb);
    await harness.callRpc("accounts.list", { provider: "codex" });
    await turn();
    expect(await fail("stream-disconnected")).toEqual([
      { action: "check", id: "w" },
    ]);
    expect(await fail("unauthorized")).toHaveLength(1);
    expect(reads).toBe(1);
    expect(await fail("rate-limit")).toHaveLength(0);
    expect(await fail("context-window-exceeded")).toHaveLength(0);
    expect(await fail("unauthorized", "host-daemon-restarted")).toHaveLength(0);
    expect(await fail("stream-disconnected", null, 500)).toHaveLength(0);
    executionTarget = "cloud";
    expect(await fail("unauthorized")).toHaveLength(0);
    executionTarget = "local";
    // Switched to This Mac after the turn began: the turn's own login is checked, and the next turn's isn't.
    inUse = false;
    await harness.callRpc("accounts.list", { provider: "codex" });
    expect(await fail("unauthorized")).toEqual([{ action: "check", id: "w" }]);
    await turn();
    expect(await fail("unauthorized")).toHaveLength(0);
  } finally {
    await harness.dispose();
  }
});

// Reload waits for a new This Mac read, even within 5 minutes of the last (#4447). A failed read keeps the last bars
// with their check time, so the page greys them once old.
it("Codex Reload reads This Mac again and a failed read keeps its bars' check time", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  vi.stubEnv("CODEX_HOME", dataDir);
  await fs.writeFile(path.join(dataDir, "host-id"), "h");
  let codex: unknown = {
    status: "ok",
    accountEmail: null,
    planLabel: null,
    windows: [{ label: "Weekly limit", usedPercent: 10, resetsAt: null }],
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      system: { usageLimits: async () => ({ codex }) },
      cloudroom: {
        codexAccounts: async () => ({ signedIn: true, accounts: [] }),
      },
      plugins: { callRpc: async () => null },
    },
  });
  const reload = async () =>
    (
      (await harness.callRpc("accounts.list", {
        provider: "codex",
        refresh: true,
      })) as {
        id: string;
        windows: { usedPercent: number; checkedAt?: number | null }[];
      }[]
    ).find((entry) => entry.id === "local")!.windows;
  try {
    await plugin(bb);
    const first = await reload();
    expect(first).toMatchObject([
      { usedPercent: 10, checkedAt: expect.any(Number) },
    ]);
    codex = {
      status: "ok",
      accountEmail: null,
      planLabel: null,
      windows: [{ label: "Weekly limit", usedPercent: 60, resetsAt: null }],
    };
    expect(await reload()).toMatchObject([{ usedPercent: 60 }]);
    const read = (await reload())[0]!.checkedAt;
    codex = { status: "error", message: "offline" };
    expect(await reload()).toMatchObject([
      { usedPercent: 60, checkedAt: read },
    ]);
  } finally {
    await harness.dispose();
    vi.unstubAllEnvs();
  }
});

// Reload reads Claude accounts not in use, without a reply, at most every 5 minutes (#4447). One whose 8-hour login
// lapsed can't be read for free: it keeps its bars and their old check time, so the page greys them. One read at a
// time, so a failed Keychain read stops the rest.
it("Claude Reload reads idle full logins for free and never spends a reply on them", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
  });
  const home = path.join(dataDir, "plugins", "accounts");
  await fs.mkdir(path.join(home, "secrets"), { recursive: true });
  for (const id of ["a", "b", "c", "d"])
    await fs.writeFile(
      path.join(home, "secrets", `${id}.json`),
      JSON.stringify({ accessToken: id, refreshToken: "", expiresAt: null }),
    );
  for (const [profile, expiresAt] of [
    ["pb", null],
    ["pc", 1],
    ["pd", null],
  ] as const) {
    await fs.mkdir(path.join(home, "profiles", profile), { recursive: true });
    await fs.writeFile(
      path.join(home, "profiles", profile, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: `${profile}-full`,
          refreshToken: "r",
          expiresAt,
        },
      }),
    );
  }
  await bb.storage.kv.set("accounts:v1", [
    account("a"),
    { ...account("b"), profile: "pb", tier: null },
    { ...account("c"), profile: "pc", tier: null },
    { ...account("d"), profile: "pd", tier: null },
  ]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["a", "b", "c", "d"] });
  const old = Date.now() - 17 * 3_600_000;
  const saved = (usedPercent: number) => [
    { label: "Weekly limit", usedPercent, resetsAt: null, checkedAt: old },
  ];
  await bb.storage.kv.set("usage:v1", {
    b: saved(20),
    c: saved(30),
    d: saved(20),
  });
  let used = 40;
  let open = 0;
  let most = 0;
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/oauth/profile"))
      return new Response(null, { status: 503 });
    asked.push(
      `${url.split("/").pop()} ${new Headers(init.headers).get("authorization")!.slice(7)}`,
    );
    if (url.endsWith("/api/oauth/usage")) {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      return Response.json({
        seven_day: { utilization: used, resets_at: null },
      });
    }
    return new Response("{}", {
      headers: { "anthropic-ratelimit-unified-7d-utilization": "0.1" },
    });
  });
  const reload = async () =>
    Object.fromEntries(
      (
        (await harness.callRpc("accounts.list", {
          provider: "claude-code",
          refresh: true,
        })) as {
          id: string;
          windows: {
            label: string;
            usedPercent: number;
            checkedAt?: number | null;
          }[];
        }[]
      ).map((row) => [
        row.id,
        row.windows.find((window) => window.label === "Weekly limit"),
      ]),
    );
  try {
    await plugin(bb);
    await vi.waitFor(() => expect(asked).toContain("usage pd-full"));
    used = 100;
    asked.length = 0;
    // Read at start, under 5 minutes ago: Reload doesn't ask again.
    expect((await reload()).b).toMatchObject({ usedPercent: 40 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    expect(await reload()).toMatchObject({
      b: { usedPercent: 100, checkedAt: Date.now() },
      c: { usedPercent: 30, checkedAt: old },
      d: { usedPercent: 100 },
    });
    expect(asked.filter((call) => !call.endsWith(" a"))).toEqual([
      "usage pb-full",
      "usage pd-full",
    ]);
    expect(most).toBe(1);
  } finally {
    vi.useRealTimers();
    await harness.dispose();
    vi.unstubAllGlobals();
  }
});

// A long-lived setup token lacks `user:profile`, so Claude's profile reads are never asked (#4667).
it("skips Claude's usage and plan reads for a login without user:profile", async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(profile);
  await fs.writeFile(
    path.join(profile, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "setup",
        expiresAt: null,
        scopes: ["user:inference"],
      },
    }),
  );
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(await profileUsage(profile)).toBeNull();
    expect(await profilePlan(profile)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

// A slow idle read can't hold Reload past 20 s: the usage card gives up at 40 s (#4447). It still lands afterwards.
it("Claude Reload stops waiting for a slow idle read after 20 seconds", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const { bb, harness } = createFakePluginHost({ pluginId: "accounts", dataDir });
  const home = path.join(dataDir, "plugins", "accounts");
  await fs.mkdir(path.join(home, "secrets"), { recursive: true });
  for (const id of ["a", "b"])
    await fs.writeFile(
      path.join(home, "secrets", `${id}.json`),
      JSON.stringify({ accessToken: id, refreshToken: "", expiresAt: null }),
    );
  await fs.mkdir(path.join(home, "profiles", "pb"), { recursive: true });
  await fs.writeFile(
    path.join(home, "profiles", "pb", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "pb-full", refreshToken: "r", expiresAt: null } }),
  );
  await bb.storage.kv.set("accounts:v1", [account("a"), { ...account("b"), profile: "pb", tier: null }]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["a", "b"] });
  await bb.storage.kv.set("usage:v1", {
    b: [{ label: "Weekly limit", usedPercent: 20, resetsAt: null, checkedAt: 1 }],
  });
  let slow = false;
  let started = () => {};
  const waiting = new Promise<void>((resolve) => (started = resolve));
  let release = () => {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/oauth/profile")) return new Response(null, { status: 503 });
    const token = new Headers(init.headers).get("authorization")!.slice(7);
    if (url.endsWith("/api/oauth/usage") && token === "pb-full") {
      if (slow) {
        started();
        await new Promise<void>((resolve) => (release = resolve));
      }
      return Response.json({ seven_day: { utilization: slow ? 70 : 40, resets_at: null } });
    }
    return new Response("{}", {
      headers: { "anthropic-ratelimit-unified-7d-utilization": "0.1" },
    });
  });
  const weekly = async (reload: boolean) =>
    (
      (await harness.callRpc("accounts.list", {
        provider: "claude-code",
        ...(reload ? { refresh: true } : {}),
      })) as { id: string; windows: { label: string; usedPercent: number }[] }[]
    )
      .find((row) => row.id === "b")!
      .windows.find((window) => window.label === "Weekly limit")!.usedPercent;
  try {
    await plugin(bb);
    await vi.waitFor(async () => expect(await weekly(false)).toBe(40));
    slow = true;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    let answered = false;
    const reload = weekly(true).then((percent) => {
      answered = true;
      return percent;
    });
    // The idle read is waiting on Claude, so Reload's 20 s timer is set.
    await waiting;
    await vi.advanceTimersByTimeAsync(19_000);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reload).toBe(40);
    vi.useRealTimers();
    release();
    await vi.waitFor(async () => expect(await weekly(false)).toBe(70));
  } finally {
    vi.useRealTimers();
    release();
    await harness.dispose();
    vi.unstubAllGlobals();
  }
});

// Sign in again passes --email (falling back if the CLI rejects it), catches a wrong account right after Step 1
// before opening Tab 2 (setup-token), and blocks overwriting a revoked legacy account that lacks a saved org.
it("Claude Sign in again stops after Step 1 on wrong account, guards revoked legacy rows, and falls back if --email fails", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const bin = path.join(dataDir, "bin");
  await fs.mkdir(bin, { recursive: true });
  const argsLog = path.join(dataDir, "claude-args.log");
  const rejectEmailFlag = path.join(dataDir, "reject-email");
  const fakeClaude = path.join(bin, "claude");
  await fs.writeFile(
    fakeClaude,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${argsLog}"
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  if [ -f "${rejectEmailFlag}" ] && printf '%s' "$*" | grep -q -- '--email'; then
    echo "error: unknown option '--email'" >&2
    exit 1
  fi
  "$BROWSER" "https://claude.ai/oauth/authorize?code=true&state=test"
  sleep 0.4
  echo "Login successful"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"loggedIn":true,"email":"wrong@example.com","orgId":"org_wrong","subscriptionType":"max","planTier":"max_20x"}\\n'
  exit 0
fi
if [ "$1" = "setup-token" ]; then
  "$BROWSER" "https://claude.ai/oauth/authorize?code=true&step=2"
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  vi.stubEnv("HOME", dataDir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dataDir, "native"));
  const secrets = path.join(dataDir, "plugins", "accounts", "secrets");
  await fs.mkdir(secrets, { recursive: true });
  await fs.writeFile(
    path.join(secrets, "legacy.json"),
    JSON.stringify({ accessToken: "revoked", refreshToken: "", expiresAt: null }),
  );
  vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
  const { bb, harness } = createFakePluginHost({ pluginId: "accounts", dataDir });
  await bb.storage.kv.set("accounts:v1", [
    { ...account("modern"), email: "right@example.com", org: "org_right", profile: "p1" },
    { ...account("legacy"), email: "legacy@example.com", org: null, profile: null },
  ]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["modern", "legacy"] });
  try {
    await plugin(bb);
    // 1. Modern account: --email passed, wrong account caught immediately after Step 1, setup-token never runs.
    const modern = (await harness.callRpc("claude.start", { id: "modern" })) as {
      sessionId: string;
      authorizeUrl: string | null;
    };
    expect(modern.authorizeUrl).toBeNull();
    let polled: { status: string; message: string | null; authorizeUrl?: string | null } = {
      status: "pending",
      message: null,
    };
    await vi.waitFor(
      async () => {
        polled = (await harness.callRpc("claude.poll", {
          sessionId: modern.sessionId,
        })) as typeof polled;
        expect(polled.status).toBe("error");
      },
      { timeout: 5_000 },
    );
    expect(polled.message).toContain("Signed in as wrong@example.com, expected right@example.com.");
    expect(polled.authorizeUrl).toBeNull();
    const firstLog = await fs.readFile(argsLog, "utf8");
    expect(firstLog).toContain("auth login --claudeai --email right@example.com");
    expect(firstLog).not.toContain("setup-token");

    // 2. Legacy account with no saved org + revoked token + CLI rejecting --email: falls back cleanly AND blocks wrong email.
    await fs.writeFile(rejectEmailFlag, "1");
    const legacy = (await harness.callRpc("claude.start", { id: "legacy" })) as {
      sessionId: string;
      authorizeUrl: string | null;
    };
    expect(legacy.authorizeUrl).toBeNull();
    await vi.waitFor(
      async () => {
        polled = (await harness.callRpc("claude.poll", {
          sessionId: legacy.sessionId,
        })) as typeof polled;
        expect(polled.status).toBe("error");
      },
      { timeout: 5_000 },
    );
    expect(polled.message).toContain("Signed in as wrong@example.com, expected legacy@example.com.");
    const fullLog = await fs.readFile(argsLog, "utf8");
    expect(fullLog).toContain("auth login --claudeai --email legacy@example.com");
    expect(fullLog).toContain("auth login --claudeai\n");
    expect(fullLog).not.toContain("setup-token");
    // Neither account was overwritten.
    const saved = (await bb.storage.kv.get("accounts:v1")) as { id: string; email: string }[];
    expect(saved.map((entry) => [entry.id, entry.email])).toEqual([
      ["modern", "right@example.com"],
      ["legacy", "legacy@example.com"],
    ]);
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

async function fakeClaudeSignIn() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const bin = path.join(dataDir, "bin");
  await fs.mkdir(bin, { recursive: true });
  const argsLog = path.join(dataDir, "claude-args.log");
  const status = path.join(dataDir, "status.json");
  await fs.writeFile(
    path.join(bin, "claude"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${argsLog}"
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  "$BROWSER" "https://claude.ai/oauth/authorize?code=true&state=test"
  sleep 0.2
  echo "Login successful"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then cat "${status}"; exit 0; fi
if [ "$1" = "setup-token" ]; then
  "$BROWSER" "https://claude.ai/oauth/authorize?code=true&step=2"
  sleep 0.2
  echo "${["sk", "ant", "oat01", "test".repeat(6)].join("-")} "
  sleep 0.2
fi
exit 0
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  vi.stubEnv("HOME", dataDir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dataDir, "native"));
  let tokenOrg: string | undefined;
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(null, {
        headers: tokenOrg ? { "anthropic-organization-id": tokenOrg } : {},
      }),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
  });
  const signIn = async (org?: string, id?: string) => {
    tokenOrg = org;
    const { sessionId } = (await harness.callRpc(
      "claude.start",
      id ? { id } : null,
    )) as {
      sessionId: string;
    };
    let polled = { status: "pending", message: null as string | null };
    await vi.waitFor(
      async () => {
        polled = (await harness.callRpc("claude.poll", {
          sessionId,
        })) as typeof polled;
        expect(polled.status).not.toBe("pending");
      },
      { timeout: 5_000 },
    );
    return polled;
  };
  const list = (refresh = false) =>
    harness.callRpc("accounts.list", { provider: "claude-code", refresh });
  const addAccount = async () => {
    await fs.writeFile(path.join(dataDir, "host-id"), "h\n");
    await fs.writeFile(
      status,
      '{"loggedIn":true,"email":"a@example.com","orgId":"org"}',
    );
    await plugin(bb);
    expect((await signIn("org")).status).toBe("complete");
    const [{ id }] = (await list()) as { id: string }[];
    return async () => {
      expect((await signIn("org", id)).status).toBe("complete");
    };
  };
  return { bb, harness, dataDir, argsLog, status, signIn, list, addAccount };
}

it("Sign in again discards a late usage result from the old Claude login", async () => {
  const { harness, addAccount, list } = await fakeClaudeSignIn();
  const claude = await import("./src/claude.js");
  let release = () => {};
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const windows = [{ label: "Weekly limit", usedPercent: 17, resetsAt: null }];
  vi.spyOn(claude, "claudeUsage")
    .mockImplementationOnce(async () => {
      await waiting;
      return { windows: [], credits: null, loginEnded: true };
    })
    .mockResolvedValue({ windows, credits: null });
  try {
    const signInAgain = await addAccount();
    const reload = list(true);
    await signInAgain();
    release();
    expect(await reload).toMatchObject([{ localSignedOut: false }]);
    await vi.waitFor(async () =>
      expect(await list()).toMatchObject([{ windows, signedOut: false }]),
    );
  } finally {
    release();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// Each retry of Sign in again made its own folder, kept until it expired: six for one account in ten minutes (#5135).
it("a newer Claude sign-in for the same account ends the older one and its folder", async () => {
  const { harness, dataDir, addAccount, list } = await fakeClaudeSignIn();
  const profiles = path.join(dataDir, "plugins", "accounts", "profiles");
  try {
    const signInAgain = await addAccount();
    const [{ id }] = (await list()) as { id: string }[];
    const [replaced] = await fs.readdir(profiles);
    const { sessionId } = (await harness.callRpc("claude.start", { id })) as {
      sessionId: string;
    };
    await vi.waitFor(async () =>
      expect(await fs.readdir(profiles)).toHaveLength(2),
    );
    await signInAgain();
    expect(await harness.callRpc("claude.poll", { sessionId })).toMatchObject({
      status: "error",
      message: "This sign-in expired. Start again.",
    });
    await vi.waitFor(async () =>
      expect(await fs.readdir(profiles)).toHaveLength(1),
    );
    expect(await fs.readdir(profiles)).not.toContain(replaced);
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("a delayed final Claude approval cannot overwrite a newer sign-in", async () => {
  const { bb, harness, dataDir, addAccount, list, signIn } = await fakeClaudeSignIn();
  const claude = await import("./src/claude.js");
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  try {
    const signInAgain = await addAccount();
    const [{ id }] = (await list()) as { id: string }[];
    let onChecking = () => {};
    const checking = new Promise<void>((resolve) => (onChecking = resolve));
    vi.spyOn(claude, "tokenOrganization").mockImplementationOnce(async () => {
      onChecking();
      await gate;
      return "org";
    });
    const older = signIn("org", id);
    await checking;
    await signInAgain();
    const [{ profile }] = (await bb.storage.kv.get("accounts:v1")) as { profile: string }[];
    release();
    expect(await older).toMatchObject({
      status: "error",
      message: "This sign-in expired. Start again.",
    });
    expect(await bb.storage.kv.get("accounts:v1")).toMatchObject([{ profile }]);
    const profiles = path.join(dataDir, "plugins", "accounts", "profiles");
    await vi.waitFor(async () =>
      expect(await fs.readdir(profiles)).toEqual([profile]),
    );
  } finally {
    release();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("a Claude sign-in replaced while it checks the account never opens Tab 2", async () => {
  const { bb, harness, dataDir, status } = await fakeClaudeSignIn();
  const secrets = path.join(dataDir, "plugins", "accounts", "secrets");
  await fs.mkdir(secrets, { recursive: true });
  await fs.writeFile(
    path.join(secrets, "old.json"),
    JSON.stringify({ accessToken: "t", refreshToken: "", expiresAt: null }),
  );
  await fs.writeFile(
    status,
    '{"loggedIn":true,"email":"a@example.com","orgId":"org"}',
  );
  // No email or organization: the check reads the old token's organization, and waits here.
  await bb.storage.kv.set("accounts:v1", [{ ...account("old"), email: null }]);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let onChecking = () => {};
  const checking = new Promise<void>((resolve) => (onChecking = resolve));
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/v1/models")) {
      onChecking();
      await gate;
    }
    return new Response(null, {
      headers: { "anthropic-organization-id": "org" },
    });
  });
  const starts = vi.spyOn(ClaudeLogin.prototype, "start");
  const start = async () =>
    (
      (await harness.callRpc("claude.start", { id: "old" })) as {
        sessionId: string;
      }
    ).sessionId;
  try {
    await plugin(bb);
    const older = await start();
    const settled = (async () => {
      for (;;) {
        const polled = (await harness.callRpc("claude.poll", {
          sessionId: older,
        })) as {
          status: string;
        };
        if (polled.status !== "pending") return polled;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    await checking;
    await start();
    release();
    expect(await settled).toMatchObject({
      message: "This sign-in expired. Start again.",
    });
    // `start()` with no folder is Tab 2's setup-token.
    expect(starts.mock.calls.filter((args) => args.length === 0)).toEqual([]);
    // Only the newer sign-in's folder is left, once it started.
    await vi.waitFor(async () => {
      expect(starts).toHaveBeenCalledTimes(2);
      expect(
        await fs.readdir(path.join(dataDir, "plugins", "accounts", "profiles")),
      ).toHaveLength(1);
    });
  } finally {
    release();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// Windows refuses to delete a folder a running Claude still holds open (EBUSY): it stayed until the next start.
it("a replaced Claude account folder that can't be removed yet is tried again later", async () => {
  const { harness, dataDir, addAccount } = await fakeClaudeSignIn();
  const profiles = path.join(dataDir, "plugins", "accounts", "profiles");
  try {
    const signInAgain = await addAccount();
    const [replaced] = await fs.readdir(profiles);
    const rm = fs.rm;
    let busy = true;
    let onRefused = () => {};
    const refused = new Promise<void>((resolve) => (onRefused = resolve));
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (busy && target === path.join(profiles, replaced)) {
        onRefused();
        throw Object.assign(new Error("EBUSY: resource busy or locked"), {
          code: "EBUSY",
        });
      }
      return rm(target, options);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await signInAgain();
    await refused;
    expect(await fs.readdir(profiles)).toContain(replaced);
    busy = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await vi.waitFor(async () => {
      const left = await fs.readdir(profiles);
      expect(left).toHaveLength(1);
      expect(left).not.toContain(replaced);
    });
  } finally {
    vi.useRealTimers();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// A sign-in replaced while its folder was still being set up cleaned it up twice at once: one run's success left the
// other's retry timer behind, and it signed out a deleted folder after dispose (#5135).
it("two cleanups of one Claude account folder share one run, and its retry ends on dispose", async () => {
  const { harness, addAccount, list } = await fakeClaudeSignIn();
  const profiles = await import("./src/profile.js");
  const claude = await import("./src/claude.js");
  try {
    await addAccount();
    const [{ id }] = (await list()) as { id: string }[];
    let folder = "";
    let onPreparing = () => {};
    const preparing = new Promise<void>((resolve) => (onPreparing = resolve));
    let prepared = () => {};
    const prepareGate = new Promise<void>((resolve) => (prepared = resolve));
    // The older sign-in's folder setup waits; the newer one's writes nothing.
    vi.spyOn(profiles, "prepareProfile").mockImplementation(async (profile) => {
      if (folder) return;
      folder = profile;
      onPreparing();
      await prepareGate;
    });
    const signOut = vi.spyOn(claude, "signOut").mockResolvedValue();
    const rm = fs.rm;
    let removals = 0;
    let onRemoving = () => {};
    const removing = new Promise<void>((resolve) => (onRemoving = resolve));
    let refuse = () => {};
    const rmGate = new Promise<void>((resolve) => (refuse = resolve));
    // The first removal is refused; a second one succeeds once the first set its retry.
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (target !== folder) return rm(target, options);
      const first = (removals += 1) === 1;
      if (first) onRemoving();
      await rmGate;
      if (!first) return void (await new Promise(setImmediate));
      throw Object.assign(new Error("EBUSY: resource busy or locked"), {
        code: "EBUSY",
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await harness.callRpc("claude.start", { id });
    await preparing;
    // The newer start cleans the older folder up; then the older one's own setup does too.
    await harness.callRpc("claude.start", { id });
    await removing;
    prepared();
    await new Promise((resolve) => setImmediate(resolve));
    refuse();
    await new Promise((resolve) => setImmediate(resolve));
    const signedOut = () =>
      signOut.mock.calls.filter(([profile]) => profile === folder).length;
    expect(removals).toBe(1);
    expect(signedOut()).toBe(1);
    await harness.dispose();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(signedOut()).toBe(1);
  } finally {
    vi.useRealTimers();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("Reload queued behind a limit check never rechecks a replacement login", async () => {
  const { harness, addAccount, list } = await fakeClaudeSignIn();
  const claude = await import("./src/claude.js");
  let release = () => {};
  const baseline = new Promise<null>(
    (resolve) => (release = () => resolve(null)),
  );
  const providerId = "claude-code";
  harness.sdk.stub("threads.get", async () =>
    makeThreadResponse({ id: "t", providerId, executionTarget: "local" }),
  );
  try {
    const signInAgain = await addAccount();
    await list(true);
    await harness.resolveProviderEnv(providerId, {
      threadId: "t",
      hostId: "h",
    });
    vi.spyOn(claude, "profileUsage").mockReturnValueOnce(baseline);
    const windows = [
      { label: "Weekly limit", usedPercent: 17, resetsAt: null },
    ];
    const reads = vi
      .spyOn(claude, "claudeUsage")
      .mockResolvedValue({ windows, credits: null });
    const { errors } = await harness.emitThreadEvent(
      "turn.failed",
      makeTurnFailedEvent({
        threadId: "t",
        errorInfo: {
          category: "rate-limit",
          providerCode: null,
          httpStatusCode: 429,
        },
      }),
    );
    expect(errors).toEqual([]);
    const reload = list(true);
    await signInAgain();
    await vi.waitFor(async () =>
      expect(await list()).toMatchObject([{ windows }]),
    );
    release();
    await reload;
    expect(reads).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await harness.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it.each(["h", "paired"])("Claude ignores old logins on %s", async (hostId) => {
  const { harness, addAccount, list } = await fakeClaudeSignIn();
  const providerId = "claude-code";
  harness.sdk.stub("threads.get", async () =>
    makeThreadResponse({ id: "t", providerId, executionTarget: "local" }),
  );
  const start = () =>
    harness.resolveProviderEnv(providerId, { threadId: "t", hostId });
  const expired = makeTurnFailedEvent({
    threadId: "t",
    errorInfo: {
      category: "unauthorized",
      providerCode: "authentication_failed",
      httpStatusCode: 401,
    },
  });
  const fail = async () => {
    const { errors } = await harness.emitThreadEvent("turn.failed", expired);
    expect(errors).toEqual([]);
  };
  try {
    const signInAgain = await addAccount();
    await start();
    await signInAgain();
    await fail();
    expect(await list()).toMatchObject([{ localSignedOut: false }]);
    await start();
    await fail();
    expect(await list()).toMatchObject([{ localSignedOut: true }]);
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// A token in the shared settings.json leaves `claude auth status` with no org: Add stops after Step 1 and says why,
// and only a real org mismatch says "same Claude account" (#4668).
it("Claude Add says why it can't confirm the account instead of calling it a mismatch", async () => {
  const { bb, harness, status, argsLog, signIn } = await fakeClaudeSignIn();
  const add = async (org?: string) => {
    const polled = await signIn(org);
    expect(polled.status).toBe("error");
    return polled.message;
  };
  try {
    await plugin(bb);
    await fs.writeFile(
      status,
      '{"loggedIn":true,"authMethod":"oauth_token","email":null,"orgId":null}',
    );
    expect(await add()).toContain(
      "If ~/.claude/settings.json sets a token or key",
    );
    expect(await fs.readFile(argsLog, "utf8")).not.toContain("setup-token");
    await fs.writeFile(
      status,
      '{"loggedIn":true,"email":"me@example.com","orgId":"org_me"}',
    );
    expect(await add()).toBe(
      "Couldn't confirm which Claude account you approved. Try again.",
    );
    expect(await add("org_other")).toBe(
      "Both sign-ins must use the same Claude account. Start again.",
    );
    expect((await bb.storage.kv.get("accounts:v1")) ?? []).toEqual([]);
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// Accounts saved before organizations have no `org` (#748). The one labelled a@ (This Mac's account) holds b's token,
// and b is a confirmed organization: it gets a warning but keeps running. Old cards are never compared with each
// other's tokens, one with no email is never flagged, and an offline read flags nothing.
it("Claude warns about an old account on another account's token, and Sign in again with its email fixes it", async () => {
  const { bb, harness, status, signIn, list } = await fakeClaudeSignIn();
  const dataDir = path.dirname(status);
  const tokens: Record<string, string> = {
    "legacy-old": "org_b",
    "unnamed-old": "org_b",
    "twin-old": "org_b",
    "copy-old": "org_a",
  };
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const token =
      new Headers(init?.headers)
        .get("authorization")
        ?.slice("Bearer ".length) ?? "";
    if (token === "offline-old") throw new TypeError("fetch failed");
    return new Response(null, {
      headers: { "anthropic-organization-id": tokens[token] ?? "org_a" },
    });
  });
  const secrets = path.join(dataDir, "plugins", "accounts", "secrets");
  await fs.mkdir(secrets, { recursive: true });
  for (const id of ["legacy", "unnamed", "twin", "copy", "offline"])
    await fs.writeFile(
      path.join(secrets, `${id}.json`),
      JSON.stringify({
        accessToken: `${id}-old`,
        refreshToken: "",
        expiresAt: null,
      }),
    );
  const old = (id: string, email: string | null, createdAt: number) => ({
    ...account(id),
    email,
    org: null,
    profile: null,
    createdAt,
  });
  await fs.mkdir(path.join(dataDir, "native"), { recursive: true });
  await fs.writeFile(
    path.join(dataDir, "native", ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        emailAddress: "a@example.com",
        organizationUuid: "org_a",
      },
    }),
  );
  await fs.writeFile(path.join(dataDir, "host-id"), "h\n");
  await bb.storage.kv.set("accounts:v1", [
    old("legacy", "a@example.com", 1),
    old("unnamed", null, 2),
    old("twin", "b@example.com", 3),
    old("copy", "a@example.com", 4),
    old("offline", "c@example.com", 5),
    { ...account("b"), org: "org_b", profile: "pb", createdAt: 6 },
  ]);
  await bb.storage.kv.set("order:v1", {
    "claude-code": ["legacy", "local", "b"],
  });
  await bb.storage.kv.set("mac-login:v1", true);
  const signedInAs = (email: string, org: string) =>
    fs.writeFile(status, JSON.stringify({ loggedIn: true, email, orgId: org }));
  try {
    await plugin(bb);
    await vi.waitFor(async () =>
      expect(await list()).toMatchObject([
        { id: "local", otherAccount: false },
        {
          id: "legacy",
          inUse: true,
          error: "This login belongs to another account. Sign in again.",
          signedOut: false,
          localSignedOut: false,
          otherAccount: true,
        },
        { id: "unnamed", otherAccount: false },
        { id: "twin", otherAccount: false },
        { id: "copy", otherAccount: false },
        { id: "offline", otherAccount: false },
        { id: "b", otherAccount: false },
      ]),
    );
    // A warning only: the turn still runs on the card's token, as before.
    expect(
      await harness.resolveProviderEnv("claude-code", {
        threadId: "t",
        projectId: "p",
        hostId: "h",
      }),
    ).toContainEqual(
      expect.objectContaining({
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "legacy-old",
      }),
    );
    // An account with `org` still refuses another organization; one without can't become an account already added.
    await signedInAs("b@example.com", "org_a");
    expect((await signIn("org_a", "b")).message).toContain(
      "That is a different Claude account.",
    );
    await signedInAs("b@example.com", "org_b");
    expect((await signIn("org_b", "twin")).message).toBe(
      "b@example.com is already added. Remove this one instead.",
    );
    // With no email to match, an old card keeps its token's organization check: a@ can't take b's card.
    await signedInAs("a@example.com", "org_a");
    expect((await signIn("org_a", "unnamed")).message).toContain(
      "That is a different Claude account.",
    );
    // Sign in again as a@ fixes it. It becomes This Mac's account, which was in use: the copy keeps the selection.
    await harness.callRpc("accounts.use", {
      provider: "claude-code",
      id: "local",
    });
    await harness.callRpc("accounts.move", {
      provider: "claude-code",
      id: "legacy",
      direction: "down",
    });
    expect((await signIn("org_a", "legacy")).status).toBe("complete");
    expect(await list()).toMatchObject([
      { id: "legacy", inUse: true, signedOut: false, otherAccount: false },
      { id: "unnamed" },
      { id: "twin" },
      { id: "copy" },
      { id: "offline" },
      { id: "b" },
    ]);
    const saved = (await bb.storage.kv.get("accounts:v1")) as {
      id: string;
      org: string | null;
    }[];
    expect(saved.find((entry) => entry.id === "legacy")?.org).toBe("org_a");
    expect(saved.find((entry) => entry.id === "unnamed")?.org).toBeNull();
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// Windows can't run agy's terminal sign-in, so Add and Approve for Cloud say so, even when the agy lookup misses an
// installed agy or This Computer's probe has no email (#3437).
it("Antigravity Add on Windows says it is macOS and Linux only, never to install agy", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-test-"));
  dirs.push(dataDir);
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      system: {
        usageLimits: async () => ({
          "acp-antigravity": { status: "ok", accountEmail: null, planLabel: null, windows: [] },
        }),
      },
    },
  });
  await plugin(bb);
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    await expect(new AntigravityLogin().start(os.tmpdir())).rejects.toThrow("works on macOS and Linux");
    await expect(harness.callRpc("antigravity.start", { mac: true, cloud: true })).rejects.toThrow(
      "works on macOS and Linux",
    );
  } finally {
    platform.mockRestore();
  }
});

it.skipIf(process.platform === "win32")(
  "ClaudeLogin does not warn after opening the browser when CLI exits with sensitive output",
  async () => {
    const dataDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "accounts-claude-exit-"),
    );
    dirs.push(dataDir);
    const bin = path.join(dataDir, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(
      path.join(bin, "claude"),
      `#!/bin/sh
"$BROWSER" "https://claude.ai/oauth/authorize?code=true&state=test"
sleep 0.35
echo "Proxy http://proxyuser:proxypass@proxy.corp:8080 failed for alice@corp.com at /Users/alice/secret" >&2
exit 1
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
    const warnings: string[] = [];
    const login = new ClaudeLogin(
      dataDir,
      () => undefined,
      (message) => warnings.push(message),
    );
    try {
      const { sessionId } = login.start();
      await vi.waitFor(
        () => {
          expect(() => login.poll(sessionId)).toThrow();
        },
        { timeout: 5_000 },
      );
      expect(warnings).toEqual([]);
    } finally {
      login.stopAll();
      vi.unstubAllEnvs();
    }
  },
);

it("updates Claude usage bars from real turns without calling /v1/messages, preserves Fable, and isolates mid-turn switches", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "accounts-live-rl-"));
  dirs.push(dataDir);
  await fs.writeFile(path.join(dataDir, "host-id"), "h\n");
  const threadsById = new Map([
    ["t-local", makeThreadResponse({ id: "t-local", providerId: "claude-code", executionTarget: "local" })],
    ["t-cloud", makeThreadResponse({ id: "t-cloud", providerId: "claude-code", executionTarget: "cloud" })],
  ]);
  const { bb, harness } = createFakePluginHost({
    pluginId: "accounts",
    dataDir,
    sdk: {
      threads: {
        get: async ({ threadId }) => threadsById.get(threadId)!,
      },
      cloudroom: {
        claudeAuth: async () => ({ state: "connected" }),
      },
    },
  });
  const home = path.join(dataDir, "plugins", "accounts");
  await fs.mkdir(path.join(home, "secrets"), { recursive: true });
  for (const id of ["a", "b"]) {
    await fs.writeFile(
      path.join(home, "secrets", `${id}.json`),
      JSON.stringify({ accessToken: id, refreshToken: "", expiresAt: null }),
    );
  }
  const future = Date.now() + 86_400_000;
  await bb.storage.kv.set("accounts:v1", [account("a"), account("b")]);
  await bb.storage.kv.set("order:v1", { "claude-code": ["a", "b"] });
  await bb.storage.kv.set("cloud:v1", "a");
  await bb.storage.kv.set("usage:v1", {
    a: [{ label: "Weekly · Fable", usedPercent: 90, resetsAt: future, model: "fable", checkedAt: Date.now() - 10_000 }],
  });
  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith("/v1/messages"))
      throw new Error("Must never send fake /v1/messages pings");
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await plugin(bb);
    // Start a Local turn on account A, then switch to B before the turn's rate_limit_event arrives.
    await harness.resolveProviderEnv("claude-code", {
      threadId: "t-local",
      projectId: "p",
      hostId: "h",
    });
    await harness.callRpc("accounts.use", {
      provider: "claude-code",
      id: "b",
      cloud: true,
    });
    const observed = Date.now();
    await harness.emitThreadEvent("experimental_provider.rateLimits", {
      threadId: "t-local",
      observedAtMs: observed,
      rateLimits: {
        providerId: "claude-code",
        status: "allowed",
        kind: "subscription-window",
        reachedReason: null,
        overageStatus: null,
        overageReason: null,
        windows: [
          { providerKey: "five_hour", label: "Five-hour limit", status: "allowed", resetsAtMs: future, usedPercent: 22 },
          { providerKey: "seven_day", label: "Weekly limit", status: "allowed", resetsAtMs: future, usedPercent: 64 },
        ],
      },
    });
    // Also emit a live Cloud turn on B (now active in Cloud).
    await harness.emitThreadEvent("experimental_provider.rateLimits", {
      threadId: "t-cloud",
      observedAtMs: observed + 50,
      rateLimits: {
        providerId: "claude-code",
        status: "allowed",
        kind: "subscription-window",
        reachedReason: null,
        overageStatus: null,
        overageReason: null,
        windows: [
          { providerKey: "five_hour", label: "Five-hour limit", status: "allowed", resetsAtMs: future, usedPercent: 5 },
        ],
      },
    });
    const list = (await harness.callRpc("accounts.list", {
      provider: "claude-code",
    })) as { id: string; windows: { label: string; usedPercent: number }[] }[];
    const aRow = list.find((r) => r.id === "a")!;
    const bRow = list.find((r) => r.id === "b")!;
    // A kept its existing Fable bar and received its finishing turn's 5h/7d; B received only its Cloud turn.
    expect(aRow.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Weekly · Fable", usedPercent: 90 }),
        expect.objectContaining({ label: "Five-hour limit", usedPercent: 22 }),
        expect.objectContaining({ label: "Weekly limit", usedPercent: 64 }),
      ]),
    );
    expect(bRow.windows).toEqual([
      expect.objectContaining({ label: "Five-hour limit", usedPercent: 5 }),
    ]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/v1/messages"))).toBe(false);
  } finally {
    await harness.dispose();
    vi.unstubAllGlobals();
  }
});
