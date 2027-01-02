import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetChatGptCloudflareCookiesForTests } from "../ai/chatgpt-fetch.js";
import { CodexAppServerExitedError } from "./app-server-connection.js";
import { resolveAppServerLaunch } from "./bridge.js";
import {
  __testing,
  getCodexProviderHealth,
  getCodexProviderInstallationStatus,
  getCodexProviderUsage,
} from "./provider-maintenance.js";

function installationStatus() {
  return {
    executableName: "codex",
    executablePath: "/usr/local/bin/codex",
    installed: true,
    installSource: "npmGlobal" as const,
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    minimumSupportedVersion: "0.136.0",
    npmPackageName: "@openai/codex",
    npmGlobalPackageVersion: "1.0.0",
    installAction: {
      kind: "update" as const,
      label: "Update" as const,
      command: "codex update",
    },
    needsUpdate: true,
    versionUnsupported: false,
  };
}

describe("Codex provider maintenance", () => {
  it("normalizes subscription windows and plan labels at the plugin boundary", () => {
    expect(
      __testing.normalizeUsage(
        {
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 42.4,
              reset_at: 1_750_000_000,
              limit_window_seconds: 18_000,
            },
            secondary_window: {
              used_percent: 120,
              reset_at: null,
              limit_window_seconds: 604_800,
            },
          },
        },
        "codex@example.com",
      ),
    ).toEqual({
      status: "ok",
      accountEmail: "codex@example.com",
      planLabel: "Plus",
      plan: { id: "plus", multiplier: null },
      credits: null,
      windows: [
        {
          label: "Current session",
          kind: "five-hour",
          usedPercent: 42,
          resetsAt: "2025-06-15T15:06:40.000Z",
        },
        {
          label: "Weekly limit",
          kind: "weekly",
          usedPercent: 100,
          resetsAt: null,
        },
      ],
    });
  });

  it("owns the stricter CLI requirement for thread rewind", () => {
    expect(__testing.minimumSupportedVersionForRequirement()).toBe("0.136.0");
    expect(
      __testing.minimumSupportedVersionForRequirement("thread_rewind"),
    ).toBe("0.143.0");
  });

  it("resolves a fresh typed update plan and rejects a stale action", () => {
    expect(
      __testing.buildProviderInstallationRun(installationStatus(), "update"),
    ).toEqual({
      available: true,
      command: {
        command: "/usr/local/bin/codex",
        args: ["update"],
        displayCommand: "codex update",
      },
      verification: { kind: "version_at_least", version: "1.1.0" },
      fallback: {
        command: "sh",
        args: [
          "-c",
          "curl -fsSL --proto '=https' --proto-redir '=https' https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
        ],
        displayCommand:
          "curl -fsSL --proto '=https' --proto-redir '=https' https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
      },
    });
    expect(
      __testing.buildProviderInstallationRun(
        installationStatus(),
        "update",
        "/opt/homebrew",
      ),
    ).toMatchObject({
      command: {
        command: "npm",
        args: [
          "install",
          "-g",
          "--prefix",
          "/opt/homebrew",
          "@openai/codex@latest",
        ],
      },
    });
    // A broken npm Codex is reinstalled into the prefix that owns it.
    expect(
      __testing.buildProviderInstallationRun(
        {
          ...installationStatus(),
          installed: false,
          installSource: "notInstalled",
          currentVersion: null,
          installAction: {
            kind: "install",
            label: "Install",
            command: "npm install -g @openai/codex@latest",
          },
          needsUpdate: false,
        },
        "install",
        "/Users/me/.local",
      ),
    ).toMatchObject({
      available: true,
      command: {
        command: "npm",
        args: [
          "install",
          "-g",
          "--prefix",
          "/Users/me/.local",
          "@openai/codex@latest",
        ],
      },
      verification: { kind: "installed" },
    });
    expect(
      __testing.buildProviderInstallationRun(installationStatus(), "install"),
    ).toEqual({
      available: false,
      message:
        "Codex install is not available on this host: Codex 1.0.0 is installed. Run update instead.",
    });
  });

  it("runs Windows' install.ps1 so the user Path keeps its REG_EXPAND_SZ kind", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const run = __testing.buildProviderInstallationRun(
        installationStatus(),
        "update",
      );
      const fallback = run.available ? run.fallback : undefined;
      expect(fallback).toMatchObject({
        command: "powershell.exe",
        displayCommand:
          "try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }; $ProgressPreference = 'SilentlyContinue'; $env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
      });
      const script = fallback?.args.at(-1) ?? "";
      // Raw Path and its kind before, written back with that kind after.
      expect(script).toContain(
        "$p = $k.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')",
      );
      expect(script).toContain("$k.SetValue('Path', $p, $t)");
      expect(script).toContain(
        "-Command 'try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }; $ProgressPreference = ''SilentlyContinue''; $env:CODEX_NON_INTERACTIVE=''1''; irm https://chatgpt.com/codex/install.ps1 | iex'",
      );
      // Windows command lines escape double quotes in ways PowerShell misreads.
      expect(script).not.toContain('"');
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("Codex credential health and usage", () => {
  const tempDirs: string[] = [];
  let homeDir: string;

  function base64UrlJson(value: object): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
  }

  function createAccessToken(args: {
    accountId: string;
    email: string;
    expSeconds: number;
  }): string {
    const payload = {
      exp: args.expSeconds,
      email: args.email,
      "https://api.openai.com/auth": { chatgpt_account_id: args.accountId },
    };
    return `${base64UrlJson({ alg: "none", typ: "JWT" })}.${base64UrlJson(payload)}.sig`;
  }

  async function writeAuthJson(contents: string): Promise<void> {
    const codexHome = path.join(homeDir, ".codex");
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(path.join(codexHome, "auth.json"), contents);
  }

  function writeChatGptAuth(accessToken: string): Promise<void> {
    return writeAuthJson(
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: accessToken, refresh_token: "refresh" },
      }),
    );
  }

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "bb-codex-maint-"));
    tempDirs.push(homeDir);
    const binDir = path.join(homeDir, "bin");
    await fs.mkdir(binDir);
    await fs.writeFile(
      path.join(binDir, "codex"),
      '#!/bin/sh\necho "codex-cli 0.150.0"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetChatGptCloudflareCookiesForTests();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { force: true, recursive: true })),
    );
  });

  it("reports unauthenticated when auth.json is missing", async () => {
    await expect(getCodexProviderHealth()).resolves.toEqual({
      supported: true,
      health: {
        status: "unauthenticated",
        statusMessage: null,
        accountEmail: null,
        planLabel: null,
        installedVersion: "0.150.0",
        minimumSupportedVersion: "0.136.0",
        canInstall: true,
        canUpdate: true,
        loginCommand: `${path.join(homeDir, "bin", "codex")} login`,
      },
    });
    await expect(getCodexProviderUsage()).resolves.toEqual({
      supported: true,
      usage: { status: "unauthenticated" },
    });
  });

  it("reports expired usage only when no refresh token can renew the access token", async () => {
    const accessToken = createAccessToken({
      accountId: "account-123",
      email: "codex@example.com",
      expSeconds: Math.floor(Date.now() / 1000) - 60,
    });
    await writeChatGptAuth(accessToken);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(getCodexProviderHealth()).resolves.toMatchObject({
      health: {
        status: "expired",
        accountEmail: "codex@example.com",
        installedVersion: "0.150.0",
      },
    });
    // Codex renews it on its next request, so usage is unread, not a sign-in.
    await expect(getCodexProviderUsage()).resolves.toMatchObject({
      usage: { status: "error", accountEmail: "codex@example.com" },
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await writeAuthJson(
      JSON.stringify({ tokens: { access_token: accessToken } }),
    );
    await expect(getCodexProviderUsage()).resolves.toEqual({
      supported: true,
      usage: { status: "expired" },
    });
  });

  it("treats API-key auth as ready with no subscription usage to report", async () => {
    await writeAuthJson(
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test" }),
    );

    await expect(getCodexProviderHealth()).resolves.toMatchObject({
      health: { status: "ready", accountEmail: null },
    });
    await expect(getCodexProviderUsage()).resolves.toEqual({
      supported: true,
      usage: {
        status: "error",
        message:
          "Codex is authenticated with an API key, which has no subscription usage limits.",
        planLabel: null,
        accountEmail: null,
      },
    });

    // A launcher whose native binary is gone must not look ready (#907)...
    const codex = path.join(homeDir, "bin", "codex");
    await fs.writeFile(
      codex,
      "#!/bin/sh\necho 'Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: pnpm add -g @openai/codex@latest' >&2\nexit 1\n",
    );
    await expect(getCodexProviderHealth()).resolves.toMatchObject({
      health: {
        status: "unknown",
        statusMessage: expect.stringContaining(
          "Reinstall Codex: pnpm add -g @openai/codex@latest",
        ),
      },
    });
    // Only this fake bin on PATH, so no real npm runs.
    vi.stubEnv("PATH", path.dirname(codex));
    // ...and offers a reinstall instead of looking installed.
    await expect(getCodexProviderInstallationStatus()).resolves.toMatchObject({
      installed: false,
      executablePath: codex,
      installAction: { kind: "install" },
    });
    // ...but an unclear probe failure keeps it ready and installed.
    await fs.writeFile(codex, "#!/bin/sh\nexit 1\n");
    await expect(getCodexProviderHealth()).resolves.toMatchObject({
      health: { status: "ready" },
    });
    await expect(getCodexProviderInstallationStatus()).resolves.toMatchObject({
      installed: true,
      installAction: null,
    });
  });

  it("surfaces an auth.json that is not JSON as unknown health, not as unauthenticated", async () => {
    await writeAuthJson("{not json");

    await expect(getCodexProviderHealth()).resolves.toMatchObject({
      supported: true,
      health: { status: "unknown", statusMessage: expect.any(String) },
    });
    await expect(getCodexProviderUsage()).resolves.toMatchObject({
      supported: true,
      usage: { status: "error", message: expect.any(String) },
    });
  });

  // #96: running a binary inside a flagged Codex.app gets the whole app moved to the Bin.
  it.skipIf(process.platform === "win32")(
    "never runs the Codex inside Codex.app, through PATH or the official path, and offers Install",
    async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", {
        ...platform,
        value: "darwin",
      });
      // Root skips Homebrew and /usr/local, so a Codex on this machine can't answer.
      const getuid = vi.spyOn(process, "getuid").mockReturnValue(0);
      try {
        const binDir = path.join(homeDir, "bin");
        await fs.rm(path.join(binDir, "codex"));
        // Only the fake bin, so no npm runs either.
        vi.stubEnv("PATH", binDir);
        const bundled = path.join(
          homeDir,
          "Applications/Codex.app/Contents/Resources/codex",
        );
        const ran = path.join(homeDir, "bundled-codex-ran");
        await fs.mkdir(path.dirname(bundled), { recursive: true });
        const script = `#!/bin/sh\n: > '${ran}'\necho "codex-cli 0.150.0"\n`;
        await fs.writeFile(bundled, script, { mode: 0o755 });
        await fs.symlink(bundled, path.join(binDir, "codex"));
        const official = path.join(
          homeDir,
          ".codex/packages/standalone/current/codex",
        );
        await fs.mkdir(path.dirname(official), { recursive: true });
        await fs.symlink(bundled, official);
        const bundledRan = () =>
          fs.access(ran).then(
            () => true,
            () => false,
          );

        const status = await getCodexProviderInstallationStatus();
        const health = await getCodexProviderHealth();
        const usage = await getCodexProviderUsage();
        expect(await bundledRan()).toBe(false);
        expect(status).toMatchObject({
          installed: false,
          executablePath: null,
          installAction: { kind: "install" },
        });
        expect(health).toMatchObject({
          health: { status: "not_installed", loginCommand: null },
        });
        expect(usage).toMatchObject({ usage: { status: "not_installed" } });
        expect(() => resolveAppServerLaunch()).toThrow(
          CodexAppServerExitedError,
        );

        // Log in runs the safe Codex we found, quoted, whatever else PATH holds.
        const safe = path.join(homeDir, "My Tools", "codex");
        await fs.mkdir(path.dirname(safe));
        await fs.writeFile(safe, '#!/bin/sh\necho "codex-cli 0.150.0"\n', {
          mode: 0o755,
        });
        vi.stubEnv("PATH", `${path.dirname(safe)}${path.delimiter}${binDir}`);
        await expect(getCodexProviderHealth()).resolves.toMatchObject({
          health: {
            status: "unauthenticated",
            loginCommand: `'${safe}' login`,
          },
        });
        expect(await bundledRan()).toBe(false);
      } finally {
        getuid.mockRestore();
        Object.defineProperty(process, "platform", platform);
      }
    },
  );

  // Cloud runs Codex on this Mac's ChatGPT login, so its usage shows without a Codex CLI here.
  it.skipIf(process.platform === "win32")(
    "reads usage from the saved ChatGPT login when no Codex CLI is installed",
    async () => {
      // Root skips Homebrew and /usr/local, so a Codex on this machine can't answer.
      const getuid = vi.spyOn(process, "getuid").mockReturnValue(0);
      try {
        const binDir = path.join(homeDir, "bin");
        await fs.rm(path.join(binDir, "codex"));
        vi.stubEnv("PATH", binDir);
        const token = (expSeconds: number) =>
          createAccessToken({
            accountId: "account-123",
            email: "codex@example.com",
            expSeconds,
          });
        await writeChatGptAuth(token(Math.floor(Date.now() / 1000) - 60));
        await expect(getCodexProviderUsage()).resolves.toEqual({
          supported: true,
          usage: { status: "not_installed" },
        });
        await writeChatGptAuth(token(Math.floor(Date.now() / 1000) + 3600));
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof fetch>().mockResolvedValue(
            new Response(JSON.stringify({ plan_type: "plus" }), {
              status: 200,
            }),
          ),
        );
        await expect(getCodexProviderUsage()).resolves.toMatchObject({
          usage: { status: "ok", accountKey: "openai:chatgpt:account-123" },
        });
        // A rejected login can't be fixed with "Sign in" (`codex login`) without the CLI.
        vi.stubGlobal(
          "fetch",
          vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response("", { status: 401 })),
        );
        await expect(getCodexProviderUsage()).resolves.toEqual({
          supported: true,
          usage: { status: "not_installed" },
        });
        // Local Codex threads still need the CLI.
        await expect(getCodexProviderHealth()).resolves.toMatchObject({
          health: { status: "not_installed" },
        });
      } finally {
        getuid.mockRestore();
      }
    },
  );

  it("fetches usage with the ChatGPT token and retries once through a Cloudflare challenge", async () => {
    const accessToken = createAccessToken({
      accountId: "account-123",
      email: "codex@example.com",
      expSeconds: Math.floor(Date.now() / 1000) + 3600,
    });
    await writeChatGptAuth(accessToken);
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock
      .mockResolvedValueOnce(
        new Response("challenge", {
          status: 403,
          headers: {
            "cf-mitigated": "challenge",
            "set-cookie": "__cf_bm=cloudflare-cookie; Path=/; Secure; HttpOnly",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 10,
                reset_at: 1_750_000_000,
                limit_window_seconds: 18_000,
              },
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getCodexProviderUsage()).resolves.toEqual({
      supported: true,
      usage: {
        status: "ok",
        accountKey: "openai:chatgpt:account-123",
        accountEmail: "codex@example.com",
        planLabel: "Plus",
        plan: { id: "plus", multiplier: null },
        credits: null,
        windows: [
          {
            label: "Current session",
            kind: "five-hour",
            usedPercent: 10,
            resetsAt: "2025-06-15T15:06:40.000Z",
          },
        ],
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0] ?? [];
    const [retryUrl, retryInit] = fetchMock.mock.calls[1] ?? [];
    expect(firstUrl).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(retryUrl).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(new Headers(firstInit?.headers).get("cookie")).toBeNull();
    const retryHeaders = new Headers(retryInit?.headers);
    expect(retryHeaders.get("cookie")).toBe("__cf_bm=cloudflare-cookie");
    expect(retryHeaders.get("authorization")).toBe(`Bearer ${accessToken}`);
    expect(retryHeaders.get("chatgpt-account-id")).toBe("account-123");
  });
});
