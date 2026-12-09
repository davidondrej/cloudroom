import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describePiVersionProbeFailure,
  piHealthResult,
} from "./provider-maintenance.js";
import { PI_BRIDGE_COMMAND_ENV, PI_BUNDLED_CLI_ENV } from "./rpc-child.js";

describe("describePiVersionProbeFailure", () => {
  it("names execFile's own timeout with the 15 s budget", () => {
    expect(
      describePiVersionProbeFailure(
        Object.assign(new Error("spawn timeout"), {
          killed: true,
          signal: "SIGTERM",
          code: null,
        }),
      ),
    ).toBe("timed out after 15 s");
  });

  it("distinguishes an external SIGTERM from the timeout", () => {
    expect(
      describePiVersionProbeFailure(
        Object.assign(new Error("killed"), {
          killed: false,
          signal: "SIGTERM",
          code: null,
        }),
      ),
    ).toBe("was stopped by SIGTERM before it answered");
  });

  it("reports a non-zero exit and falls back to the message", () => {
    expect(
      describePiVersionProbeFailure(
        Object.assign(new Error("Command failed"), { code: 2, killed: false }),
      ),
    ).toBe("exited with 2");
    expect(describePiVersionProbeFailure(new Error("ENOENT: pi"))).toBe(
      "ENOENT: pi",
    );
  });
});

describe("piHealthResult loginCommand", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let root: string | null = null;

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, "platform", platform);
    if (root !== null) rmSync(root, { force: true, recursive: true });
    root = null;
  });

  function loginCommand(status: "unauthenticated" | "not_installed") {
    const result = piHealthResult(status);
    return result.supported ? result.health.loginCommand : undefined;
  }

  /** No `pi` on PATH, so Pi runs Cloudroom's bundled CLI (with spaces in its path). */
  function useBundledPi(electronNode: boolean): string {
    root = mkdtempSync(path.join(os.tmpdir(), "bb-pi-login-"));
    const cli = path.join(root, "Cloudroom's App", "cli.js");
    mkdirSync(path.dirname(cli));
    writeFileSync(cli, "");
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, "");
    vi.stubEnv(PI_BUNDLED_CLI_ENV, cli);
    vi.stubEnv("PATH", root);
    vi.stubEnv("ELECTRON_RUN_AS_NODE", electronNode ? "1" : "");
    return cli;
  }

  it("runs the bundled CLI as Node when `pi` isn't on PATH", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const cli = useBundledPi(true);
    const sh = (value: string) =>
      /^[\w./:@+-]+$/u.test(value)
        ? value
        : `'${value.replaceAll("'", "'\\''")}'`;
    const node = `${sh(process.execPath)} ${sh(cli)}`;
    expect(node).toContain(`'\\''s App`);
    // `env` runs a quoted path in Nushell, fish, and csh too.
    expect(loginCommand("unauthenticated")).toBe(
      `/usr/bin/env ELECTRON_RUN_AS_NODE=1 ${node}`,
    );
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "");
    expect(loginCommand("unauthenticated")).toBe(`/usr/bin/env ${node}`);
  });

  it("runs the bundled CLI through cmd.exe on Windows, reading the console", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const cli = useBundledPi(true);
    // PowerShell doesn't wait for GUI-subsystem Cloudroom.exe; cmd.exe does.
    const start = `$env:ELECTRON_RUN_AS_NODE='1'; cmd.exe /d /s /c --% ""${process.execPath}" "-e" "`;
    const end = `" "${cli}""`;
    const command = loginCommand("unauthenticated") ?? "";
    expect(command.startsWith(start) && command.endsWith(end)).toBe(true);
    // Cloudroom.exe as Node leaves stdin on `nul`; Pi needs the console.
    const bootstrap = command.slice(start.length, -end.length);
    expect(bootstrap).toContain(String.raw`openSync('\\\\.\\CONIN$'`);
    expect(bootstrap).not.toMatch(/["%|]/u);
    // It still runs cli.js with Pi's own arguments.
    writeFileSync(cli, "console.log(JSON.stringify(process.argv.slice(2)))");
    const output = execFileSync(
      process.execPath,
      ["-e", bootstrap, cli, "--version"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(output.trim()).toBe('["--version"]');

    vi.stubEnv("ELECTRON_RUN_AS_NODE", "");
    expect(loginCommand("unauthenticated")).toBe(
      `cmd.exe /d /s /c --% ""${process.execPath}" "${cli}""`,
    );
  });

  it("runs `pi` from PATH, and offers no login when Pi isn't installed", () => {
    vi.stubEnv(PI_BRIDGE_COMMAND_ENV, "");
    vi.stubEnv(PI_BUNDLED_CLI_ENV, "");
    expect(loginCommand("unauthenticated")).toBe("pi");
    expect(loginCommand("not_installed")).toBeNull();
  });
});
