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
  for (const suffix of ["UserChoiceLatest\\ProgId", "UserChoiceLatest", "UserChoice"]) {
    try {
      const { stdout } = await run("reg", ["query", `${base}${suffix}`, "/v", "ProgId"], {
        timeout: 5_000,
        windowsHide: true,
      });
      const progId = /ProgId\s+REG_\w+\s+(.+)/i.exec(stdout)?.[1]?.trim();
      if (!progId) continue;
      const lower = progId.toLowerCase();
      const name = lower.startsWith("firefox")
        ? "Firefox"
        : lower.startsWith("opera")
          ? "Opera"
          : lower.startsWith("vivaldi")
            ? "Vivaldi"
            : progId.split(".", 1)[0] || null;
      return { bundleId: matchWindowsBundleId(progId) ?? progId, name, executablePath: null };
    } catch {
      continue;
    }
  }
  return null;
}

export async function openWindowsBrowserInspectPage(status: BrowserControlStatus): Promise<void> {
  const entry = status.supported && status.bundleId ? WINDOWS_BROWSERS[status.bundleId] : null;
  if (!entry) return;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]) {
    if (!root) continue;
    const exe = join(root, entry.exe);
    if (!(await access(exe, constants.F_OK).then(() => true, () => false))) continue;
    const child = spawn(exe, [status.inspectUrl], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.on("error", () => {});
    child.unref();
    return;
  }
}
