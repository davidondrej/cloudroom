import {
  createFakePluginHost,
  makeThreadResponse,
} from "@cloudroom/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import {
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { AppIdentity } from "./contract.js";
import { DRIVER, assetFor, withoutFilteredSince } from "./driver.js";
import { stepsReply } from "./steps.js";
import { inspectBrowserControl } from "./browser-control.js";
import {
  detectWindowsDefaultBrowser,
  findWindowsBrowserExe,
} from "./browser-control-windows.js";
import {
  createHostEntry,
  driverEnv,
  install,
  pruneOldVersions,
  reconcileBringToFront,
  noteSheetWindow,
  reconcileSheetPress,
  saveImages,
  screenshotFolder,
  shotToFile,
  type SheetWindow,
  unsupportedGnomeHint,
  workingXauthority,
} from "./host.js";
import computerUsePlugin, {
  blockedBrowserAction,
  decideGate,
  isBrowserApp,
  isCloudroomApp,
} from "./server.js";

const disk = vi.hoisted(() => ({ full: false }));
const proc = vi.hoisted(() => ({
  execFile: null as
    | ((
        file: string,
        args: readonly string[],
        options?: { env?: NodeJS.ProcessEnv },
      ) => Promise<{ stdout: string; stderr: string }>)
    | null,
  spawn: null as ((file: string, args: readonly string[]) => unknown) | null,
}));
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
  const full = () => new Writable({ write: (_chunk, _encoding, done) => done(enospc) });
  return { ...fs, createWriteStream: ((...args) => (disk.full ? full() : fs.createWriteStream(...args))) as typeof fs.createWriteStream };
});
vi.mock("node:child_process", async (actual) => {
  const cp = await actual<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(
    ((...args: Parameters<typeof cp.execFile>) =>
      cp.execFile(...args)) as typeof cp.execFile,
    {
      [promisify.custom]: (
        file: string,
        args: readonly string[] = [],
        options?: { env?: NodeJS.ProcessEnv },
      ) =>
        proc.execFile
          ? proc.execFile(file, args, options)
          : promisify(cp.execFile)(file, args, options as never),
    },
  );
  return {
    ...cp,
    execFile,
    spawn: ((file: string, args: readonly string[], options?: unknown) =>
      proc.spawn
        ? proc.spawn(file, args)
        : cp.spawn(file, args, options as never)) as typeof cp.spawn,
  };
});

describe("decideGate", () => {
  it("asks about the app an action targets, and never lets input skip the question", () => {
    expect(decideGate({ tool: "list_apps", input: {} })).toEqual({ kind: "free" });
    expect(decideGate({ tool: "list_windows", input: { pid: 42 } })).toEqual({ kind: "free" });
    expect(decideGate({ tool: "click", input: { pid: 42, element_token: "s1:3" } })).toEqual({ kind: "pid", pid: 42 });
    expect(decideGate({ tool: "type_text", input: { text: "hi" } }).kind).toBe("error");
    expect(decideGate({ tool: "launch_app", input: { bundle_id: "com.apple.TextEdit" } })).toEqual({
      kind: "name",
      name: "com.apple.TextEdit",
    });
    expect(decideGate({ tool: "get_desktop_state", input: {} })).toEqual({ kind: "screen" });
    // Since Cua 0.86, metadata_only replaces get_screen_size and get_cursor_position, and takes no screenshot.
    expect(decideGate({ tool: "get_desktop_state", input: { metadata_only: "display" } })).toEqual({ kind: "free" });
    expect(decideGate({ tool: "get_desktop_state", input: { metadata_only: "pointer" } })).toEqual({ kind: "free" });
    expect(decideGate({ tool: "get_desktop_state", input: { metadata_only: "pixels" } })).toEqual({ kind: "screen" });
    expect(decideGate({ tool: "get_desktop_state", input: { metadata_only: null } })).toEqual({ kind: "screen" });
    expect(decideGate({ tool: "browser_cdp", input: { delivery_mode: "foreground" } })).toEqual({ kind: "screen" });
    expect(decideGate({ tool: "browser_cdp", input: { target_id: "bt1", tab_id: "t1", method: "Page.navigate" } })).toEqual({
      kind: "isolated_browser",
    });
    expect(decideGate({ tool: "click", input: { pid: 42, delivery_mode: "foreground" } })).toEqual({ kind: "pid", pid: 42 });
    for (const tool of ["clipboard_read", "clipboard_write"])
      expect(decideGate({ tool, input: { pid: 42 } }).kind).toBe("clipboard");
    expect(decideGate({ tool: "set_config", input: {} }).kind).toBe("error");
    expect(decideGate({ tool: "check_permissions", input: {} })).toEqual({ kind: "free" });
  });

  // Cua lets any step or read pick its own window. None may leave the app we checked.
  it("keeps all of run_steps in the app on the call", () => {
    const token = { element_token: "s1:3" };
    for (const call of [
      { app: "Notes", steps: [{ click: token }] },
      { steps: [{ click: { ...token, app: "Cloud" } }] },
      { steps: [{ tool: "click", args: { ...token, pid: 99 } }] },
      { steps: [{ tool: "press_key", key: "enter", pid: 99, window_id: 7 }] },
      { steps: [{ click: { x: 1, y: 2, target: { kind: "window", pid: 99, window_id: 7 } } }] },
      { steps: [{ wait_for: { text: "Allow", app: "Cloudroom" } }] },
      { steps: [{ click: token }], observe: { pid: 99, window_id: 7 } },
      { steps: [{ click: token }], foreground_fallback: true },
      { steps: [{ hover: { x: 1, y: 2, scope: "desktop" } }] },
      // The end read needs a window, and Cua 0.87 would run a pid-less step in its token's app.
      { window_id: undefined, steps: [{ click: token }] },
      // Shapes Cua refuses, which we can't hold to the app either.
      { steps: [{ click: token, press_key: { key: "a" } }] },
      { steps: [{ tool: "click", args: "s1:3" }] },
      { steps: [42] },
      { pid: undefined, steps: [{ click: token }] },
      { window_id: "7a", steps: [{ click: token }] },
    ])
      expect(decideGate({ tool: "run_steps", input: { pid: 42, window_id: 7, ...call } }).kind, JSON.stringify(call)).toBe(
        "error",
      );

    // Cua's old name for the same tool.
    expect(decideGate({ tool: "run_actions", input: { pid: 42, window_id: 7, steps: [{ click: token }] } }).kind).toBe(
      "error",
    );

    // Every step gets the call's pid, and the window Cua would give it, so no token can pick another app. A step that
    // names only its pid doesn't free the ones after it, as it would in Cua.
    const input = {
      pid: 42,
      window_id: 7,
      steps: [
        { click: token },
        { tool: "press_key", key: "enter" },
        { set_value: { pid: 42, element_token: "s2:18", value: "51" } },
        { tool: "set_value", args: { element_token: "s3:1", window_id: 9, value: "x" } },
        { hover: { x: 1, y: 2, pid: null } },
        { get_window_state: { include_screenshot: true } },
      ],
    };
    expect(decideGate({ tool: "run_steps", input })).toEqual({ kind: "pid", pid: 42 });
    expect(input.steps).toEqual([
      { click: { ...token, pid: 42, window_id: 7 } },
      { tool: "press_key", key: "enter", pid: 42, window_id: 7 },
      { set_value: { pid: 42, element_token: "s2:18", value: "51" } },
      { tool: "set_value", args: { element_token: "s3:1", window_id: 9, value: "x", pid: 42 } },
      { hover: { x: 1, y: 2, pid: 42, window_id: 9 } },
      { get_window_state: { include_screenshot: true, pid: 42, window_id: 9 } },
    ]);
    // hover is click's old button "none", so it needs a pid like click.
    expect(decideGate({ tool: "hover", input: { x: 1, y: 2 } }).kind).toBe("error");
    // A window ID above 2^53 comes as its decimal string.
    const big = { pid: 42, window_id: "18446744073709551615", steps: [{ click: { element_token: "s9:1" } }] };
    expect(decideGate({ tool: "run_steps", input: big })).toEqual({ kind: "pid", pid: 42 });
    expect(big.steps[0]).toEqual({ click: { element_token: "s9:1", pid: 42, window_id: "18446744073709551615" } });
    expect(decideGate({ tool: "hover", input: { pid: 42, window_id: 7, x: 1, y: 2 } })).toEqual({ kind: "pid", pid: 42 });
  });
});

it("refuses an app macOS doesn't know without an approval card", async () => {
  const permissions = { accessibility: true, screenRecording: true };
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ method }) =>
      method === "prepare"
        ? {
            platform: "darwin",
            supported: true,
            reason: null,
            version: "0",
            installed: true,
            running: false,
            permissions,
            installMs: null,
          }
        : null,
  });
  await computerUsePlugin(fake.bb);
  const result = await fake.harness.runCli(
    ["call", "launch_app", '{"bundle_id":"com.example.nope"}'],
    { threadId: "thr_1" },
  );
  expect(JSON.parse(result.stdout ?? "").error).toBe("app_not_installed");
  expect(fake.harness.pendingInteractions).toEqual([]);
  expect(
    fake.harness.experimental_hostRpcCalls.map((call) => call.method),
  ).toEqual(["prepare", "appForName"]);
});

it("hides foreground_fallback from run_steps but keeps explicit foreground delivery", async () => {
  const delivery_mode = { type: "string", enum: ["background", "foreground"] };
  const schema = { properties: { delivery_mode, foreground_fallback: { type: "boolean" } } };
  const header = "name: run_steps\n\ninput_schema:\n";
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: () => header + JSON.stringify(schema, null, 2) + "\n",
  });
  await computerUsePlugin(fake.bb);
  const { stdout } = await fake.harness.runCli(["tools", "run_steps"], { threadId: "thr_1" });
  expect(JSON.parse(stdout!.slice(header.length))).toEqual({ properties: { delivery_mode } });
});

// #2929: tools never offers a tool that call refuses.
it("hides blocked tools from tools, describe, and the unknown-tool list", async () => {
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ input }) => {
      const { tool } = input as { tool: string | null };
      if (tool === null)
        return "click: Click against a target pid\nset_config: Change Cua Driver settings\n";
      if (tool === "click") return "name: click\n";
      throw new Error(
        `Unknown tool: ${tool}\nAvailable tools:\n  click\n  set_config`,
      );
    },
  });
  await computerUsePlugin(fake.bb);
  const run = (argv: string[]) =>
    fake.harness.runCli(argv, { threadId: "thr_1" });

  expect((await run(["tools"])).stdout).toBe(
    "click: Click against a target pid\n",
  );
  expect((await run(["tools", "click"])).stdout).toBe("name: click\n");
  expect(
    JSON.parse((await run(["tools", "set_config"])).stdout ?? "").error,
  ).toBe("tool_unavailable");
  expect(JSON.parse((await run(["tools", "nope"])).stdout ?? "").message).toBe(
    "Unknown tool: nope\nAvailable tools:\n  click",
  );
  expect(
    JSON.parse((await run(["call", "set_config", "{}"])).stdout ?? "").error,
  ).toBe("invalid_call");
  expect(
    fake.harness.experimental_hostRpcCalls.map((call) => call.input),
  ).toEqual([{ tool: null }, { tool: "click" }, { tool: "nope" }]);
});

it("lets a granted thread launch an app without re-asking", async () => {
  const status = {
    platform: "darwin",
    supported: true,
    reason: null,
    version: "0",
    installed: true,
    running: false,
    permissions: { accessibility: true, screenRecording: true },
  };
  const replies: Record<string, unknown> = {
    prepare: { ...status, installMs: null },
    status,
    appForName: { key: "com.apple.TextEdit", name: "TextEdit" },
    call: { exitCode: 0, stdout: "", stderr: "", driverExits: 0 },
  };
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ method }) => replies[method],
  });
  await fake.bb.storage.kv.set("thread-granted/thr_1", true);
  await computerUsePlugin(fake.bb);
  const result = await fake.harness.runCli(
    ["call", "launch_app", '{"name":"TextEdit"}'],
    { threadId: "thr_1" },
  );
  expect(result.exitCode).toBe(0);
  // The host builds the screenshot folder from its own temp dir (#1411).
  expect(fake.harness.experimental_hostRpcCalls.find((call) => call.method === "call")?.input).toEqual({
    tool: "launch_app",
    args: { name: "TextEdit" },
    session: expect.any(String),
    shotsKey: "thr_1",
  });
});

// #1960: an approved clipboard read needs no Accessibility and no app lock.
it("lets approved threads read the clipboard without Accessibility", async () => {
  const status = {
    platform: "darwin",
    supported: true,
    reason: null,
    version: "0",
    installed: true,
    running: true,
    permissions: { accessibility: false, screenRecording: true },
  };
  const replies: Record<string, unknown> = {
    prepare: { ...status, installMs: null },
    status,
    call: { exitCode: 0, stdout: "", stderr: "", driverExits: 0 },
  };
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ method }) => replies[method],
  });
  await fake.bb.storage.kv.set("thread-granted/thr_1", true);
  await fake.bb.storage.kv.set("thread-granted/thr_2", true);
  await computerUsePlugin(fake.bb);
  const read = ["call", "clipboard_read", "{}"];
  for (const threadId of ["thr_1", "thr_2"])
    expect((await fake.harness.runCli(read, { threadId })).exitCode).toBe(0);
});

// bring_to_front in Cua 0.88.0 (wire/activate.rs) for #1506 / #1625: focused under a helper, or verified while off-Space.
const verified = {
  status: "activated",
  activated: true,
  path: "cocoa",
  request_accepted: true,
  pid: 42,
  window_id: 7,
  previous_window_id: 3,
  front_window_id: 7,
  unminimized: false,
  exact_window_effect: { verified: true },
};
const notInFront = "foreground_unavailable: window 7 of pid 42 did not come to the front.";
const unverified = {
  ...verified,
  code: "foreground_unavailable",
  effect: "none",
  status: "failed",
  reason: "not_in_front",
  refusal: { code: "foreground_unavailable", message: notInFront },
  activated: false,
  front_window_id: 9,
  exact_window_effect: { verified: false },
  failing_predicates: ["front_in_process_on_display"],
};
const win = (
  window_id: number,
  z_index: number | null,
  title: string,
  width: number,
  height: number,
) => ({
  window_id,
  pid: 42,
  title,
  z_index,
  is_on_screen: z_index !== null,
  layer: 0,
  bounds: { x: 0, y: 0, width, height },
});
const document = win(7, 5, "Docs", 1400, 900);
const helpers = [document, win(8, 6, "", 1400, 41), win(9, 7, "", 1400, 41)];

it.each([
  [
    "only 41 px untitled helpers on top",
    {},
    { pid: 42, window_id: 7 },
    helpers,
    0,
    "bring_to_front_exact_window_focused",
  ],
  [
    "41 px helpers with off-Space sibling (null z_index) and non-layer-0 window",
    {},
    { pid: 42, window_id: 7 },
    [
      ...helpers,
      { ...win(10, null, "Other Space", 1400, 900), on_current_space: false },
      { ...win(11, 8, "Overlay", 300, 300), layer: 25 },
    ],
    0,
    "bring_to_front_exact_window_focused",
  ],
  [
    "full titled sibling on top",
    {},
    { pid: 42, window_id: 7 },
    [document, win(9, 7, "Other tab", 1400, 900)],
    1,
    null,
  ],
  [
    "larger untitled companion layer-0 surface on top",
    {},
    { pid: 42, window_id: 7 },
    [document, win(9, 7, "", 400, 300)],
    1,
    null,
  ],
  [
    "target off screen",
    {},
    { pid: 42, window_id: 7 },
    [{ ...document, is_on_screen: false }, ...helpers.slice(1)],
    1,
    null,
  ],
  [
    "target on another Space even while on screen",
    {},
    { pid: 42, window_id: 7 },
    [
      {
        ...document,
        on_current_space: false,
        current_space_id: 1,
        space_ids: [4],
      },
      ...helpers.slice(1),
    ],
    1,
    "bring_to_front_window_off_space",
  ],
  [
    "not focused",
    { failing_predicates: ["focused", "front_in_process_on_display"] },
    { pid: 42, window_id: 7 },
    helpers,
    1,
    null,
  ],
  [
    "its app not active",
    { failing_predicates: ["process_activated", "front_in_process_on_display"] },
    { pid: 42, window_id: 7 },
    helpers,
    1,
    null,
  ],
  [
    "focus not stable",
    { failing_predicates: ["stability_confirmed"] },
    { pid: 42, window_id: 7 },
    helpers,
    1,
    null,
  ],
  ["nothing on top", {}, { pid: 42, window_id: 7 }, [document], 1, null],
  [
    "only the screen-sharing indicator on top, which Cua already ignores",
    {},
    { pid: 42, window_id: 7 },
    [document, { ...win(9, 7, "", 66, 20), kind: "window_sharing_indicator" }],
    1,
    null,
  ],
  ["another window requested", {}, { pid: 42, window_id: 8 }, helpers, 1, null],
])(
  "bring_to_front unverified: %s",
  async (_name, patch, input, windows, exitCode, expectedCode) => {
    const stdout = JSON.stringify({ ...unverified, ...patch });
    const list = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ windows }),
      stderr: "",
    });
    const result = await reconcileBringToFront(
      "bring_to_front",
      input,
      { exitCode: 1, stdout, stderr: "" },
      list,
    );
    expect(result.exitCode).toBe(exitCode);
    // Our own answer never carries the driver's refusal.
    if (expectedCode !== null) expect(result.stdout).not.toContain("foreground_unavailable");
    if (expectedCode === null) expect(result.stdout).toBe(stdout);
    else if (exitCode === 0)
      expect(JSON.parse(result.stdout ?? "")).toMatchObject({
        status: "activated",
        activated: true,
        code: expectedCode,
        exact_window_effect: { verified: false },
      });
    else
      expect(JSON.parse(result.stdout ?? "")).toMatchObject({
        status: "failed",
        activated: false,
        code: expectedCode,
        exact_window_effect: { verified: false, on_current_space: false },
        observed: {
          on_current_space: false,
          current_space_id: 1,
          space_ids: [4],
        },
      });
  },
);

it.each([
  [
    "target on current Space stays verified",
    [
      {
        ...document,
        on_current_space: true,
        current_space_id: 1,
        space_ids: [1],
      },
    ],
    0,
    null,
  ],
  [
    "target on another Space (off screen) fails as off-Space",
    [
      {
        ...win(7, null, "Docs", 1400, 900),
        on_current_space: false,
        current_space_id: 1,
        space_ids: [4],
      },
    ],
    1,
    "bring_to_front_window_off_space",
  ],
  [
    "target on another Space while on screen fails as off-Space",
    [
      {
        ...document,
        on_current_space: false,
        current_space_id: 1,
        space_ids: [4],
      },
    ],
    1,
    "bring_to_front_window_off_space",
  ],
  [
    "target off screen with unknown Space fails as unverified",
    [{ ...win(7, null, "Docs", 1400, 900), on_current_space: null }],
    1,
    "bring_to_front_exact_window_unverified",
  ],
])("bring_to_front verified: %s", async (_name, windows, exitCode, code) => {
  const stdout = JSON.stringify(verified);
  const list = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ windows, current_space_id: 1 }),
    stderr: "",
  });
  const result = await reconcileBringToFront(
    "bring_to_front",
    { pid: 42, window_id: 7 },
    { exitCode: 0, stdout, stderr: "" },
    list,
  );
  expect(result.exitCode).toBe(exitCode);
  if (exitCode === 0) expect(result.stdout).toBe(stdout);
  else {
    expect(JSON.parse(result.stdout ?? "")).toMatchObject({
      status: "failed",
      activated: false,
      code,
      exact_window_effect: { verified: false },
    });
  }
});

// #1633: Cua Driver fails a sheet button's press that returned an AX error after closing the sheet.
const windowRow = '- [0] AXWindow "Projects" [actions=[raise]]';
const sheetTree = `${windowRow}\n  - [1] AXButton "Add"\n  - AXSheet\n    - [2] AXButton "Remove"\n`;
const windowState = (tree: string, truncated = false) =>
  JSON.stringify({
    pid: 42,
    window_id: 7,
    snapshot_id: "s1",
    truncated,
    tree_markdown: tree,
  });
const sheetClosed = windowState(`${windowRow}\n`);
const windowGone = JSON.stringify({
  code: "window_not_found",
  pid: 42,
  window_id: 7,
});
const pressError = (error: number) => `AXUIElementPerformAction(AXPress) returned ${error}.`;
const pressFailed = (error: number) => ({
  exitCode: 1,
  stdout: JSON.stringify({
    code: "operation_failed",
    effect: "none",
    refusal: { code: "operation_failed", message: pressError(error) },
    status: "failed",
  }),
  stderr: "Command failed: cua-driver call click",
});
it.each([
  ["sheet closed", -25205, "s1:2", 7, sheetClosed, 0, 0],
  ["window closed with it", -25200, "s1:2", 7, windowGone, 1, 0],
  ["sheet still open", -25205, "s1:2", 7, windowState(sheetTree), 0, 1],
  [
    "fresh read truncated",
    -25205,
    "s1:2",
    7,
    windowState(`${windowRow}\n`, true),
    0,
    1,
  ],
  ["genuine refusal: invalid element", -25202, "s1:2", 7, null, 0, 1],
  ["token from another read", -25205, "s0:2", 7, null, 0, 1],
  ["another window", -25205, "s1:2", 8, null, 0, 1],
  // The sheet closed another way (Escape, the user) and a main-window row of its snapshot failed.
  ["main-window token from the sheet snapshot", -25205, "s1:1", 7, null, 0, 1],
])(
  "click press error on a sheet button: %s",
  async (_name, error, token, windowId, fresh, freshExit, exitCode) => {
    const reads: unknown[] = [];
    const sheets = new Map<string, SheetWindow>();
    noteSheetWindow(sheets, windowState(sheetTree));
    const failed = pressFailed(error);
    const result = await reconcileSheetPress(
      "click",
      { pid: 42, window_id: windowId, element_token: token },
      failed,
      sheets,
      async (args) => {
        reads.push(args);
        return { exitCode: freshExit, stdout: fresh ?? "", stderr: "" };
      },
    );
    const read = {
      pid: 42,
      window_id: 7,
      include_screenshot: false,
      full_output: true,
      max_elements: 250,
      max_depth: 1,
    };
    expect(reads).toEqual(fresh ? [read] : []);
    expect(result.exitCode).toBe(exitCode);
    // Recovering clears the window's entry: a token from that snapshot failing again stays exit 1.
    expect(sheets.size).toBe(exitCode);
    if (exitCode === 1) expect(result).toBe(failed);
    else {
      const later = await reconcileSheetPress(
        "click",
        { pid: 42, element_token: "s1:2" },
        failed,
        sheets,
        async () => ({ exitCode: 0, stdout: sheetClosed, stderr: "" }),
      );
      expect(later).toBe(failed);
      // A recovered press drops Node's "Command failed" stderr and keeps the AX error in driver_error.
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        effect: "unverifiable",
        code: "ax_press_error_sheet_closed",
        driver_error: pressError(error),
      });
    }
  },
);

it("a fresh token from a since diff still gets the sheet check", async () => {
  const sheets = new Map<string, SheetWindow>();
  const checks: unknown[] = [];
  const read = (state: object) =>
    noteSheetWindow(
      sheets,
      JSON.stringify({ pid: 42, window_id: 7, ...state }),
    );
  const press = (token: string) =>
    reconcileSheetPress(
      "click",
      { pid: 42, element_token: token },
      pressFailed(-25205),
      sheets,
      async (args) => {
        checks.push(args);
        // Like Cua 0.59.5: full_output expands every menu, so a read without max_depth runs out of nodes.
        const stdout = args.max_depth
          ? sheetClosed
          : windowState(`${windowRow}\n`, true);
        return { exitCode: 0, stdout, stderr: "" };
      },
    );
  read({ snapshot_id: "s2", tree_markdown: sheetTree });
  read({ snapshot_id: "s3", since: "s2", tree_diff: "no change since s2." });
  expect((await press("s3:2")).exitCode).toBe(0);
  // full_output, so the check never becomes the agent's since:"latest" baseline, and max_depth at
  // the sheet, which stops before the menus' items.
  expect(checks).toEqual([
    {
      pid: 42,
      window_id: 7,
      include_screenshot: false,
      full_output: true,
      max_elements: 250,
      max_depth: 1,
    },
  ]);
});

// Only a row that sat under the sheet gets the check, whichever read showed it.
const shown = { snapshot_id: "s2", tree_markdown: sheetTree };
// Diff rows have no indentation, so [3] can be a main-window row added or retitled after the sheet.
const opened = {
  snapshot_id: "s2",
  since: "s1",
  tree_diff: '+ AXSheet\n+ [2] AXButton "Remove"\n+ [3] AXButton "Add all"',
};
const later = (tree_diff: string) => ({ snapshot_id: "s3", since: "s2", tree_diff });
const elements = {
  snapshot_id: "s2",
  elements: [
    { role: "AXButton", depth: 1, element_index: 1 },
    { role: "AXSheet", depth: 1, element_index: 2 },
    { role: "AXButton", depth: 2, element_index: 3, parent_index: 2 },
    // A main-window row in an unindexed group after the sheet: as deep as the sheet's rows.
    { role: "AXButton", depth: 2, element_index: 4, parent_index: 0 },
  ],
};
it.each([
  ["a main-window row right after the sheet a since diff opened", [opened], "s2:3", 1],
  ["a sheet row a later diff changed", [shown, later("~ [2] AXButton")], "s3:2", 1],
  ["a sheet row after a reindexed diff", [shown, later("reindexed: [3-3] -> [4-4]")], "s3:2", 1],
  ["a row under an indexed sheet in an elements read", [elements], "s2:3", 0],
  ["a main-window row in that elements read", [elements], "s2:1", 1],
  ["a main-window row after the sheet in that elements read", [elements], "s2:4", 1],
])("a failing press on %s", async (_name, reads, token, exitCode) => {
  const sheets = new Map<string, SheetWindow>();
  noteSheetWindow(sheets, windowState(`${windowRow}\n  - [1] AXButton "Add"\n`));
  for (const read of reads)
    noteSheetWindow(sheets, JSON.stringify({ pid: 42, window_id: 7, ...read }));
  const result = await reconcileSheetPress(
    "click",
    { pid: 42, element_token: token },
    pressFailed(-25205),
    sheets,
    async () => ({ exitCode: 0, stdout: sheetClosed, stderr: "" }),
  );
  expect(result.exitCode).toBe(exitCode);
});

// A read that shows no sheet ends the window's entry; only a repeat of the same snapshot keeps it.
it.each([
  ["elements read", { snapshot_id: "s2", elements: [{ role: "AXButton" }] }, 0],
  ["query read that matched nothing", { snapshot_id: "s2", tree_markdown: "", elements: [] }, 0],
  ["since diff", { snapshot_id: "s2", since: "s1", tree_diff: "- AXSheet\n- [2] AXButton" }, 0],
  ["elements read of the same snapshot", { snapshot_id: "s1", elements: [] }, 1],
])("a later %s with no AXSheet row", (_name, state, entries) => {
  const sheets = new Map<string, SheetWindow>();
  noteSheetWindow(sheets, windowState(sheetTree));
  noteSheetWindow(sheets, JSON.stringify({ pid: 42, window_id: 7, ...state }));
  expect(sheets.size).toBe(entries);
});

it("a newer read of the window during the check read keeps its sheet entry", async () => {
  const sheets = new Map<string, SheetWindow>();
  const newer = windowState(sheetTree).replace('"s1"', '"s2"');
  noteSheetWindow(sheets, windowState(sheetTree));
  await reconcileSheetPress(
    "click",
    { pid: 42, element_token: "s1:2" },
    pressFailed(-25205),
    sheets,
    async () => {
      noteSheetWindow(sheets, newer);
      return { exitCode: 0, stdout: sheetClosed, stderr: "" };
    },
  );
  expect(sheets.get("42:7")?.snapshotId).toBe("s2");
});

// Cua Driver 0.35.2's real refusal when Cloudroom starts it without --grant existing-profile (#1555).
it("tells the agent which browser route works when the driver wants an existing-profile grant", async () => {
  const refusal = {
    refusal: {
      code: "browser_consent_required",
      detail: { next_action: "browser_prepare", reason: "consumer_profile_endpoint_requires_grant" },
      message: "this standalone browser profile requires explicit existing-profile approval",
    },
    status: "refused",
  };
  const status = { platform: "darwin", supported: true, reason: null, version: "0", installed: true, running: true, permissions: { accessibility: true, screenRecording: true } };
  const replies: Record<string, unknown> = {
    prepare: { ...status, installMs: null },
    call: { exitCode: 0, stdout: JSON.stringify(refusal), stderr: "", driverExits: 0 },
  };
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ method }) => replies[method],
  });
  await fake.bb.storage.kv.set("thread-granted/thr_1", true);
  await computerUsePlugin(fake.bb);
  const result = await fake.harness.runCli(["call", "get_browser_state", "{}"], { threadId: "thr_1" });
  expect(JSON.parse(result.stdout ?? "")).toEqual({ ...refusal, hint: expect.stringContaining("browser-harness") });
});

// #1768: a window whose AX surface is unresolved has an empty tree; foreground clicks may still fail.
it("tells the agent to try foreground, then tell the user, when the window's AX surface is unresolved", async () => {
  const read = { pid: 42, window_id: 7, elements: [], degraded: true, degraded_reason: "ax_window_unresolved: window_id 7 exists and is owned by pid 42" };
  const escalation = { recommended: "foreground", reason: "observation-only: act with delivery_mode:\"foreground\"." };
  const status = { platform: "darwin", supported: true, reason: null, version: "0", installed: true, running: true, permissions: { accessibility: true, screenRecording: true } };
  const replies: Record<string, unknown> = {
    prepare: { ...status, installMs: null },
    status,
    appForPid: { key: "com.apple.iphonesimulator", name: "Simulator" },
    call: { exitCode: 0, stdout: JSON.stringify({ ...read, escalation }), stderr: "", driverExits: 0 },
  };
  const fake = createFakePluginHost({
    sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
    experimental_callHostRpc: ({ method }) => replies[method],
  });
  await fake.bb.storage.kv.set("thread-granted/thr_1", true);
  await computerUsePlugin(fake.bb);
  const result = await fake.harness.runCli(["call", "get_window_state", '{"pid":42,"window_id":7}'], { threadId: "thr_1" });
  const reply = JSON.parse(result.stdout ?? "");
  expect(reply).toEqual({ ...read, escalation, hint: expect.stringContaining("tell the user") });
  expect(reply.hint).toContain('delivery_mode:"foreground"');
});

// #2450: a set XAUTHORITY stops the driver finding the cookie itself, so pass only one that works.
it.runIf(process.platform !== "win32")("passes XAUTHORITY to the driver only when the X server accepts its cookie", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xauth-"));
  const good = Buffer.from("fake-cookie-0001");
  // X5 answers by cookie; X6 hangs up without replying.
  const server = createServer((socket) => socket.once("data", (setup) => socket.end(Buffer.from([setup.includes(good) ? 1 : 0]))));
  const hangup = createServer((socket) => socket.once("data", () => socket.end()));
  await new Promise<void>((resolve) => server.listen(join(dir, "X5"), resolve));
  await new Promise<void>((resolve) => hangup.listen(join(dir, "X6"), resolve));
  const field = (value: Buffer) => Buffer.concat([Buffer.from([0, value.length]), value]);
  const entry = (cookie: Buffer) => Buffer.concat([Buffer.from([0xff, 0xff]), ...[Buffer.alloc(0), Buffer.from(""), Buffer.from("MIT-MAGIC-COOKIE-1"), cookie].map(field)]);
  const xauth = async (name: string, data: Buffer) => {
    await writeFile(join(dir, name), data);
    return join(dir, name);
  };
  vi.stubEnv("XAUTHORITY", "/fake/xauth");
  vi.stubEnv("CUA_DRIVER_RS_ENABLE_WAYLAND", "1");
  try {
    expect(driverEnv("/private-home")).toMatchObject({ HOME: "/private-home", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" });
    expect(driverEnv("/private-home").XAUTHORITY).toBeUndefined();
    const valid = await xauth("valid", entry(good));
    expect(await workingXauthority(":5", valid, dir)).toBe(valid);
    expect(await workingXauthority(":5", await xauth("stale", entry(Buffer.from("fake-cookie-9999"))), dir)).toBeUndefined();
    expect(await workingXauthority(":5", join(dir, "missing"), dir)).toBeUndefined();
    // The driver rejects a whole file with a cut-off entry, even after a good one.
    expect(await workingXauthority(":5", await xauth("truncated", Buffer.concat([entry(good), entry(good).subarray(0, 9)])), dir)).toBeUndefined();
    execFileSync("mkfifo", [join(dir, "fifo")]);
    const started = Date.now();
    expect(await workingXauthority(":5", join(dir, "fifo"), dir)).toBeUndefined();
    expect(await workingXauthority(":6", valid, dir)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    vi.unstubAllEnvs();
    server.close();
    hangup.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads filtered window trees in full, since the driver hides index-only shifts (#910)", () => {
  const args = { pid: 1, since: "latest", query: "Remove" };
  expect(withoutFilteredSince("get_window_state", args)).toEqual({ pid: 1, query: "Remove" });
  // Cua matches a whitespace-only query literally, so it filters too.
  expect(withoutFilteredSince("get_window_state", { ...args, query: "    " })).toEqual({ pid: 1, query: "    " });
  expect(withoutFilteredSince("run_steps", { pid: 1 })).toEqual({ pid: 1, observe: { since: null, pid: 1 } });
  expect(withoutFilteredSince("run_steps", { pid: 1, observe: { query: "Remove", since: "latest" } })).toEqual({
    pid: 1,
    observe: { query: "Remove", since: null, pid: 1 },
  });
  for (const [tool, kept] of [["get_window_state", { pid: 1, since: "latest", query: "" }], ["click", args]] as const) {
    expect(withoutFilteredSince(tool, kept)).toBe(kept);
  }
});

// #2685: Cua's WinRects helper refuses GNOME 50+, so only offer its install on Shells its metadata lists.
it("offers WinRects only on GNOME Shells the bundled helper supports", () => {
  const metadata = JSON.stringify({ uuid: "winrects@cua", "shell-version": ["45", "46", "47", "48", "49"] });
  expect(unsupportedGnomeHint("GNOME Shell 49.2\n", metadata, true)).toBeNull();
  expect(unsupportedGnomeHint("GNOME Shell 50.1\n", metadata, true)).toMatch(/only GNOME Shell 45, 46, 47, 48, 49, and this is GNOME Shell 50,.*Don't install/);
  expect(unsupportedGnomeHint("", metadata, true)).toMatch(/unknown version/);
  expect(unsupportedGnomeHint("GNOME Shell 50.1\n", null, false)).toMatch(/unknown until the driver is installed/);
  expect(unsupportedGnomeHint("GNOME Shell 49.2\n", metadata, false)).toMatch(/unknown until the driver is installed/);
  expect(unsupportedGnomeHint("GNOME Shell 49.2\n", null, true)).toMatch(/metadata is missing.*Don't install or enable it\.$/);
});

// #1242: GitHub's download sometimes answers 5xx; retry it, never skip the checksum.
it.runIf(assetFor(process.platform, process.arch))("install retries GitHub's transient download failures", async () => {
  const ok = () => new Response("not the driver");
  const rows: [string, (() => Response)[], RegExp, number, boolean?][] = [
    ["504 then 200", [() => new Response("", { status: 504 }), ok], /checksum/, 2],
    ["network error then 200", [() => { throw new TypeError("fetch failed"); }, ok], /checksum/, 2],
    ["persistent 504", Array(4).fill(() => new Response("", { status: 504 })), /HTTP 504\) after 4 tries.*GitHub/, 4],
    ["404", [() => new Response("", { status: 404 })], /HTTP 404\)$/, 1],
    ["disk full", [ok, ok], /^ENOSPC/, 1, true],
  ];
  const root = await mkdtemp(join(tmpdir(), "cua-install-"));
  try {
    for (const [name, replies, error, calls, full = false] of rows) {
      disk.full = full;
      const fetch = vi.fn(async () => replies[fetch.mock.calls.length - 1]!());
      vi.stubGlobal("fetch", fetch);
      await expect(install(join(root, "driver"), new AbortController().signal, [0, 0, 0]), name).rejects.toThrow(error);
      expect(fetch, name).toHaveBeenCalledTimes(calls);
    }
  } finally {
    disk.full = false;
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});

describe("active computer-use indicator state", () => {
  const readyStatus = {
    platform: "darwin",
    supported: true,
    reason: null,
    version: "0",
    installed: true,
    running: true,
    permissions: { accessibility: true, screenRecording: true },
  };

  it("publishes active-changed signals and returns active threads via getActive", async () => {
    const replies: Record<string, unknown> = {
      prepare: { ...readyStatus, installMs: null },
      status: readyStatus,
      appForName: { key: "com.brave.Browser", name: "Brave" },
      call: { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 },
      release: null,
    };
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
      experimental_callHostRpc: ({ method }) => replies[method],
    });
    await fake.bb.storage.kv.set("thread-granted/thr_1", true);
    await computerUsePlugin(fake.bb);

    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [],
    });

    // Free tool starts an active session with appName: null.
    expect(
      (await fake.harness.runCli(["call", "list_apps", "{}"], { threadId: "thr_1" }))
        .exitCode,
    ).toBe(0);
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [{ threadId: "thr_1", appName: null }],
    });

    // Targeting an app fills in appName.
    expect(
      (
        await fake.harness.runCli(
          ["call", "launch_app", '{"name":"Brave"}'],
          { threadId: "thr_1" },
        )
      ).exitCode,
    ).toBe(0);
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [{ threadId: "thr_1", appName: "Brave" }],
    });

    // Subsequent free tool call keeps the known appName.
    expect(
      (await fake.harness.runCli(["call", "list_windows", "{}"], { threadId: "thr_1" }))
        .exitCode,
    ).toBe(0);
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [{ threadId: "thr_1", appName: "Brave" }],
    });

    // end_session clears the active indicator immediately.
    expect(
      (await fake.harness.runCli(["call", "end_session", "{}"], { threadId: "thr_1" }))
        .exitCode,
    ).toBe(0);
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [],
    });

    const activeSignals = fake.harness.realtimeSignals
      .filter((s) => s.channel === "active-changed")
      .map((s) => s.payload);
    expect(activeSignals).toEqual([
      { active: [{ threadId: "thr_1", appName: null }] },
      { active: [{ threadId: "thr_1", appName: "Brave" }] },
      { active: [] },
    ]);
  });

  it("clears active state when a thread becomes idle or its host restarts", async () => {
    const replies: Record<string, unknown> = {
      prepare: { ...readyStatus, installMs: null },
      status: readyStatus,
      call: { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 },
      release: null,
      restart: readyStatus,
    };
    const hosts: Record<string, string> = { thr_1: "mac-1", thr_2: "mac-2" };
    const fake = createFakePluginHost({
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            host: { id: hosts[threadId] ?? "mac-1" },
          }),
        },
        hosts: {
          list: async () => [{ id: "mac-2", status: "connected" }],
        },
      },
      experimental_callHostRpc: ({ method }) => replies[method],
    });
    await computerUsePlugin(fake.bb);

    await fake.harness.runCli(["call", "list_apps", "{}"], { threadId: "thr_1" });
    await fake.harness.runCli(["call", "list_apps", "{}"], { threadId: "thr_2" });
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [
        { threadId: "thr_1", appName: null },
        { threadId: "thr_2", appName: null },
      ],
    });

    await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
      lastAssistantText: "Done",
    });
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [{ threadId: "thr_2", appName: null }],
    });

    await fake.harness.callRpc("restart", null);
    expect(await fake.harness.callRpc("getActive", null)).toEqual({
      active: [],
    });
  });
});

describe("thread-level approval", () => {
  const readyStatus = {
    platform: "darwin",
    supported: true,
    reason: null,
    version: "0.86.0",
    installed: true,
    running: true,
    permissions: { accessibility: true, screenRecording: true },
  };

  function setup(appsByPid: Record<number, { key: string; name: string }> = { 42: { key: "com.brave.Browser", name: "Brave" } }) {
    return createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "prepare") return { ...readyStatus, installMs: null };
        if (method === "status") return readyStatus;
        if (method === "appForPid") return appsByPid[(input as { pid: number }).pid] ?? null;
        if (method === "call")
          return { exitCode: 0, stdout: JSON.stringify(verified), stderr: "", driverExits: 0 };
        return null;
      },
    });
  }

  it("asks once per thread, blocks on deny, and covers other apps and foreground calls once allowed", async () => {
    const fake = setup({
      42: { key: "com.brave.Browser", name: "Brave" },
      99: { key: "com.apple.TextEdit", name: "TextEdit" },
    });
    await computerUsePlugin(fake.bb);

    // Deny blocks the call without granting the thread.
    const deniedCall = fake.harness.runCli(
      ["call", "click", '{"pid":42,"delivery_mode":"foreground"}'],
      { threadId: "thr_1" },
    );
    await vi.waitFor(() => expect(fake.harness.pendingInteractions).toHaveLength(1));
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, { decision: "deny" });
    const denied = await deniedCall;
    expect(denied.exitCode).toBe(1);
    expect(JSON.parse(denied.stdout ?? "").error).toBe("app_denied");

    // Allow for this thread covers all subsequent apps, foreground calls, cursor moves, and clipboard in that thread.
    const firstAllowed = fake.harness.runCli(
      ["call", "bring_to_front", '{"pid":42,"window_id":7}'],
      { threadId: "thr_1" },
    );
    await vi.waitFor(() => expect(fake.harness.pendingInteractions).toHaveLength(1));
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, { decision: "thread" });
    expect((await firstAllowed).exitCode).toBe(0);

    for (const argv of [
      ["call", "type_text", '{"pid":42,"text":"hi","delivery_mode":"foreground"}'],
      ["call", "click", '{"pid":99}'],
      ["call", "get_desktop_state", "{}"],
      ["call", "clipboard_read", "{}"],
    ]) {
      expect((await fake.harness.runCli(argv, { threadId: "thr_1" })).exitCode).toBe(0);
    }
    expect(fake.harness.pendingInteractions).toHaveLength(0);

    // Ending the turn releases app locks while keeping the thread grant.
    await fake.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
      lastAssistantText: "Done",
    });
    expect(await fake.bb.storage.kv.get("thread-granted/thr_1")).toBe(true);

    // A different thread still asks independently.
    const otherThread = fake.harness.runCli(["call", "click", '{"pid":42}'], { threadId: "thr_2" });
    await vi.waitFor(() => expect(fake.harness.pendingInteractions).toHaveLength(1));
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, { decision: "deny" });
    expect((await otherThread).exitCode).toBe(1);

    // Archiving clears the thread grant.
    await fake.harness.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thr_1", projectId: "proj_1" }),
    });
    expect(await fake.bb.storage.kv.get("thread-granted/thr_1")).toBeUndefined();
  });

  it("keeps an app locked until a long call ends, then for a minute", async () => {
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const fake = createFakePluginHost({
        sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
        experimental_callHostRpc: async ({ method, input }) => {
          if (method === "prepare") return { ...readyStatus, installMs: null };
          if (method === "status") return readyStatus;
          if (method === "appForPid") return { key: "com.apple.TextEdit", name: "TextEdit" };
          if ((input as { tool: string }).tool === "run_steps") await new Promise<void>((resolve) => (finish = resolve));
          return { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 };
        },
      });
      for (const id of ["thr_1", "thr_2"]) await fake.bb.storage.kv.set(`thread-granted/${id}`, true);
      await computerUsePlugin(fake.bb);
      const click = async (threadId: string) =>
        JSON.parse((await fake.harness.runCli(["call", "click", '{"pid":42}'], { threadId })).stdout ?? "").error;
      const other = () => click("thr_2");

      // Two threads at the same moment: one gets it.
      expect((await Promise.all([click("thr_1"), other()])).sort()).toEqual(["app_busy", undefined]);
      await vi.advanceTimersByTimeAsync(61_000);

      const long = fake.harness.runCli(["call", "run_steps", '{"pid":42,"window_id":7,"steps":[]}'], { threadId: "thr_1" });
      await vi.advanceTimersByTimeAsync(1_000);
      // A short call from the same thread doesn't end the long one's hold.
      expect(await click("thr_1")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(100_000);
      expect(await other()).toBe("app_busy");
      finish();
      await long;
      await vi.advanceTimersByTimeAsync(59_000);
      expect(await other()).toBe("app_busy");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await other()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists an approval clicked after the 90s approval_pending timeout", async () => {
    vi.useFakeTimers();
    try {
      const fake = setup();
      await computerUsePlugin(fake.bb);

      const first = fake.harness.runCli(["call", "click", '{"pid":42}'], { threadId: "thr_1" });
      await vi.waitFor(() => expect(fake.harness.pendingInteractions).toHaveLength(1));
      const cardId = fake.harness.pendingInteractions[0]!.id;

      await vi.advanceTimersByTimeAsync(90_000);
      const pendingResult = await first;
      expect(pendingResult.exitCode).toBe(3);
      expect(JSON.parse(pendingResult.stdout ?? "").error).toBe("approval_pending");

      // User clicks Allow after the CLI already returned approval_pending.
      fake.harness.submitInteraction(cardId, { decision: "thread" });
      await vi.waitFor(async () =>
        expect(await fake.bb.storage.kv.get("thread-granted/thr_1")).toBe(true),
      );

      // Next call goes straight through with no new card.
      const retry = await fake.harness.runCli(["call", "click", '{"pid":42}'], { threadId: "thr_1" });
      expect(retry.exitCode).toBe(0);
      expect(fake.harness.pendingInteractions).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to control Cloudroom itself (and its helpers), even in a granted thread", async () => {
    expect(isCloudroomApp("dev.cloudroom.gui")).toBe(true);
    expect(isCloudroomApp("dev.cloudroom.gui.helper")).toBe(true);
    expect(isCloudroomApp("gui-cloudroom.b")).toBe(true);
    expect(isCloudroomApp("com.github.Electron", "com.github.Electron")).toBe(false);

    const fake = setup({
      42: { key: "dev.cloudroom.gui", name: "Cloudroom" },
      43: { key: "dev.cloudroom.gui.helper.Renderer", name: "Cloudroom Helper" },
      44: { key: "com.github.Electron", name: "Electron" },
    });
    await fake.bb.storage.kv.set("thread-granted/thr_1", true);
    await computerUsePlugin(fake.bb);

    for (const pid of [42, 43]) {
      const blocked = await fake.harness.runCli(["call", "click", JSON.stringify({ pid })], {
        threadId: "thr_1",
      });
      expect(blocked.exitCode).toBe(1);
      expect(JSON.parse(blocked.stdout ?? "").error).toBe("app_blocked");
    }
    expect(
      fake.harness.experimental_hostRpcCalls.filter((call) => call.method === "call"),
    ).toHaveLength(0);

    // Cloudroom Dev (com.github.Electron) is still allowed for QA.
    const dev = await fake.harness.runCli(["call", "click", '{"pid":44}'], { threadId: "thr_1" });
    expect(dev.exitCode).toBe(0);
  });

  it("lists granted threads in Settings, prunes archived ones, and revokes on demand", async () => {
    const threads: Record<string, { title?: string; archivedAt?: number | null; host: { id: string } }> = {
      thr_active: { title: "AWS KMS setup", host: { id: "mac" } },
      thr_old: { title: "Old task", archivedAt: 123, host: { id: "mac" } },
    };
    const fake = createFakePluginHost({
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => threads[threadId] ?? { host: { id: "mac" } },
        },
        hosts: { list: async () => [{ id: "mac", status: "connected" }] },
      },
      experimental_callHostRpc: ({ method }) => {
        if (method === "prepare") return { ...readyStatus, installMs: null };
        if (method === "status") return readyStatus;
        if (method === "appForPid") return { key: "com.brave.Browser", name: "Brave" };
        if (method === "call") return { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 };
        return null;
      },
    });
    await fake.bb.storage.kv.set("thread-granted/thr_active", true);
    await fake.bb.storage.kv.set("thread-granted/thr_old", true);
    await computerUsePlugin(fake.bb);

    expect(await fake.harness.callRpc("getSettings", null)).toMatchObject({
      grantedThreads: [{ threadId: "thr_active", title: "AWS KMS setup" }],
    });
    expect(await fake.bb.storage.kv.get("thread-granted/thr_old")).toBeUndefined();

    expect(
      await fake.harness.callRpc("revokeThread", { threadId: "thr_active" }),
    ).toMatchObject({ grantedThreads: [] });
    expect(await fake.bb.storage.kv.get("thread-granted/thr_active")).toBeUndefined();

    // Legacy "always" decision still grants the thread.
    const nextCall = fake.harness.runCli(["call", "click", '{"pid":42}'], { threadId: "thr_active" });
    await vi.waitFor(() => expect(fake.harness.pendingInteractions).toHaveLength(1));
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, { decision: "always" });
    expect((await nextCall).exitCode).toBe(0);
    expect(await fake.bb.storage.kv.get("thread-granted/thr_active")).toBe(true);
  });
});

/** Runs `test` against the real host as on a Mac, with `execFile` standing in for the driver and osascript. */
async function withMacHost(
  execFile: NonNullable<typeof proc.execFile>,
  test: (
    call: (tool: string, args: Record<string, unknown>, inline?: true) => Promise<{ stdout: string }>,
    appForPid: (pid: number) => Promise<AppIdentity | null>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "cua-host-"));
  const driverDir = join(root, "cua-driver", DRIVER.version);
  await mkdir(driverDir, { recursive: true });
  await writeFile(join(driverDir, "cua-driver"), "#!/bin/sh\n");
  const sha256 = createHash("sha256").update("#!/bin/sh\n").digest("hex");
  await writeFile(join(driverDir, "verified.json"), JSON.stringify({ sha256 }));
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const servers: Array<ReturnType<typeof createServer>> = [];
  proc.execFile = execFile;
  proc.spawn = (_file, args) => {
    const sock = args[args.indexOf("--socket") + 1];
    if (sock) servers.push(createServer((s) => s.end()).listen(sock));
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as string | null,
      stdin: new EventEmitter(),
      kill() {
        fakeChild.exitCode = 0;
        fakeChild.emit("exit", 0);
      },
    });
    return fakeChild;
  };
  const entry = createHostEntry();
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir: root, tempDir: root },
    experimental_retainWorker: () => ({ dispose: async () => undefined }),
  } as Parameters<typeof entry.handlers.call>[1];
  try {
    await test(async (tool, args, inline) =>
      entry.handlers.call(
        { tool, args, session: "cr-thr_attacker-8", shotsKey: "thr_attacker", ...(inline && { inline }) },
        ctx,
      ),
      async (pid) => entry.handlers.appForPid({ pid }, ctx),
    );
  } finally {
    await entry.dispose?.();
    for (const server of servers) server.close();
    proc.execFile = null;
    proc.spawn = null;
    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
    await rm(root, { recursive: true, force: true });
  }
}

it("identifies a standalone Mac app by executable, keeps bundle IDs and rejects missing PIDs", async () => {
  const nil = { isNil: () => true };
  const app = {
    isNil: () => false,
    bundleIdentifier: nil,
    localizedName: { js: "Sketch", isNil: () => false },
    executableURL: { isNil: () => false, lastPathComponent: { js: "SketchDemo" } },
  };
  const bundled = { ...app, bundleIdentifier: { js: "dev.cloudroom.gui", isNil: () => false } };
  const apps = new Map([[42, app], [43, bundled]]);
  const NSRunningApplication = { runningApplicationWithProcessIdentifier: (pid: number) => apps.get(pid) ?? nil };
  await withMacHost(
    async (file, args) => ({
      stdout: file === "/usr/bin/osascript"
        ? runInNewContext(args.at(-1)!, { ObjC: { import: vi.fn() }, $: { NSRunningApplication } })
        : "",
      stderr: "",
    }),
    async (_, appForPid) => {
      expect(await appForPid(99)).toBeNull();
      expect(await appForPid(43)).toEqual({ key: "dev.cloudroom.gui", name: "Sketch" });
      expect(await appForPid(42)).toEqual({ key: "SketchDemo", name: "Sketch" });
    },
  );
});

it("ends a Mac window that names few controls with the words on its screenshot", async () => {
  // The shape of a real Mac tree (Digital Color Meter): the menu bar is in every window's.
  const menus = ["Apple", "Reel", "File", "Edit", "Color", "Clip", "Mark", "View", "Window", "Help"];
  const bare = [
    "- [6] AXMenuBar [actions=[cancel]] (menus collapsed: closed menus are not read)",
    ...menus.map((name, i) => `  - [${i + 7}] AXMenuBarItem "${name}" [actions=[cancel,press,pick]]`),
    '- [0] AXWindow "Reel" [actions=[raise]]',
    '  - [1] AXPopUpButton = "Display native values" [actions=[press]]',
    "  - [2] AXButton [actions=[press]]",
    '  - AXStaticText = "Export the finished video"',
    '  - [3] AXTextArea = "Notes for the whole team.\nThe second line of the notes."',
  ];
  const words = ["Edit", "on", "•", "Display native values", "Export the finished video", "The second line of the notes."];
  const edit = '- "Edit" @(400,100)';
  const rest = ['- "on" @(400,100)', '- "Export the finished video" @(400,100)'];
  let rows = bare;
  await withMacHost(
    (file, args) => {
      const done = (reply: unknown) => Promise.resolve({ stdout: JSON.stringify(reply), stderr: "" });
      if (file === "/usr/bin/osascript") return Object.assign(done(words.map((word) => [word, 0.5, 0.25])), { child: {} });
      const sent = args[0] === "call" ? JSON.parse(args[4]!) : {};
      const path = (sent.observe ?? sent).screenshot_out_file;
      if (path) writeFileSync(path, "image");
      const state = { tree_markdown: rows.join("\n"), screenshot_width: 800, screenshot_height: 400, screenshot_file_path: path };
      return done({ ...(args[3] === "run_steps" ? { observation: { state } } : state), ...(!path && { screenshot_png_b64: "aW1n" }) });
    },
    async (call) => {
      const added = async (tool: string, args = {}, inline?: true) => {
        const reply = JSON.parse((await call(tool, { pid: 7, ...args }, inline)).stdout);
        return (reply.observation?.state ?? reply).tree_markdown.split("by x,y:\n")[1]?.split("\n") ?? [];
      };
      expect(await added("get_window_state")).toEqual([edit, ...rest]);
      expect(await added("get_window_state", { query: "Edit" })).toEqual([]);
      // A Cloud thread on this Mac gets the image inline.
      expect(await added("get_window_state", {}, true)).toEqual([edit, ...rest]);
      rows = [...bare, ...menus.map((name, i) => `  - [${i + 20}] AXButton "${name}"`)];
      expect(await added("get_window_state")).toEqual([]);
      // Clicked by x,y, so its steps end with a screenshot and the words, though it names enough controls.
      const steps = [{ click: { x: 1, y: 1 } }];
      expect(await added("run_steps", { steps })).toEqual(rest);
      expect(await added("run_steps", { steps, observe: { query: "Edit" } })).toEqual([]);
    },
  );
});

it("saveImages names a screenshot by its bytes, not its key, and ignores untrusted nested fields", async () => {
  // Cua 0.73 sends JPEG browser screenshots under `screenshot_png_b64`.
  const dir = await mkdtemp(join(tmpdir(), "cua-shots-"));
  try {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const out = JSON.parse(
      await saveImages(
        JSON.stringify({
          screenshot_png_b64: jpeg,
          observation: { state: { screenshot_png_b64: png } },
          "../../escape_png_b64": png,
          result: {
            "../../escape_png_b64": png,
            screenshot_png_b64: png,
            screenshot_file_path: "/etc/passwd",
          },
        }),
        dir,
      ),
    );
    expect(out.screenshot_file).toMatch(/screenshot-[0-9a-f]{8}\.jpg$/);
    expect(out.observation.state.screenshot_file).toMatch(/screenshot-[0-9a-f]{8}\.png$/);
    expect(out["../../escape_png_b64"]).toBe(png);
    expect(out.result).toEqual({
      "../../escape_png_b64": png,
      screenshot_png_b64: png,
      screenshot_file_path: "/etc/passwd",
    });
    expect((await readdir(dir)).length).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("returns normal Windows drive paths for screenshot links and leaves network paths alone", async () => {
  const file = "C:\\Users\\David\\Temp\\screenshot-12345678.png";
  const network = "\\\\?\\UNC\\server\\share\\shot.png";
  const saved = await saveImages(JSON.stringify({
    screenshot_file_path: "\\\\?\\" + file,
    observation: { state: { screenshot_file_path: network } },
  }), tmpdir());
  expect(JSON.parse(saved)).toEqual({
    screenshot_file: file,
    observation: { state: { screenshot_file: network } },
  });
});

it("has the driver write big screenshots to files, and names them screenshot_file", async () => {
  // Cua 0.79 fails an inline image over 8 MiB; run_steps had acted by then and lost its report.
  const dir = join(await mkdtemp(join(tmpdir(), "cua-shots-")), "shots");
  try {
    const desktop: Record<string, unknown> = { session: "s" };
    await shotToFile("get_desktop_state", desktop, dir);
    expect(desktop.screenshot_out_file).toMatch(/screenshot-[0-9a-f]{8}\.png$/);
    const window: Record<string, unknown> = { pid: 1, window_id: 2, max_image_dimension: 0 };
    await shotToFile("get_window_state", window, dir);
    expect(window.screenshot_out_file).toMatch(/\.png$/);
    const jpeg: Record<string, unknown> = { pid: 1, include_screenshot: "true", screenshot_format: "jpeg" };
    await shotToFile("get_window_state", jpeg, dir);
    expect(jpeg.screenshot_out_file).toMatch(/\.jpg$/);
    // A file forces a capture, so a read that skips one keeps skipping it.
    const tree: Record<string, unknown> = { pid: 1, include_screenshot: false };
    await shotToFile("get_window_state", tree, dir);
    expect(tree.screenshot_out_file).toBeUndefined();
    const own = { screenshot_out_file: "/tmp/mine.png" };
    await shotToFile("get_desktop_state", own, dir);
    expect(own.screenshot_out_file).toBe("/tmp/mine.png");
    // metadata_only takes no screenshot, and Cua refuses it with a file. A null one is a full capture, so it gets one.
    const size: Record<string, unknown> = { metadata_only: "display" };
    await shotToFile("get_desktop_state", size, dir);
    expect(size.screenshot_out_file).toBeUndefined();
    const capture: Record<string, unknown> = { metadata_only: null };
    await shotToFile("get_desktop_state", capture, dir);
    expect(capture.screenshot_out_file).toMatch(/\.png$/);
    const steps = withoutFilteredSince("run_steps", { pid: 1, steps: [], observe: { include_screenshot: true } });
    await shotToFile("run_steps", steps, dir);
    const observe = steps.observe as Record<string, unknown>;
    expect(observe.screenshot_out_file).toMatch(/\.png$/);
    const blind = withoutFilteredSince("run_steps", { pid: 1, steps: [] });
    await shotToFile("run_steps", blind, dir);
    expect((blind.observe as Record<string, unknown>).screenshot_out_file).toBeUndefined();
    // Cua makes a final get_window_state step, in any step form, its end read. Since 0.87 nothing else counts.
    const click = { click: { element_token: "s1:0" } };
    for (const last of [
      { get_window_state: { include_screenshot: " TRUE " } },
      { tool: "get_window_state", include_screenshot: true },
      { tool: "get_window_state", args: { include_screenshot: true } },
    ]) {
      const ending = withoutFilteredSince("run_steps", { pid: 1, steps: [click, last] });
      await shotToFile("run_steps", ending, dir);
      expect((ending.observe as Record<string, unknown>).screenshot_out_file).toMatch(/\.png$/);
    }
    const shotStep = withoutFilteredSince("run_steps", { pid: 1, steps: [click, { tool: "take_screenshot" }] });
    await shotToFile("run_steps", shotStep, dir);
    expect((shotStep.observe as Record<string, unknown>).screenshot_out_file).toBeUndefined();
    // Since 0.87 a failed step takes no screenshot, so a read without one is left alone.
    const plainEnd = withoutFilteredSince("run_steps", { pid: 1, steps: [click] });
    await shotToFile("run_steps", plainEnd, dir);
    expect(plainEnd.observe).not.toHaveProperty("max_image_dimension");
    // An end read goes to the agent's own file when it names one, at the size it asked for.
    for (const observe of [
      { screenshot_out_file: "/tmp/mine.png", max_image_dimension: 0 },
      { screenshot_out_file: "/tmp/mine.png", include_screenshot: true },
    ]) {
      const own = withoutFilteredSince("run_steps", { pid: 1, steps: [click], observe });
      await shotToFile("run_steps", own, dir);
      expect(own.observe).toMatchObject(observe);
      expect((own.observe as Record<string, unknown>).max_image_dimension).toBe(observe.max_image_dimension);
    }
    // Our observe wins over the step's, and a call of reads alone has no end read (Cua refuses it).
    const shot = { get_window_state: { include_screenshot: true } };
    for (const call of [{ steps: [click, shot], observe: { include_screenshot: false } }, { steps: [shot] }]) {
      const plain = withoutFilteredSince("run_steps", { pid: 1, ...call });
      await shotToFile("run_steps", plain, dir);
      expect((plain.observe as Record<string, unknown>).screenshot_out_file).toBeUndefined();
    }
    await shotToFile("click", { pid: 1 }, dir);
    expect(await readdir(dir)).toEqual([]);

    const out = JSON.parse(
      await saveImages(JSON.stringify({ screenshot_file_path: desktop.screenshot_out_file, screenshot_width: 3840 }), dir),
    );
    expect(out).toEqual({ screenshot_file: desktop.screenshot_out_file, screenshot_width: 3840 });
    const reply = await saveImages(
      JSON.stringify({
        total: 1,
        steps: [{ index: 0, tool: "click", ok: true, message: "Clicked" }],
        observation: { state: { window_id: 2, pid: 1, snapshot_id: "s1", screenshot_file_path: observe.screenshot_out_file, tree_markdown: "- [0] button" } },
      }),
      dir,
    );
    expect(stepsReply(reply)).toContain(`screenshot_file: ${observe.screenshot_out_file}`);
    // Cua 0.88 keeps the tree when only the screenshot failed.
    const noShot = JSON.parse(reply);
    noShot.observation.state.screenshot_error = { code: "capture_unavailable", refusal: { message: "capture_unavailable: hidden." } };
    expect(stepsReply(JSON.stringify(noShot))).toContain("No screenshot: capture_unavailable: hidden.\n- [0] button");
  } finally {
    await rm(dirname(dir), { recursive: true, force: true });
  }
});

it("keeps Local screenshots in the plugin's data folder, and removes only its own old ones, at most hourly", async () => {
  // Agent sandboxes can't write there, so the OS doesn't empty it either (#6145).
  const root = await mkdtemp(join(tmpdir(), "cua-shots-"));
  const shots = join(root, "screenshots");
  const user = join(root, "user.png");
  const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  const aged = async (name: string) => utimes(join(shots, name), old, old);
  try {
    await mkdir(join(shots, "screenshot-dddddddd.png"), { recursive: true });
    await writeFile(user, "user");
    for (const name of [
      "screenshot-aaaaaaaa.png",
      "screenshot-bbbbbbbb.jpg",
      "notes-cccccccc.png",
    ]) {
      await writeFile(join(shots, name), "x");
      await aged(name);
    }
    await symlink(user, join(shots, "screenshot-eeeeeeee.png"));
    await lutimes(join(shots, "screenshot-eeeeeeee.png"), old, old);
    await aged("screenshot-dddddddd.png");
    await utimes(user, old, old);
    // An agent may open a fresh one again later in its turn.
    await writeFile(join(shots, "screenshot-ffffffff.png"), "x");
    expect(await screenshotFolder(root)).toBe(shots);
    const left = [
      "notes-cccccccc.png",
      "screenshot-dddddddd.png",
      "screenshot-eeeeeeee.png",
      "screenshot-ffffffff.png",
    ];
    expect((await readdir(shots)).sort()).toEqual(left);
    expect(await readFile(user, "utf8")).toBe("user");
    await aged("screenshot-ffffffff.png");
    expect(await screenshotFolder(root)).toBe(shots);
    expect((await readdir(shots)).sort()).toEqual(left);
    // A link in the folder's place leads nowhere.
    const linked = join(root, "linked");
    await mkdir(linked);
    await symlink(shots, join(linked, "screenshots"));
    expect(await screenshotFolder(linked)).toBe(join(linked, "screenshots"));
    expect((await readdir(shots)).sort()).toEqual(left);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("pruneOldVersions removes sibling driver versions and keeps the active one and staging dirs", async () => {
  const root = await mkdtemp(join(tmpdir(), "cua-prune-"));
  try {
    await mkdir(join(root, "0.35.2"));
    await mkdir(join(root, "0.55.0"));
    await mkdir(join(root, ".install-abc"));
    await pruneOldVersions(join(root, "0.55.0"));
    expect((await readdir(root)).sort()).toEqual([".install-abc", "0.55.0"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// #6145: sandboxes can connect to a socket in any folder they see, so on Linux it goes in the daemon's private one,
// through a short /proc address that fits Linux's 107-byte socket path limit for any data folder.
it.runIf(process.platform === "linux")("binds the Linux driver socket in the private folder, removes its folder after a stop, and never uses the OS temp folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "cua-linux-"));
  const privateTempDir = join(root, "p".repeat(150));
  const driverDir = join(root, "cua-driver", DRIVER.version);
  await mkdir(driverDir, { recursive: true });
  await mkdir(privateTempDir);
  await writeFile(join(driverDir, "cua-driver"), "#!/bin/sh\n");
  const sha256 = createHash("sha256").update("#!/bin/sh\n").digest("hex");
  await writeFile(join(driverDir, "verified.json"), JSON.stringify({ sha256 }));
  const origPlatform = process.platform;
  const origDisplay = process.env.DISPLAY;
  Object.defineProperty(process, "platform", {
    value: "linux",
    configurable: true,
  });
  process.env.DISPLAY = ":6145";
  const sockets: string[] = [];
  const servers: ReturnType<typeof createServer>[] = [];
  proc.execFile = async () => ({ stdout: "{}", stderr: "" });
  proc.spawn = (_file, args) => {
    const sock = args[args.indexOf("--socket") + 1]!;
    sockets.push(sock);
    const server = createServer((s) => s.end()).listen(sock);
    servers.push(server);
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as string | null,
      stdin: new EventEmitter(),
      kill() {
        server.close();
        child.exitCode = 0;
        setImmediate(() => child.emit("exit", 0));
      },
    });
    return child;
  };
  const entry = createHostEntry();
  const paths = { dataDir: root, tempDir: root, privateTempDir };
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: paths,
    experimental_retainWorker: () => ({ dispose: async () => undefined }),
  } as Parameters<typeof entry.handlers.call>[1];
  const call = (session: string, experimental_paths: typeof ctx.experimental_paths = paths) =>
    entry.handlers.call(
      { tool: "list_windows", args: {}, session, shotsKey: "thr_1" },
      { ...ctx, experimental_paths },
    );
  try {
    await Promise.all([call("s1"), call("s2")]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]).toMatch(/^\/proc\/\d+\/fd\/\d+\/crcu-\w+\/d\.sock$/);
    expect(await realpath(dirname(dirname(sockets[0]!)))).toBe(
      await realpath(privateTempDir),
    );
    // stopDaemon clears `daemon` first, and the driver's exit still removes its folder.
    await entry.handlers.restart({}, ctx);
    await vi.waitFor(async () =>
      expect(await readdir(privateTempDir)).toEqual([]),
    );
    await expect(call("s3", { dataDir: root, tempDir: root })).rejects.toThrow(
      "too old",
    );
    expect(sockets).toHaveLength(1);
  } finally {
    await entry.dispose?.();
    for (const server of servers) server.close();
    proc.execFile = null;
    proc.spawn = null;
    Object.defineProperty(process, "platform", {
      value: origPlatform,
      configurable: true,
    });
    if (origDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = origDisplay;
    await rm(root, { recursive: true, force: true });
  }
});

// #2745: ordinary Mac launch_app must confirm user-home prelaunch instead of an unconfirmed driver launch.
it("Mac launch_app requires confirmed user-home prelaunch and preserves bypass flags", async () => {
  const root = await mkdtemp(join(tmpdir(), "cua-prelaunch-"));
  const driverDir = join(root, "cua-driver", DRIVER.version);
  await mkdir(driverDir, { recursive: true });
  await writeFile(join(driverDir, "cua-driver"), "#!/bin/sh\n");
  const sha = createHash("sha256").update("#!/bin/sh\n").digest("hex");
  await writeFile(
    join(driverDir, "verified.json"),
    JSON.stringify({ sha256: sha }),
  );
  const privateHome = join(root, "home");
  const launcherHomes: Array<string | undefined> = [];
  const driverHomes: Array<string | undefined> = [];
  let launcherReply: () => Promise<string> = async () => "launched";
  const servers: ReturnType<typeof createServer>[] = [];
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", {
    value: "darwin",
    configurable: true,
  });
  proc.execFile = async (file, _args, options) => {
    if (file === "/usr/bin/osascript") {
      launcherHomes.push(options?.env?.HOME);
      return { stdout: `${await launcherReply()}\n`, stderr: "" };
    }
    if (file.endsWith("/cua-driver")) {
      driverHomes.push(options?.env?.HOME);
      return { stdout: JSON.stringify({ pid: 42 }), stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  proc.spawn = (_file, args) => {
    const sock = args[args.indexOf("--socket") + 1];
    if (sock) {
      const server = createServer((s) => s.end());
      server.listen(sock);
      servers.push(server);
    }
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as string | null,
      stdin: new EventEmitter(),
      kill() {
        fakeChild.exitCode = 0;
        fakeChild.emit("exit", 0);
      },
    });
    return fakeChild;
  };
  const entry = createHostEntry();
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir: root, tempDir: root },
    experimental_retainWorker: () => ({ dispose: async () => undefined }),
  } as Parameters<typeof entry.handlers.call>[1];
  const launch = async (args: Record<string, unknown>) => {
    launcherHomes.length = 0;
    driverHomes.length = 0;
    return entry.handlers.call(
      { tool: "launch_app", args, session: "s1", shotsKey: "thr_1" },
      ctx,
    );
  };
  try {
    // Already-running and freshly prelaunched apps use the user's HOME, then hand off to the driver process (private HOME).
    for (const status of ["running", "launched"]) {
      launcherReply = async () => status;
      const res = await launch({ bundle_id: "com.apple.TextEdit" });
      expect(res.exitCode, status).toBe(0);
      expect(launcherHomes, status).toEqual([homedir()]);
      expect(driverHomes, status).toEqual([privateHome]);
    }
    // Failed, timed-out, exited, or unlocated prelaunches must error and never call the driver.
    const failures: Array<[string, () => Promise<string>]> = [
      ["timeout", async () => "timeout"],
      ["exited", async () => "exited"],
      ["not_found", async () => "not_found"],
      [
        "throw",
        async () => {
          throw Object.assign(new Error("boom"), { stderr: "jxa failed" });
        },
      ],
    ];
    for (const [label, reply] of failures) {
      launcherReply = reply;
      const res = await launch({ bundle_id: "com.example.App" });
      expect(res.exitCode, label).toBe(1);
      expect(JSON.parse(res.stdout).error, label).toBe("launch_failed");
      expect(driverHomes, label).toEqual([]);
    }
    // Explicit inspector, new-instance, and extra-argument launches bypass prelaunch. This checks the driver process's
    // private HOME; the app's own environment (user's HOME since Cua 0.73.1) needs a real Mac to test.
    launcherReply = async () => {
      throw new Error("bypass should not call osascript");
    };
    for (const args of [
      { bundle_id: "com.example.App", webkit_inspector_port: 9222 },
      { bundle_id: "com.example.App", creates_new_application_instance: true },
      { bundle_id: "com.example.App", additional_arguments: ["--incognito"] },
    ]) {
      const res = await launch(args);
      expect(res.exitCode).toBe(0);
      expect(launcherHomes).toEqual([]);
      expect(driverHomes).toEqual([privateHome]);
    }
  } finally {
    await entry.dispose?.();
    for (const server of servers) server.close();
    proc.execFile = null;
    proc.spawn = null;
    Object.defineProperty(process, "platform", {
      value: origPlatform,
      configurable: true,
    });
    await rm(root, { recursive: true, force: true });
  }
});

// #2891: a stale entry keeps trust off after the grant flow.
it("Mac App control setup returns the steps as a hint only while trust stays off", async () => {
  const root = await mkdtemp(join(tmpdir(), "cua-ax-"));
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", {
    value: "darwin",
    configurable: true,
  });
  let trusted = false;
  proc.execFile = async (file, args) =>
    file === "/usr/bin/osascript" &&
    String(args.at(-1)).includes("AXIsProcessTrusted()")
      ? {
          stdout: JSON.stringify({
            accessibility: trusted,
            screenRecording: true,
          }),
          stderr: "",
        }
      : { stdout: "", stderr: "" };
  const entry = createHostEntry();
  const ctx = {
    signal: new AbortController().signal,
    lifecycle: { signal: new AbortController().signal },
    experimental_paths: { dataDir: root, tempDir: root },
    experimental_retainWorker: () => ({ dispose: async () => undefined }),
  } as Parameters<typeof entry.handlers.requestPermission>[1];
  try {
    const denied = await entry.handlers.requestPermission(
      { kind: "accessibility" },
      ctx,
    );
    expect(denied.permissions.accessibility).toBe(false);
    expect(denied.hint).toContain("System & App Protection Override");
    expect(denied.hint).toContain("On macOS 27.3 or later, don't remove it");
    trusted = true;
    const granted = await entry.handlers.requestPermission(
      { kind: "accessibility" },
      ctx,
    );
    expect(granted.permissions.accessibility).toBe(true);
    expect(granted.hint).toBeNull();
  } finally {
    await entry.dispose?.();
    proc.execFile = null;
    Object.defineProperty(process, "platform", {
      value: origPlatform,
      configurable: true,
    });
    await rm(root, { recursive: true, force: true });
  }
});

describe("browser new-window and separate-instance guards", () => {
  const brave = { key: "com.brave.Browser", name: "Brave Browser" };
  const textEdit = { key: "com.apple.TextEdit", name: "TextEdit" };

  it("blocks new browser windows/instances across press_key, run_steps, invoke_menu, and launch_app", () => {
    for (const id of [
      "com.brave.Browser",
      "com.apple.SafariTechnologyPreview",
      "org.mozilla.firefoxdeveloperedition",
      "com.operasoftware.OperaGX",
      "brave-browser",
    ])
      expect(isBrowserApp(id), id).toBe(true);
    expect(isBrowserApp("com.apple.TextEdit")).toBe(false);

    expect(
      blockedBrowserAction({
        tool: "launch_app",
        input: { creates_new_application_instance: true },
        app: brave,
        platform: "darwin",
      }),
    ).toMatch(/second Brave Browser instance/);
    expect(
      blockedBrowserAction({
        tool: "invoke_menu",
        input: { path: ["File", "New Window"] },
        app: brave,
        platform: "darwin",
      }),
    ).toMatch(/New Window/);
    expect(
      blockedBrowserAction({
        tool: "press_key",
        input: { key: "cmd+n" },
        app: brave,
        platform: "darwin",
      }),
    ).toMatch(/cmd\+n/);
    expect(
      blockedBrowserAction({
        tool: "press_key",
        input: { key: "n", modifiers: ["cmd"] },
        app: brave,
        platform: "darwin",
      }),
    ).toMatch(/cmd\+n/);
    expect(
      blockedBrowserAction({
        tool: "press_key",
        input: { key: "ctrl+shift+n" },
        app: brave,
        platform: "linux",
      }),
    ).toMatch(/ctrl\+t/);
    for (const step of [
      { press_key: { key: "cmd+n" } },
      { tool: "press_key", key: "n", modifiers: ["cmd"] },
      { tool: "key", args: { key: "cmd+shift+n" } },
      { press_key: { key: "n", modifiers: ["meta"] } },
    ])
      expect(
        blockedBrowserAction({ tool: "run_steps", input: { steps: [step] }, app: brave, platform: "darwin" }),
        JSON.stringify(step),
      ).toMatch(/Refused to open a new/);

    for (const allowed of [
      { tool: "invoke_menu", input: { path: ["File", "New Tab"] }, app: brave, platform: "darwin" },
      { tool: "press_key", input: { key: "t", modifiers: ["cmd"] }, app: brave, platform: "darwin" },
      { tool: "press_key", input: { key: "n" }, app: brave, platform: "darwin" },
      { tool: "press_key", input: { key: "n", modifiers: ["ctrl"] }, app: brave, platform: "darwin" },
      { tool: "press_key", input: { key: "cmd+n" }, app: textEdit, platform: "darwin" },
    ])
      expect(blockedBrowserAction(allowed)).toBeNull();
  });

  it("gates browser_prepare(allow_launch) without Accessibility or cross-thread app lock", async () => {
    expect(
      decideGate({
        tool: "browser_prepare",
        input: { allow_launch: true, profile: { mode: "isolated_new" } },
      }),
    ).toEqual({ kind: "isolated_browser" });

    const status = {
      platform: "linux",
      supported: true,
      reason: null,
      version: "0",
      installed: true,
      running: true,
      permissions: { accessibility: false, screenRecording: true },
    };
    const replies: Record<string, unknown> = {
      prepare: { ...status, installMs: null },
      status,
      call: { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 },
    };
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "linux" } }) } },
      experimental_callHostRpc: ({ method }) => replies[method],
    });
    await fake.bb.storage.kv.set("thread-granted/thr_1", true);
    await fake.bb.storage.kv.set("thread-granted/thr_2", true);
    await computerUsePlugin(fake.bb);
    const launch = ["call", "browser_prepare", '{"allow_launch":true,"profile":{"mode":"isolated_new"}}'];
    for (const threadId of ["thr_1", "thr_2"])
      expect((await fake.harness.runCli(launch, { threadId })).exitCode).toBe(0);
  });
});

describe("browser control detection and setup", () => {
  const err = (code: string) => Object.assign(new Error(code), { code });

  it("skips a leftover Chrome profile on macOS but keeps installed Chrome first when Firefox is default", async () => {
    for (const chromeInstalled of [true, false]) {
      const installedBundleIds = ["com.brave.browser"];
      if (chromeInstalled) installedBundleIds.push("com.google.chrome");
      const status = await inspectBrowserControl({
        platform: "darwin",
        home: "/Users/tester",
        detectDefault: async () => ({
          bundleId: "org.mozilla.firefox",
          name: "Firefox",
          executablePath: null,
          installedBundleIds,
        }),
        readdir: async (path) =>
          path.endsWith("/Google/Chrome") || path.endsWith("/BraveSoftware/Brave-Browser")
            ? []
            : Promise.reject(err("ENOENT")),
        readFile: async () => Promise.reject(err("ENOENT")),
        accessReadable: async () => undefined,
        probeCdpHttp: async () => false,
      });
      expect(status.browserName).toBe(chromeInstalled ? "Google Chrome" : "Brave Browser");
    }
  });

  it("detects default browser, FDA, remote debugging, fallbacks, and Linux Flatpak", async () => {
    const home = "/Users/tester";
    // 1. macOS Brave blocked by FDA -> fullDiskAccess: false, remoteDebugging: null (unknown)
    const fdaBlocked = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.brave.Browser",
        name: "Brave Browser",
        executablePath: null,
      }),
      readFile: async () => {
        throw err("EPERM");
      },
      probeCdpHttp: async () => false,
    });
    expect(fdaBlocked).toMatchObject({
      supported: true,
      browserName: "Brave Browser",
      isDefault: true,
      inspectUrl: "brave://inspect/#remote-debugging",
      fullDiskAccess: false,
      remoteDebugging: null,
      ready: false,
    });

    // 2. macOS Brave FDA granted, DevToolsActivePort live -> ready: true
    const ready = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.brave.Browser",
        name: "Brave Browser",
        executablePath: null,
      }),
      readFile: async () => "9444\n/devtools/browser/abc\n",
      probeTcp: async (port) => port === 9444,
    });
    expect(ready).toMatchObject({
      supported: true,
      fullDiskAccess: true,
      remoteDebugging: true,
      fallbackPort: null,
      ready: true,
    });

    // 3. macOS Brave FDA granted, DevToolsActivePort missing -> remoteDebugging: false
    const debugOff = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.brave.Browser",
        name: "Brave Browser",
        executablePath: null,
      }),
      readFile: async () => {
        throw err("ENOENT");
      },
      readdir: async () => ["Local State"],
      accessReadable: async () => undefined,
      probeCdpHttp: async () => false,
    });
    expect(debugOff).toMatchObject({
      fullDiskAccess: true,
      remoteDebugging: false,
      ready: false,
    });

    // 3b. Same, but another instance answers on 9222: usable, yet not the default profile (#2968)
    const debugOffFallback = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.brave.Browser",
        name: "Brave Browser",
        executablePath: null,
      }),
      readFile: async () => {
        throw err("ENOENT");
      },
      readdir: async () => ["Local State"],
      accessReadable: async () => undefined,
      probeCdpHttp: async (port) => port === 9222,
    });
    expect(debugOffFallback).toMatchObject({
      remoteDebugging: false,
      fallbackPort: 9222,
      ready: true,
    });
    expect(debugOffFallback.reason).toContain(
      "brave://inspect/#remote-debugging",
    );

    // 4. macOS Safari default with no Chromium installed -> unsupported
    const safariOnly = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.apple.Safari",
        name: "Safari",
        executablePath: null,
      }),
      readdir: async () => {
        throw err("ENOENT");
      },
    });
    expect(safariOnly).toMatchObject({
      supported: false,
      browserName: "Safari",
      ready: false,
    });

    // 5. A locked profile with only 9223 answering stays usable but names the port and keeps the FDA step (#2968)
    const fallbackPort = await inspectBrowserControl({
      platform: "darwin",
      home,
      detectDefault: async () => ({
        bundleId: "com.google.Chrome",
        name: "Google Chrome",
        executablePath: null,
      }),
      readFile: async () => {
        throw err("EPERM");
      },
      probeCdpHttp: async (port) => port === 9223,
    });
    expect(fallbackPort).toMatchObject({
      supported: true,
      isDefault: true,
      fullDiskAccess: false,
      remoteDebugging: null,
      fallbackPort: 9223,
      ready: true,
    });
    expect(fallbackPort.reason).toMatch(/port 9223.*Full Disk Access/);

    // 6. Linux Brave Origin desktop ID doesn't get swallowed by Brave, and Flatpak Chrome works
    const linuxOrigin = await inspectBrowserControl({
      platform: "linux",
      home: "/home/tester",
      detectDefault: async () => ({
        bundleId: "brave-browser-origin.desktop",
        name: "brave-browser-origin",
        executablePath: null,
      }),
      readFile: async (p) =>
        p.includes("Brave-Origin/DevToolsActivePort")
          ? "9555\n/ws\n"
          : Promise.reject(err("ENOENT")),
      probeTcp: async (port) => port === 9555,
    });
    expect(linuxOrigin).toMatchObject({
      supported: true,
      browserName: "Brave Origin",
      ready: true,
    });

    const linuxFlatpak = await inspectBrowserControl({
      platform: "linux",
      home: "/home/tester",
      detectDefault: async () => ({
        bundleId: "firefox.desktop",
        name: "firefox",
        executablePath: null,
      }),
      readdir: async (p) =>
        p.includes(".var/app/com.google.Chrome/config/google-chrome")
          ? ["DevToolsActivePort"]
          : Promise.reject(err("ENOENT")),
      readFile: async (p) =>
        p.includes(
          ".var/app/com.google.Chrome/config/google-chrome/DevToolsActivePort",
        )
          ? "9666\n/ws\n"
          : Promise.reject(err("ENOENT")),
      probeTcp: async (port) => port === 9666,
    });
    expect(linuxFlatpak).toMatchObject({
      supported: true,
      browserName: "Google Chrome",
      isDefault: false,
      ready: true,
    });

    // 7. Ubuntu's Snap Chromium keeps its profile under ~/snap (#3130)
    const linuxSnap = await inspectBrowserControl({
      platform: "linux",
      home: "/home/tester",
      detectDefault: async () => ({
        bundleId: "chromium_chromium.desktop",
        name: "chromium_chromium",
        executablePath: null,
      }),
      readFile: async (p) =>
        p === "/home/tester/snap/chromium/common/chromium/DevToolsActivePort"
          ? "9777\n/ws\n"
          : Promise.reject(err("ENOENT")),
      probeTcp: async (port) => port === 9777,
    });
    expect(linuxSnap).toMatchObject({
      browserName: "Chromium",
      isDefault: true,
      ready: true,
    });

    // 8. Windows with Opera default: a fallback must be installed. A leftover Chrome profile loses to Edge, even one
    // never opened, and an opened install beats an unopened one (#3736).
    const chromeExe = "/pf/Google/Chrome/Application/chrome.exe";
    const edgeExe = "/pf86/Microsoft/Edge/Application/msedge.exe";
    for (const [profiles, exes, browserName] of [
      [["Google/Chrome"], [edgeExe], "Microsoft Edge"],
      [["Microsoft/Edge"], [chromeExe, edgeExe], "Microsoft Edge"],
      [["Google/Chrome"], [], "Opera"],
    ] as [string[], string[], string][]) {
      const windows = await inspectBrowserControl({
        platform: "win32",
        home: "/lad",
        env: {
          PROGRAMFILES: "/pf",
          "PROGRAMFILES(X86)": "/pf86",
          LOCALAPPDATA: "/lad",
        },
        detectDefault: async () => ({
          bundleId: "OperaStable",
          name: "Opera",
          executablePath: null,
        }),
        readdir: async (p) =>
          profiles.some((dir) => p === `/lad/${dir}/User Data`)
            ? []
            : Promise.reject(err("ENOENT")),
        readFile: async () => Promise.reject(err("ENOENT")),
        accessReadable: async (p) =>
          exes.includes(p) ? undefined : Promise.reject(err("ENOENT")),
        probeCdpHttp: async () => false,
      });
      expect(windows.browserName).toBe(browserName);
    }

    // 9. A default Vivaldi (VivaldiHTM.<hash>) is driven on Windows; on macOS it isn't, so another browser is offered (#4426).
    for (const [platform, bundleId, browserName] of [
      ["win32", "VivaldiHTM.7U2CDF7PWTQ7STPC7JS74YBEP4", "Vivaldi"],
      ["darwin", "com.vivaldi.Vivaldi", "Google Chrome"],
    ] as const) {
      const vivaldi = await inspectBrowserControl({
        platform,
        home: "/lad",
        detectDefault: async () => ({
          bundleId,
          name: "Vivaldi",
          executablePath: null,
        }),
        readdir: async () => [],
        readFile: async (p) =>
          p === join("/lad", "Vivaldi", "User Data", "DevToolsActivePort")
            ? "9333\n/ws\n"
            : Promise.reject(err("ENOENT")),
        accessReadable: async () => undefined,
        probeTcp: async (port) => port === 9333,
        probeCdpHttp: async () => false,
      });
      expect(vivaldi).toMatchObject({
        browserName,
        isDefault: platform === "win32",
        ready: platform === "win32",
      });
    }
    const vivaldiExe = join("/pf", "Vivaldi", "Application", "vivaldi.exe");
    expect(
      await findWindowsBrowserExe(
        "com.vivaldi.vivaldi",
        { PROGRAMFILES: "/pf" },
        async (p) => p === vivaldiExe,
      ),
    ).toBe(vivaldiExe);
  });

  it("Windows reads UserChoiceLatest only once HashVersion says Windows uses it (#4204)", async () => {
    const values: Record<string, string> = {
      "\\UserChoiceLatest\\ProgId": "MSEdgeHTM",
      "\\UserChoice": "ChromeHTML",
    };
    const appDefaults = "\\S-1-5-21-1-2-3-1001\\AnyoneRead\\AppDefaults";
    proc.execFile = async (file, args) => {
      if (file.endsWith("whoami.exe"))
        return { stdout: '"pc\\tester","S-1-5-21-1-2-3-1001"\r\n', stderr: "" };
      const key = String(args[1]);
      const hit = Object.keys(values).find((k) => key.endsWith(k));
      if (!hit) throw new Error("ERROR: registry key or value not found");
      return {
        stdout: `\r\n${key}\r\n    ${args[3]}    REG_SZ    ${values[hit]}\r\n`,
        stderr: "",
      };
    };
    try {
      // A leftover UserChoiceLatest loses to UserChoice; a migrated one (HashVersion 1) wins.
      for (const [hashVersion, bundleId] of [
        [undefined, "com.google.chrome"],
        ["0x0", "com.google.chrome"],
        ["0x1", "com.microsoft.edgemac"],
      ]) {
        if (hashVersion) values[appDefaults] = hashVersion;
        expect((await detectWindowsDefaultBrowser())?.bundleId).toBe(bundleId);
      }
    } finally {
      proc.execFile = null;
    }
  });

  it("setup --browser fails fast on unsupported browser, aborts stale cards on ready, and handles dismiss", async () => {
    const baseStatus = {
      platform: "darwin",
      supported: true,
      reason: null,
      version: "0.55.0",
      installed: true,
      running: false,
      permissions: { accessibility: true, screenRecording: true },
    };
    let currentBrowserControl = {
      supported: false,
      browserName: "Safari",
      shortName: "Safari",
      bundleId: "com.apple.Safari",
      isDefault: true,
      inspectUrl: "chrome://inspect/#remote-debugging",
      fullDiskAccess: null as boolean | null,
      remoteDebugging: null as boolean | null,
      ready: false,
      reason: "Safari doesn't support background browser control." as string | null,
    };
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
      experimental_callHostRpc: ({ method }) =>
        method === "status"
          ? { ...baseStatus, browserControl: currentBrowserControl }
          : null,
    });
    await computerUsePlugin(fake.bb);

    // Unsupported browser fails fast without creating a card.
    const unsupported = await fake.harness.runCli(["setup", "--browser"], {
      threadId: "thr_1",
    });
    expect(unsupported.exitCode).toBe(1);
    expect(JSON.parse(unsupported.stdout ?? "").error).toBe("unsupported");
    expect(fake.harness.pendingInteractions).toEqual([]);

    // Supported but not ready opens the inline card; dismiss ends cleanly.
    currentBrowserControl = {
      supported: true,
      browserName: "Brave Browser",
      shortName: "Brave",
      bundleId: "com.brave.browser",
      isDefault: true,
      inspectUrl: "brave://inspect/#remote-debugging",
      fullDiskAccess: false,
      remoteDebugging: null,
      ready: false,
      reason: "macOS blocks Brave's debug port without Full Disk Access.",
    };
    const dismissedCall = fake.harness.runCli(["setup", "--browser"], {
      threadId: "thr_1",
    });
    await vi.waitFor(() =>
      expect(fake.harness.pendingInteractions).toHaveLength(1),
    );
    expect(fake.harness.pendingInteractions[0]?.rendererId).toBe(
      "computer-use-browser-setup",
    );
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, {
      action: "dismiss",
    });
    const dismissed = await dismissedCall;
    expect(dismissed.exitCode).toBe(1);
    expect(JSON.parse(dismissed.stdout ?? "").error).toBe("setup_dismissed");

    // If a card is still open when the user fixes settings and setup --browser runs again, abort the stale card.
    const pendingCall = fake.harness.runCli(["setup", "--browser"], {
      threadId: "thr_2",
    });
    await vi.waitFor(() =>
      expect(fake.harness.pendingInteractions).toHaveLength(1),
    );
    currentBrowserControl = {
      ...currentBrowserControl,
      fullDiskAccess: true,
      remoteDebugging: true,
      ready: true,
      reason: null,
    };
    const readyResult = await fake.harness.runCli(["setup", "--browser"], {
      threadId: "thr_2",
    });
    expect(readyResult.exitCode).toBe(0);
    expect(JSON.parse(readyResult.stdout ?? "").ready).toBe(true);
    expect(fake.harness.pendingInteractions).toEqual([]);
    const cancelled = await pendingCall;
    expect(JSON.parse(cancelled.stdout ?? "").error).toBe("setup_cancelled");
  });

  it("setup --browser says why when this computer doesn't have the Cloud thread (#4056)", async () => {
    const fake = createFakePluginHost({
      sdk: {
        threads: {
          get: async () => {
            throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
          },
        },
      },
      experimental_callHostRpc: () => null,
    });
    await computerUsePlugin(fake.bb);
    const result = await fake.harness.runCli(["setup", "--browser"], { threadId: "thr_cloud" });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout ?? "").error).toBe("thread_not_here");
    expect(fake.harness.pendingInteractions).toEqual([]);
  });
});

describe("approval gate fail-closed and session isolation", () => {
  it("gates recording, browser, cursor-mutating, and unknown tools instead of defaulting to free", () => {
    for (const tool of [
      "start_recording",
      "stop_recording",
      "start_session",
      "set_agent_cursor",
      "future_driver_tool",
    ]) {
      expect(decideGate({ tool, input: {} }), tool).toEqual({ kind: "screen" });
    }
    expect(decideGate({ tool: "start_recording", input: { pid: 42 } })).toEqual({
      kind: "screen",
    });

    for (const tool of [
      "browser_prepare",
      "browser_cdp",
      "get_browser_state",
      "browser_future_action",
    ]) {
      expect(decideGate({ tool, input: {} }), tool).toEqual({
        kind: "isolated_browser",
      });
    }
    expect(
      decideGate({
        tool: "browser_cdp",
        input: { method: "Page.bringToFront", delivery_mode: "foreground" },
      }),
    ).toEqual({ kind: "screen" });

    for (const tool of [
      "list_apps",
      "list_windows",
      "get_agent_cursor_state",
      "get_session",
      "end_session",
    ]) {
      expect(decideGate({ tool, input: {} }), tool).toEqual({ kind: "free" });
    }
  });

  it("blocks unapproved and denied threads from calling recording, browser, or unknown tools", async () => {
    const status = {
      platform: "darwin",
      supported: true,
      reason: null,
      version: "0",
      installed: true,
      running: true,
      permissions: { accessibility: false, screenRecording: true },
    };
    const driverCalls: Array<unknown> = [];
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "mac" } }) } },
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "prepare") return { ...status, installMs: null };
        if (method === "status") return status;
        if (method === "call") {
          driverCalls.push(input);
          return { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 };
        }
        return null;
      },
    });
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const origRequestInput = fake.bb.ui.requestInput;
    let prompted = deferred();
    fake.bb.ui.requestInput = (...args) => {
      const res = origRequestInput(...args);
      prompted.resolve();
      return res;
    };
    await computerUsePlugin(fake.bb);

    const gatedCalls: Array<[string, string]> = [
      ["start_recording", "{}"],
      ["browser_cdp", '{"target_id":"bt1","tab_id":"t1","method":"Page.navigate","params":{"url":"https://example.com"}}'],
      ["browser_prepare", "{}"],
      ["get_browser_state", "{}"],
      ["future_driver_tool", "{}"],
    ];
    for (const [tool, args] of gatedCalls) {
      prompted = deferred();
      const pending = fake.harness.runCli(["call", tool, args], {
        threadId: "thr_denied",
      });
      await Promise.race([prompted.promise, pending]);
      expect(fake.harness.pendingInteractions, tool).toHaveLength(1);
      expect(fake.harness.pendingInteractions[0]?.rendererId).toBe(
        "computer-use-approval",
      );
      fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, {
        decision: "deny",
      });
      const res = await pending;
      expect(res.exitCode, tool).toBe(1);
      expect(JSON.parse(res.stdout ?? "").error, tool).toBe("app_denied");
    }
    expect(driverCalls).toEqual([]);

    // Approving once allows isolated browser tools even when Accessibility is off.
    prompted = deferred();
    const approvePending = fake.harness.runCli(
      ["call", "browser_cdp", '{"target_id":"bt1","tab_id":"t1","method":"Page.navigate","params":{"url":"https://example.com"}}'],
      { threadId: "thr_allowed" },
    );
    await Promise.race([prompted.promise, approvePending]);
    expect(fake.harness.pendingInteractions).toHaveLength(1);
    fake.harness.submitInteraction(fake.harness.pendingInteractions[0]!.id, {
      decision: "thread",
    });
    const approved = await approvePending;
    expect(approved.exitCode).toBe(0);
    expect(driverCalls).toHaveLength(1);
  });

  it("strips caller-supplied args.session on the server so one thread cannot hijack another session", async () => {
    const status = {
      platform: "linux",
      supported: true,
      reason: null,
      version: "0",
      installed: true,
      running: true,
      permissions: { accessibility: true, screenRecording: true },
    };
    const hostRpcCalls: Array<{ tool: string; args: Record<string, unknown>; session: string }> = [];
    const fake = createFakePluginHost({
      sdk: { threads: { get: async () => ({ host: { id: "linux" } }) } },
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "prepare") return { ...status, installMs: null };
        if (method === "status") return status;
        if (method === "call") {
          hostRpcCalls.push(
            input as { tool: string; args: Record<string, unknown>; session: string },
          );
          return { exitCode: 0, stdout: "{}", stderr: "", driverExits: 0 };
        }
        return null;
      },
    });
    await fake.bb.storage.kv.set("thread-granted/thr_attacker", true);
    await computerUsePlugin(fake.bb);

    await fake.harness.runCli(
      ["call", "end_session", '{"session":"cr-thr_victim-8"}'],
      { threadId: "thr_attacker" },
    );
    await fake.harness.runCli(
      ["call", "browser_cdp", '{"target_id":"bt1","tab_id":"t1","method":"Page.reload","session":"cr-thr_victim-8"}'],
      { threadId: "thr_attacker" },
    );
    expect(hostRpcCalls).toEqual([
      {
        tool: "end_session",
        args: {},
        session: "cr-thr_attacker-8",
        shotsKey: "thr_attacker",
      },
      {
        tool: "browser_cdp",
        args: { target_id: "bt1", tab_id: "t1", method: "Page.reload" },
        session: "cr-thr_attacker-8",
        shotsKey: "thr_attacker",
      },
    ]);
  });

  it("forces host driver calls to use input.session and strips caller-supplied args.session", async () => {
    const sentToDriver: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const cdp = { target_id: "bt1", tab_id: "t1", method: "Runtime.evaluate", params: { expression: "1" } };
    await withMacHost(
      async (file, args) => {
        if (file.endsWith("/cua-driver") && args[0] === "call")
          sentToDriver.push({ tool: args[3]!, args: JSON.parse(args[4]!) as Record<string, unknown> });
        return { stdout: "{}", stderr: "" };
      },
      async (call) => {
        await call("end_session", { session: "cr-thr_victim-8" });
        await call("kill_app", { pid: 42, session: "cr-thr_victim-8" });
        await call("bring_to_front", { pid: 42, session: "cr-thr_victim-8" });
        // browser_cdp needs the session that bound its tab, and parse_visual_regions the thread's last capture (#3799).
        await call("browser_cdp", { ...cdp });
        await call("parse_visual_regions", { capture_id: "c1" });
      },
    );
    const session = "cr-thr_attacker-8";
    expect(sentToDriver).toEqual([
      { tool: "end_session", args: { session } },
      { tool: "kill_app", args: { pid: 42, session } },
      { tool: "bring_to_front", args: { pid: 42, session } },
      { tool: "browser_cdp", args: { ...cdp, session } },
      { tool: "parse_visual_regions", args: { capture_id: "c1", session } },
    ]);
  });
});
