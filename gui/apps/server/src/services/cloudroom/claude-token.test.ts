import { describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../types.js";

const mocks = vi.hoisted(() => ({
  installed: false,
  notifyHost: vi.fn(),
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
    mocks.installed = true;
    cb(null, "", "");
  }),
}));

vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("@cloudroom/process-utils", () => ({
  execPortableFile: vi.fn(),
  findCliExecutable: () => (mocks.installed ? "/usr/local/bin/claude" : null),
}));
vi.mock("@cloudroom/process-utils/claude-token", () => ({
  claudeInstallerCommand: () => ({ command: "sh", args: ["-c", "install"], display: "install", timeoutMs: 600_000 }),
  createBrowserOpener: vi.fn(),
  NO_TERMINAL: "no_terminal",
  readClaudeToken: vi.fn(),
  screenText: vi.fn(),
  spawnInTerminal: vi.fn(() => { throw new Error("stop before setup-token"); }),
  windowsInstallError: vi.fn(),
  windowsInstallSize: vi.fn(),
}));
vi.mock("../hosts/primary-host.js", () => ({ resolvePrimaryHostId: () => "host_1" }));
vi.mock("./setup-telemetry.js", () => ({
  cliPlace: () => "path",
  reportAgentConnect: vi.fn(),
  reportCliInstall: vi.fn(),
  scrub: (value: string) => value,
}));

import { connectClaude, windowsInstallMessage } from "./claude-token.js";

describe("connectClaude install broadcast", () => {
  it("broadcasts provider-cli-status-changed once setup Connect installs Claude CLI", async () => {
    const deps = {
      hub: { notifyHost: mocks.notifyHost },
      logger: { warn: vi.fn() },
    } as unknown as AppDeps;

    await connectClaude("req_1", async () => {}, deps);
    await vi.waitFor(() => {
      expect(mocks.notifyHost).toHaveBeenCalledWith("host_1", [
        "provider-cli-status-changed",
      ]);
    });
  });
});

describe("windowsInstallMessage", () => {
  it("turns disk, network, and region failures into plain-English next steps", () => {
    expect(windowsInstallMessage("curl 23", 500_000_000)).toContain("1 GB of free disk space");
    expect(windowsInstallMessage("got a web page instead of the installer", 5_000_000_000)).toContain("isn't available on your network or in your country");
    expect(windowsInstallMessage("the connection keeps dropping (curl 28)", 5_000_000_000)).toContain("pick up where it stopped");
    expect(windowsInstallMessage("Access is denied.", 5_000_000_000)).toBe(
      "Claude Code could not be installed: Access is denied. Try again, or use another agent for now.",
    );
  });
});
