export const DRIVER = {
  version: "0.76.7",
  releaseUrl: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.76.7",
  macTeamId: "YCK386LBJ7",
  windowsPublisher: "Cua AI, Inc.",
  assets: {
    darwin: {
      file: "cua-driver-rs-0.76.7-darwin-universal-binary.tar.gz",
      sha256: "71958881656f428ef9eb868fc7ef5add47199fdfe432fb942b557714dff6a7da",
    },
    "linux-x64": {
      file: "cua-driver-rs-0.76.7-linux-x86_64-binary.tar.gz",
      sha256: "6a6a4a4227b36a8e3e68f1ca7baa3fec38353622ec0d8b8694fbf74a9ef922f8",
    },
    "linux-arm64": {
      file: "cua-driver-rs-0.76.7-linux-arm64-binary.tar.gz",
      sha256: "f50338aee93549956285210db69fb0b67dc26d95fe919cdb78deef0d2e2435ae",
    },
    "win32-x64": {
      file: "cua-driver-rs-0.76.7-windows-x86_64-binary.zip",
      sha256: "56dd30a79899235662e46a2d4f7f01339921391a97fa405c92775e8c75546824",
    },
    "win32-arm64": {
      file: "cua-driver-rs-0.76.7-windows-arm64-binary.zip",
      sha256: "4f4c10d8b0b7ab237542d306a3e87d86511005f3a1554ebacdfaa9e04d922fb2",
    },
  },
} as const;

export function assetFor(platform: string, arch: string) {
  if (platform === "darwin") return DRIVER.assets.darwin;
  if (platform === "linux" && arch === "x64") return DRIVER.assets["linux-x64"];
  if (platform === "linux" && arch === "arm64") return DRIVER.assets["linux-arm64"];
  if (platform === "win32" && arch === "x64") return DRIVER.assets["win32-x64"];
  if (platform === "win32" && arch === "arm64") return DRIVER.assets["win32-arm64"];
  return null;
}

// Tools that act on or read this thread's screenshots, apps, cursor or recording. One label per thread keeps
// screenshots valid for zoom and parse_visual_regions (#3799), and kill_app to its own launches (#1950).
// list_apps, list_windows, get_accessibility_tree, get_config, health_report and check_permissions need no
// session, so they go without one: an ended label would refuse them.
export const SESSION_TOOLS = new Set([
  "bring_to_front", "browser_click", "browser_dialog", "browser_download", "browser_motion_policy",
  "browser_navigate", "browser_pointer", "browser_prepare", "browser_select",
  "browser_set_input_files", "browser_type", "click", "clipboard_read",
  "clipboard_write", "double_click", "drag", "end_session",
  "get_agent_cursor_state", "get_browser_state", "get_cursor_position",
  "get_desktop_state", "get_guide", "get_recording_state", "get_screen_size", "get_session",
  "get_window_state", "hotkey", "invoke_menu", "kill_app", "launch_app",
  "mouse_button_down", "mouse_button_up", "mouse_drag", "move_cursor",
  "page", "parallel_mouse_drag", "parse_visual_regions", "press_key", "right_click", "run_steps", "scroll",
  "set_agent_cursor_badge", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_theme",
  "set_value", "set_window_frame", "start_recording", "start_session", "stop_recording",
  "type_text", "verify_state", "zoom",
]);

export const PID_REQUIRED_TOOLS = new Set([
  "click", "double_click", "right_click", "drag", "hotkey", "press_key", "scroll", "type_text",
  "set_value", "get_window_state", "invoke_menu", "verify_state", "set_window_frame",
  "bring_to_front", "kill_app", "run_steps",
]);

export const BROWSER_TOOLS = new Set([
  "browser_click", "browser_dialog", "browser_download", "browser_motion_policy",
  "browser_navigate", "browser_pointer", "browser_prepare", "browser_select",
  "browser_set_input_files", "browser_type", "get_browser_state",
]);

// Only read-only discovery and own-session cleanup run without thread approval.
export const FREE_TOOLS = new Set([
  "list_apps", "list_windows", "get_screen_size", "get_cursor_position",
  "get_agent_cursor_state", "get_session", "get_guide", "end_session",
  "check_permissions", "health_report", "list_sessions", "get_config", "get_recording_state",
]);

// run_script can work out an app while it runs, so we can't check it first. run_steps can't: see steps.ts.
// run_actions is Cua's old name for run_steps, and would skip its checks.
// agent_display can list and remove any thread's virtual display, since threads share one driver.
export const BLOCKED_TOOLS = new Set([
  "set_config", "install_extension", "install_ffmpeg", "check_for_update", "replay_trajectory",
  "run_script", "run_actions", "agent_display",
]);

export const LIME_CURSOR_SUFFIX = "-8";

export const WHOLE_SCREEN = { key: "whole-screen", name: "the whole screen" } as const;
export const CLIPBOARD = { key: "clipboard", name: "the clipboard" } as const;
export const ISOLATED_BROWSER = { key: "isolated-browser", name: "a separate browser instance" } as const;

// Cua calls a filtered diff "no change" when matching rows only shift index, so agents reuse a stale [N]
// (#910, still so in 0.76.7). Read filtered trees in full until the driver counts index-only shifts.
// run_steps always ends with a read, so agents need no separate look. In full too: Cua would diff it against a read
// made between the steps, which the agent never saw. On the call's pid: Cua would follow a row token to its own app.
export function withoutFilteredSince(tool: string, args: Record<string, unknown>) {
  if (tool === "run_steps") return { ...args, observe: { ...(args.observe as object), since: null, pid: args.pid } };
  if (tool !== "get_window_state" || typeof args.query !== "string" || !args.query) return args;
  const { since: _since, ...rest } = args;
  return rest;
}
