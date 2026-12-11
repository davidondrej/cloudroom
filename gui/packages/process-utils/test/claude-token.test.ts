import { describe, expect, it } from "vitest";
import {
  claudeInstallerCommand,
  diagnoseClaudeExit,
  openerUrl,
  readClaudeToken,
  screenText,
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
      args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"],
      display: "curl -fsSL https://claude.ai/install.sh | bash",
    });
    const windows = claudeInstallerCommand("win32");
    expect(windows.command).toMatch(
      /WindowsPowerShell\\v1\.0\\powershell\.exe$/,
    );
    expect(windows.args.at(-1)).toBe("irm https://claude.ai/install.ps1 | iex");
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
