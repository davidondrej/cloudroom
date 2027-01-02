import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { POWERSHELL_TLS12 } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_ACP_MAINTENANCE,
  CURSOR_ACP_MAINTENANCE,
  __testing,
  acpInstallerCommand,
  acpInstallerSchema,
  getAcpProviderHealth,
  getAcpProviderInstallationRun,
  getAcpProviderInstallationStatus,
  setBridgeTempDir,
  withKimiMirrorForThisMachine,
} from "./provider-maintenance.js";

function cursorMissingInstallationStatus() {
  return {
    executableName: "cursor-agent",
    executablePath: null,
    installed: false,
    installSource: "notInstalled" as const,
    currentVersion: null,
    latestVersion: null,
    minimumSupportedVersion: null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction: {
      kind: "install" as const,
      label: "Install" as const,
      command: "install Cursor",
    },
    needsUpdate: false,
    versionUnsupported: false,
  };
}

/** Cursor at `current` while the install script names 2026.12.10-bbb5732 (#4235). */
async function cursorUpdateCheck(
  current: string,
  updateTarget = CURSOR_ACP_MAINTENANCE.updateTarget!,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-cursor-"));
  try {
    const command = path.join(dir, "cursor-agent");
    await writeFile(command, `#!/bin/sh\necho "${current}"\n`);
    await chmod(command, 0o755);
    const target = {
      maintenance: {
        ...CURSOR_ACP_MAINTENANCE,
        latestVersion: async () => "2026.12.10-bbb5732",
        updateTarget,
      },
      installer: CURSOR_ACP_MAINTENANCE.installer,
      command,
    };
    const status = await getAcpProviderInstallationStatus(target);
    return {
      needsUpdate: status.needsUpdate,
      run: __testing.buildProviderInstallationRun(status, {
        ...target,
        action: "update",
      }),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("ACP provider maintenance", () => {
  it("normalizes Cursor plan and spend limits without reading daemon state", () => {
    expect(
      __testing.normalizeUsage(
        {
          billingCycleEnd: "1767225600000",
          planUsage: { totalPercentUsed: 72.2 },
          spendLimitUsage: {
            overallUsed: "1250",
            overallLimit: "5000",
          },
        },
        { planInfo: { planName: "Pro" } },
        "cursor@example.com",
      ),
    ).toEqual({
      status: "ok",
      accountEmail: "cursor@example.com",
      planLabel: "Pro",
      windows: [
        {
          label: "Plan usage",
          usedPercent: 72,
          resetsAt: "2026-01-01T00:00:00.000Z",
        },
        {
          label: "On-demand spend",
          usedPercent: 25,
          resetsAt: "2026-01-01T00:00:00.000Z",
          cost: { usedUsdCents: 1250, limitUsdCents: 5000 },
        },
      ],
    });
  });

  it("offers the installer only through a fresh matching action", () => {
    expect(
      __testing.buildProviderInstallationRun(
        cursorMissingInstallationStatus(),
        {
          installer: CURSOR_ACP_MAINTENANCE.installer,
          command: "cursor-agent",
          action: "install",
        },
      ),
    ).toMatchObject({
      available: true,
      command: { command: "sh" },
      verification: { kind: "installed" },
    });
    expect(
      __testing.buildProviderInstallationRun(
        { ...cursorMissingInstallationStatus(), installAction: null },
        { installer: undefined, command: "opencode", action: "install" },
      ),
    ).toEqual({
      available: false,
      message:
        "opencode install is not available on this host: opencode is not installed. Cloudroom has no install or update to run.",
    });
    expect(
      __testing.buildProviderInstallationRun(
        cursorMissingInstallationStatus(),
        {
          installer: undefined,
          command: "opencode",
          action: "install",
        },
      ),
    ).toEqual({
      available: false,
      message:
        "opencode install is not available on this host: opencode is not installed. Cloudroom has no install or update to run.",
    });
  });

  // #1156: legacy Kilo 0.x has no `kilo acp` and exits with a piped-input error.
  it.skipIf(process.platform === "win32").each([
    { version: "0.26.1", unsupported: true, health: "unsupported_version" },
    { version: "7.8.27", unsupported: false, health: "ready" },
    { version: "unparseable", unsupported: false, health: "ready" },
  ])(
    "gates a CLI below its minimum version ($version)",
    async ({ version, unsupported, health }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-kilo-"));
      try {
        const command = path.join(dir, "kilo");
        await writeFile(command, `#!/bin/sh\necho "${version}"\n`);
        await chmod(command, 0o755);
        const target = {
          maintenance: undefined,
          installer: () => ({
            command: "sh",
            args: [],
            displayCommand: "install kilo",
          }),
          command,
          minimumVersion: "1.0.0",
        };
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: health, minimumSupportedVersion: "1.0.0" },
        });
        const status = await getAcpProviderInstallationStatus(target);
        expect(status).toMatchObject({
          versionUnsupported: unsupported,
          installAction: unsupported ? { kind: "update" } : null,
        });
        expect(
          __testing.buildProviderInstallationRun(status, {
            ...target,
            action: "update",
          }),
        ).toMatchObject(
          unsupported
            ? {
                available: true,
                verification: { kind: "version_at_least", version: "1.0.0" },
              }
            : { available: false },
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // Cursor's Unix installer points the launcher at the exact build it installs.
  it.skipIf(process.platform === "win32")(
    "offers a same-day Cursor build on Unix and verifies that exact build (#4235)",
    async () => {
      expect(await cursorUpdateCheck("2026.12.10-878bda3")).toMatchObject({
        needsUpdate: true,
        run: {
          verification: {
            kind: "version_at_least",
            version: "2026.12.10-bbb5732",
          },
        },
      });
    },
  );

  // Cursor's Windows launcher runs the newest day's build, whatever its commit.
  it.skipIf(process.platform === "win32")(
    "treats any build of the latest day as Cursor's update on Windows (#4235)",
    async () => {
      const onWindows = (latestVersion: string) => {
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", {
          ...platform,
          value: "win32",
        });
        try {
          return CURSOR_ACP_MAINTENANCE.updateTarget!(latestVersion);
        } finally {
          Object.defineProperty(process, "platform", platform);
        }
      };
      expect(
        await cursorUpdateCheck("2026.12.10-878bda3", onWindows),
      ).toMatchObject({ needsUpdate: false, run: { available: false } });
      expect(
        await cursorUpdateCheck("2026.12.9-aaa1111", onWindows),
      ).toMatchObject({
        needsUpdate: true,
        run: {
          verification: { kind: "version_at_least", version: "2026.12.10-0" },
        },
      });
    },
  );

  // #1823: cmux ships a `grok` wrapper that only forwards to the real CLI.
  it.skipIf(process.platform === "win32").each([
    ["grok", 'echo "Error: grok not found in PATH" >&2\nexit 127'],
    ["cursor-agent", 'echo "grok 2.0.31 (6601fc1d2a9d) [unified]"'],
  ])(
    "treats a %s that isn't the real CLI as not installed",
    async (name, script) => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-grok-"));
      try {
        const command = path.join(dir, name);
        await writeFile(command, `#!/bin/sh\n${script}\n`);
        await chmod(command, 0o755);
        const target = {
          maintenance: undefined,
          installer: () => ({ command: "sh", args: [], displayCommand: "" }),
          command,
        };
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: "not_installed" },
        });
        expect(await getAcpProviderInstallationStatus(target)).toMatchObject({
          installed: false,
          installAction: { kind: "install" },
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks Hermes without running its update-checking --version",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-hermes-"));
      try {
        const command = path.join(dir, "hermes");
        await writeFile(
          command,
          `#!/bin/sh\ntouch "${dir}/ran"\necho "Hermes Agent v1.0.0"\n`,
        );
        await chmod(command, 0o755);
        const target = {
          maintenance: undefined,
          installer: undefined,
          command,
        };
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: "ready", installedVersion: null },
        });
        expect(await getAcpProviderInstallationStatus(target)).toMatchObject({
          installed: true,
          currentVersion: null,
        });
        expect(existsSync(path.join(dir, "ran"))).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads Hermes's version from install-stamp.json and gates old versions (#4693)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-hermes-stamp-"));
      try {
        const checkout = path.join(dir, "O'Brien's dir", "hermes-agent");
        await mkdir(checkout, { recursive: true });
        const stamp = path.join(checkout, "install-stamp.json");
        await writeFile(stamp, `\uFEFF{"baseVersion":"0.23.5"}\n`);
        const command = path.join(dir, "hermes");
        const escaped = checkout.replace(/([ '])/gu, "\\$1");
        await writeFile(
          command,
          `#!/bin/sh\ntouch "${dir}/ran"\nexec ${escaped}/.hermes/bin/hermes "$@"\n`,
        );
        await chmod(command, 0o755);
        const target = {
          maintenance: undefined,
          installer: () => ({
            command: "sh",
            args: [],
            displayCommand: "update-hermes",
          }),
          command,
          minimumVersion: "0.23.6",
        };
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: "unsupported_version", installedVersion: "0.23.5" },
        });
        expect(await getAcpProviderInstallationStatus(target)).toMatchObject({
          installed: true,
          currentVersion: "0.23.5",
          versionUnsupported: true,
          installAction: { kind: "update" },
        });
        await writeFile(stamp, `{"displayVersion":"0.23.6"}\n`);
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: "ready", installedVersion: "0.23.6" },
        });
        expect(await getAcpProviderInstallationStatus(target)).toMatchObject({
          versionUnsupported: false,
          installAction: null,
        });
        expect(existsSync(path.join(dir, "ran"))).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // #3040: agy's self-update runs the new agy in a visible console window on Windows; agy skips it only for "true".
  it.skipIf(process.platform === "win32")(
    "checks the Antigravity sign-in with agy's self-update off",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-agy-"));
      try {
        const command = path.join(dir, "agy");
        await writeFile(
          command,
          `#!/bin/sh\n[ "$1" = models ] && printf %s "$AGY_CLI_DISABLE_AUTO_UPDATE" > "${dir}/env"\necho "1.5.20"\n`,
        );
        await chmod(command, 0o755);
        const target = {
          maintenance: ANTIGRAVITY_ACP_MAINTENANCE,
          installer: undefined,
          command,
        };
        expect(await getAcpProviderHealth(target)).toMatchObject({
          health: { status: "ready" },
        });
        expect(await readFile(path.join(dir, "env"), "utf8")).toBe("true");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "deduplicates and serializes concurrent Antigravity probes so agy never races on Keychain writes",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-agy-serial-"));
      try {
        const command = path.join(dir, "agy");
        await writeFile(
          command,
          `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.24"; exit 0; fi
if ! mkdir "${dir}/lock" 2>/dev/null; then
  echo "CONCURRENT" >> "${dir}/overlap"
  exit 45
fi
trap 'rmdir "${dir}/lock" 2>/dev/null' EXIT
if [ "$1" = "models" ]; then
  echo "1" >> "${dir}/models-count"
  sleep 0.15
  echo "gemini-4-neon"
  exit 0
fi
exit 0
`,
        );
        await chmod(command, 0o755);
        const target = {
          maintenance: ANTIGRAVITY_ACP_MAINTENANCE,
          installer: undefined,
          command,
        };
        const [health1, health2] = await Promise.all([
          getAcpProviderHealth(target),
          getAcpProviderHealth(target),
        ]);
        expect(health1).toMatchObject({ health: { status: "ready" } });
        expect(health2).toMatchObject({ health: { status: "ready" } });
        expect(existsSync(path.join(dir, "overlap"))).toBe(false);
        const modelsCalls = (
          await readFile(path.join(dir, "models-count"), "utf8")
        )
          .trim()
          .split("\n");
        expect(modelsCalls).toHaveLength(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reads Windows Antigravity usage and plan through agy.cmd and agy.exe",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "agy-windows-"));
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      try {
        const exe = path.join(dir, "agy.exe");
        const shim = path.join(dir, "agy.cmd");
        await writeFile(
          shim,
          '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\agy.exe"   %*\r\n',
          { mode: 0o755 },
        );
        await writeFile(
          exe,
          `#!/bin/sh
case "$1" in
  models) exit 0 ;;
  usage) echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.75}]}]}}}' ;;
  acp) read _; read _; echo '{"id":2,"result":{"_meta":{"antigravity":{"tier":{"name":"Pro"}}}}}' ;;
esac
`,
          { mode: 0o755 },
        );
        vi.resetModules();
        // Only a direct spawn of the shim fails. The Windows launcher unwraps it.
        vi.doMock("node:child_process", async (original) => ({
          ...(await original<typeof import("node:child_process")>()),
          spawn(command: string, args: string[], options: object) {
            if (command === shim)
              throw Object.assign(new Error("spawn EINVAL"), {
                code: "EINVAL",
              });
            return spawn(command, args, options);
          },
        }));
        const bridge = await import("./provider-maintenance.js");
        bridge.setBridgeTempDir(dir);
        vi.stubEnv("NoDefaultCurrentDirectoryInExePath", "1");
        Object.defineProperty(process, "platform", {
          ...platform,
          value: "win32",
        });
        const agy = bridge.ANTIGRAVITY_ACP_MAINTENANCE;
        for (const command of [exe, shim]) {
          expect(await agy.readUsage(command)).toMatchObject({
            usage: {
              status: "ok",
              planLabel: "Pro",
              windows: [{ usedPercent: 25 }],
            },
          });
          expect(await agy.readAccount(command)).toEqual({ email: null });
        }
      } finally {
        Object.defineProperty(process, "platform", platform);
        vi.unstubAllEnvs();
        vi.doUnmock("node:child_process");
        vi.resetModules();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // #5667: agy loads `.agents/` hooks and MCP servers from its working folder up, outside any sandbox.
  it.skipIf(process.platform === "win32")(
    "runs agy's usage and plan probes only in the bridge's temp folder",
    async () => {
      const dir = await realpath(
        await mkdtemp(path.join(tmpdir(), "bb-acp-agy-cwd-")),
      );
      try {
        const bridge = await mkdtemp(path.join(dir, "bridge-"));
        const runs = async (name: string, tempDir: string | null) => {
          const command = path.join(dir, name);
          await writeFile(
            command,
            `#!/bin/sh\necho "$1 $(pwd -P)" >> "${command}.log"\n[ "$1" = models ] && exit 0\n[ "$1" = acp ] || exit 0\nread _; read new; echo "$new" >> "${command}.log"\n`,
            { mode: 0o755 },
          );
          // A fresh module, as a bridge starts: start() may not have handed over its temp folder.
          vi.resetModules();
          const fresh = await import("./provider-maintenance.js");
          if (tempDir !== null) fresh.setBridgeTempDir(tempDir);
          await fresh.ANTIGRAVITY_ACP_MAINTENANCE.readUsage(command);
          return (await readFile(`${command}.log`, "utf8")).trim().split("\n");
        };
        // `agy models` runs where the bridge runs; without the folder, nothing else starts.
        const models = `models ${await realpath(process.cwd())}`;
        expect(await runs("agy-none", null)).toEqual([models]);
        const [modelsRun, status, acp, sessionNew] = await runs("agy", bridge);
        expect(modelsRun).toBe(models);
        expect(status!.replace(/agy-usage-[^/]+$/, "")).toBe(
          `--settings ${bridge}/`,
        );
        expect(acp).toBe(`acp ${bridge}`);
        expect(JSON.parse(sessionNew!).params.cwd).toBe(bridge);
        expect(await readdir(bridge)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // #3564: agy starts the user's MCP servers and leaves them running when it exits.
  it.skipIf(process.platform === "win32")(
    "ends the MCP servers agy's usage and tier probes started",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-agy-mcp-"));
      try {
        setBridgeTempDir(dir);
        const command = path.join(dir, "agy");
        await writeFile(
          command,
          `#!/bin/sh
sleep 30 >/dev/null 2>&1 & echo $! >> "${dir}/mcp.pid"
[ "$1" = models ] && { echo gemini-x; exit 0; }
[ "$1" = acp ] || exit 0
read _; read _
echo '{"jsonrpc":"2.0","id":2,"result":{"_meta":{"antigravity":{"tier":{"name":"Google AI Ultra"}}}}}'
read _
`,
        );
        await chmod(command, 0o755);
        expect(
          await ANTIGRAVITY_ACP_MAINTENANCE.readUsage(command),
        ).toMatchObject({ usage: { planLabel: "Google AI Ultra" } });
        // From `agy models` and the status line run, where agy exits on its own, and from `agy acp`.
        const pids = (await readFile(path.join(dir, "mcp.pid"), "utf8"))
          .trim()
          .split("\n")
          .map(Number);
        expect(pids).toHaveLength(3);
        await expect
          .poll(() =>
            pids.filter((pid) => {
              try {
                return process.kill(pid, 0);
              } catch {
                return false;
              }
            }),
          )
          .toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // #4188: `agy models` can fail for other reasons, such as Google's location check, while the status line still works.
  it.skipIf(process.platform === "win32")(
    "reads Antigravity usage from the status line when agy models fails without a sign-in error",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-agy-region-"));
      try {
        setBridgeTempDir(dir);
        const readUsage = async (name: string, status: string | null) => {
          const command = path.join(dir, name);
          await writeFile(
            command,
            `#!/bin/sh\n[ "$1" = models ] && { echo "Eligibility check failed: not available in your location" >&2; exit 1; }\n${
              status === null
                ? "exit 0"
                : `[ "$1" = --settings ] || exit 0\necho '${status}' | sh -c "$(printf %s "$2" | sed 's/.*"command": "//; s/"}}$//; s/\\\\"/"/g')"\nsleep 3`
            }\n`,
            { mode: 0o755 },
          );
          return ANTIGRAVITY_ACP_MAINTENANCE.readUsage(command);
        };
        await expect(
          readUsage(
            "agy",
            '{"email":"a@example.com","plan_tier":"Google AI Pro","quota":{"gemini-5h":{"remaining_fraction":0.75}}}',
          ),
        ).resolves.toMatchObject({
          usage: {
            status: "ok",
            accountEmail: "a@example.com",
            planLabel: "Google AI Pro",
            windows: [{ label: "Five-hour limit", usedPercent: 25 }],
          },
        });
        // An email without usable quota (offline, disabled, or before the quota arrives) keeps agy's error, not empty bars.
        for (const [name, status] of [
          ["agy-email", '{"email":"a@example.com"}'],
          [
            "agy-disabled",
            '{"email":"a@example.com","quota":{"gemini-5h":{"disabled":true}}}',
          ],
          ["agy-silent", null],
        ] as const)
          await expect(readUsage(name, status)).resolves.toMatchObject({
            usage: {
              status: "error",
              message: expect.stringContaining("Eligibility check failed"),
            },
          });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // #3564: an MCP server agy started may keep agy's stderr open until its group ends.
  it.skipIf(process.platform === "win32")(
    "answers the sign-in check while an MCP server holds agy's stderr",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-agy-stderr-"));
      try {
        const command = path.join(dir, "agy");
        await writeFile(
          command,
          `#!/bin/sh
sleep 30 >/dev/null & echo $! > "${dir}/mcp.pid"
echo "Please sign in" >&2
exit 1
`,
        );
        await chmod(command, 0o755);
        const started = Date.now();
        await expect(
          ANTIGRAVITY_ACP_MAINTENANCE.readAccount!(command),
        ).resolves.toBeNull();
        expect(Date.now() - started).toBeLessThan(5_000);
        const pid = Number(await readFile(path.join(dir, "mcp.pid"), "utf8"));
        await expect
          .poll(() => {
            try {
              return process.kill(pid, 0);
            } catch {
              return false;
            }
          })
          .toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "reads Cursor's usage login from the OS secret store auth.json points to (#3304, #3498)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-cursor-store-"));
      try {
        // Cursor CLI 2026.12 on a Linux desktop: the marker in auth.json, the login in the Secret Service (fake token).
        await mkdir(path.join(dir, "cursor"));
        await writeFile(
          path.join(dir, "cursor", "auth.json"),
          '{"storedIn":"os-secret-store"}',
        );
        await writeFile(
          path.join(dir, "secret-tool"),
          '#!/bin/sh\nprintf \'[/1]\\nsecret = {"accessToken":"fake-a"}\\n\'\n',
          { mode: 0o755 },
        );
        vi.stubEnv("XDG_CONFIG_HOME", dir);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
        await expect(
          CURSOR_ACP_MAINTENANCE.readAccount("cursor-agent"),
        ).resolves.toEqual({ email: null });
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("runs Kimi's PowerShell installer on Windows, not the Unix script (#1696)", () => {
    const installer = acpInstallerSchema.parse({
      scriptUrl: "https://code.kimi.ai/kimi-code/install.sh",
      powershellUrl: "https://code.kimi.ai/kimi-code/install.ps1",
    });
    const windows = acpInstallerCommand(installer, "win32");
    expect(windows).toMatchObject({
      command: "powershell.exe",
      displayCommand: `${POWERSHELL_TLS12} $ProgressPreference = 'SilentlyContinue'; irm https://code.kimi.ai/kimi-code/install.ps1 | iex`,
    });
    // Its failure path asks "Press Enter to exit"; nobody answers.
    expect(windows.args).toContain("-NonInteractive");
    expect(acpInstallerCommand(installer, "linux").command).toBe("sh");
  });

  describe("installs Kimi from the mirror Kimi itself would sign in to on this machine (#4396)", () => {
    const kimi = acpInstallerSchema.parse({
      scriptUrl: "https://code.kimi.ai/kimi-code/install.sh",
      powershellUrl: "https://code.kimi.ai/kimi-code/install.ps1",
    });
    const mirror = (timeZone: string, locale: string) =>
      withKimiMirrorForThisMachine(kimi, { timeZone, locale });

    it("uses code.kimi.com in a China timezone, whatever the locale", () => {
      expect(mirror("Asia/Urumqi", "en-US")).toMatchObject({
        scriptUrl: "https://code.kimi.com/kimi-code/install.sh",
        powershellUrl: "https://code.kimi.com/kimi-code/install.ps1",
      });
    });

    it("uses code.kimi.com for a Simplified Chinese locale with an untelling timezone", () => {
      expect(mirror("Etc/UTC", "zh-Hans-CN")).toMatchObject({
        scriptUrl: "https://code.kimi.com/kimi-code/install.sh",
      });
    });

    it("uses code.kimi.ai elsewhere", () => {
      expect(mirror("America/New_York", "zh-CN")).toEqual(kimi);
      expect(mirror("UTC", "zh-TW")).toEqual(kimi);
    });

    it("leaves every other installer alone", () => {
      const hermes = acpInstallerSchema.parse({
        scriptUrl: "https://hermes-agent.nousresearch.com/install.sh",
      });
      expect(
        withKimiMirrorForThisMachine(hermes, { timeZone: "Asia/Shanghai" }),
      ).toBe(hermes);
    });
  });

  it("runs Hermes's PowerShell installer with script-level -NonInteractive on Windows (#2715)", () => {
    const installer = acpInstallerSchema.parse({
      scriptUrl: "https://hermes-agent.nousresearch.com/install.sh",
      powershellUrl: "https://hermes-agent.nousresearch.com/install.ps1",
      args: ["--non-interactive"],
      powershellArgs: ["-NonInteractive"],
    });
    const windows = acpInstallerCommand(installer, "win32");
    expect(windows).toEqual({
      command: "powershell.exe",
      args: [
        "-NonInteractive",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }; $ProgressPreference = 'SilentlyContinue'; & ([scriptblock]::Create((irm https://hermes-agent.nousresearch.com/install.ps1))) -NonInteractive; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
      ],
      // TLS 1.2 on, as pinned scripts had it (#6175).
      displayCommand:
        "try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }; $ProgressPreference = 'SilentlyContinue'; & ([scriptblock]::Create((irm https://hermes-agent.nousresearch.com/install.ps1))) -NonInteractive",
    });
    expect(acpInstallerCommand(installer, "darwin")).toMatchObject({
      command: "sh",
      displayCommand: expect.stringContaining(
        'bash "$tmp/install.sh" --non-interactive </dev/null',
      ),
    });
    // Neither the download nor a redirect may leave https (#6175).
    expect(acpInstallerCommand(installer, "linux").displayCommand).toContain(
      "curl -fsSL --proto '=https' --proto-redir '=https' https://hermes-agent.nousresearch.com/install.sh -o",
    );
    expect(acpInstallerCommand(installer, "linux").command).toBe("sh");
  });

  const pinnedCommit = "1234567e89abcdef0123456789abcdef01234567";

  it.runIf(process.platform !== "win32")(
    "runs a pinned install script only when its SHA-256 matches (#3823)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-pinned-"));
      try {
        // The fake curl "downloads" a script that records how it was run.
        const script = `echo "$@" > '${dir}/ran'\n`;
        await writeFile(
          path.join(dir, "curl"),
          `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncat > "$2" <<'EOF'\n${script}EOF\n`,
          { mode: 0o755 },
        );
        const run = (scriptSha256: string) => {
          const { command, args } = acpInstallerCommand(
            acpInstallerSchema.parse({
              scriptUrl: "https://example.test/install.sh",
              scriptSha256,
              args: ["--commit", pinnedCommit],
            }),
            "linux",
          );
          return spawnSync(command, args, {
            encoding: "utf8",
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
          });
        };
        const tampered = run("0".repeat(64));
        expect(tampered.status).toBe(1);
        expect(tampered.stderr).toContain("Refusing to run");
        expect(existsSync(path.join(dir, "ran"))).toBe(false);
        expect(
          run(createHash("sha256").update(script).digest("hex")).status,
        ).toBe(0);
        expect(await readFile(path.join(dir, "ran"), "utf8")).toBe(
          `--commit ${pinnedCommit}\n`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "hands a pinned script its variables in both shells, like the release Agent Zero installs (#6175)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-env-"));
      try {
        const script = `echo "$A0_PACKAGE_SPEC" > '${dir}/ran'\n`;
        await writeFile(
          path.join(dir, "curl"),
          `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncat > "$2" <<'EOF'\n${script}EOF\n`,
          { mode: 0o755 },
        );
        const spec = "a0 @ https://example.test/a0.zip";
        const installer = acpInstallerSchema.parse({
          scriptUrl: "https://example.test/install.sh",
          scriptSha256: createHash("sha256").update(script).digest("hex"),
          powershellUrl: "https://example.test/install.ps1",
          powershellSha256: "a".repeat(64),
          env: { A0_PACKAGE_SPEC: spec },
          powershellEnv: { A0_PACKAGE_SPEC: spec },
        });
        const { command, args } = acpInstallerCommand(installer, "linux");
        const run = spawnSync(command, args, {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        });
        expect(run.status).toBe(0);
        expect(await readFile(path.join(dir, "ran"), "utf8")).toBe(`${spec}\n`);
        expect(acpInstallerCommand(installer, "win32").args.at(-1)).toContain(
          `$env:A0_PACKAGE_SPEC = '${spec}'; & ([scriptblock]::Create(`,
        );
        // A value that could end the quotes never parses.
        expect(
          acpInstallerSchema.safeParse({
            scriptUrl: "https://example.test/install.sh",
            env: { A0_PACKAGE_SPEC: "x'; rm -rf ~; '" },
          }).success,
        ).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "a quit or Stop ends the running step and fails, still removing its folder, also on a second signal (#6175)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-signal-"));
      try {
        // The fake curl hangs like a slow download (or fails, with `fail` there) and notes when it is stopped.
        await writeFile(
          path.join(dir, "curl"),
          `#!/bin/sh\ntrap 'echo > "${dir}/stopped"; exit 1' HUP TERM\necho > '${dir}/started'\n[ ! -e '${dir}/fail' ] || exit 22\nwhile :; do sleep 0.1; done\n`,
          { mode: 0o755 },
        );
        // The cleanup's rm waits for `go`, so the next signal lands while it runs.
        await writeFile(
          path.join(dir, "rm"),
          `#!/bin/sh\necho > '${dir}/cleaning'\nwhile [ -d '${dir}' ] && [ ! -e '${dir}/go' ]; do sleep 0.05; done\nexec /bin/rm "$@"\n`,
          { mode: 0o755 },
        );
        await mkdir(path.join(dir, "tmp"));
        const { command, args } = acpInstallerCommand(
          acpInstallerSchema.parse({
            scriptUrl: "https://example.test/install.sh",
          }),
          "linux",
        );
        for (const [signal, code, next] of [
          ["SIGHUP", 129, "SIGTERM"],
          ["SIGTERM", 143, "SIGHUP"],
          // A failed install's cleanup.
          [null, 22, "SIGHUP"],
        ] as const) {
          for (const name of ["started", "stopped", "cleaning", "go"]) {
            await rm(path.join(dir, name), { force: true });
          }
          if (signal === null) await writeFile(path.join(dir, "fail"), "");
          const child = spawn(command, args, {
            detached: true,
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              TMPDIR: path.join(dir, "tmp"),
            },
          });
          const exited = once(child, "exit");
          await vi.waitFor(() =>
            expect(existsSync(path.join(dir, "started"))).toBe(true),
          );
          if (signal !== null) {
            child.kill(signal);
            await vi.waitFor(() =>
              expect(existsSync(path.join(dir, "stopped"))).toBe(true),
            );
          }
          await vi.waitFor(() =>
            expect(existsSync(path.join(dir, "cleaning"))).toBe(true),
          );
          // Core's terminal sends each signal to the whole group, the cleanup's rm too.
          process.kill(-child.pid!, next);
          await writeFile(path.join(dir, "go"), "");
          expect((await exited)[0]).toBe(code);
          expect(await readdir(path.join(dir, "tmp"))).toEqual([]);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps a script's own downloads on https only when it asks, in sh children too (#6175)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-https-"));
      try {
        // The fake curl "downloads" the script for Cloudroom and records how the script's own calls ran.
        const script = `curl https://example.test/list.txt\necho 'curl https://example.test/uv.tar.gz' | sh\n`;
        await writeFile(
          path.join(dir, "curl"),
          `#!/bin/sh\ncase " $* " in *" -o "*) while [ "$1" != -o ]; do shift; done; cat > "$2" <<'EOF'\n${script}EOF\n;; *) echo "$*" >> '${dir}/calls' ;; esac\n`,
          { mode: 0o755 },
        );
        await mkdir(path.join(dir, "tmp"));
        const run = (httpsOnlyDownloads?: true) => {
          const { command, args } = acpInstallerCommand(
            acpInstallerSchema.parse({
              scriptUrl: "https://example.test/install.sh",
              scriptSha256: createHash("sha256").update(script).digest("hex"),
              ...(httpsOnlyDownloads ? { httpsOnlyDownloads } : {}),
            }),
            "linux",
          );
          return spawnSync(command, args, {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              TMPDIR: path.join(dir, "tmp"),
            },
          });
        };
        expect(run(true).status).toBe(0);
        expect(run().status).toBe(0);
        const https = "--proto =https --proto-redir =https";
        expect(await readFile(path.join(dir, "calls"), "utf8")).toBe(
          // The first call checks that the curl runs at all.
          `${https} --version\n${https} https://example.test/list.txt\n${https} https://example.test/uv.tar.gz\n` +
            "https://example.test/list.txt\nhttps://example.test/uv.tar.gz\n",
        );
        // Where the curl can't run (a noexec folder), the script doesn't run either.
        await writeFile(path.join(dir, "chmod"), "#!/bin/sh\n", {
          mode: 0o755,
        });
        const noexec = run(true);
        expect([noexec.status, noexec.stderr]).toEqual([
          1,
          expect.stringContaining("can't run programs in"),
        ]);
        // The trap removed the script and the curl it added.
        expect(await readdir(path.join(dir, "tmp"))).toEqual([]);
        const windows = (httpsOnlyDownloads?: true) =>
          acpInstallerCommand(
            acpInstallerSchema.parse({
              scriptUrl: "https://example.test/install.sh",
              powershellUrl: "https://example.test/install.ps1",
              powershellSha256: "a".repeat(64),
              ...(httpsOnlyDownloads ? { httpsOnlyDownloads } : {}),
            }),
            "win32",
          ).args.at(-1)!;
        // Windows PowerShell 5.1 follows https to http, so Invoke-WebRequest follows redirects itself, https only.
        expect(windows(true)).toMatch(
          /function Invoke-WebRequest\(.*AllowAutoRedirect = \$false.*\$u\.Scheme -ne 'https'.*& \(\[scriptblock\]::Create\(/u,
        );
        expect(windows()).not.toContain("function Invoke-WebRequest");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "installs OpenCode with npm on Windows only when Git Bash has no unzip (#3441)",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-unzip-"));
      const bin = (name: string, body: string) =>
        writeFile(path.join(dir, name), `#!/bin/sh\n${body}\n`, {
          mode: 0o755,
        });
      try {
        for (const tool of ["sh", "bash", "mktemp", "rm"]) {
          await symlink(
            ["/bin", "/usr/bin"]
              .map((d) => path.join(d, tool))
              .find(existsSync)!,
            path.join(dir, tool),
          );
        }
        await bin(
          "curl",
          `while [ "$1" != -o ]; do shift; done; echo 'echo script > ${dir}/ran' > "$2"`,
        );
        // Fake cmd.exe: `where npm` finds a plain, non-executable npm.cmd file,
        // in the working directory first unless the Windows variable is set.
        await bin(
          "cmd.exe",
          `shift 2; if [ "$1" = where ]; then { [ -z "$NoDefaultCurrentDirectoryInExePath" ] && [ -e npm.cmd ]; } || [ -e ${dir}/npm.cmd ]; else echo "$MSYS2_ARG_CONV_EXCL $NoDefaultCurrentDirectoryInExePath $PWD $*" > ${dir}/ran; fi`,
        );
        const home = path.join(dir, "home");
        const checkout = path.join(dir, "checkout");
        await mkdir(home);
        await mkdir(checkout);
        await writeFile(path.join(dir, "npm.cmd"), "");
        const { command, args } = acpInstallerCommand(
          acpInstallerSchema.parse({
            scriptUrl: "https://example.test/install.sh",
            windowsNpmPackage: "opencode-ai",
          }),
          "win32",
        );
        const run = async () => {
          await rm(path.join(dir, "ran"), { force: true });
          spawnSync(command, args, {
            cwd: checkout,
            env: { PATH: dir, HOME: home },
          });
          return readFile(path.join(dir, "ran"), "utf8");
        };
        // No unzip: npm runs through cmd.exe, which `command -v` can't skip.
        expect(await run()).toBe(
          `* 1 ${home} npm install -g opencode-ai@latest\n`,
        );
        // With unzip, or without npm, the install script runs as before.
        await bin("unzip", "");
        expect(await run()).toBe("script\n");
        await rm(path.join(dir, "unzip"));
        await rm(path.join(dir, "npm.cmd"));
        expect(await run()).toBe("script\n");
        // An npm.cmd in the working directory (a checkout) is never used.
        await writeFile(path.join(checkout, "npm.cmd"), "");
        expect(await run()).toBe("script\n");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("hashes a pinned PowerShell installer in memory and runs those bytes, with a quoted commit (#3823)", () => {
    const sha256 = "a".repeat(64);
    const url = "https://example.test/install.ps1";
    const { args } = acpInstallerCommand(
      acpInstallerSchema.parse({
        scriptUrl: "https://example.test/install.sh",
        powershellUrl: url,
        powershellSha256: sha256,
        powershellArgs: ["-NonInteractive", "-Commit", pinnedCommit],
      }),
      "win32",
    );
    expect(args.at(-1)).toBe(
      `$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }; $ProgressPreference = 'SilentlyContinue'; $b = (New-Object Net.WebClient).DownloadData('${url}'); $sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-', '').ToLower(); if ($sha -ne '${sha256}') { throw "Refusing to run ${url}: its SHA-256 $sha is not the pinned ${sha256}" }; & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($b).TrimStart([char]0xFEFF))) -NonInteractive -Commit '${pinnedCommit}'; if ($LASTEXITCODE) { exit $LASTEXITCODE }`,
    );
  });

  it("runs Cursor's PowerShell installer on Windows, not the Unix script (#1897)", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      expect(CURSOR_ACP_MAINTENANCE.installer!(null)).toMatchObject({
        command: "powershell.exe",
        displayCommand: `${POWERSHELL_TLS12} $ProgressPreference = 'SilentlyContinue'; irm https://cursor.com/install?win32=true | iex`,
      });
      // The script deletes the install, running versions included: update in
      // place, with CI set so `update` can't switch cursor-agent to Grok.
      expect(
        CURSOR_ACP_MAINTENANCE.installer!("C:\\O'N\\ca.cmd").args,
      ).toContain(
        "$env:CI = '1'; & 'C:\\O''N\\ca.cmd' update; exit $LASTEXITCODE",
      );
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("refuses Unix-only installers like fx and a0lite on Windows targets while allowing Linux and macOS targets", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const cases = [
      {
        name: "fx",
        command: "/nonexistent/fx",
        scriptUrl: "https://fx.sh/setup.sh",
      },
      {
        name: "a0lite",
        command: "/nonexistent/a0lite",
        scriptUrl: "https://a0lite.agent-zero.ai/install.sh",
      },
    ] as const;
    try {
      for (const { name, command, scriptUrl } of cases) {
        const installer = acpInstallerSchema.parse({ scriptUrl });
        Object.defineProperty(process, "platform", {
          ...platform,
          value: "win32",
        });
        const windowsTarget = {
          maintenance: undefined,
          installer: () => acpInstallerCommand(installer, "win32"),
          command,
        };
        expect(await getAcpProviderHealth(windowsTarget)).toMatchObject({
          supported: true,
          health: { status: "not_installed", canInstall: false },
        });
        expect(
          await getAcpProviderInstallationStatus(windowsTarget),
        ).toMatchObject({
          installed: false,
          installAction: null,
        });
        expect(
          await getAcpProviderInstallationRun({
            ...windowsTarget,
            action: "install",
          }),
        ).toEqual({
          available: false,
          message: `${name} does not have a native Windows installer.`,
        });

        for (const unixPlatform of ["linux", "darwin"] as const) {
          Object.defineProperty(process, "platform", {
            ...platform,
            value: unixPlatform,
          });
          const unixTarget = {
            maintenance: undefined,
            installer: () => acpInstallerCommand(installer, unixPlatform),
            command,
          };
          expect(await getAcpProviderHealth(unixTarget)).toMatchObject({
            supported: true,
            health: { status: "not_installed", canInstall: true },
          });
          expect(
            await getAcpProviderInstallationStatus(unixTarget),
          ).toMatchObject({
            installed: false,
            installAction: { kind: "install", label: "Install" },
          });
          expect(
            await getAcpProviderInstallationRun({
              ...unixTarget,
              action: "install",
            }),
          ).toMatchObject({
            available: true,
            command: { command: "sh" },
          });
        }
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
