import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  claudeInstallerCommand,
  diagnoseClaudeExit,
  openerUrl,
  readClaudeToken,
  screenText,
  spawnInTerminal,
  windowsInstallError,
  windowsInstallSize,
} from "../src/claude-token.js";

// Built from the 2026-10-07 incident (docs/incidents/2026-10-07-onboarding-could-not-connect-agents.md), not live captures.
const TOKEN = `sk-ant-oat01-${"Ab3_-x".repeat(16)}AA`;
const intro =
  "\x1b]0;claude\x07\x1b[?25l\x1b[1mWelcome to Claude Code v2.1.220\x1b[22m\r\n\r\nPaste code here if prompted > \r\n";
// Claude Code 2.1.220+ redraws the "Paste code here" row in place and skips cells that already hold the same
// character, so the `o` of `sk-ant-oat01` (under the `o` of "code") is never printed.
const redrawn = `${intro}\x1b[?2026h\x1b[1A\rsk-ant-\x1b[1C${TOKEN.slice(8)}\x1b[K\r\n\r\nStore this token securely.\r\n\x1b[?2026l`;
const printed = `${intro}\r\n\x1b[32m✓\x1b[39m Long-lived authentication token created successfully!\r\n\r\n${TOKEN}\r\n\r\nStore this token securely.\r\n`;

/** Reads after every chunk, like the sign-in runners, and returns the first token found. */
function firstToken(output: string, size: number): string | undefined {
  for (let end = size; end < output.length + size; end += size) {
    const token = readClaudeToken(output.slice(0, end));
    if (token) return token;
  }
  return undefined;
}

describe("readClaudeToken", () => {
  it.each([
    ["redrawn in place", redrawn],
    ["printed whole", printed],
  ])("reads the whole token when it is %s, in any chunk size", (_, output) => {
    for (const size of [1, 7, output.length])
      expect(firstToken(output, size)).toBe(TOKEN);
  });

  it("applies absolute cursor moves only for ConPTY, so macOS and Linux parse as before", () => {
    expect(screenText("ab\x1b[Hc")).toBe("abc");
    expect(screenText("ab\x1b[Hc", true)).toBe("cb");
    const conpty = `${intro}\x1b[H\x1b[3;1H${TOKEN}\x1b[K\r\n`;
    expect(readClaudeToken(conpty, true)).toBe(TOKEN);
  });

  it("bounds cursor coordinates from malformed terminal sequences", () => {
    expect(screenText("\x1b[926361970Gx")).toHaveLength(1_000);
    expect(screenText(`${"\x1b[1000C".repeat(1_000)}x`)).toHaveLength(1_001);
    expect(screenText(`${"\x1b[1000B".repeat(1_000)}x`)).toHaveLength(1_001);
    expect(screenText("\x1b[926361970Bx")).toBe(`${"\n".repeat(1_000)}x`);
    expect(screenText("\x1b[1;926361970Hx", true)).toHaveLength(1_000);
  });

  it("reads nothing before the token is on screen", () => {
    expect(readClaudeToken(intro)).toBeUndefined();
  });
});

describe("claudeInstallerCommand", () => {
  it("keeps the macOS and Linux installer, and uses PowerShell on Windows", () => {
    expect(claudeInstallerCommand("darwin")).toEqual({
      command: "/bin/bash",
      args: [
        "-c",
        "curl -fsSL --proto '=https' --proto-redir '=https' https://claude.ai/install.sh | bash",
      ],
      display:
        "curl -fsSL --proto '=https' --proto-redir '=https' https://claude.ai/install.sh | bash",
      timeoutMs: 600_000,
    });
    const windows = claudeInstallerCommand("win32");
    expect(windows.command).toMatch(
      /WindowsPowerShell\\v1\.0\\powershell\.exe$/,
    );
    expect(windows.display).toBe("irm https://claude.ai/install.ps1 | iex");
    expect(windows.args.at(-1)).toContain("https://claude.ai/install.ps1");
    expect(windows.args.at(-1)).toContain("ReleaseMutex()");
    expect(windows.args.at(-1)).toContain("AbandonedMutexException");
    expect(windows.args.at(-1)).toContain("Test-Path -PathType Leaf");
    // TLS 1.2, and curl.exe stays on https (#6175).
    expect(windows.args.at(-1)).toContain(
      "-bor [Net.SecurityProtocolType]::Tls12 } catch { }",
    );
    expect(windows.args.at(-1)).toContain(
      "& $curl -fsSL --proto '=https' --proto-redir '=https' -C -",
    );
    // A redirect curl refused never reaches PowerShell's download, which follows it to http; no connection still does.
    expect(windows.args.at(-1)).toMatch(
      /if \(\$code -eq 1\) \{ throw [^}]*\}[\s\S]*if \(\$after -eq 0\) \{ break \}[\s\S]*Microsoft\.PowerShell\.Utility\\Invoke-WebRequest/u,
    );
    // A double quote would end the -Command argument early.
    expect(windows.args.at(-1)).not.toContain('"');
  });

  it("extracts Windows installer errors and download sizes", () => {
    expect(windowsInstallError("normal output")).toBeNull();
    expect(
      windowsInstallError(
        "content-length: 328540832\r\nCloudroom install error: Failed to download binary: the connection keeps dropping (curl 28)\r\n",
      ),
    ).toBe("Failed to download binary: the connection keeps dropping (curl 28)");
    expect(
      windowsInstallError(
        "× Couldn't install Claude Code\r\n\r\nFailed to fetch version: ECONNREFUSED\r\nCloudroom install error: Installation failed (exit code 1)\r\n",
      ),
    ).toBe("Installation failed (exit code 1): Failed to fetch version: ECONNREFUSED");
    expect(windowsInstallSize("HTTP/2 200\r\ncontent-length: 162\r\ncontent-length: 328540832\r\n")).toBe(328540832);
    expect(windowsInstallSize("content-length: 0\r\n")).toBeNull();
  });

  describe("openerUrl", () => {
    it("digs Claude's link out of the Windows opener's command line", () => {
      const link =
        "https://claude.com/cai/oauth/authorize?code=true&client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A60909%2Fcallback&state=s";
      const escaped = link.replace(/[?&%]/g, "^$&");
      const opener = String.raw`C:\Users\a b\AppData\Local\Temp\cloudroom-claude-x\open.cmd`;
      expect(
        openerUrl(
          String.raw`C:\WINDOWS\system32\cmd.exe /q /d /s /c "${opener} ^"${escaped}^""` +
            "\r\n",
        ),
      ).toBe(link);
      expect(
        openerUrl(
          String.raw`C:\WINDOWS\system32\cmd.exe /q /d /s /c "${opener} ^"\^"${escaped}\^"^""` +
            "\r\n",
        ),
      ).toBe(link);
      expect(openerUrl(link)).toBe(link);
      expect(
        openerUrl(String.raw`C:\WINDOWS\system32\cmd.exe /c "${opener}"`),
      ).toBeNull();
    });
  });
});

describe("diagnoseClaudeExit", () => {
  it("names an outdated CLI that rejects --claudeai", () => {
    const result = diagnoseClaudeExit(
      "\x1b[31merror: unknown option '--claudeai'\x1b[39m\r\n",
    );
    expect(result.code).toBe("cli_outdated");
    expect(result.detail).toBe("error: unknown option '--claudeai'");
  });

  it("shows the real error, not a stack frame, when the CLI cannot start", () => {
    const result = diagnoseClaudeExit(
      "Error: Cannot find module 'x'\r\n    at Module._resolve (node:internal)\r\n",
    );
    expect(result).toMatchObject({
      code: "cli_broken",
      detail: "Error: Cannot find module 'x'",
    });
    expect(result.message).toBe(
      "Claude Code failed to start: Error: Cannot find module 'x'. Reinstall Claude Code, then try again.",
    );
  });

  it("scrubs secrets and URL queries and caps the detail", () => {
    const secret = diagnoseClaudeExit(
      `OAuth failed: Bearer abc.def sk-ant-oat01-${"x".repeat(20)} https://claude.ai/oauth?code=s3cret\r\n`,
    );
    expect(secret.code).toBe("cli_exited_early");
    expect(secret.detail).toBe(
      "OAuth failed: Bearer *** sk-*** https://claude.ai/oauth",
    );
    expect(diagnoseClaudeExit(`${"a".repeat(300)}\r\n`).detail).toHaveLength(
      200,
    );
  });

  it("falls back to the plain message when there is no output", () => {
    expect(diagnoseClaudeExit("")).toEqual({
      code: "cli_exited_early",
      message: "Claude sign-in did not finish. Try again.",
      detail: null,
    });
  });

  it("skips Node's version footer and treats a server 'not found' as a sign-in error, not a broken install", () => {
    const crash = diagnoseClaudeExit(
      "Error: Cannot find module 'x'\r\n    at f (node:internal)\r\n\r\nNode.js v22.19.0\r\n",
    );
    expect(crash).toMatchObject({
      code: "cli_broken",
      detail: "Error: Cannot find module 'x'",
    });
    expect(diagnoseClaudeExit("sh: 1: claude: not found\r\n").code).toBe(
      "cli_broken",
    );
    expect(diagnoseClaudeExit("zsh: command not found: node\r\n").code).toBe(
      "cli_broken",
    );
    expect(diagnoseClaudeExit("OAuth error: Account not found\r\n").code).toBe(
      "cli_exited_early",
    );
  });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("spawnInTerminal", () => {
  it("returns null on Windows", () => {
    expect(spawnInTerminal("echo hi", {}, { platform: "win32" })).toBeNull();
  });

  const unixIt = process.platform === "win32" ? it.skip : it;

  unixIt(
    "passes a real FIFO pipe to macOS script, delivers a pasted code, and cleans up on exit",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "spawn-in-terminal-mac-"));
      const fakeScript = join(dir, "script");
      const fdFile = join(dir, "stdin-fd.txt");
      // Stand-in for macOS /usr/bin/script: rejects socket stdin with the exact BSD error, accepts BSD -q /dev/null args.
      writeFileSync(
        fakeScript,
        `#!/usr/bin/env python3
import os, pty, stat, sys
mode = os.fstat(0).st_mode
with open(${JSON.stringify(fdFile)}, "w") as f:
    f.write("socket" if stat.S_ISSOCK(mode) else "fifo" if stat.S_ISFIFO(mode) else f"other:{oct(mode)}")
if stat.S_ISSOCK(mode):
    sys.stderr.write("script: tcgetattr/ioctl: Operation not supported on socket\\n")
    sys.exit(1)
args = sys.argv[1:]
if args[:2] != ["-q", "/dev/null"]:
    sys.stderr.write(f"unexpected args: {args}\\n")
    sys.exit(2)
status = pty.spawn(args[2:])
sys.exit(os.waitstatus_to_exitcode(status))
`,
        { mode: 0o755 },
      );
      try {
        const child = spawnInTerminal(
          `echo READY; IFS= read -r code; echo "CODE:$code"; echo "${TOKEN} "`,
          { ...process.env },
          { platform: "darwin", scriptPath: fakeScript },
        );
        expect(child).not.toBeNull();
        let output = "";
        let sent = false;
        child!.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (!sent && output.includes("READY")) {
            sent = true;
            child!.stdin?.write("PASTE_123\r");
          }
        });
        await new Promise((resolve) => child!.on("close", resolve));
        expect(readFileSync(fdFile, "utf8").trim()).toBe("fifo");
        expect(output).toContain("CODE:PASTE_123");
        expect(readClaudeToken(output)).toBe(TOKEN);
        await vi.waitFor(() => expect(isPidAlive(-child!.pid!)).toBe(false), {
          timeout: 3_000,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  unixIt(
    "keeps wrapper stderr out of stdout and cleans up on macOS script failure",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "spawn-in-terminal-err-"));
      const failingScript = join(dir, "script");
      writeFileSync(
        failingScript,
        `#!/bin/sh
echo "script: http://user:pass@proxy.local alice@example.com /Users/alice/secret" >&2
exit 1
`,
        { mode: 0o755 },
      );
      try {
        const child = spawnInTerminal(
          "echo never",
          { ...process.env },
          { platform: "darwin", scriptPath: failingScript },
        );
        expect(child).not.toBeNull();
        let output = "";
        child!.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        await new Promise((resolve) => child!.on("close", resolve));
        expect(output).toBe("");
        expect(diagnoseClaudeExit(output)).toEqual({
          code: "cli_exited_early",
          message: "Claude sign-in did not finish. Try again.",
          detail: null,
        });
        await vi.waitFor(() => expect(isPidAlive(-child!.pid!)).toBe(false), {
          timeout: 3_000,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // Linux only: the Mac's `script` takes other flags.
  it.runIf(process.platform === "linux")(
    "execs Linux backends without wrapper shells and cleans up the detached group on cancel",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "spawn-in-terminal-cancel-"));
      try {
        const backends = [
          { name: "script", opts: { platform: "linux" as const } },
          {
            name: "python",
            opts: {
              platform: "linux" as const,
              scriptPath: join(dir, "missing-script"),
            },
          },
        ];
        for (const backend of backends) {
          const pidFile = join(dir, `${backend.name}.pid`);
          const child = spawnInTerminal(
            `echo $$ > "${pidFile}"; exec sleep 30`,
            { ...process.env },
            backend.opts,
          );
          expect(child).not.toBeNull();
          let innerPid = 0;
          await vi.waitFor(
            () => {
              expect(existsSync(pidFile)).toBe(true);
              innerPid = Number(readFileSync(pidFile, "utf8").trim());
              expect(innerPid).toBeGreaterThan(0);
            },
            { timeout: 3_000 },
          );
          if (process.platform === "linux") {
            const leader = readFileSync(
              `/proc/${child!.pid!}/comm`,
              "utf8",
            ).trim();
            expect(leader).not.toBe("sh");
          }
          const closed = new Promise((resolve) => child!.on("close", resolve));
          child!.stdin?.destroy();
          process.kill(-child!.pid!);
          await closed;
          await vi.waitFor(
            () => {
              expect(isPidAlive(-child!.pid!)).toBe(false);
              expect(isPidAlive(innerPid)).toBe(false);
            },
            { timeout: 3_000 },
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
