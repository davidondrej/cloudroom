import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_ACP_MAINTENANCE,
  CURSOR_ACP_MAINTENANCE,
  __testing,
  acpInstallerCommand,
  acpInstallerSchema,
  getAcpProviderHealth,
  getAcpProviderInstallationStatus,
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

  // #1823: cmux ships a `grok` wrapper that only forwards to the real CLI.
  it.skipIf(process.platform === "win32")(
    "treats a wrapper whose CLI is missing as not installed",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-grok-"));
      try {
        const command = path.join(dir, "grok");
        await writeFile(
          command,
          `#!/bin/sh\necho "Error: grok not found in PATH" >&2\nexit 127\n`,
        );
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
        const modelsCalls = (await readFile(path.join(dir, "models-count"), "utf8"))
          .trim()
          .split("\n");
        expect(modelsCalls).toHaveLength(1);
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
      scriptUrl: "https://code.kimi.com/kimi-code/install.sh",
      powershellUrl: "https://code.kimi.com/kimi-code/install.ps1",
    });
    const windows = acpInstallerCommand(installer, "win32");
    expect(windows).toMatchObject({
      command: "powershell.exe",
      displayCommand: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    });
    // Its failure path asks "Press Enter to exit"; nobody answers.
    expect(windows.args).toContain("-NonInteractive");
    expect(acpInstallerCommand(installer, "linux").command).toBe("sh");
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
        "$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; & ([scriptblock]::Create((irm https://hermes-agent.nousresearch.com/install.ps1))) -NonInteractive; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
      ],
      displayCommand:
        "& ([scriptblock]::Create((irm https://hermes-agent.nousresearch.com/install.ps1))) -NonInteractive",
    });
    expect(acpInstallerCommand(installer, "darwin")).toMatchObject({
      command: "sh",
      displayCommand: expect.stringContaining(
        'bash "$tmp" --non-interactive </dev/null',
      ),
    });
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
      `$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; $b = (New-Object Net.WebClient).DownloadData('${url}'); $sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-', '').ToLower(); if ($sha -ne '${sha256}') { throw "Refusing to run ${url}: its SHA-256 $sha is not the pinned ${sha256}" }; & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($b).TrimStart([char]0xFEFF))) -NonInteractive -Commit '${pinnedCommit}'; if ($LASTEXITCODE) { exit $LASTEXITCODE }`,
    );
  });

  it("runs Cursor's PowerShell installer on Windows, not the Unix script (#1897)", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      expect(CURSOR_ACP_MAINTENANCE.installer(null)).toMatchObject({
        command: "powershell.exe",
        displayCommand: "irm https://cursor.com/install?win32=true | iex",
      });
      // The script deletes the install, running versions included: update in
      // place, with CI set so `update` can't switch cursor-agent to Grok.
      expect(
        CURSOR_ACP_MAINTENANCE.installer("C:\\O'N\\ca.cmd").args,
      ).toContain(
        "$env:CI = '1'; & 'C:\\O''N\\ca.cmd' update; exit $LASTEXITCODE",
      );
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});
