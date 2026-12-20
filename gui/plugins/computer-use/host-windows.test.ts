import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { assetFor } from "./driver.js";
import {
  normalizeWindowsAppTarget,
  parseTasklistCsv,
  scrubWindowsPaths,
  windowsDriverEnv,
  windowsPipeName,
} from "./host-windows.js";
import computerUsePlugin, {
  classifySetupFailure,
  decideGate,
  isCloudroomApp,
  outcomeOf,
  scrubTelemetryError,
} from "./server.js";
import { stepsReply } from "./steps.js";

describe("Windows computer-use helpers", () => {
  it("resolves Windows x64 and arm64 driver assets", () => {
    expect(assetFor("win32", "x64")?.file).toMatch(/windows-x86_64-binary\.zip$/);
    expect(assetFor("win32", "arm64")?.file).toMatch(/windows-arm64-binary\.zip$/);
    expect(windowsPipeName("abc123")).toBe("\\\\.\\pipe\\cloudroom-cua-abc123");
  });

  it("builds a clean Windows env that keeps system/user profile vars and strips Electron internals", () => {
    const env = windowsDriverEnv("C:\\data\\home", {
      SystemRoot: "C:\\Windows",
      Path: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\Alice",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "--inspect",
      ROOM_THREAD_ID: "thr_1",
    });
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.Path).toBe("C:\\Windows\\System32");
    expect(env.USERPROFILE).toBe("C:\\Users\\Alice");
    expect(env.LOCALAPPDATA).toBe("C:\\Users\\Alice\\AppData\\Local");
    expect(env.CUA_DRIVER_RS_HOME).toBe("C:\\data\\home");
    expect(env.CUA_DRIVER_TELEMETRY_HOME).toBe("C:\\data\\home");
    expect(env.CUA_DRIVER_RS_TELEMETRY_ENABLED).toBe("false");
    expect(env.CUA_DRIVER_RS_UPDATE_CHECK).toBe("false");
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.ROOM_THREAD_ID).toBeUndefined();
  });

  it("keeps the 64-bit Program Files vars that 32-bit apps from launch_app need", () => {
    const env = windowsDriverEnv("C:\\data\\home", {
      ProgramW6432: "C:\\Program Files",
      CommonProgramW6432: "C:\\Program Files\\Common Files",
    });
    expect(env.ProgramW6432).toBe("C:\\Program Files");
    expect(env.CommonProgramW6432).toBe("C:\\Program Files\\Common Files");
  });

  it("parses tasklist CSV including Session 0 and ignores empty INFO output", () => {
    expect(parseTasklistCsv('"Notepad.exe","4321","Console","1","14,328 K"\r\n')).toEqual({
      imageName: "Notepad.exe",
      pid: 4321,
      sessionId: 1,
    });
    expect(parseTasklistCsv('"Cloudroom.exe","99","Services","0","50,000 K"\r\n')).toEqual({
      imageName: "Cloudroom.exe",
      pid: 99,
      sessionId: 0,
    });
    expect(parseTasklistCsv("INFO: No tasks are running which match the specified criteria.\r\n")).toBeNull();
  });

  it("normalizes Windows launch targets without leaking user file paths", () => {
    expect(normalizeWindowsAppTarget('"C:\\Users\\Alice\\Desktop\\MyApp.exe" --flag')).toEqual({
      key: "myapp.exe",
      name: "MyApp",
    });
    expect(
      normalizeWindowsAppTarget("shell:appsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"),
    ).toEqual({
      key: "microsoft.windowscalculator_8wekyb3d8bbwe!app",
      name: "Microsoft.WindowsCalculator",
    });
    expect(normalizeWindowsAppTarget("https://example.com")).toEqual({
      key: "default-browser",
      name: "the default browser",
    });
    expect(normalizeWindowsAppTarget("notepad")).toEqual({ key: "notepad", name: "notepad" });
  });

  it("blocks Cloudroom executables and accepts Windows launch_app fields", () => {
    expect(isCloudroomApp("Cloudroom.exe")).toBe(true);
    expect(isCloudroomApp("cloudroom dev.exe")).toBe(true);
    expect(isCloudroomApp("Cloudroom Nightly.exe")).toBe(true);
    expect(isCloudroomApp("custom.exe", "custom.exe")).toBe(true);
    expect(isCloudroomApp("electron.exe", "electron.exe")).toBe(false);
    expect(isCloudroomApp("node.exe", "node.exe")).toBe(false);
    expect(isCloudroomApp("notepad.exe", "cloudroom.exe")).toBe(false);

    expect(
      decideGate({ tool: "launch_app", input: { aumid: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" } }),
    ).toEqual({ kind: "name", name: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" });
    expect(
      decideGate({ tool: "launch_app", input: { path: "C:\\Program Files\\App\\app.exe" } }),
    ).toEqual({ kind: "name", name: "C:\\Program Files\\App\\app.exe" });
    expect(
      decideGate({ tool: "launch_app", input: { urls: ["https://example.com"] } }),
    ).toEqual({ kind: "name", name: "https://example.com" });
  });

  it("scrubs paths and classifies Windows install, startup, and runtime failures", () => {
    expect(scrubWindowsPaths("failed at C:\\Users\\Alice\\cua-driver.exe on \\\\srv\\share")).toBe(
      "failed at <path> on <path>",
    );
    expect(scrubTelemetryError("open /Users/alice/secret and C:\\Users\\Bob\\a.zip")).toBe(
      "open <path> and <path>",
    );
    expect(classifySetupFailure("Cua Driver download failed its checksum")).toEqual({
      stage: "checksum",
      error_code: "checksum_mismatch",
    });
    expect(classifySetupFailure("Cua Driver Authenticode signature check failed")).toEqual({
      stage: "authenticode",
      error_code: "signature_invalid",
    });
    expect(classifySetupFailure("Cua Driver cannot run in Windows Session 0")).toEqual({
      stage: "daemon_start",
      error_code: "session_zero",
    });
    expect(classifySetupFailure("Cua Driver did not start (named pipe timed out).")).toEqual({
      stage: "daemon_start",
      error_code: "pipe_timeout",
    });
    expect(classifySetupFailure("Cua Driver did not start (spawn failed (ENOENT)).")).toEqual({
      stage: "daemon_start",
      error_code: "spawn_enoent",
    });
    expect(classifySetupFailure("Cua Driver did not start (exited with code 1).")).toEqual({
      stage: "daemon_start",
      error_code: "exited_early",
    });
    expect(
      outcomeOf(
        {
          exitCode: 0,
          stdout: JSON.stringify({ effect: "confirmed", route: "accessibility" }),
        },
        "background",
      ),
    ).toEqual({
      outcome: "ok",
      effect: "confirmed",
      route: "accessibility",
      delivery_mode: "background",
    });
    // A working call can carry a code, and a failed run_steps is named by the step it stopped at.
    expect(outcomeOf({ exitCode: 0, stdout: JSON.stringify({ code: "bring_to_front_focused" }) }).outcome).toBe("ok");
    const step = (index: number, extra: object) => ({ index, tool: "click", ok: false, message: "why", ...extra });
    const stopped = (extra: object) =>
      JSON.stringify({ total: 3, failed_step: 1, steps: [step(0, { ok: true }), step(1, extra)], observation: { message: "gone" } });
    expect(outcomeOf({ exitCode: 1, stdout: stopped({ code: "element_not_found", phase: "find" }) })).toEqual({
      outcome: "element_not_found",
      effect: null,
      steps: 3,
      failed_step: 1,
      phase: "find",
    });
    // The agent must know if the step may have acted, or it presses the button twice.
    expect(stepsReply(stopped({ phase: "find" }))).toBe(
      "1. click ok: why\n2. click DID NOT RUN: why\n1 more not run\nNo window to read: gone\n",
    );
    expect(stepsReply(stopped({ phase: "action" }))).toContain("2. click FAILED (it may still have acted): why");
    expect(stepsReply(stopped({ phase: "expect" }))).toContain("2. click CHECK FAILED (the step itself ran): why");
    expect(
      outcomeOf({ exitCode: 1, stdout: "", stderr: "Invalid window handle (0x80070578)" }),
    ).toEqual({ outcome: "stale_hwnd", effect: null });
    expect(
      outcomeOf({ exitCode: 1, stdout: "", stderr: "background_uipi_blocked" }),
    ).toEqual({ outcome: "uipi_blocked", effect: null });
  });

  it("emits Windows install, daemon_start, crash, and call telemetry without blocking setup", async () => {
    const events: Array<{ name: string; properties: Record<string, unknown> }> = [];
    const winStatus = {
      platform: "win32",
      supported: true,
      reason: null,
      version: "0.76.7",
      installed: true,
      running: true,
      permissions: { accessibility: null, screenRecording: null },
      selfBundleId: "cloudroom.exe",
    };
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "win" }, providerId: "codex" }) } },
      experimental_callHostRpc: ({ method }) => {
        if (method === "requestPermission" || method === "status") return winStatus;
        if (method === "prepare") return { ...winStatus, installMs: 1200, downloadVia: "curl" };
        if (method === "appForPid") return { key: "notepad.exe", name: "notepad" };
        if (method === "call")
          return {
            exitCode: 0,
            stdout: JSON.stringify({ effect: "confirmed", route: "accessibility" }),
            stderr: "",
            driverExits: 1,
            diag: { startMs: 420, crashExitCode: 1, crashWhen: "running", crashUptimeMs: 9000 },
          };
        return null;
      },
    });
    vi.spyOn(fake.bb.experimental_telemetry, "capture").mockImplementation((name, properties) => {
      events.push({ name, properties: properties ?? {} });
    });
    await computerUsePlugin(fake.bb);
    const setupRes = await fake.harness.runCli(["setup"], { threadId: "thr_win" });
    expect(setupRes.exitCode).toBe(0);

    await fake.bb.storage.kv.set("thread-granted/thr_win", true);
    const callRes = await fake.harness.runCli(
      ["call", "click", '{"pid":42,"element_token":"s1:1","delivery_mode":"background"}'],
      { threadId: "thr_win" },
    );
    expect(callRes.exitCode).toBe(0);

    expect(events).toContainEqual(
      expect.objectContaining({
        name: "computer_use_setup",
        properties: expect.objectContaining({
          step: "driver_install",
          ok: true,
          ms: 1200,
          download_via: "curl",
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "computer_use_setup",
        properties: expect.objectContaining({ step: "daemon_start", ok: true, ms: 420 }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "computer_use_crash",
        properties: expect.objectContaining({
          component: "driver",
          count: 1,
          exit_code: 1,
          when: "running",
          uptime_ms: 9000,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "computer_use_call",
        properties: expect.objectContaining({
          tool: "click",
          app: "notepad.exe",
          outcome: "ok",
          route: "accessibility",
          delivery_mode: "background",
        }),
      }),
    );
  });
});
