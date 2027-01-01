import { once } from "node:events";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  describeProcessLimitHits,
  findCliExecutable,
  installSafeProcessDiagnostics,
  isPathWithinDirectory,
  nodeModeExecPath,
  officialCodexPath,
  readProcessLimitCounters,
  resolveContainedPath,
  sanitizeInheritedChildProcessEnv,
  spawnPortableOutputProcess,
  spawnPortablePipedProcess,
  withoutSecureTransportCurl,
  writeSafeProcessDiagnosticReport,
} from "../src/index.js";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof fs>()) }));

async function readProcessOutput() {
  const child = spawnPortablePipedProcess({
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("stdout"); process.stderr.write("stderr");',
    ],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));

  const [exitCode] = await once(child, "exit");
  return {
    exitCode,
    stderr: Buffer.concat(stderrChunks).toString("utf8"),
    stdout: Buffer.concat(stdoutChunks).toString("utf8"),
  };
}

describe("process utils", () => {
  it("installs safe diagnostics without enabling Node process reports", () => {
    const originalDirectory = process.report.directory;
    const originalReportOnFatalError = process.report.reportOnFatalError;
    const originalReportOnUncaughtException =
      process.report.reportOnUncaughtException;
    const originalListenerCount = process.listenerCount(
      "uncaughtExceptionMonitor",
    );
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );

    const dispose = installSafeProcessDiagnostics({
      logsDir,
      processName: "test-process",
    });

    try {
      expect(existsSync(logsDir)).toBe(true);
      expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(
        originalListenerCount + 1,
      );
      expect(process.report.directory).toBe(originalDirectory);
      expect(process.report.reportOnFatalError).toBe(
        originalReportOnFatalError,
      );
      expect(process.report.reportOnUncaughtException).toBe(
        originalReportOnUncaughtException,
      );
    } finally {
      dispose();
    }

    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(
      originalListenerCount,
    );
  });

  it("writes env-safe diagnostic reports", () => {
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );
    const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
    const secretValue = "sk-test-secret-that-must-not-leak";
    process.env.OPENAI_API_KEY = secretValue;

    try {
      const reportPath = writeSafeProcessDiagnosticReport({
        kind: "startupFailure",
        logsDir,
        processName: "test-process",
        error: new Error("startup failed"),
        now: () => new Date("2026-06-01T12:00:00.000Z"),
        createReportId: () => "report-id",
      });
      const reportText = readFileSync(reportPath, "utf8");

      expect(reportText).toContain('"kind": "startupFailure"');
      expect(reportText).toContain('"processName": "test-process"');
      expect(reportText).toContain('"message": "startup failed"');
      expect(reportText).not.toContain("OPENAI_API_KEY");
      expect(reportText).not.toContain(secretValue);
    } finally {
      if (originalOpenAiApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiApiKey;
      }
    }
  });

  it("writes nested error causes", () => {
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );
    const connectionError = new Error("connect ECONNREFUSED 127.0.0.1:38886");
    Object.defineProperty(connectionError, "code", {
      value: "ECONNREFUSED",
    });
    const reportPath = writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir,
      processName: "host-daemon",
      error: new TypeError("fetch failed", { cause: connectionError }),
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      createReportId: () => "report-id",
    });

    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toMatchObject({
      error: {
        name: "TypeError",
        message: "fetch failed",
        cause: {
          name: "Error",
          message: "connect ECONNREFUSED 127.0.0.1:38886",
          code: "ECONNREFUSED",
        },
      },
    });
  });

  it("truncates cyclic error causes", () => {
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );
    const firstError = new Error("first");
    const secondError = new Error("second");
    firstError.cause = secondError;
    secondError.cause = firstError;

    const reportPath = writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir,
      processName: "host-daemon",
      error: firstError,
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      createReportId: () => "report-id",
    });

    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toMatchObject({
      error: {
        message: "first",
        cause: {
          message: "second",
          cause: {
            name: "TruncatedErrorCause",
            truncationReason: "cycle",
          },
        },
      },
    });
  });

  it("truncates error causes that exceed the depth limit", () => {
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );
    const rootError = new Error("cause-0");
    let currentError = rootError;
    for (let index = 1; index < 32; index += 1) {
      const cause = new Error(`cause-${index}`);
      currentError.cause = cause;
      currentError = cause;
    }

    const reportPath = writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir,
      processName: "host-daemon",
      error: rootError,
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      createReportId: () => "report-id",
    });
    const reportText = readFileSync(reportPath, "utf8");

    expect(reportText).toContain('"name": "TruncatedErrorCause"');
    expect(reportText).toContain('"truncationReason": "depth"');
    expect(reportText).not.toContain("cause-31");
  });

  it("writes bounded AggregateError details", () => {
    const logsDir = join(
      mkdtempSync(join(tmpdir(), "bb-process-utils-report-")),
      "logs",
    );
    const connectionErrors = Array.from({ length: 10 }, (_, index) => {
      const error = new Error(`connect ECONNREFUSED address-${index}`);
      Object.defineProperty(error, "code", { value: "ECONNREFUSED" });
      return error;
    });
    const reportPath = writeSafeProcessDiagnosticReport({
      kind: "startupFailure",
      logsDir,
      processName: "host-daemon",
      error: new AggregateError(connectionErrors, "fetch failed"),
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      createReportId: () => "report-id",
    });
    const reportText = readFileSync(reportPath, "utf8");

    expect(reportText).toContain('"errors"');
    expect(reportText).toContain('"code": "ECONNREFUSED"');
    expect(reportText).toContain("connect ECONNREFUSED address-7");
    expect(reportText).toContain('"errorsTruncated": 2');
    expect(reportText).not.toContain("connect ECONNREFUSED address-8");
  });

  it("spawns a process with piped stdio", async () => {
    await expect(readProcessOutput()).resolves.toEqual({
      exitCode: 0,
      stdout: "stdout",
      stderr: "stderr",
    });
  });

  it("spawns a process with stdin closed and output piped", async () => {
    const child = spawnPortableOutputProcess({
      command: process.execPath,
      args: [
        "-e",
        'process.stdin.on("error", () => {}); process.stdin.on("end", () => process.stdout.write("closed")); process.stdin.resume();',
      ],
    });

    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));

    const [exitCode] = await once(child, "exit");

    expect(exitCode).toBe(0);
    expect(child.stdin).toBeNull();
    expect(Buffer.concat(stdoutChunks).toString("utf8")).toBe("closed");
  });

  it("resolves paths that stay within the configured root", () => {
    expect(
      resolveContainedPath({
        rootPath: "/tmp/root",
        candidatePath: "/tmp/root/child/file.txt",
      }),
    ).toBe(resolve("/tmp/root/child/file.txt"));
  });

  it("rejects root and escaped paths", () => {
    expect(
      resolveContainedPath({
        rootPath: "/tmp/root",
        candidatePath: "/tmp/root",
      }),
    ).toBeNull();
    expect(
      resolveContainedPath({
        rootPath: "/tmp/root",
        candidatePath: "/tmp/root/../escape",
      }),
    ).toBeNull();
  });

  it("keeps children whose names start with two dots inside the directory", () => {
    const root = join(tmpdir(), "root");
    expect(isPathWithinDirectory(root, root)).toBe(true);
    expect(
      isPathWithinDirectory(root, join(root, "..assets", "logo.svg")),
    ).toBe(true);
    expect(isPathWithinDirectory(root, join(root, "..."))).toBe(true);
    expect(isPathWithinDirectory(root, join(root, ".."))).toBe(false);
    expect(isPathWithinDirectory(root, join(root, "..", "escape"))).toBe(false);
    expect(isPathWithinDirectory(root, join(tmpdir(), "root-sibling"))).toBe(
      false,
    );
  });

  it("scrubs inherited bb runtime env vars and node mode", () => {
    const env: NodeJS.ProcessEnv = {
      ROOM_DATA_DIR: "/tmp/bb-data",
      ROOM_HOST_DAEMON_PORT: "38887",
      ROOM_SERVER_URL: "http://127.0.0.1:39886",
      ROOM_THREAD_ID: "parent_thread",
      ROOM_CLI_REEXEC: "1",
      ARGV0: "/home/u/Applications/Cloudroom.AppImage",
      APPIMAGE: "/home/u/Applications/Cloudroom.AppImage",
      APPDIR: "/tmp/.mount_CloudrXYZ123",
      OWD: "/home/u",
      NODE_ENV: "development",
      NODE_OPTIONS: "--enable-source-maps",
      OPENAI_API_KEY: "external-secret",
      PATH: "/bin",
      SKIP_ME: undefined,
    };

    const sanitizedEnv = sanitizeInheritedChildProcessEnv({ env });
    expect(sanitizedEnv).toEqual({
      NODE_OPTIONS: "--enable-source-maps",
      OPENAI_API_KEY: "external-secret",
      PATH: "/bin",
    });
    expect("SKIP_ME" in sanitizedEnv).toBe(false);
  });

  it("keeps provider credentials a nested bb server needs and drops the pool marker", () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:38886/pool/http",
      ANTHROPIC_AUTH_TOKEN: "parent-hub-token",
      CODEX_OPENAI_BASE_URL: "http://127.0.0.1:38886/pool/http/v1",
      CODEX_POOL_AUTH_TOKEN: "parent-hub-token",
      ENABLE_TOOL_SEARCH: "true",
      ROOM_ACCOUNT_POOL_PARENT_URL: "http://127.0.0.1:38886/pool/http",
      ROOM_ACCOUNT_POOL_PARENT_TOKEN: "parent-hub-token",
      PATH: "/bin",
    };

    expect(sanitizeInheritedChildProcessEnv({ env })).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:38886/pool/http",
      ANTHROPIC_AUTH_TOKEN: "parent-hub-token",
      CODEX_OPENAI_BASE_URL: "http://127.0.0.1:38886/pool/http/v1",
      CODEX_POOL_AUTH_TOKEN: "parent-hub-token",
      ENABLE_TOOL_SEARCH: "true",
      PATH: "/bin",
    });
  });

  it("keeps CURL_SSL_BACKEND=secure-transport out of macOS shells, and only that (#4556)", () => {
    const env = { CURL_SSL_BACKEND: "secure-transport", PATH: "/bin" };
    expect(withoutSecureTransportCurl(env, "darwin")).toEqual({ PATH: "/bin" });
    expect(env.CURL_SSL_BACKEND).toBe("secure-transport");
    expect(
      withoutSecureTransportCurl({ CURL_SSL_BACKEND: "openssl" }, "darwin"),
    ).toEqual({ CURL_SSL_BACKEND: "openssl" });
    expect(withoutSecureTransportCurl(env, "linux")).toEqual(env);
  });

  it("does not mutate the inherited env", () => {
    const env: NodeJS.ProcessEnv = {
      ROOM_DATA_DIR: "/tmp/bb-data",
      NODE_ENV: "development",
      PATH: "/bin",
    };
    const originalEnv: NodeJS.ProcessEnv = { ...env };

    expect(sanitizeInheritedChildProcessEnv({ env })).toEqual({
      PATH: "/bin",
    });
    expect(env).toEqual(originalEnv);
  });

  // macOS paths only: on Windows, join() writes backslashes that no Mac path has.
  it.skipIf(process.platform === "win32")(
    "runs Node-mode children on the macOS app's Helper, which gets no Dock icon (#3765)",
    () => {
      const root = mkdtempSync(join(tmpdir(), "node-mode-exec-"));
      try {
        const app = join(root, "Cloudroom.app", "Contents");
        const main = join(app, "MacOS", "Cloudroom");
        const helper = join(
          app,
          "Frameworks",
          "Cloudroom Helper.app",
          "Contents",
          "MacOS",
          "Cloudroom Helper",
        );
        expect(nodeModeExecPath(main, "darwin")).toBe(main);
        mkdirSync(dirname(helper), { recursive: true });
        writeFileSync(helper, "");
        expect(nodeModeExecPath(main, "darwin")).toBe(helper);
        expect(nodeModeExecPath(helper, "darwin")).toBe(helper);
        expect(nodeModeExecPath(main, "linux")).toBe(main);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("prefers OpenAI's official Codex over a codex on PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-pick-"));
    // Windows only runs a file with a PATHEXT extension.
    const extension = process.platform === "win32" ? ".exe" : "";
    const pathCodex = join(home, "bin", `codex${extension}`);
    mkdirSync(join(home, "bin"));
    writeFileSync(pathCodex, "", { mode: 0o755 });
    const env = { HOME: home, PATH: join(home, "bin") };
    expect(findCliExecutable("codex", env)).toBe(pathCodex);
    const official = `${officialCodexPath(env)}${extension}`;
    mkdirSync(join(official, ".."), { recursive: true });
    writeFileSync(official, "", { mode: 0o755 });
    expect(findCliExecutable("codex", env)).toBe(official);
  });

  it("on Windows, finds install.ps1's current\\bin Codex ahead of the older layout and PATH", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const home = mkdtempSync(join(tmpdir(), "codex-win-"));
      const codexAt = (...parts: string[]) => {
        const file = join(home, ...parts);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "", { mode: 0o755 });
        return file;
      };
      // No LOCALAPPDATA: its junction to current\bin can't help here.
      const env = { HOME: home, PATH: join(home, "bin"), PATHEXT: ".EXE" };
      const current = [".codex", "packages", "standalone", "current"];
      const onPath = codexAt("bin", "codex.exe");
      expect(findCliExecutable("codex", env)).toBe(onPath);
      const legacy = codexAt(...current, "codex.exe");
      expect(findCliExecutable("codex", env)).toBe(legacy);
      const bin = codexAt(...current, "bin", "codex.exe");
      expect(findCliExecutable("codex", env)).toBe(bin);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it.runIf(process.platform === "linux")(
    "uses OpenCode Desktop's bundled CLI without overriding a standalone CLI (#5139)",
    ({ onTestFinished }) => {
      const bundled = "/usr/share/opencode/opencode-cli";
      const standalone = "/usr/local/bin/opencode";
      const files = new Set(["/usr/bin/opencode", bundled, standalone]);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      vi.spyOn(fs, "accessSync").mockImplementation((path) => {
        if (!files.has(String(path))) throw new Error("not executable");
      });
      vi.spyOn(fs, "statSync").mockReturnValue(fs.statSync(process.execPath));

      const env = { PATH: "/usr/bin" };
      expect(findCliExecutable("opencode", env)).toBe(bundled);
      const custom = { PATH: "/usr/local/bin:/usr/bin" };
      expect(findCliExecutable("opencode", custom)).toBe(standalone);
      files.delete(bundled);
      expect(findCliExecutable("opencode", env)).toBe("/usr/bin/opencode");
    },
  );

  it("skips npm's unfinished Claude placeholder for the next claude (#1148)", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-pick-"));
    const extension = process.platform === "win32" ? ".exe" : "";
    const stub = join(home, "npm", `claude${extension}`);
    const real = join(home, "native", `claude${extension}`);
    mkdirSync(join(stub, ".."));
    mkdirSync(join(real, ".."));
    writeFileSync(
      stub,
      'echo "Error: claude native binary not installed." >&2\nexit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(real, "", { mode: 0o755 });
    const env = {
      HOME: home,
      PATH: [stub, real].map((file) => join(file, "..")).join(delimiter),
    };
    expect(findCliExecutable("claude", env)).toBe(real);
  });

  // An old native claude ahead of a current Homebrew one broke every Local thread.
  it.skipIf(process.platform === "win32")(
    "uses the newest Claude Code on the machine, but keeps an unknown wrapper first",
    () => {
      const home = mkdtempSync(join(tmpdir(), "claude-newest-"));
      const install = (link: string, real: string, contents = "") => {
        mkdirSync(join(home, link, ".."), { recursive: true });
        mkdirSync(join(home, real, ".."), { recursive: true });
        writeFileSync(join(home, real), contents, { mode: 0o755 });
        symlinkSync(join(home, real), join(home, link));
        return join(home, link);
      };
      const native = install(
        ".local/bin/claude",
        ".local/share/claude/versions/2.0.31",
      );
      // 99.x so a real claude elsewhere on this machine can't win.
      const brew = install(
        "brew/bin/claude",
        "brew/Caskroom/claude-code/99.0.0/claude",
      );
      const npm = install(
        "npm/bin/claude",
        "npm/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      );
      writeFileSync(
        join(
          home,
          "npm/lib/node_modules/@anthropic-ai/claude-code/package.json",
        ),
        JSON.stringify({ version: "99.1.0" }),
      );
      // An old npm copy under nodenv: its Node folder (199.x, above any real
      // claude here) isn't Claude Code's version.
      const nodenvPackage =
        "nodenv/versions/199.0.0/lib/node_modules/@anthropic-ai/claude-code";
      const nodenv = install(
        "nodenv/bin/claude",
        `${nodenvPackage}/bin/claude.exe`,
      );
      writeFileSync(
        join(home, nodenvPackage, "package.json"),
        JSON.stringify({ version: "1.0.0" }),
      );
      const dirs = (...files: string[]) =>
        files.map((file) => join(file, "..")).join(delimiter);
      expect(
        findCliExecutable("claude", { HOME: home, PATH: dirs(native, brew) }),
      ).toBe(brew);
      expect(
        findCliExecutable("claude", {
          HOME: home,
          PATH: dirs(native, brew, npm),
        }),
      ).toBe(npm);
      expect(
        findCliExecutable("claude", { HOME: home, PATH: dirs(brew, nodenv) }),
      ).toBe(brew);
      const wrapper = join(home, "wrapper", "claude");
      mkdirSync(join(wrapper, ".."));
      writeFileSync(wrapper, "#!/bin/sh\n", { mode: 0o755 });
      expect(
        findCliExecutable("claude", {
          HOME: home,
          PATH: dirs(wrapper, native, brew),
        }),
      ).toBe(wrapper);
    },
  );

  // #1823: cmux's grok wrapper fails when the real Grok CLI is missing.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "prefers ~/.grok/bin's grok over cmux.app's wrapper on PATH",
    () => {
      const home = mkdtempSync(join(tmpdir(), "grok-cmux-"));
      const bin = join(home, "cmux.app", "Contents", "Resources", "bin");
      const real = join(home, ".grok", "bin", "grok");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "grok"), "", { mode: 0o755 });
      const env = { HOME: home, PATH: bin };
      // A grok this machine keeps in /usr/local/bin or Homebrew also wins.
      const elsewhere = findCliExecutable("grok", { HOME: home, PATH: "" });
      expect(findCliExecutable("grok", env)).toBe(
        elsewhere ?? join(bin, "grok"),
      );
      mkdirSync(join(real, ".."), { recursive: true });
      writeFileSync(real, "", { mode: 0o755 });
      expect(findCliExecutable("grok", env)).toBe(elsewhere ?? real);
    },
  );

  // #96: running a binary inside a flagged Codex.app gets the whole app moved to the Bin.
  it.skipIf(process.platform === "win32")(
    "never resolves the Codex inside Codex.app or ChatGPT.app, even through PATH",
    () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", {
        ...platform,
        value: "darwin",
      });
      try {
        const home = mkdtempSync(join(tmpdir(), "codex-app-"));
        const bin = join(home, "bin");
        mkdirSync(bin);
        const env = { HOME: home, PATH: bin };
        // A codex this machine keeps in /usr/local/bin or Homebrew; null on a clean Mac.
        const elsewhere = findCliExecutable("codex", env);
        const bundled = ["ChatGPT.app", "Codex.app"].flatMap((app) => {
          const resources = join(
            home,
            "Applications",
            app,
            "Contents",
            "Resources",
          );
          return [
            join(resources, "codex-cli", "bin", "codex"),
            join(resources, "codex"),
          ];
        });
        for (const file of bundled) {
          mkdirSync(join(file, ".."), { recursive: true });
          writeFileSync(file, "", { mode: 0o755 });
        }
        expect(findCliExecutable("codex", env)).toBe(elsewhere);
        symlinkSync(bundled[0]!, join(bin, "codex"));
        expect(findCliExecutable("codex", env)).toBe(elsewhere);

        // A real PATH install, then OpenAI's official one, still win as before.
        rmSync(join(bin, "codex"));
        writeFileSync(join(bin, "codex"), "", { mode: 0o755 });
        expect(findCliExecutable("codex", env)).toBe(join(bin, "codex"));
        const official = officialCodexPath(env);
        mkdirSync(join(official, ".."), { recursive: true });
        writeFileSync(official, "", { mode: 0o755 });
        expect(findCliExecutable("codex", env)).toBe(official);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    },
  );

  it("names the cgroup limits that stopped processes since a first read (#2432)", () => {
    const root = mkdtempSync(join(tmpdir(), "cgroup-"));
    const own = join(root, "user.slice", "app.scope");
    mkdirSync(own, { recursive: true });
    const self = join(root, "self-cgroup");
    writeFileSync(self, "0::/user.slice/app.scope\n");
    const write = (file: string, text: string) =>
      writeFileSync(join(root, file), text);
    write("user.slice/app.scope/pids.events", "max 2\n");
    write("user.slice/app.scope/memory.events", "oom 0\noom_kill 1\n");
    const before = readProcessLimitCounters(root, self);
    expect(describeProcessLimitHits(before, before)).toBeNull();

    // Linux 6.13+ counts a parent's pids.max in that parent's .local file.
    write("user.slice/pids.events.local", "max 5\n");
    expect(
      describeProcessLimitHits(before, readProcessLimitCounters(root, self)),
    ).toBeNull();
    const withParent = readProcessLimitCounters(root, self);
    write("user.slice/pids.events.local", "max 9\n");
    write("user.slice/app.scope/memory.events", "oom 1\noom_kill 2\n");
    expect(
      describeProcessLimitHits(
        withParent,
        readProcessLimitCounters(root, self),
      ),
    ).toBe(
      "Since it started, the system hit its process limit (cgroup pids.max) 4 times: new processes and threads could not start, which makes programs abort. Raise the limit or run fewer threads at once.\nSince it started, the system ran out of memory and killed 1 process. Free memory or raise the memory limit.",
    );

    writeFileSync(self, "0::/../outside\n");
    expect(readProcessLimitCounters(root, self)).toEqual({});
    expect(readProcessLimitCounters(root, join(root, "missing"))).toEqual({});
    rmSync(root, { recursive: true, force: true });
  });
});
