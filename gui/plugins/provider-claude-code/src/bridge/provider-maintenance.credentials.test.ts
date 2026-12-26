import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  keychain: "",
  file: "",
  throttle: null as string | null,
  securityCalls: [] as string[][],
  // One entry per `security` call, in order: an error fails that call, null (or no entry) answers with `keychain`.
  securityErrors: [] as (Error | null)[],
}));

vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: readonly string[],
    _options: object,
    callback: (
      error: Error | null,
      result: { stdout: string; stderr: string },
    ) => void,
  ) => {
    // Only a `security` run counts as a Keychain lookup.
    if (file !== "security") return callback(null, { stdout: "", stderr: "" });
    state.securityCalls.push([...args]);
    const error = state.securityErrors.shift() ?? null;
    callback(error, { stdout: error ? "" : state.keychain, stderr: "" });
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: (file: string) => {
      if (file.includes("cloudroom-claude-usage-throttle")) {
        return state.throttle === null
          ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
          : Promise.resolve(state.throttle);
      }
      return Promise.resolve(
        file.endsWith(".credentials.json")
          ? state.file
          : JSON.stringify({ oauthAccount: { emailAddress: null } }),
      );
    },
    writeFile: (file: string, content: string) => {
      if (file.includes("cloudroom-claude-usage-throttle")) {
        state.throttle = content;
      }
      return Promise.resolve();
    },
    unlink: (file: string) => {
      if (file.includes("cloudroom-claude-usage-throttle")) {
        state.throttle = null;
      }
      return Promise.resolve();
    },
  },
}));

vi.mock("@cloudroom/plugin-sdk/provider-bridge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@cloudroom/plugin-sdk/provider-bridge")
  >()),
  experimental_resolveExecutablePath: () => Promise.resolve("/test/claude"),
  experimental_readCliVersion: () => Promise.resolve("2.1.318"),
}));

import {
  __testing,
  getClaudeProviderHealth,
  getClaudeProviderUsage,
} from "./provider-maintenance.js";

const originalPlatform = process.platform;

beforeAll(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: "darwin",
  });
});

afterAll(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: originalPlatform,
  });
  vi.unstubAllGlobals();
});

function saveLogin(fields: Record<string, unknown>) {
  const credentials = JSON.stringify({
    claudeAiOauth: {
      accessToken: "test-access-token",
      expiresAt: null,
      subscriptionType: "pro",
      rateLimitTier: "default_claude_max_5x",
      ...fields,
    },
  });
  state.file = credentials;
  state.keychain = Buffer.from(credentials, "utf8").toString("hex");
}

/** The error Node's execFile gives when `security` exits with `code`, or is killed at the timeout (null). */
function securityFailure(code: number | null) {
  return Object.assign(new Error("Command failed: security"), {
    code,
    killed: code === null,
    signal: code === null ? "SIGTERM" : null,
  });
}

beforeEach(() => {
  state.throttle = null;
  state.securityCalls = [];
  state.securityErrors = [];
  __testing.resetUsageThrottle();
  saveLogin({});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ limits: [] }),
    }),
  );
});

describe("Claude Code credential loading", () => {
  it("loads a hex-encoded Keychain credential", async () => {
    state.file = "";

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({
      supported: true,
      usage: expect.objectContaining({ status: "ok" }),
    });
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer test-access-token",
    });
  });

  it("uses the credential file when the Keychain value is invalid", async () => {
    state.keychain = "invalid-keychain-value";

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({
      supported: true,
      usage: expect.objectContaining({ status: "ok" }),
    });
  });

  it.each([
    // `security` exits with the low byte of the OSStatus: -128 (userCanceledErr) gives 128.
    ["the user pressed Cancel", 128],
    // Node kills `security` with SIGTERM at the 10 second timeout, so there is no exit code.
    ["the 10 second timeout ended it", null],
  ])(
    "does not ask the Keychain a second time after it refuses a read (%s)",
    async (_refusal, code) => {
      state.securityErrors = [securityFailure(code)];

      const result = await getClaudeProviderUsage();

      expect(state.securityCalls).toHaveLength(1);
      expect(result).toEqual({
        supported: true,
        usage: expect.objectContaining({ status: "ok" }),
      });
    },
  );

  it("still finds a Keychain login saved under another account name", async () => {
    state.file = "";
    state.securityErrors = [securityFailure(44)];

    const result = await getClaudeProviderUsage();

    expect(state.securityCalls).toHaveLength(2);
    expect(state.securityCalls[0]).toContain("-a");
    expect(state.securityCalls[1]).not.toContain("-a");
    expect(result).toEqual({
      supported: true,
      usage: expect.objectContaining({ status: "ok" }),
    });
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer test-access-token",
    });
  });

  it("distinguishes usage-check throttling from an exhausted Claude limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 429 }),
    );

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({
      supported: true,
      usage: expect.objectContaining({
        status: "error",
        message:
          "Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.",
      }),
    });
  });

  it.each([
    [
      "an inference-only setup token says to sign in again",
      ["user:inference"],
      0,
    ],
    ["malformed scopes read usage as before", "user:inference", 1],
  ])("usage when %s", async (_case, scopes, calls) => {
    saveLogin({ scopes, subscriptionType: null });

    const result = await getClaudeProviderUsage();

    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(result).toEqual({
      supported: true,
      usage: calls
        ? expect.objectContaining({ status: "ok" })
        : expect.objectContaining({
            status: "error",
            message: expect.stringContaining("Sign in to Claude Code again"),
          }),
    });
  });

  it("enforces a Retry-After 429 cooldown across bridge restarts", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ "retry-after": "120" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await getClaudeProviderUsage();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Immediate repeat and simulated cold restart both stay gated without calling Anthropic.
    await getClaudeProviderUsage();
    __testing.resetUsageThrottle(false);
    const afterRestart = await getClaudeProviderUsage();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(afterRestart).toEqual({
      supported: true,
      usage: expect.objectContaining({
        status: "error",
        message:
          "Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.",
      }),
    });
  });
});

describe("Claude Code login expiry", () => {
  const HOUR_MS = 60 * 60_000;
  const renewable = {
    expiresAt: Date.now() - HOUR_MS,
    refreshToken: "test-refresh-token",
    refreshTokenExpiresAt: Date.now() + 30 * 24 * HOUR_MS,
  };
  const renewMessage =
    "Claude renews its sign-in on its next reply. Usage shows after that.";

  it.each([
    ["the access token is valid", { expiresAt: Date.now() + HOUR_MS }, "ready"],
    ["Claude Code can renew the expired access token", renewable, "ready"],
    [
      "an older Claude Code saved no end for the refresh token",
      { ...renewable, refreshTokenExpiresAt: undefined },
      "ready",
    ],
    [
      "a malformed refresh-token end reads as missing",
      { ...renewable, refreshTokenExpiresAt: "soon" },
      "ready",
    ],
    [
      "the refresh token has ended too",
      { ...renewable, refreshTokenExpiresAt: Date.now() - 1 },
      "expired",
    ],
    [
      "there is no refresh token",
      { ...renewable, refreshToken: undefined },
      "expired",
    ],
    [
      "Claude Code ended the login",
      { expiresAt: Date.now() + HOUR_MS, refreshToken: "" },
      "unauthenticated",
    ],
  ])("health when %s", async (_case, login, status) => {
    saveLogin(login);

    const result = await getClaudeProviderHealth();

    expect(result).toEqual({
      supported: true,
      health: expect.objectContaining({ status }),
    });
  });

  it("keeps a login Claude Code ended in the Keychain signed out, despite an old credential file", async () => {
    saveLogin(renewable);
    const ended = JSON.stringify({
      claudeAiOauth: {
        accessToken: "",
        refreshToken: "",
        expiresAt: 0,
        loginEnded: "time_limit",
      },
    });
    state.keychain = Buffer.from(ended, "utf8").toString("hex");

    const [health, usage] = await Promise.all([
      getClaudeProviderHealth(),
      getClaudeProviderUsage(),
    ]);

    expect(health).toEqual({
      supported: true,
      health: expect.objectContaining({
        status: "unauthenticated",
        // The claude this machine has, by full path, or plain `claude`.
        loginCommand: expect.stringMatching(/(^|\/)claude auth login$/u),
      }),
    });
    expect(usage).toEqual({
      supported: true,
      usage: { status: "unauthenticated" },
    });
  });

  it("waits for Claude Code to renew before reading usage", async () => {
    saveLogin(renewable);

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({
      supported: true,
      usage: {
        status: "error",
        message: renewMessage,
        planLabel: "Max",
        accountEmail: null,
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports usage as expired when Claude Code can't renew", async () => {
    saveLogin({ ...renewable, refreshTokenExpiresAt: Date.now() - 1 });

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({ supported: true, usage: { status: "expired" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a renewable login waits for Claude Code", renewable, "error"],
    ["a login without a refresh token is expired", {}, "expired"],
  ])("on a 401, %s", async (_case, login, status) => {
    saveLogin({ ...login, expiresAt: Date.now() + HOUR_MS });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401 }),
    );

    const result = await getClaudeProviderUsage();

    expect(result).toEqual({
      supported: true,
      usage:
        status === "error"
          ? expect.objectContaining({ status, message: renewMessage })
          : { status },
    });
  });
});
