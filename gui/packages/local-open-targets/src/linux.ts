import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceOpenTarget } from "@cloudroom/host-daemon-contract";
import {
  BASIC,
  FULL,
  fail,
  hasExecutable,
  isWsl,
  type ExistingPath,
  type Invocation,
  type Location,
  type SshRequest,
  type WorkspaceOpenTargetRuntime,
} from "./system.js";
import { localShellArgs, remoteSshArgs } from "./terminal.js";
import { assertSafeWindowsDefaultOpenPath } from "./windows.js";

type Runtime = WorkspaceOpenTargetRuntime;

interface DesktopApp {
  id: string;
  file: string;
  exec: string;
  label: string;
}

export const DESKTOP_PREFIX = "desktop-app:";
const WORKSPACE_CATEGORIES = ["FileManager", "TerminalEmulator", "TextEditor"];
const TERMINALS = ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"];
const LINUX_LAUNCHABLE_EXTENSIONS = new Set([
  "appimage",
  "bash",
  "bat",
  "cmd",
  "command",
  "csh",
  "deb",
  "desktop",
  "exe",
  "fish",
  "flatpak",
  "flatpakref",
  "flatpakrepo",
  "hta",
  "jar",
  "jnlp",
  "kdelnk",
  "ksh",
  "lnk",
  "msi",
  "ps1",
  "rpm",
  "run",
  "sh",
  "snap",
  "url",
  "vbs",
  "webloc",
  "xdgapp",
  "zsh",
]);
// Types `gio open` hands to an app runner, installer, or location handler instead of a viewer.
const LINUX_LAUNCHABLE_TYPES = new Set([
  "application/vnd.appimage",
  "application/vnd.debian.binary-package",
  "application/vnd.flatpak",
  "application/vnd.flatpak.ref",
  "application/vnd.flatpak.repo",
  "application/vnd.microsoft.portable-executable",
  "application/vnd.snap",
  "application/x-appimage",
  "application/x-csh",
  "application/x-deb",
  "application/x-desktop",
  "application/x-executable",
  "application/x-iso9660-appimage",
  "application/x-java-archive",
  "application/x-java-jnlp-file",
  "application/x-ms-dos-executable",
  "application/x-ms-ne-executable",
  "application/x-ms-shortcut",
  "application/x-msdownload",
  "application/x-msi",
  "application/x-mswinurl",
  "application/x-pie-executable",
  "application/x-redhat-package-manager",
  "application/x-rpm",
  "application/x-sharedlib",
  "application/x-shellscript",
]);

function assertSafeLinuxDefaultOpenPath(targetPath: string): void {
  const name = path.basename(targetPath);
  if (/[\u0000-\u001f\u007f]/u.test(targetPath)) {
    fail(
      "path_not_openable",
      `Can't open ${name}: path contains unsupported characters.`,
    );
  }
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  if (ext !== "" && LINUX_LAUNCHABLE_EXTENSIONS.has(ext)) {
    fail(
      "path_not_openable",
      `Can't open ${name}: it's an app, a program, or a location file.`,
    );
  }
}

async function firstExecutable(candidates: string[], runtime: Runtime) {
  for (const candidate of candidates) {
    if (await hasExecutable(candidate, runtime)) return candidate;
  }
  return null;
}

// `gio open` takes the app from the file's name when it has a known extension, as GNOME does.
// `xdg-open` outside GNOME, KDE, and Xfce takes it from the content, which an agent controls: a
// `chart.png` holding a script goes to the app for scripts. So Default App never uses it.
export async function defaultOpener(runtime: Runtime) {
  if (runtime.platform !== "linux") return null;
  const exe = await firstExecutable(
    isWsl(runtime) ? ["wslview", "gio"] : ["gio"],
    runtime,
  );
  return exe === null
    ? null
    : { file: exe, args: exe === "gio" ? ["open"] : [] };
}

// A file with no extension, or one gio doesn't know, makes `gio open` pick the app from the
// content, which an agent controls: `payload` holding a script goes to the app for scripts. So ask
// gio which type it sees for the exact path `gio open` gets (gio guesses from that path's name, so
// a `payload` link to `chart.png` sniffs the content), and refuse apps, programs, and location
// files. Paths here have no line breaks, so a file name can't fake the type line.
async function assertSafeGioContentType(
  targetPath: string,
  runtime: Runtime,
): Promise<void> {
  const { stdout } = await runtime
    .execFile(
      "gio",
      ["info", "-a", "standard::content-type", "--", targetPath],
      // gio translates its headings, never the attribute names.
      { env: { ...runtime.env, LANGUAGE: "C", LC_ALL: "C" } },
    )
    .catch(() => ({ stdout: "" }));
  const type = /^\s+standard::content-type:\s*(\S+)\s*$/mu.exec(stdout)?.[1];
  if (type === undefined) {
    fail(
      "path_not_openable",
      `Can't open ${path.basename(targetPath)}: can't tell what kind of file it is.`,
    );
  }
  if (
    LINUX_LAUNCHABLE_TYPES.has(type.toLowerCase()) ||
    type.toLowerCase().startsWith("application/vnd.flatpak")
  ) {
    fail(
      "path_not_openable",
      `Can't open ${path.basename(targetPath)}: it's an app, a program, or a location file.`,
    );
  }
}

export async function defaultAppInvocation(
  existing: ExistingPath,
  runtime: Runtime,
): Promise<Invocation> {
  const opener =
    (await defaultOpener(runtime)) ??
    fail("target_unavailable", "Default app opener is unavailable");
  // Folders open in the file manager, so their names don't matter (`next.js/` is a folder).
  if (existing.type === "file") {
    const check =
      opener.file === "wslview"
        ? (targetPath: string) =>
            assertSafeWindowsDefaultOpenPath(targetPath, runtime.env)
        : assertSafeLinuxDefaultOpenPath;
    check(existing.path);
    let real: string;
    try {
      real = await fs.realpath(existing.path);
    } catch {
      fail(
        "path_not_found",
        `Open target path does not exist: ${existing.path}`,
      );
    }
    if (real !== existing.path) {
      check(real);
    }
    if (opener.file === "gio") {
      await assertSafeGioContentType(existing.path, runtime);
    }
  }
  return {
    file: opener.file,
    args: [...opener.args, existing.path],
    env: runtime.env,
  };
}

export async function fileManagerOpener(runtime: Runtime) {
  if (runtime.platform !== "linux") return null;
  return firstExecutable(
    isWsl(runtime) ? ["explorer.exe", "xdg-open"] : ["xdg-open"],
    runtime,
  );
}

export async function terminalEmulator(runtime: Runtime) {
  return runtime.platform === "linux"
    ? firstExecutable(TERMINALS, runtime)
    : null;
}

export async function listLinuxTargets(
  runtime: Runtime,
): Promise<WorkspaceOpenTarget[]> {
  const targets: WorkspaceOpenTarget[] = [];
  if (await defaultOpener(runtime)) {
    targets.push({
      id: "default-app",
      label: "Default App",
      kind: "default-app",
      icon: { kind: "symbol", name: "default-app" },
      capabilities: BASIC,
    });
  }
  if (await fileManagerOpener(runtime)) {
    targets.push({
      id: "file-manager",
      label: "File Manager",
      kind: "file-manager",
      icon: { kind: "symbol", name: "file-manager" },
      capabilities: BASIC,
    });
  }
  if ((await terminalEmulator(runtime)) !== null) {
    targets.push({
      id: "terminal",
      label: "Terminal",
      kind: "terminal",
      icon: { kind: "symbol", name: "terminal" },
      capabilities: FULL,
    });
  }
  for (const app of await listDesktopApps(runtime)) {
    targets.push({
      id: `${DESKTOP_PREFIX}${app.id}`,
      label: app.label,
      kind: "native-app",
      icon: { kind: "symbol", name: "app" },
      capabilities: BASIC,
    });
  }
  return targets;
}

function parseDesktopFile(file: string, content: string): DesktopApp | null {
  const fields = new Map<string, string>();
  let inEntry = false;
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inEntry = line === "[Desktop Entry]";
      continue;
    }
    const separator = line.indexOf("=");
    if (inEntry && separator > 0) {
      fields.set(
        line.slice(0, separator).trim(),
        line.slice(separator + 1).trim(),
      );
    }
  }
  const label = fields.get("Name");
  const exec = fields.get("Exec");
  const categories = fields.get("Categories")?.split(";") ?? [];
  if (
    fields.get("Type") !== "Application" ||
    fields.get("Hidden") === "true" ||
    fields.get("NoDisplay") === "true" ||
    !label ||
    !exec ||
    !categories.some((category) => WORKSPACE_CATEGORIES.includes(category))
  ) {
    return null;
  }
  return { id: path.basename(file, ".desktop"), file, exec, label };
}

async function listDesktopApps(runtime: Runtime): Promise<DesktopApp[]> {
  const apps: DesktopApp[] = [];
  for (const directory of runtime.desktopFileDirectories ?? []) {
    const entries = await fs
      .readdir(directory, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".desktop")) continue;
      const file = path.join(directory, entry.name);
      if (apps.some((app) => app.id === path.basename(file, ".desktop")))
        continue;
      const content = await fs.readFile(file, "utf8").catch(() => null);
      const app = content === null ? null : parseDesktopFile(file, content);
      if (app !== null) apps.push(app);
    }
  }
  return apps.sort((a, b) => a.label.localeCompare(b.label));
}

function splitDesktopExec(exec: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaping = false;
  for (const char of exec) {
    if (escaping) {
      current += char;
      escaping = false;
    } else if (char === "\\") {
      escaping = true;
    } else if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/u.test(char)) {
      if (current.length > 0) tokens.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (escaping) current += "\\";
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export async function desktopAppInvocation(
  id: string,
  existing: ExistingPath,
  runtime: Runtime,
): Promise<Invocation> {
  const app =
    (await listDesktopApps(runtime)).find((candidate) => candidate.id === id) ??
    fail("target_unavailable", `Workspace open target is unavailable: ${id}`);
  let usedPath = false;
  const tokens = splitDesktopExec(app.exec)
    .map((token) =>
      token.replaceAll(/%[a-zA-Z%]/gu, (code) => {
        if (code === "%%") return "%";
        if (["%f", "%F", "%u", "%U"].includes(code)) {
          usedPath = true;
          return existing.path;
        }
        if (code === "%c") return app.label;
        return code === "%k" ? app.file : "";
      }),
    )
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    fail(
      "target_unavailable",
      `Desktop app opener is unavailable: ${app.label}`,
    );
  }
  if (!usedPath) tokens.push(existing.path);
  return { file: tokens[0]!, args: tokens.slice(1), env: runtime.env };
}

const terminalArgs = (exe: string, args: string[]) =>
  exe === "gnome-terminal" ? ["--", ...args] : ["-e", ...args];

export async function terminalInvocation(
  existing: ExistingPath,
  at: Location,
  runtime: Runtime,
): Promise<Invocation> {
  const exe =
    (await terminalEmulator(runtime)) ??
    fail("target_unavailable", "Terminal opener is unavailable");
  return {
    file: exe,
    args: terminalArgs(exe, localShellArgs({ ...at, path: existing.path })),
    env: runtime.env,
  };
}

export async function terminalSshInvocation(
  request: SshRequest,
  runtime: Runtime,
): Promise<Invocation> {
  const exe = await terminalEmulator(runtime);
  if (exe === null || !(await hasExecutable("ssh", runtime))) {
    fail("target_unavailable", "Terminal remote SSH opener is unavailable");
  }
  if (runtime.platform !== "linux") {
    fail(
      "remote_target_unsupported",
      "Terminal remote SSH opener is unsupported on this platform",
    );
  }
  return {
    file: exe,
    args: terminalArgs(exe, remoteSshArgs(request)),
    env: runtime.env,
  };
}
