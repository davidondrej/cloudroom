import { execFile, spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BrowserControlStatus } from "./contract.js";

const run = promisify(execFile);

// Matches browser-harness-windows.ts PROFILES (under %LOCALAPPDATA%).
const WINDOWS_BROWSERS: Record<string, { progId: string; profile: string; exe: string }> = {
  "com.google.chrome": {
    progId: "chromehtml",
    profile: join("Google", "Chrome", "User Data"),
    exe: join("Google", "Chrome", "Application", "chrome.exe"),
  },
  "com.microsoft.edgemac": {
    progId: "msedgehtm",
    profile: join("Microsoft", "Edge", "User Data"),
    exe: join("Microsoft", "Edge", "Application", "msedge.exe"),
  },
  "com.brave.browser": {
    progId: "bravehtml",
    profile: join("BraveSoftware", "Brave-Browser", "User Data"),
    exe: join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  },
  "org.chromium.chromium": {
    progId: "chromiumhtm",
    profile: join("Chromium", "User Data"),
    exe: join("Chromium", "Application", "chrome.exe"),
  },
  "com.vivaldi.vivaldi": {
    progId: "vivaldihtm",
    profile: join("Vivaldi", "User Data"),
    exe: join("Vivaldi", "Application", "vivaldi.exe"),
  },
};

export function windowsProfilePath(bundleId: string, localAppData: string): string | null {
  const entry = WINDOWS_BROWSERS[bundleId];
  return entry && localAppData ? join(localAppData, entry.profile) : null;
}

export function matchWindowsBundleId(idOrProgId: string | null): string | null {
  if (!idOrProgId) return null;
  const prefix = idOrProgId.trim().toLowerCase().split(".", 1)[0];
  for (const [bundleId, entry] of Object.entries(WINDOWS_BROWSERS)) {
    if (bundleId === idOrProgId.toLowerCase() || entry.progId === prefix) return bundleId;
  }
  return null;
}

export async function detectWindowsDefaultBrowser(): Promise<{
  bundleId: string | null;
  name: string | null;
  executablePath: string | null;
} | null> {
  const base = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\";
  const [latestKey, latest, legacy] = await Promise.all(
    ["UserChoiceLatest\\ProgId", "UserChoiceLatest", "UserChoice"].map((key) =>
      readRegistry(base + key, "ProgId"),
    ),
  );
  const newer = latestKey ?? latest;
  let progId = legacy ?? newer;
  // Newer Windows 11 keeps the choice in UserChoiceLatest\ProgId, but uses it only once it sets HashVersion;
  // until then, or after rolling the feature back, UserChoice counts and UserChoiceLatest is a leftover (#4204).
  if (newer && legacy && newer.toLowerCase() !== legacy.toLowerCase()) {
    const sid = await run(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"),
      ["/user", "/fo", "csv", "/nh"],
      {
        timeout: 5_000,
        windowsHide: true,
      },
    ).then(
      ({ stdout }) => /"(S-1-[\d-]+)"/.exec(stdout)?.[1],
      () => undefined,
    );
    const hashVersion = sid
      ? await readRegistry(
          `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\SystemProtectedUserData\\${sid}\\AnyoneRead\\AppDefaults`,
          "HashVersion",
        )
      : null;
    if (Number(hashVersion) > 0) progId = newer;
  }
  if (!progId) return null;
  const lower = progId.toLowerCase();
  const name = lower.startsWith("firefox")
    ? "Firefox"
    : lower.startsWith("opera")
      ? "Opera"
      : lower.startsWith("vivaldi")
        ? "Vivaldi"
        : progId.split(".", 1)[0] || null;
  return {
    bundleId: matchWindowsBundleId(progId) ?? progId,
    name,
    executablePath: null,
  };
}

async function readRegistry(
  key: string,
  value: string,
): Promise<string | null> {
  try {
    const { stdout } = await run("reg", ["query", key, "/v", value], {
      timeout: 5_000,
      windowsHide: true,
    });
    return (
      new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`, "i")
        .exec(stdout)?.[1]
        ?.trim() || null
    );
  } catch {
    return null;
  }
}

// The browser's installed executable, or null. Reads process.env itself: on Windows only it matches the real
// `ProgramFiles` / `ProgramFiles(x86)` names case-insensitively; a copy ({ ...process.env }) misses them.
export async function findWindowsBrowserExe(
  bundleId: string | null,
  env: NodeJS.ProcessEnv = process.env,
  exists = (path: string) =>
    access(path, constants.F_OK).then(
      () => true,
      () => false,
    ),
): Promise<string | null> {
  const entry = bundleId ? WINDOWS_BROWSERS[bundleId] : undefined;
  if (!entry) return null;
  for (const root of [
    env.PROGRAMFILES,
    env["PROGRAMFILES(X86)"],
    env.LOCALAPPDATA,
  ]) {
    if (root && (await exists(join(root, entry.exe))))
      return join(root, entry.exe);
  }
  return null;
}

export async function openWindowsBrowserInspectPage(
  status: BrowserControlStatus,
): Promise<void> {
  const exe = status.supported
    ? await findWindowsBrowserExe(status.bundleId)
    : null;
  if (!exe) return;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [status.inspectUrl], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.on("error", () => {});
  child.unref();
}
