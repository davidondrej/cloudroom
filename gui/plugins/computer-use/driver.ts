export const DRIVER = {
  version: "0.73.4",
  releaseUrl: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.4",
  macTeamId: "YCK386LBJ7",
  windowsPublisher: "Cua AI, Inc.",
  assets: {
    darwin: {
      file: "cua-driver-rs-0.73.4-darwin-universal-binary.tar.gz",
      sha256: "3090a658bc5cf700c446b56bd7075949b25ed1d4a3789c68e37a34a3025aa389",
    },
    "linux-x64": {
      file: "cua-driver-rs-0.73.4-linux-x86_64-binary.tar.gz",
      sha256: "173d5d473374457231f88721dd50781495e7cd297ab3f4c417c4713932e5435e",
    },
    "linux-arm64": {
      file: "cua-driver-rs-0.73.4-linux-arm64-binary.tar.gz",
      sha256: "021f21a412e7a56bb59f5f84503457ef7735597028395f8f0588f02da6e4939c",
    },
    "win32-x64": {
      file: "cua-driver-rs-0.73.4-windows-x86_64-binary.zip",
      sha256: "dea8db7dc813c263534418a0b4896a7b3fd5b9df3378b028a755c5fd3720759d",
    },
    "win32-arm64": {
      file: "cua-driver-rs-0.73.4-windows-arm64-binary.zip",
      sha256: "8579426eaca970237194a04930d472159b0244d603ec0a7f8914aede75e3990f",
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
