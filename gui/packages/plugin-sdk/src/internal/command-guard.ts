import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkCommand as checkSharedCommand,
  codexGuardConfig,
  codexHookSource,
  shellQuote,
} from "../../../../../core/src/runtime/command-guard.mjs";
import {
  checkWindowsCommand,
  type WindowsShell,
} from "./command-guard-windows.js";
export { commandGuardBlockReason } from "../../../../../core/src/runtime/command-guard.mjs";

/** Why Command Guard blocks a command, or null. macOS and Linux run only the shared rules; `shell` matters on Windows.
 * Git Bash's rules read the text the shared rules read, PowerShell's both read the text the Windows rules read, and a
 * block needs the raw command to match too (#302). */
export function checkCommand(
  command: unknown,
  shell: WindowsShell,
): string | null {
  if (process.platform !== "win32") return checkSharedCommand(command);
  return shell === "bash"
    ? checkSharedCommand(command, (text: string) =>
        checkWindowsCommand(text, shell),
      )
    : checkWindowsCommand(String(command), shell, checkSharedCommand);
}

/** checkCommand() as source, for an agent that runs it in its own process. On macOS and Linux, the shared rules as they are. */
export function checkCommandSource(shell: WindowsShell): string {
  const shared = checkSharedCommand.toString();
  const windows = checkWindowsCommand.toString();
  if (process.platform !== "win32") return shared;
  return shell === "bash"
    ? `(command) => (${shared})(command, (text) => (${windows})(text, "bash"))`
    : `(command) => (${windows})(command, "${shell}", ${shared})`;
}

let cached: { path: string; config: ReturnType<typeof codexGuardConfig> } | undefined;

// Codex runs whatever file is at this path before every shell command, outside
// its sandbox. So nothing less trusted may write `directory`: not another
// account, a Read-only Mac command, or an agent sandbox. The bridge's temp
// folder is one (see createPluginProcessTempDir).
export function prepareCodexGuard(directory: string): ReturnType<typeof codexGuardConfig> {
  const path = join(directory, "cloudroom-command-guard.mjs");
  // A missing guard lets every command through (`|| true` below), so each new
  // session writes it again if the file is gone.
  if (!existsSync(path)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Codex writes PowerShell on Windows.
    const source = codexHookSource().replace(checkSharedCommand.toString(), () =>
      checkCommandSource("powershell"),
    );
    writeFileSync(path, source, { mode: 0o600 });
  }
  if (cached?.path === path) return cached.config;
  // Codex runs without ELECTRON_RUN_AS_NODE, so without it the packaged app would
  // launch the full GUI (a Dock icon flash) and never run the guard.
  // Codex uses PowerShell for Windows hooks, including when the tool matches Bash.
  // Keep Windows launch failures visible: Codex reports failed hooks but only a deny blocks.
  const powershellQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const command = process.platform === "win32"
    ? `$env:ELECTRON_RUN_AS_NODE='1'; & ${powershellQuote(process.execPath)} ${powershellQuote(path)}`
    : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(path)} || true`;
  cached = { path, config: codexGuardConfig(command) };
  return cached.config;
}
