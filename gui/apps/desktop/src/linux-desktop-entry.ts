import fs from "node:fs/promises";
import { dirname, join } from "node:path";

export type LinuxDesktopEntryResult =
  | { kind: "created" | "updated" | "unchanged"; entryPath: string }
  | { kind: "skipped"; reason: "invalid-desktop-name" };

interface EnsureLinuxDesktopEntryArgs {
  appImagePath: string;
  applicationName: string;
  dataHome: string;
  desktopName: string;
  iconPath: string;
}

function quoteExecArgument(value: string): string {
  const quoted = value.replace(/["`$\\]/g, "\\$&");
  return `"${quoted.replace(/\\/g, "\\\\").replace(/%/g, "%%")}"`;
}

async function writeIfChanged(
  path: string,
  content: string | Buffer,
): Promise<"created" | "updated" | "unchanged"> {
  const current = await fs.readFile(path).catch(() => null);
  if (current?.equals(Buffer.from(content))) return "unchanged";
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, content);
  return current === null ? "created" : "updated";
}

const VALID_DESKTOP_NAME = /^[A-Za-z0-9._-]+\.desktop$/;
const DEFAULT_LINUX_DESKTOP_NAME = "dev.cloudroom.gui.desktop";

export async function ensureLinuxDesktopEntry(
  args: EnsureLinuxDesktopEntryArgs,
): Promise<LinuxDesktopEntryResult> {
  if (!VALID_DESKTOP_NAME.test(args.desktopName)) {
    return { kind: "skipped", reason: "invalid-desktop-name" };
  }
  const appId = args.desktopName.slice(0, -".desktop".length);
  const iconTarget = join(args.dataHome, "icons", `${appId}.png`);
  const entryPath = join(args.dataHome, "applications", args.desktopName);

  await writeIfChanged(iconTarget, await fs.readFile(args.iconPath));
  const entry = [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${args.applicationName}`,
    `Exec=${quoteExecArgument(args.appImagePath)} %U`,
    `Icon=${iconTarget}`,
    "Terminal=false",
    "Categories=Development;",
    `StartupWMClass=${appId}`,
    "MimeType=x-scheme-handler/cloudroom;",
    "",
  ].join("\n");
  return { kind: await writeIfChanged(entryPath, entry), entryPath };
}

export async function setLinuxAutostartEntry(args: {
  appImagePath: string;
  applicationName: string;
  configHome: string;
  dataHome: string;
  desktopName?: string;
  enabled: boolean;
}): Promise<void> {
  const name = VALID_DESKTOP_NAME.test(args.desktopName?.trim() ?? "")
    ? args.desktopName!.trim()
    : DEFAULT_LINUX_DESKTOP_NAME;
  const entryPath = join(args.configHome, "autostart", name);
  if (!args.enabled) {
    await fs.rm(entryPath, { force: true });
    return;
  }
  const iconTarget = join(args.dataHome, "icons", `${name.slice(0, -".desktop".length)}.png`);
  const entry = `[Desktop Entry]\nType=Application\nName=${args.applicationName}\nExec=${quoteExecArgument(args.appImagePath)}\nIcon=${iconTarget}\nTerminal=false\nCategories=Development;\nX-GNOME-Autostart-enabled=true\n`;
  await writeIfChanged(entryPath, entry);
}
