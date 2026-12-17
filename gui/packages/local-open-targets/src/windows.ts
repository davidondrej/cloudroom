import fs from "node:fs/promises";
import path from "node:path";
import type { WorkspaceOpenTarget } from "@cloudroom/host-daemon-contract";
import {
  BASIC,
  fail,
  hasExecutable,
  type ExistingPath,
  type Invocation,
  type WorkspaceOpenTargetRuntime,
} from "./system.js";

interface WindowsOpenArgs {
  env: NodeJS.ProcessEnv | undefined;
  existingPath: ExistingPath;
}

const PATH_VARIABLE = "WORKSPACE_OPEN_TARGET_PATH";
const OPEN_PATH = `$env:${PATH_VARIABLE}`;
const LITERAL_OPEN_PATH = `([WildcardPattern]::Escape(${OPEN_PATH}))`;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const CLSID_SUFFIX =
  /\.\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/iu;

// Extensions Windows ShellExecute / Invoke-Item or common developer runtimes execute, install,
// mount, or dereference as shortcuts/locations instead of opening as a document.
const WINDOWS_LAUNCHABLE_EXTENSIONS = new Set([
  "ade",
  "adp",
  "appimage",
  "appinstaller",
  "application",
  "appref-ms",
  "appx",
  "appxbundle",
  "bash",
  "bat",
  "cdxml",
  "chm",
  "cmd",
  "com",
  "command",
  "cpl",
  "csh",
  "desktop",
  "diagcab",
  "dll",
  "exe",
  "fish",
  "gadget",
  "hlp",
  "hta",
  "ica",
  "img",
  "inf",
  "ins",
  "iso",
  "isp",
  "jar",
  "jnlp",
  "js",
  "jse",
  "ksh",
  "library-ms",
  "lnk",
  "mdb",
  "mde",
  "msc",
  "msh",
  "msh1",
  "msh1xml",
  "msh2",
  "msh2xml",
  "mshxml",
  "msi",
  "msix",
  "msixbundle",
  "msp",
  "mst",
  "msu",
  "ocx",
  "pif",
  "pl",
  "ps1",
  "ps1xml",
  "ps2",
  "ps2xml",
  "psc1",
  "psc2",
  "psd1",
  "psm1",
  "py",
  "pyc",
  "pyo",
  "pyw",
  "pyz",
  "pyzw",
  "rb",
  "rdp",
  "reg",
  "run",
  "scf",
  "scr",
  "sct",
  "search-ms",
  "searchconnector-ms",
  "settingcontent-ms",
  "sh",
  "shb",
  "shs",
  "sys",
  "url",
  "vb",
  "vbe",
  "vbs",
  "vhd",
  "vhdx",
  "vmdk",
  "webloc",
  "website",
  "ws",
  "wsc",
  "wsf",
  "wsh",
  "xnk",
  "zsh",
]);

function windowsBaseName(targetPath: string): string {
  return path.win32.basename(targetPath);
}

function windowsPathExt(env: NodeJS.ProcessEnv | undefined): Set<string> {
  const key = Object.keys(env ?? {}).find(
    (candidate) => candidate.toUpperCase() === "PATHEXT",
  );
  const raw = key === undefined ? undefined : env?.[key];
  if (!raw) return new Set();
  return new Set(
    raw
      .split(";")
      .map((entry) => entry.trim().replace(/^\./u, "").toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}

// Windows strips trailing dots and spaces when opening a file, and treats leading-dot names like
// `.bat` as having that extension.
function windowsEffectiveExtension(name: string): string {
  const trimmed = name.replace(/[. ]+$/u, "");
  const dot = trimmed.lastIndexOf(".");
  return dot < 0 ? "" : trimmed.slice(dot + 1).toLowerCase();
}

function hasAlternateDataStream(targetPath: string): boolean {
  return targetPath.replace(/^[A-Za-z]:/u, "").includes(":");
}

function isWindowsClsidFolderName(name: string): boolean {
  return CLSID_SUFFIX.test(name.replace(/[. ]+$/u, ""));
}

export function assertSafeWindowsDefaultOpenPath(
  targetPath: string,
  env: NodeJS.ProcessEnv | undefined,
): void {
  const name = windowsBaseName(targetPath);
  if (
    CONTROL_CHARACTERS.test(targetPath) ||
    hasAlternateDataStream(targetPath) ||
    isWindowsClsidFolderName(name)
  ) {
    fail(
      "path_not_openable",
      `Can't open ${name}: it's an app, a program, or a location file.`,
    );
  }
  const ext = windowsEffectiveExtension(name);
  if (
    ext !== "" &&
    (WINDOWS_LAUNCHABLE_EXTENSIONS.has(ext) || windowsPathExt(env).has(ext))
  ) {
    fail(
      "path_not_openable",
      `Can't open ${name}: it's an app, a program, or a location file.`,
    );
  }
}

function normalizeWindowsExplorerPath(targetPath: string): string {
  if (targetPath.includes('"') || CONTROL_CHARACTERS.test(targetPath)) {
    fail(
      "path_not_openable",
      `Can't open ${windowsBaseName(targetPath)}: path contains unsupported characters.`,
    );
  }
  const normalized = path.win32.normalize(targetPath);
  const root = path.win32.parse(normalized).root;
  if (normalized === root) return normalized;
  return normalized.replace(/\\+$/u, "") || normalized;
}

// The item Explorer's name sort puts first, skipping hidden names, symlinks, and CLSID folders.
async function firstVisibleItem(folder: string): Promise<string | null> {
  const entries = await fs
    .readdir(folder, { withFileTypes: true })
    .catch(() => []);
  const [first] = entries
    .filter(
      (entry) =>
        (entry.isFile() || entry.isDirectory()) &&
        /^[^.\p{Cc}]\P{Cc}*$/u.test(entry.name) &&
        !entry.name.includes('"') &&
        !isWindowsClsidFolderName(entry.name),
    )
    .map((entry) => entry.name)
    .sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );
  return first === undefined ? null : path.join(folder, first);
}

const hasWindowsTerminal = (runtime: WorkspaceOpenTargetRuntime) =>
  hasExecutable("wt", runtime);

export async function listWindowsTargets(
  runtime: WorkspaceOpenTargetRuntime,
): Promise<WorkspaceOpenTarget[]> {
  const target = (
    id: string,
    label: string,
    kind: "default-app" | "file-manager" | "terminal",
  ): WorkspaceOpenTarget => ({
    id,
    label,
    kind,
    icon: { kind: "symbol", name: kind },
    capabilities: BASIC,
  });
  return [
    target("default-app", "Default App", "default-app"),
    target("file-manager", "File Explorer", "file-manager"),
    target(
      "terminal",
      (await hasWindowsTerminal(runtime)) ? "Windows Terminal" : "PowerShell",
      "terminal",
    ),
  ];
}

function powerShell(
  env: NodeJS.ProcessEnv | undefined,
  openPath: string,
  script: string,
): Invocation {
  const rootKey = Object.keys(env ?? {}).find(
    (key) => key.toUpperCase() === "SYSTEMROOT",
  );
  const systemRoot = rootKey === undefined ? undefined : env?.[rootKey];
  return {
    file: systemRoot
      ? path.win32.join(
          systemRoot,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        )
      : "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: { ...env, [PATH_VARIABLE]: openPath },
  };
}

export const buildWindowsDefaultOpenInvocation = (args: WindowsOpenArgs) => {
  if (args.existingPath.type === "directory") {
    return buildWindowsFileManagerOpenInvocation(args);
  }
  assertSafeWindowsDefaultOpenPath(args.existingPath.path, args.env);
  return powerShell(
    args.env,
    args.existingPath.path,
    `Invoke-Item -LiteralPath ${OPEN_PATH}`,
  );
};

// Asked to open a directory with Invoke-Item, PowerShell invokes ShellExecute: an agent that swaps
// a checked folder for an executable, script, or shortcut while PowerShell starts can run it.
// Explorer's `/select` only selects items and never executes them.
function explorerSelect(targetPath: string) {
  const openPath = normalizeWindowsExplorerPath(targetPath);
  const closingQuote = openPath.endsWith("\\") ? '\\"' : '"';
  return {
    openPath,
    script: `Start-Process -FilePath explorer.exe -ArgumentList ('/select,"' + ${OPEN_PATH} + '${closingQuote}')`,
  };
}

export const buildWindowsFileManagerOpenInvocation = (
  args: WindowsOpenArgs,
) => {
  const { openPath, script } = explorerSelect(args.existingPath.path);
  return powerShell(args.env, openPath, script);
};

// From WSL: powershell.exe comes from WSL's PATH, WSLENV passes it the path variable, and
// -EncodedCommand keeps the script out of WSL's argument quoting.
export function buildWslFileManagerOpenInvocation(
  windowsPath: string,
  env: NodeJS.ProcessEnv | undefined,
): Invocation {
  const { openPath, script } = explorerSelect(windowsPath);
  return {
    file: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    env: {
      ...env,
      [PATH_VARIABLE]: openPath,
      WSLENV: [env?.WSLENV, PATH_VARIABLE].filter(Boolean).join(":"),
    },
  };
}

export const buildWindowsTerminalOpenInvocation = (
  args: WindowsOpenArgs & { terminal: "windows-terminal" | "powershell" },
) =>
  powerShell(
    args.env,
    args.existingPath.type === "file"
      ? path.win32.dirname(args.existingPath.path)
      : args.existingPath.path,
    args.terminal === "windows-terminal"
      ? `Start-Process -FilePath wt.exe -ArgumentList '-d','.' -WorkingDirectory ${LITERAL_OPEN_PATH}`
      : `Start-Process -FilePath powershell.exe -ArgumentList '-NoExit','-NoLogo' -WorkingDirectory ${LITERAL_OPEN_PATH}`,
  );

// The item a file manager selects to show `existing`: a plain folder's first visible item, so the
// folder's contents show, else the item itself (a file, a symlink, an empty or CLSID folder).
export async function itemToSelect(existing: ExistingPath): Promise<string> {
  if (existing.type !== "directory") return existing.path;
  const info = await fs.lstat(existing.path).catch(() => null);
  const plainFolder =
    info !== null &&
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    !isWindowsClsidFolderName(windowsBaseName(existing.path));
  const folder = plainFolder
    ? await fs.realpath(existing.path).catch(() => null)
    : null;
  return (
    (folder !== null ? await firstVisibleItem(folder) : null) ?? existing.path
  );
}

async function windowsFileManagerInvocation(
  existing: ExistingPath,
  runtime: WorkspaceOpenTargetRuntime,
): Promise<Invocation> {
  return buildWindowsFileManagerOpenInvocation({
    env: runtime.env,
    existingPath: { path: await itemToSelect(existing), type: "file" },
  });
}

export async function windowsInvocation(
  targetId: string,
  existing: ExistingPath,
  runtime: WorkspaceOpenTargetRuntime,
): Promise<Invocation | null> {
  const args = { env: runtime.env, existingPath: existing };
  if (targetId === "default-app") {
    if (existing.type === "directory") {
      return windowsFileManagerInvocation(existing, runtime);
    }
    assertSafeWindowsDefaultOpenPath(existing.path, runtime.env);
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
      assertSafeWindowsDefaultOpenPath(real, runtime.env);
    }
    return buildWindowsDefaultOpenInvocation(args);
  }
  if (targetId === "file-manager") {
    return windowsFileManagerInvocation(existing, runtime);
  }
  if (targetId !== "terminal") return null;
  return buildWindowsTerminalOpenInvocation({
    ...args,
    terminal: (await hasWindowsTerminal(runtime))
      ? "windows-terminal"
      : "powershell",
  });
}
