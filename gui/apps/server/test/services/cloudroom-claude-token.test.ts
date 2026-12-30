import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  cancelClaudeToken,
  connectClaude,
  hasLocalClaudeToken,
  runDaemonSetupToken,
  submitClaudeTokenCode,
  withClaudeTokenRun,
} from "../../src/services/cloudroom/claude-token.js";
import type { AppDeps } from "../../src/types.js";

const reportAgentConnect = vi.fn();

vi.mock("../../src/services/cloudroom/setup-telemetry.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/services/cloudroom/setup-telemetry.js")
  >("../../src/services/cloudroom/setup-telemetry.js");
  return {
    cliPlace: () => null,
    reportAgentConnect: (...args: unknown[]) => reportAgentConnect(...args),
    reportCliInstall: () => {},
    scrub: actual.scrub,
  };
});

afterEach(() => {
  cancelClaudeToken();
  reportAgentConnect.mockReset();
  vi.unstubAllEnvs();
});

const LINK = "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback";
const running = { state: "running" as const, url: LINK, token: null, screen: ["Paste code here if prompted >"] };

it("Windows Connect Claude saves the daemon's token and ends the daemon's run", async () => {
  const actions: string[] = [];
  const save = vi.fn(async () => {});
  const run = runDaemonSetupToken("req", "claude.exe", save, async (action) => {
    actions.push(action);
    return actions.filter((done) => done === "read").length < 2 ? running : { ...running, token: "sk-ant-oat01-token" };
  });
  await vi.waitFor(() => expect(run.done).toBe(true), { timeout: 5_000 });
  expect(run.url).toBe(LINK);
  expect(run.error).toBeNull();
  expect(save).toHaveBeenCalledWith("sk-ant-oat01-token");
  expect(actions[0]).toBe("start");
  expect(actions).toContain("cancel");
});

it("Windows Connect Claude ends at once when the daemon is lost", async () => {
  const started = Date.now();
  const run = runDaemonSetupToken("req", "claude.exe", async () => {}, async (action) => {
    if (action === "read") throw new Error("host disconnected");
    return running;
  });
  await vi.waitFor(() => expect(run.done).toBe(true), { timeout: 5_000 });
  expect(run.error).toBe("Cloudroom lost this PC's host during Claude sign-in. Try again.");
  expect(Date.now() - started).toBeLessThan(5_000);
});

it("Windows Connect Claude stops when Claude exits without a token", async () => {
  const run = runDaemonSetupToken("req", "claude.exe", async () => {}, async () => ({ ...running, state: "exited" }));
  await vi.waitFor(() => expect(run.done).toBe(true), { timeout: 5_000 });
  expect(run.error).toBe("Claude sign-in did not finish. Try again.");
});

const unixIt = process.platform === "win32" ? it.skip : it;
const baseStatus = {
  state: "missing",
  message: null,
  login_id: null,
  verification_url: null,
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

unixIt(
  "Connect Claude keeps fixed errors and omits telemetry screen output after short and long pasted codes",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-token-paste-fail-"));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
"$BROWSER" "${LINK}"
IFS= read -r pasted
exit 1
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    const warn = vi.fn();
    const deps = {
      config: { dataDir: dir },
      logger: { warn },
    } as unknown as AppDeps;
    try {
      for (const code of [
        "SHORT123",
        "LONG_PASTE_CODE_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      ]) {
        reportAgentConnect.mockClear();
        await connectClaude(`req-${code.slice(0, 5)}`, async () => {}, deps);
        await submitClaudeTokenCode(code);
        const status = withClaudeTokenRun(baseStatus);
        expect(status).toEqual({
          ...baseStatus,
          state: "error",
          message: "Claude sign-in did not finish. Try again.",
        });
        expect(warn).not.toHaveBeenCalled();
        expect(reportAgentConnect).toHaveBeenCalledWith(
          "claude",
          "failed",
          expect.objectContaining({
            code: "exited_without_token",
            message: null,
          }),
        );
        expect(JSON.stringify(reportAgentConnect.mock.calls)).not.toContain(
          code,
        );
      }
    } finally {
      cancelClaudeToken();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

unixIt(
  "Connect Claude forwards a pasted one-time code through the terminal pipe and saves the token",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-token-paste-"));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const token = `sk-ant-oat01-${"Ab3_-x".repeat(16)}AA`;
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
"$BROWSER" "${LINK}"
IFS= read -r pasted
if [ "$pasted" = "ONE_TIME_42" ]; then
  echo "${token} "
fi
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    let resolveSaved!: (value: string) => void;
    const saved = new Promise<string>((resolve) => {
      resolveSaved = resolve;
    });
    const save = vi.fn(async (value: string) => {
      resolveSaved(value);
    });
    const deps = {
      config: { dataDir: dir },
      logger: { warn: vi.fn() },
    } as unknown as AppDeps;
    try {
      await connectClaude("req-paste", save, deps);
      expect(withClaudeTokenRun(baseStatus)).toMatchObject({
        state: "waiting",
        verification_url: LINK,
      });
      await submitClaudeTokenCode("ONE_TIME_42");
      await expect(saved).resolves.toBe(token);
      expect(withClaudeTokenRun(baseStatus)).toEqual(baseStatus);
    } finally {
      cancelClaudeToken();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

unixIt(
  "cancelClaudeToken cleans up an active setup-token helper process",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-token-cancel-"));
    const bin = join(dir, "bin");
    const pidFile = join(dir, "helper.pid");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
echo $$ > "${pidFile}"
"$BROWSER" "${LINK}"
exec sleep 30
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    const deps = {
      config: { dataDir: dir },
      logger: { warn: vi.fn() },
    } as unknown as AppDeps;
    try {
      await connectClaude("req-cancel", async () => {}, deps);
      let helperPid = 0;
      await vi.waitFor(
        () => {
          expect(existsSync(pidFile)).toBe(true);
          helperPid = Number(readFileSync(pidFile, "utf8").trim());
          expect(helperPid).toBeGreaterThan(0);
        },
        { timeout: 3_000 },
      );
      expect(cancelClaudeToken("wrong-id")).toBe(false);
      expect(hasLocalClaudeToken()).toBe(true);
      expect(cancelClaudeToken("req-cancel")).toBe(true);
      expect(hasLocalClaudeToken()).toBe(false);
      await vi.waitFor(() => expect(isPidAlive(helperPid)).toBe(false), {
        timeout: 3_000,
      });
    } finally {
      cancelClaudeToken();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

unixIt(
  "cancelClaudeToken does not cancel a setup-token run once saving starts",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-token-saving-"));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const token = `sk-ant-oat01-${"Ab3_-x".repeat(16)}BB`;
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
"$BROWSER" "${LINK}"
IFS= read -r pasted
echo "${token} "
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    let releaseSave!: () => void;
    let saveStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const save = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
          saveStarted();
        }),
    );
    const deps = {
      config: { dataDir: dir },
      logger: { warn: vi.fn() },
    } as unknown as AppDeps;
    try {
      await connectClaude("req-saving", save, deps);
      const submit = submitClaudeTokenCode("CODE_1");
      await startedPromise;
      expect(cancelClaudeToken("req-saving")).toBe(false);
      expect(hasLocalClaudeToken()).toBe(true);
      releaseSave();
      await submit;
      expect(save).toHaveBeenCalledWith(token);
      expect(withClaudeTokenRun(baseStatus)).toEqual(baseStatus);
    } finally {
      cancelClaudeToken();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
