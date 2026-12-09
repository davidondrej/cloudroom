export const DRIVER = {
  version: "0.73.3",
  releaseUrl: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.3",
  macTeamId: "YCK386LBJ7",
  windowsPublisher: "Cua AI, Inc.",
  assets: {
    darwin: {
      file: "cua-driver-rs-0.73.3-darwin-universal-binary.tar.gz",
      sha256: "45deaaa7a121a5f9bc5ff7e5d353f0f379a78baf34512eeea88ccd10b03b08c8",
    },
    "linux-x64": {
      file: "cua-driver-rs-0.73.3-linux-x86_64-binary.tar.gz",
      sha256: "e0b23d6b9ecb52d45ed609bbd7c0822beb1f6aa353d4a6dd39d2d64b8d20cb29",
    },
    "linux-arm64": {
      file: "cua-driver-rs-0.73.3-linux-arm64-binary.tar.gz",
      sha256: "479c76d6688f2d49aa6c21ca71062f0b4b1fedc28725ad22a0b0b4d3c2ed7726",
    },
    "win32-x64": {
      file: "cua-driver-rs-0.73.3-windows-x86_64-binary.zip",
      sha256: "6a412392a163069975cc11dcce4982c9c068aeb978557e11063a04a95f21c15e",
    },
    "win32-arm64": {
      file: "cua-driver-rs-0.73.3-windows-arm64-binary.zip",
      sha256: "1fa730fe41edc7fa23b8678d4f17381648d9902c1faf52a2f8acff727048da77",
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
  "page", "parallel_mouse_drag", "parse_visual_regions", "press_key", "right_click", "scroll",
  "set_agent_cursor_badge", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_theme",
  "set_value", "set_window_frame", "start_recording", "start_session", "stop_recording",
  "type_text", "verify_state", "zoom",
]);

export const PID_REQUIRED_TOOLS = new Set([
  "click", "double_click", "right_click", "drag", "hotkey", "press_key", "scroll", "type_text",
  "set_value", "get_window_state", "invoke_menu", "verify_state", "set_window_frame",
  "bring_to_front", "kill_app",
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
]);

// run_script and run_steps can target apps by name inside one call, which would skip the per-app approval.
// agent_display can list and remove any thread's virtual display, since threads share one driver.
export const BLOCKED_TOOLS = new Set([
  "set_config", "install_extension", "install_ffmpeg", "check_for_update", "replay_trajectory",
  "run_script", "run_steps", "agent_display",
]);

export const LIME_CURSOR_SUFFIX = "-8";

export const WHOLE_SCREEN = { key: "whole-screen", name: "the whole screen" } as const;
export const CLIPBOARD = { key: "clipboard", name: "the clipboard" } as const;
export const ISOLATED_BROWSER = { key: "isolated-browser", name: "a separate browser instance" } as const;

// Cua 0.59.5 calls a filtered diff "no change" when matching rows only shift index, so agents reuse a
// stale [N] (#910). Read filtered trees in full until the driver counts index-only shifts.
export function withoutFilteredSince(tool: string, args: Record<string, unknown>) {
  if (tool !== "get_window_state" || typeof args.query !== "string" || !args.query) return args;
  const { since: _since, ...rest } = args;
  return rest;
}
