export const DRIVER = {
  version: "0.73.0",
  releaseUrl: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.0",
  macTeamId: "YCK386LBJ7",
  windowsPublisher: "Cua AI, Inc.",
  assets: {
    darwin: {
      file: "cua-driver-rs-0.73.0-darwin-universal-binary.tar.gz",
      sha256: "0997559cdde4679cfa2df7cca1f2aff5f4c8927e25d488d9447a027cc7232a81",
    },
    "linux-x64": {
      file: "cua-driver-rs-0.73.0-linux-x86_64-binary.tar.gz",
      sha256: "9822c6744b1f1dc7f48702c6b06dfc08dd116b1772e97fcf5369f6e1dedcac00",
    },
    "linux-arm64": {
      file: "cua-driver-rs-0.73.0-linux-arm64-binary.tar.gz",
      sha256: "ba4a77b75989ded2fd88aecdd67edcc76f3adbae3aa385b7624dc2b1f69a083b",
    },
    "win32-x64": {
      file: "cua-driver-rs-0.73.0-windows-x86_64-binary.zip",
      sha256: "39302a75c925a7ac842d9b9941f23415d50b8a3151d6d8f69997300902d41b37",
    },
    "win32-arm64": {
      file: "cua-driver-rs-0.73.0-windows-arm64-binary.zip",
      sha256: "42adb4c6538de72ad2fdde7110f1a7cf7d15736783912908e51b823b862d373b",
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
