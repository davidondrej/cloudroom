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
  claudeInstallerCommand: () => ({ command: "sh", args: ["-c", "install"], display: "install" }),
  createBrowserOpener: vi.fn(),
  NO_TERMINAL: "no_terminal",
  readClaudeToken: vi.fn(),
  screenText: vi.fn(),
  spawnInTerminal: vi.fn(() => { throw new Error("stop before setup-token"); }),
}));
vi.mock("../hosts/primary-host.js", () => ({ resolvePrimaryHostId: () => "host_1" }));
vi.mock("./setup-telemetry.js", () => ({
  cliPlace: () => "path",
  reportAgentConnect: vi.fn(),
  reportCliInstall: vi.fn(),
  scrub: (value: string) => value,
}));

import { connectClaude } from "./claude-token.js";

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
