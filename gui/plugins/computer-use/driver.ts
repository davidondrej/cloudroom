export const DRIVER = {
  version: "0.70.2",
  releaseUrl: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.70.2",
  macTeamId: "YCK386LBJ7",
  assets: {
    darwin: {
      file: "cua-driver-rs-0.70.2-darwin-universal-binary.tar.gz",
      sha256: "ac633ecb36d5121cf016b43bd6757567d486994412610ffc0aa56475d430738d",
    },
    "linux-x64": {
      file: "cua-driver-rs-0.70.2-linux-x86_64-binary.tar.gz",
      sha256: "24c921e69a2b8e66844253c58be104406e85e97d01226fad3e832f515cbb2e35",
    },
    "linux-arm64": {
      file: "cua-driver-rs-0.70.2-linux-arm64-binary.tar.gz",
      sha256: "4d240b42f95a2c54e70c131dded2884da6b0cb9432f2d4de6ebe4a2c7db7659c",
    },
  },
} as const;

export function assetFor(platform: string, arch: string) {
  if (platform === "darwin") return DRIVER.assets.darwin;
  if (platform === "linux" && arch === "x64") return DRIVER.assets["linux-x64"];
  if (platform === "linux" && arch === "arm64") return DRIVER.assets["linux-arm64"];
  return null;
}

// The driver lets kill_app stop only apps launch_app started in the same session (#1950).
export const SESSION_TOOLS = new Set([
  "browser_click", "browser_dialog", "browser_download", "browser_motion_policy",
  "browser_navigate", "browser_pointer", "browser_prepare", "browser_select",
  "browser_set_input_files", "browser_type", "click", "clipboard_read",
  "clipboard_write", "double_click", "drag", "end_session", "get_agent_cursor_state",
  "get_browser_state", "get_cursor_position", "get_desktop_state", "get_guide",
  "get_screen_size", "get_session", "get_window_state", "hotkey", "invoke_menu",
  "kill_app", "launch_app", "move_cursor", "press_key", "right_click", "scroll",
  "set_agent_cursor_badge", "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_theme",
  "set_value", "set_window_frame", "start_recording", "start_session",
  "type_text", "verify_state",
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
