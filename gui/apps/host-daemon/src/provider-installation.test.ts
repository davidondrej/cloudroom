import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn as spawnPty } from "node-pty";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderInstallationInProgressError,
  streamProviderInstallation,
  withWindowsGitShell,
  type ProviderInstallationProcess,
  type ProviderInstallationProcessSpawner,
} from "./provider-installation.js";

vi.mock("./terminals/core-pty.js", () => ({ corePtyAdapter: () => null }));
vi.mock("node-pty", { spy: true });

vi.mock("@cloudroom/process-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cloudroom/process-utils")>()),
  gitShell: async () => ({
    command: "C:\\Git\\usr\\bin\\sh.exe",
    env: { PATH: "C:\\Git\\usr\\bin" },
  }),
}));

function fakeProcess(): Omit<
  ProviderInstallationProcess,
  "stdout" | "stderr"
> & {
  stdout: PassThrough;
  stderr: PassThrough;
  close(exitCode: number): void;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let closeListener: ((exitCode: number | null, signal: null) => void) | null =
    null;
  return {
    stdout,
    stderr,
    kill: vi.fn(() => true),
    onError: vi.fn(),
    onClose(listener) {
      closeListener = listener;
    },
    close(exitCode) {
      stdout.end();
      stderr.end();
      closeListener?.(exitCode, null);
    },
  };
}

async function readEvents(stream: ReadableStream<Uint8Array>) {
  const text = await new Response(stream).text();
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("streamProviderInstallation", () => {
  it("executes the provider plan and streams process output", async () => {
    const process = fakeProcess();
    const spawner: ProviderInstallationProcessSpawner = {
      spawn: vi.fn(() => process),
    };
    const stream = streamProviderInstallation({
      providerId: "example-provider",
      plan: {
        command: "example",
        args: ["upgrade"],
        displayCommand: "example upgrade",
      },
      processSpawner: spawner,
    });
    process.stdout.write("working\n");
    process.close(0);

    await expect(readEvents(stream)).resolves.toEqual([
      {
        type: "started",
        provider: "example-provider",
        command: "example upgrade",
      },
      {
        type: "output",
        provider: "example-provider",
        stream: "stdout",
        text: "working\n",
      },
      {
        type: "completed",
        provider: "example-provider",
        exitCode: 0,
        signal: null,
        success: true,
      },
    ]);
    expect(spawner.spawn).toHaveBeenCalledWith({
      command: "example",
      args: ["upgrade"],
    });
  });

  it("locks installations per provider so other providers run in parallel", async () => {
    const firstProcess = fakeProcess();
    const first = streamProviderInstallation({
      providerId: "first",
      plan: { command: "one", args: [], displayCommand: "one" },
      processSpawner: { spawn: () => firstProcess },
    });
    expect(() =>
      streamProviderInstallation({
        providerId: "first",
        plan: { command: "one", args: [], displayCommand: "one" },
        processSpawner: { spawn: () => fakeProcess() },
      }),
    ).toThrow(ProviderInstallationInProgressError);

    const secondProcess = fakeProcess();
    const second = streamProviderInstallation({
      providerId: "second",
      plan: { command: "two", args: [], displayCommand: "two" },
      processSpawner: { spawn: () => secondProcess },
    });
    secondProcess.close(0);
    await readEvents(second);

    firstProcess.close(0);
    await readEvents(first);
  });

  it("releases the provider lock when kill throws on timeout or cancel", async () => {
    const throwingProcess = () => {
      const proc = fakeProcess();
      proc.kill = vi.fn(() => {
        throw new Error("kill failed");
      });
      return proc;
    };

    vi.useFakeTimers();
    try {
      const firstProc = throwingProcess();
      const timedOut = streamProviderInstallation({
        providerId: "kill-throws",
        plan: { command: "one", args: [], displayCommand: "one" },
        processSpawner: { spawn: () => firstProc },
        timeoutMs: 1,
      });
      vi.advanceTimersByTime(1);
      expect((await readEvents(timedOut)).at(-1)).toMatchObject({
        type: "error",
        message: "Provider installation timed out.",
      });
      expect(firstProc.kill).toHaveBeenCalledWith("SIGTERM");

      const secondProc = throwingProcess();
      const cancelled = streamProviderInstallation({
        providerId: "kill-throws",
        plan: { command: "two", args: [], displayCommand: "two" },
        processSpawner: { spawn: () => secondProc },
      });
      await expect(cancelled.cancel()).resolves.toBeUndefined();
      expect(secondProc.kill).toHaveBeenCalledWith("SIGTERM");

      const thirdProc = fakeProcess();
      const retried = streamProviderInstallation({
        providerId: "kill-throws",
        plan: { command: "three", args: [], displayCommand: "three" },
        processSpawner: { spawn: () => thirdProc },
      });
      thirdProc.close(0);
      expect((await readEvents(retried)).at(-1)).toMatchObject({
        type: "completed",
        success: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// A default Git for Windows install puts only git\cmd on PATH (#1251).
it("runs sh installers with Git's shell when Windows has no sh on PATH", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const plan = {
      command: "sh",
      args: ["-c", "true"],
      displayCommand: "true",
    };
    await expect(
      withWindowsGitShell({ plan, env: { PATH: "/no-sh-here" } }),
    ).resolves.toEqual({
      plan: { ...plan, command: "C:\\Git\\usr\\bin\\sh.exe" },
      env: { PATH: "C:\\Git\\usr\\bin" },
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

describe("streamProviderInstallation with node-pty", () => {
  it.each(["win32", "linux"])("allows a retry after an installer times out on %s", async (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    const kill = vi.fn((signal?: string) => {
      if (platform === "win32" && signal) throw new Error("Signals not supported on windows.");
    });
    const pty = { kill, onData: vi.fn(), onExit: vi.fn() };
    const install = () => {
      vi.mocked(spawnPty, { partial: true }).mockReturnValueOnce(pty);
      return streamProviderInstallation({
        providerId: "timeout-" + platform,
        plan: { command: import.meta.filename, args: [], displayCommand: "install" },
        timeoutMs: 1,
      });
    };
    vi.useFakeTimers();
    Object.defineProperty(process, "platform", { ...original, value: platform });
    try {
      const stream = install();
      vi.advanceTimersByTime(1);
      expect((await readEvents(stream)).at(-1)).toMatchObject({ type: "error", message: "Provider installation timed out." });
      await install().cancel();
      expect(kill.mock.calls).toEqual(platform === "win32" ? [[], []] : [["SIGTERM"], ["SIGTERM"]]);
    } finally {
      Object.defineProperty(process, "platform", original);
      vi.useRealTimers();
    }
  });

  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function scratchBin(): Promise<{ root: string; binDir: string }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "bb-provider-cli-"));
    tempDirs.push(root);
    const binDir = path.join(root, "Program Files", "Example CLI");
    await fs.mkdir(binDir, { recursive: true });
    return { root, binDir };
  }

  function envWithPath(
    binDir: string,
    extra: NodeJS.ProcessEnv = {},
  ): NodeJS.ProcessEnv {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toUpperCase() !== "PATH",
      ),
    );
    return {
      ...env,
      ...extra,
      PATH: [binDir, process.env.PATH ?? process.env.Path ?? ""].join(
        path.delimiter,
      ),
    };
  }

  async function runPlan(env: NodeJS.ProcessEnv, command = "example-cli") {
    const events = await readEvents(
      streamProviderInstallation({
        providerId: "example-provider",
        plan: {
          command,
          args: ["update"],
          displayCommand: `${command} update`,
        },
        env,
      }),
    );
    const output = events
      .filter((event) => event.type === "output")
      .map((event) => event.text)
      .join("")
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
    return { events, output };
  }

  it.runIf(process.platform !== "win32")(
    "launches a bare command found on PATH",
    async () => {
      const { binDir } = await scratchBin();
      await fs.writeFile(
        path.join(binDir, "example-cli"),
        '#!/bin/sh\necho "example-cli $*"\n',
        { mode: 0o755 },
      );

      const { events, output } = await runPlan(envWithPath(binDir));

      expect(output).toContain("example-cli update");
      expect(events.at(-1)).toMatchObject({ type: "completed", success: true });
    },
  );

  it.runIf(process.platform === "win32")(
    "launches a .cmd shim instead of the extensionless npm shim",
    async () => {
      const { binDir } = await scratchBin();
      await fs.writeFile(
        path.join(binDir, "example-cli"),
        '#!/bin/sh\nexec node "$basedir/cli.js" "$@"\n',
      );
      await fs.writeFile(
        path.join(binDir, "example-cli.cmd"),
        "@echo off\r\necho example-cli-cmd %~1\r\n",
      );

      const { events, output } = await runPlan(envWithPath(binDir));

      expect(output).toContain("example-cli-cmd update");
      expect(events.at(-1)).toMatchObject({ type: "completed", success: true });
    },
  );

  it.runIf(process.platform === "win32")(
    "launches Windows command shims with a quoted command line",
    async () => {
      const { root } = await scratchBin();
      const binDir = path.join(root, "Example&CLI");
      await fs.mkdir(binDir);
      for (const extension of ["cmd", "bat"]) {
        const command = `example-${extension}`;
        await fs.writeFile(
          path.join(binDir, `${command}.${extension}`),
          "@echo off\r\necho example-cli %~1\r\n",
        );

        const { events, output } = await runPlan(envWithPath(binDir), command);

        expect(output).toContain("example-cli update");
        expect(events.at(-1)).toMatchObject({ type: "completed", success: true });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "launches a native .exe found on PATH",
    async () => {
      const { root, binDir } = await scratchBin();
      await fs.copyFile(process.execPath, path.join(binDir, "example-cli.exe"));
      const preload = path.join(root, "preload.cjs");
      await fs.writeFile(
        preload,
        'console.log(`example-cli-exe ${require("node:path").basename(process.argv[1])}`);\nprocess.exit(0);\n',
      );

      const { events, output } = await runPlan(
        envWithPath(binDir, {
          NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
        }),
      );

      expect(output).toContain("example-cli-exe update");
      expect(events.at(-1)).toMatchObject({ type: "completed", success: true });
    },
  );

  it.skipIf(process.platform !== "win32")("reports a command missing from PATH", async () => {
    const { binDir } = await scratchBin();

    const { events } = await runPlan(envWithPath(binDir), "missing-cli");

    expect(events.at(-1)).toEqual({
      type: "error",
      provider: "example-provider",
      message: "Command not found: missing-cli",
    });
  });
});
