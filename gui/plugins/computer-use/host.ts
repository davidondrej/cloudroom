import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, openSync } from "node:fs";
import {
  access,
  constants,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
  type ExperimentalHostWorkerLease,
} from "@cloudroom/plugin-sdk/host";
import { z } from "zod";
import { APP_CONTROL_STEPS, hostContract, type AppIdentity, type HostStatus } from "./contract.js";
import { inspectBrowserControl, openBrowserInspectPage } from "./browser-control.js";
import { DRIVER, SESSION_TOOLS, assetFor, parseDriverJson, withoutFilteredSince } from "./driver.js";
import { createWindowsHostEntry } from "./host-windows.js";
import { notePixelClicks, pixelApps, withScreenText } from "./screen-text.js";
import { endRead, refusalSchema } from "./steps.js";

const run = promisify(execFile);
const IDLE_STOP_MS = 2 * 60_000;

type Paths = ExperimentalHostRpcContext["experimental_paths"];

// GNOME on Wayland hides app windows from Cua until its WinRects extension is on.
function isGnomeWayland() {
  return (
    process.platform === "linux" &&
    process.env.XDG_SESSION_TYPE === "wayland" &&
    /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")
  );
}

// Cua blocks WinRects on GNOME Shells its metadata doesn't list (50+ crashed sessions), so offer it
// only on a Shell that metadata lists. Not installed: install first. Installed without metadata: unknown.
export function unsupportedGnomeHint(shellVersion: string, metadata: string | null, installed: boolean) {
  if (!installed)
    return `GNOME on Wayland may hide app windows from Cua. Whether its "cua WinRects" helper supports this GNOME Shell is unknown until the driver is installed: run \`room-cli computer-use tools\` once to install it, then check \`status\` again.`;
  let supported: unknown;
  try {
    supported = metadata && JSON.parse(metadata)["shell-version"];
  } catch {}
  if (!Array.isArray(supported))
    return `Cua's "cua WinRects" helper metadata is missing, so whether it supports this GNOME Shell is unknown and app windows may be hidden. Don't install or enable it.`;
  const major = /GNOME Shell (\d+)/.exec(shellVersion)?.[1];
  if (major && supported.includes(major)) return null;
  return `Cua's "cua WinRects" helper supports only GNOME Shell ${supported.join(", ")}, and this is GNOME Shell ${major ?? "of unknown version"}, so app windows may be hidden and window capture limited. Don't install or enable it: Cua blocks it on newer GNOME after it crashed desktop sessions.`;
}

// Since Cua 0.87 the Mac download has no cua-launch-helper, so apps the driver launches inherit this env too (Cua
// still sets their HOME, PATH and TMPDIR). Never put a secret in it.
export function driverEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    CUA_DRIVER_RS_UPDATE_CHECK: "false",
  };
  // The driver reads the desktop name to avoid claiming a screen reader on GNOME, which starts Orca.
  const keys = ["DISPLAY", "WAYLAND_DISPLAY", "CUA_DRIVER_RS_ENABLE_WAYLAND", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "TMPDIR"];
  for (const key of [...keys, "XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION"])
    if (process.env[key]) env[key] = process.env[key];
  return env;
}

// The driver's socket has no login: any process that can see it can connect, even from a folder it can't write. So on
// Linux it goes in the daemon's private folder, which agent sandboxes can't see. macOS keeps the OS temp folder until
// the move is checked on a real Mac (#6145).
export function driverSocketRoot(
  paths: Paths,
  platform = process.platform,
): string {
  if (platform === "darwin") return tmpdir();
  if (!paths.privateTempDir)
    throw new Error(
      "Cua Driver did not start: this Cloudroom is too old to give it a private folder. Update Cloudroom on this computer.",
    );
  return paths.privateTempDir;
}

// HOME is private, so X11 needs XAUTHORITY for its cookie (#2450). But a set XAUTHORITY stops
// the driver finding the cookie itself, so pass it only if the local X server accepts its cookie.
export function workingXauthority(display = process.env.DISPLAY, file = process.env.XAUTHORITY, socketDir = "/tmp/.X11-unix") {
  return new Promise<string | undefined>((resolve) => {
    let socket: Socket | undefined;
    let settled = false;
    const done = (ok: boolean) => {
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(ok ? file : undefined);
    };
    const timer = setTimeout(() => done(false), 2_000);
    const number = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display ?? "")?.[1];
    void (async () => {
      const cookie = number && file ? await readCookie(file, number) : undefined;
      if (!cookie || settled) return done(false);
      const name = Buffer.from("MIT-MAGIC-COOKIE-1");
      const setup = Buffer.alloc(12 + 20 + cookie.length + (-cookie.length & 3));
      setup.write("l");
      setup.writeUInt16LE(11, 2);
      setup.writeUInt16LE(name.length, 6);
      setup.writeUInt16LE(cookie.length, 8);
      name.copy(setup, 12);
      cookie.copy(setup, 32);
      socket = connect(join(socketDir, `X${number}`));
      socket.once("connect", () => socket?.write(setup));
      socket.once("data", (reply) => done(reply[0] === 1));
      for (const event of ["error", "end", "close"]) socket.once(event, () => done(false));
    })().catch(() => done(false));
  });
}

// The cookie the X client would pick, or nothing if the file is not a small, fully valid Xauthority file.
async function readCookie(file: string, number: string) {
  if (!(await stat(file)).isFile()) return undefined;
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  let data: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 64 * 1024) return undefined;
    data = await handle.readFile();
  } finally {
    await handle.close();
  }
  // Entries: a 2-byte family, then address, display number, auth name and cookie, each length-prefixed.
  let at = 0;
  const field = () => {
    const end = at + 2 + data.readUInt16BE(at);
    if (end > data.length) throw new RangeError("truncated Xauthority entry");
    const value = data.subarray(at + 2, end);
    at = end;
    return value;
  };
  let cookie: Buffer | undefined;
  while (at < data.length) {
    const family = data.readUInt16BE(at);
    at += 2;
    const [address, entryNumber, name, value] = [field(), field(), field(), field()];
    const host = family === 0xffff || (family === 256 && address.toString() === hostname());
    if (!cookie && host && [number, ""].includes(entryNumber.toString()) && name.toString() === "MIT-MAGIC-COOKIE-1")
      cookie = value;
  }
  return cookie;
}

async function exists(path: string) {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function sha256(path: string) {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

// GitHub's release download sometimes answers 5xx for a while (#1242). Other 4xx answers are final.
async function download(url: string, archive: string, signal: AbortSignal, delays: number[]) {
  let failure = "";
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt) await sleep(delays[attempt - 1], undefined, { signal });
    let status = 0;
    try {
      const response = await fetch(url, { signal });
      if (response.ok && response.body)
        return await pipeline(Readable.fromWeb(response.body as never), createWriteStream(archive));
      status = response.status;
    } catch (error) {
      // Network failures are TypeErrors; local file errors (ENOSPC, EACCES...) carry a syscall.
      if (signal.aborted || (error as NodeJS.ErrnoException).syscall) throw error;
    }
    failure = status ? `HTTP ${status}` : "network error";
    if (status && status < 500 && status !== 408 && status !== 429)
      throw new Error(`Cua Driver download failed (${failure})`);
  }
  throw new Error(
    `Cua Driver download failed (${failure}) after ${delays.length + 1} tries. GitHub's download server is having trouble; nothing was installed. Try again in a few minutes.`,
  );
}

export async function pruneOldVersions(dir: string) {
  const parent = dirname(dir);
  const current = basename(dir);
  const entries = await readdir(parent).catch(() => []);
  await Promise.all(
    entries
      .filter((name) => name !== current && !name.startsWith(".install-"))
      .map((name) => rm(join(parent, name), { recursive: true, force: true }).catch(() => {})),
  );
}

export async function install(dir: string, signal: AbortSignal, delays = [2_000, 5_000, 15_000]) {
  const asset = assetFor(process.platform, process.arch);
  if (!asset) throw new Error(`Computer use is not available on ${process.platform}-${process.arch}`);
  await mkdir(join(dir, ".."), { recursive: true });
  const stage = await mkdtemp(join(dir, "..", ".install-"));
  try {
    const archive = join(stage, "driver.tar.gz");
    await download(`${DRIVER.releaseUrl}/${asset.file}`, archive, signal, delays);
    if ((await sha256(archive)) !== asset.sha256)
      throw new Error("Cua Driver download failed its checksum; nothing was installed");
    const extra = process.platform === "linux" ? ["wayland-helper"] : [];
    await run("tar", ["-xzf", archive, "-C", stage, "cua-driver", ...extra], { signal });
    const binary = join(stage, "cua-driver");
    if (process.platform === "darwin") {
      await run("/usr/bin/codesign", ["--verify", "--strict", binary], { signal });
      const { stderr } = await run("/usr/bin/codesign", ["-dv", binary], { signal });
      if (!stderr.includes(`TeamIdentifier=${DRIVER.macTeamId}`))
        throw new Error("Cua Driver is not signed by Cua AI; nothing was installed");
    }
    const { stdout } = await run(binary, ["--version"], { signal, env: driverEnv(stage) });
    if (stdout.trim() !== `cua-driver ${DRIVER.version}`)
      throw new Error(`Unexpected Cua Driver version: ${stdout.trim()}`);
    await rm(archive);
    await writeFile(join(stage, "verified.json"), JSON.stringify({ sha256: await sha256(binary) }));
    await rm(dir, { recursive: true, force: true });
    await rename(stage, dir);
    await pruneOldVersions(dir);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function osascript(
  script: string,
  env?: NodeJS.ProcessEnv,
  options?: { timeout?: number; signal?: AbortSignal },
) {
  const { stdout } = await run(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script],
    {
      timeout: options?.timeout ?? 15_000,
      env,
      signal: options?.signal,
    },
  );
  return stdout.trim();
}

// Cua Driver finds a launch_app name only as <name>.app in these folders (apps/mod.rs
// locate_by_name; its other two are under its private HOME). A bundle_id goes to LaunchServices.
const APP_ROOTS = [
  "/Applications",
  "/System/Applications",
  "/System/Applications/Utilities",
  "/Applications/Utilities",
];

// The app macOS knows by this bundle ID, or else by this name (as AppleScript finds it), so apps
// nested in another app, such as Simulator in Xcode, resolve too. Null when macOS doesn't know it.
async function resolveApp(ref: string): Promise<AppIdentity | null> {
  const app = JSON.parse(
    await osascript(`ObjC.import("AppKit");
(() => {
  const ws = $.NSWorkspace.sharedWorkspace, ref = ${JSON.stringify(ref)};
  const urlFor = (id) => { const u = ws.URLForApplicationWithBundleIdentifier(id); return u && !u.isNil() ? u : null; };
  let url = urlFor(ref);
  if (!url) try { url = urlFor(Application(ref).id()); } catch (e) {}
  const bundle = url && $.NSBundle.bundleWithURL(url);
  if (!bundle || bundle.isNil() || bundle.bundleIdentifier.isNil()) return "{}";
  const name = $.NSFileManager.defaultManager.displayNameAtPath(url.path).js.replace(/\\.app$/, "");
  return JSON.stringify({ key: bundle.bundleIdentifier.js, name });
})()`),
  ) as Partial<AppIdentity>;
  return app.key ? { key: app.key, name: app.name || app.key } : null;
}

// The app's own icon as an 88px PNG data URL, for the approval card. Null when macOS doesn't know the app.
async function appIcon(key: string): Promise<string | null> {
  const png = await osascript(
    `ObjC.import("AppKit");
(() => {
  const ws = $.NSWorkspace.sharedWorkspace, url = ws.URLForApplicationWithBundleIdentifier(${JSON.stringify(key)});
  if (!url || url.isNil()) return "";
  const px = 88, rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, px, px, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  ws.iconForFile(url.path).drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, px, px), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  return rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0).js;
})()`,
    undefined,
    { timeout: 5_000 },
  );
  return png ? `data:image/png;base64,${png}` : null;
}

// A name the driver can't find (#975) goes to it as the bundle ID macOS knows. Paths stay (#914).
async function withBundleId(args: Record<string, unknown>) {
  const name = args.name;
  if (process.platform !== "darwin" || typeof args.bundle_id === "string")
    return;
  if (typeof name !== "string" || !name || name.includes("/")) return;
  const file = name.endsWith(".app") ? name : `${name}.app`;
  const roots = APP_ROOTS.map((root) => exists(join(root, file)));
  if ((await Promise.all(roots)).some(Boolean)) return;
  const app = await resolveApp(name);
  if (app) args.bundle_id = app.key;
}

// Cua Driver's own cold launch (platform-macos apps/nsworkspace.rs, tools/launch_app.rs):
// NSWorkspace in the background with an `oapp` event so the app opens its window, then the
// prior frontmost app gets focus back whenever the new app takes it (registered + 1.5 s).
function launchScript(app: string, byName: boolean) {
  return `ObjC.import("AppKit");
(() => {
  const ws = $.NSWorkspace.sharedWorkspace, ref = ${JSON.stringify(app)};
  const trimmed = ref.replace(/\\/+$/, "");
  const file = trimmed.endsWith(".app") ? trimmed : trimmed + ".app";
  const roots = ${JSON.stringify(APP_ROOTS)};
  const hasSlash = ${byName} && trimmed.includes("/");
  const path = hasSlash
    ? (trimmed.startsWith("/") && trimmed.endsWith(".app") && $.NSFileManager.defaultManager.fileExistsAtPath(trimmed) ? trimmed : undefined)
    : ${byName}
      ? roots.map((root) => root + "/" + file).find((p) => $.NSFileManager.defaultManager.fileExistsAtPath(p))
      : undefined;
  const url = path ? $.NSURL.fileURLWithPath(path) : hasSlash ? null : ws.URLForApplicationWithBundleIdentifier(ref);
  const bundle = url && !url.isNil() ? $.NSBundle.bundleWithURL(url) : null;
  const bid = bundle && !bundle.isNil() && bundle.bundleIdentifier && !bundle.bundleIdentifier.isNil() ? bundle.bundleIdentifier.js : "";
  if (!url || url.isNil() || !bid) return "not_found";
  if (bid === "com.trycua.driver" || bid === "com.trycua.driver.local") return "protected";
  const live = () => {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bid);
    if (!apps || apps.isNil()) return false;
    for (let i = 0; i < apps.count; i++) if (!apps.objectAtIndex(i).isTerminated) return true;
    return false;
  };
  if (live()) return "running";
  // JXA can hand back JS null for a nil result.
  const frontApp = () => { try { const a = ws.frontmostApplication; return a && !a.isNil() ? a : null; } catch (e) { return null; } };
  const idOf = (a) => { try { const b = a && a.bundleIdentifier; return b && !b.isNil() ? b.js : ""; } catch (e) { return ""; } };
  const prior = frontApp();
  const config = $.NSWorkspaceOpenConfiguration.configuration;
  config.setActivates(false);
  config.setAddsToRecentItems(false);
  const target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(bid);
  config.setAppleEvent($.NSAppleEventDescriptor.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(0x61657674, 0x6f617070, target, -1, 0));
  // A null handler aborts osascript when LaunchServices calls it from another thread.
  ws.openApplicationAtURLConfigurationCompletionHandler(url, config, (app, error) => {});
  let up = 0;
  for (const deadline = Date.now() + 10000; Date.now() < (up ? up + 1500 : deadline); ) {
    const next = Date.now() + 50;
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
    if (Date.now() < next) delay((next - Date.now()) / 1000);
    if (prior && idOf(frontApp()) === bid) prior.activateWithOptions(0);
    if (!up && live()) up = Date.now();
  }
  return up && live() ? "launched" : up ? "exited" : "timeout";
})()`;
}

type PrelaunchResult = { ok: true } | { ok: false; message: string };

function prelaunchErrorDetail(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return "cancelled";
  const err = error as {
    killed?: boolean;
    stderr?: string;
    message?: string;
    code?: unknown;
  };
  if (err.killed) return "launcher timed out";
  const stderr = err.stderr?.trim();
  if (stderr) return stderr;
  if (
    error instanceof Error &&
    !error.message.includes("osascript -l JavaScript")
  )
    return error.message;
  return typeof err.code === "number"
    ? `launcher exited with code ${err.code}`
    : "launcher failed";
}

// The host starts a closed app first the driver's way, but with the user's own HOME, and
// confirms it is running; the driver's launch_app then attaches (#942). If prelaunch fails or
// cannot confirm the app is running, return an error instead of an unconfirmed driver launch
// (#2745). Inspector ports, new instances and extra arguments need the driver's own launch.
// Before Cua 0.73.1 that launch gave apps the driver's private HOME; since 0.73.1 it builds
// their environment from the user's account record (HOME, USER, SHELL), a fixed system PATH,
// and macOS's per-user TMPDIR, never the driver's own environment.
// Never pass process.env: it has ELECTRON_RUN_AS_NODE, which breaks Electron apps.
async function openWithUserHome(
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PrelaunchResult> {
  const byName = typeof args.bundle_id !== "string";
  const app = byName ? args.name : args.bundle_id;
  const extra = args.additional_arguments;
  const hasInspectorPort =
    typeof args.webkit_inspector_port === "number" &&
    Number.isInteger(args.webkit_inspector_port) &&
    args.webkit_inspector_port >= 0;
  if (
    process.platform !== "darwin" ||
    typeof app !== "string" ||
    !app ||
    hasInspectorPort ||
    args.creates_new_application_instance === true ||
    (Array.isArray(extra) && extra.some((arg) => typeof arg === "string"))
  )
    return { ok: true };
  let outcome: string;
  try {
    outcome = await osascript(launchScript(app, byName), driverEnv(homedir()), {
      timeout: 20_000,
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      message: `Could not confirm "${app}" started with your home folder (${prelaunchErrorDetail(error, signal)}).`,
    };
  }
  if (outcome === "running" || outcome === "launched") return { ok: true };
  if (outcome === "timeout") {
    return {
      ok: false,
      message: `Timed out waiting for "${app}" to start with your home folder.`,
    };
  }
  if (outcome === "exited") {
    return {
      ok: false,
      message: `"${app}" exited before startup could be confirmed with your home folder.`,
    };
  }
  if (outcome === "protected") {
    return {
      ok: false,
      message: `launch_app cannot launch "${app}" because it is a protected Cua Driver bundle.`,
    };
  }
  if (outcome === "not_found" || outcome === "skip") {
    return {
      ok: false,
      message: `Could not locate "${app}" to start it with your home folder.`,
    };
  }
  return {
    ok: false,
    message: `Could not confirm "${app}" started with your home folder (unexpected prelaunch result: ${JSON.stringify(outcome)}).`,
  };
}

// Since macOS 27.3, AXIsProcessTrusted() is true once the user allows even one app. With `targetApp`, also ask about
// all apps ("*"), then that one, where the prompt option lets macOS ask for an app set to Ask First. Older macOS
// ignores the target key and answers like AXIsProcessTrusted().
async function readPermissions(targetApp?: string): Promise<HostStatus["permissions"]> {
  if (process.platform !== "darwin") return { accessibility: null, screenRecording: null };
  const allowed = targetApp
    ? ` && ($.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionTargetBundleIdentifier: "*"})) || $.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true, AXTrustedCheckOptionTargetBundleIdentifier: ${JSON.stringify(targetApp)}})))`
    : "";
  const result = JSON.parse(
    await osascript(
      `ObjC.import("ApplicationServices"); ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); JSON.stringify({accessibility: $.AXIsProcessTrusted()${allowed}, screenRecording: $.CGPreflightScreenCaptureAccess()})`,
    ),
  ) as HostStatus["permissions"];
  return result;
}

// Cua takes "true", " FALSE " and "0" as the boolean or integer its schema wants (coerce_string_scalars).
const scalar = (value: unknown) => {
  const text = typeof value === "string" ? value.trim() : null;
  if (text === null) return value;
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
  return /^[+-]?\d+$/.test(text) ? Number(text) : value;
};

// Cua 0.79 sends an inline image through an 8 MiB slot, so a big screenshot failed with "Frame unavailable": a desktop
// capture (full size by default on Linux and Windows), or a read with max_image_dimension 0. run_steps had acted by then
// and lost its whole report. The driver writes each screenshot to a file instead, as Core does in Cloud.
export async function shotToFile(tool: string, args: Record<string, unknown>, shotsDir: string) {
  const steps = tool === "run_steps";
  const target =
    tool === "get_window_state" || tool === "get_desktop_state"
      ? args
      : steps && args.observe && typeof args.observe === "object"
        ? (args.observe as Record<string, unknown>)
        : null;
  // metadata_only takes no screenshot, and Cua refuses it with screenshot_out_file. A null one still captures.
  if (!target || (tool === "get_desktop_state" && (args.metadata_only === "display" || args.metadata_only === "pointer")))
    return;
  // run_steps reads its end read from a final get_window_state step too. Ours wins over it.
  const read = steps ? endRead(args) : target;
  // The agent's own file gets every screenshot of this read, so none comes inline.
  if (read.screenshot_out_file) return;
  // A file forces a capture, so a read without one stays without one. Since Cua 0.87 a failed step takes none either.
  if ((scalar(read.include_screenshot) ?? !steps) !== true) return;
  await mkdir(shotsDir, { recursive: true, mode: 0o700 });
  const ext = read.screenshot_format === "jpeg" ? "jpg" : "png";
  target.screenshot_out_file = join(shotsDir, `screenshot-${randomUUID().slice(0, 8)}.${ext}`);
}

// Local screenshots go in this plugin's data folder, which agent sandboxes can read but not write. In the OS temp
// folder another thread's agent could replace them, or plant a link that sent the driver's and our writes anywhere
// (#6145). The OS doesn't empty this folder, so at most once an hour the screenshots older than a day go: only files
// with our names, and never through a link, the folder's own included (lstat and unlink don't follow one).
const SHOT_NAME = /^screenshot-[0-9a-f]{8}\.(?:png|jpg)$/;
const prunedAt = new Map<string, number>();
export async function screenshotFolder(dataDir: string) {
  const dir = join(dataDir, "screenshots");
  const now = Date.now();
  if (now - (prunedAt.get(dir) ?? 0) < 60 * 60_000) return dir;
  prunedAt.set(dir, now);
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return dir;
  const names = await readdir(dir).catch(() => []);
  for (const name of names.filter((name) => SHOT_NAME.test(name))) {
    const file = join(dir, name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile() && now - info.mtimeMs > 24 * 60 * 60_000)
      await unlink(file).catch(() => {});
  }
  return dir;
}

const INLINE_SHOT_KEYS = ["screenshot_png_b64", "screenshot_jpeg_b64", "screenshot_jpg_b64"] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export async function saveImages(stdout: string, shotsDir: string) {
  if (!stdout.includes("_b64") && !stdout.includes("screenshot_file_path")) return stdout;
  let parsed: unknown;
  try {
    parsed = parseDriverJson(stdout);
  } catch {
    return stdout;
  }
  if (!isPlainObject(parsed)) return stdout;
  const writes: { file: string; data: Buffer }[] = [];
  let renamed = false;
  // Only convert Cua's own screenshot fields at known locations (top-level and run_steps' observation.state).
  // Tools like browser_cdp return raw untrusted browser JSON under `result`, which must never control paths or files.
  const convert = (obj: Record<string, unknown>): Record<string, unknown> => {
    let changed = false;
    const out: Record<string, unknown> = { ...obj };
    for (const key of INLINE_SHOT_KEYS) {
      const entry = out[key];
      if (typeof entry !== "string") continue;
      const data = Buffer.from(entry, "base64");
      // The bytes decide the extension: Cua 0.73 sends JPEG browser screenshots under `screenshot_png_b64`.
      const jpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
      const ext = !jpeg && key === "screenshot_png_b64" ? "png" : "jpg";
      const file = join(shotsDir, `screenshot-${randomUUID().slice(0, 8)}.${ext}`);
      writes.push({ file, data });
      delete out[key];
      out.screenshot_file = file;
      changed = true;
    }
    if (typeof out.screenshot_file_path === "string") {
      // Rust canonicalizes Windows paths with a verbatim prefix that file links reject. Strip it only for drives.
      out.screenshot_file = out.screenshot_file_path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
      delete out.screenshot_file_path;
      renamed = true;
      changed = true;
    }
    return changed ? out : obj;
  };
  const result = convert(parsed);
  if (isPlainObject(result.observation) && isPlainObject(result.observation.state)) {
    const state = convert(result.observation.state);
    if (state !== result.observation.state) {
      result.observation = { ...result.observation, state };
    }
  }
  if (writes.length === 0) return renamed ? JSON.stringify(result, null, 2) : stdout;
  await mkdir(shotsDir, { recursive: true, mode: 0o700 });
  await Promise.all(writes.map(({ file, data }) => writeFile(file, data, { mode: 0o600 })));
  return JSON.stringify(result, null, 2);
}

// Drivers whose Cloudroom died (parent is now launchd), e.g. from builds that piped stderr.
async function reapOrphans() {
  if (process.platform === "win32") return;
  const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid=,command="]);
  for (const line of stdout.split("\n")) {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (ppid === "1" && command?.includes("/host-data/cua-driver/") && command.includes(" serve --socket "))
      process.kill(Number(pid), "SIGKILL");
  }
}

type DriverCallResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

// Cua Driver's exact bring_to_front checks WindowServer visibility and AX focus, not macOS Space
// membership (#1625), and fails a call whenever any same-app window sits above the target, even an
// untitled 41 px Chrome helper (#1506). Reconcile exact bring_to_front results with an immediate
// list_windows read inside the same host call:
// - Never report activation when list_windows shows the target on another Space (on_current_space:
//   false) or off screen; return a recoverable off-Space or unverified failure instead.
// - When it failed only because untitled <100 px layer-0 helpers of the same app sit above a
//   focused, on-screen target on the current Space, report it as activated.
// Like the driver's own verified result, this is a snapshot: another app's window may sit above
// the target, and focus or the active Space can change after the check.
// Read against wire/activate.rs in Cua 0.88.0. Its refusal fields (code, effect, refusal, hint) stay out of ours.
const exactBringToFrontSchema = z.object({
  path: z.string().nullish(),
  pid: z.number(),
  window_id: z.number(),
  previous_window_id: z.number().nullish(),
  front_window_id: z.number().nullish(),
  unminimized: z.boolean().optional(),
  exact_window_effect: z.object({ verified: z.boolean() }),
  failing_predicates: z.array(z.string()).optional(),
});
const listedWindowsSchema = z.object({
  current_space_id: z.number().nullable().optional(),
  windows: z.array(
    z.object({
      window_id: z.number(),
      pid: z.number(),
      title: z.string(),
      kind: z.string().optional(),
      layer: z.number().optional(),
      z_index: z.number().nullable().optional(),
      is_on_screen: z.boolean().optional(),
      on_current_space: z.boolean().nullable().optional(),
      current_space_id: z.number().nullable().optional(),
      space_ids: z.array(z.number()).nullable().optional(),
      bounds: z.object({ width: z.number(), height: z.number() }),
    }),
  ),
});

export async function reconcileBringToFront(
  tool: string,
  input: Record<string, unknown>,
  result: DriverCallResult,
  listWindows: (pid: number) => Promise<DriverCallResult>,
): Promise<DriverCallResult> {
  if (tool !== "bring_to_front" || typeof input.window_id !== "number") {
    return result;
  }
  try {
    const parsed = exactBringToFrontSchema.parse(JSON.parse(result.stdout));
    if (parsed.pid !== input.pid || parsed.window_id !== input.window_id) {
      return result;
    }
    const { verified } = parsed.exact_window_effect;
    if (verified !== (result.exitCode === 0)) return result;
    const listed = await listWindows(parsed.pid);
    if (listed.exitCode !== 0) return result;
    const { windows, current_space_id } = listedWindowsSchema.parse(
      JSON.parse(listed.stdout),
    );
    const target = windows.find(
      (w) => w.window_id === parsed.window_id && w.pid === parsed.pid,
    );
    const reply = (exitCode: number, facts: Record<string, unknown>) => ({
      ...result,
      exitCode,
      stdout: `${JSON.stringify({ ...parsed, ...facts }, null, 2)}\n`,
    });
    if (target?.on_current_space === false) {
      return reply(1, {
        status: "failed",
        activated: false,
        code: "bring_to_front_window_off_space",
        exact_window_effect: { verified: false, on_current_space: false },
        observed: {
          on_current_space: false,
          is_on_screen: target.is_on_screen,
          current_space_id: target.current_space_id ?? current_space_id ?? null,
          space_ids: target.space_ids ?? null,
        },
        message:
          "bring_to_front: target window is still on another macOS Space (on_current_space=false), so foreground activation is not verified and foreground input may fail or end incomplete. Stay in the background, use browser-harness for Chromium browsers, or ask the user to move the window to the current Space.",
      });
    }
    if (verified) {
      if (target?.is_on_screen !== false) return result;
      return reply(1, {
        status: "failed",
        activated: false,
        code: "bring_to_front_exact_window_unverified",
        exact_window_effect: { verified: false },
        observed: { is_on_screen: false },
        message:
          "bring_to_front: target window is not on screen immediately after activation, so foreground activation is not verified.",
      });
    }
    // Any other failing predicate means its app isn't active, or the window has no focus or didn't keep it.
    if (parsed.failing_predicates?.join() !== "front_in_process_on_display") return result;
    if (
      target?.is_on_screen !== true ||
      (target.layer ?? 0) !== 0 ||
      typeof target.z_index !== "number"
    ) {
      return result;
    }
    const targetZ = target.z_index;
    // Cua skips screen-sharing indicators in this check, so one above the target didn't fail it.
    const above = windows.filter(
      (w) =>
        w.pid === parsed.pid &&
        w.kind !== "window_sharing_indicator" &&
        w.is_on_screen !== false &&
        (w.layer ?? 0) === 0 &&
        typeof w.z_index === "number" &&
        w.z_index > targetZ,
    );
    const helper = (w: (typeof windows)[number]) =>
      !w.title &&
      Math.min(w.bounds.width, w.bounds.height) < 100 &&
      w.on_current_space !== false;
    if (!above.length || !above.every(helper)) return result;
    return reply(0, {
      status: "activated",
      activated: true,
      code: "bring_to_front_exact_window_focused",
    });
  } catch {
    return result;
  }
}

// AppKit and SwiftUI sheet buttons can return an AX error from a press that already closed the
// sheet. Cua Driver notices that itself only when the sheet is a window of its own or its window closed
// too (landed_despite_error, read in 0.88.0). Otherwise it reports a plain failure that invites a second
// Remove (#1633). The host remembers, per window, the last snapshot
// that showed an AXSheet and which of its rows sat under the sheet: from a full tree or an
// elements read with an indexed sheet, kept through later `since` diffs. Only a press on one of
// those rows gets the check; a main-window row of that snapshot can be pressed once the sheet
// closed some other way.
// When it fails with an error the driver itself counts as "may have acted"
// (press_error_may_have_acted), one tree-only read of the same window decides: sheet or window
// gone means "pressed, the sheet closed; confirm the result" (effect unverifiable). Anything else
// stays the driver's failure, and the press is never repeated.
const MAY_HAVE_ACTED = new Set([-25200, -25205, -25206]);
const PRESS_FAILED = /^AXUIElementPerformAction\((AXPress|AXConfirm|AXCancel)\) returned (-\d+)\./;
const TREE_ROW = /^((?: {2})*)- (?:\[(\d+)\] )?(\S+)/;
const DIFF_SHEET = /^([-+~]) (?:\[\d+\] )?AXSheet\b/;
const DIFF_ROW = /^([-+~]) \[(\d+)\] /;

// `rows` are the element indices under an AXSheet in that snapshot. `depth` is the deepest
// AXSheet row's tree depth.
export type SheetWindow = {
  pid: number;
  windowId: number;
  snapshotId: string;
  depth: number;
  rows: number[];
};

const rowSchema = z
  .object({
    role: z.string(),
    depth: z.number().optional(),
    element_index: z.number().optional(),
    parent_index: z.number().optional(),
  })
  .passthrough();
const windowStateSchema = z
  .object({
    pid: z.number(),
    window_id: z.number(),
    snapshot_id: z.string().optional(),
    since: z.string().optional(),
    truncated: z.boolean().optional(),
    degraded: z.boolean().optional(),
    code: z.string().optional(),
    tree_markdown: z.string().optional(),
    tree_diff: z.string().optional(),
    elements: z.array(rowSchema).optional(),
  })
  .passthrough();

type Row = { depth?: number; index?: number; role: string };

function treeRows(tree: string): Row[] {
  return tree.split("\n").flatMap((line) => {
    const match = TREE_ROW.exec(line);
    if (!match) return [];
    const index = match[2] === undefined ? undefined : Number(match[2]);
    return [{ depth: match[1]!.length / 2, index, role: match[3]! }];
  });
}

// The driver walks depth first, so a sheet's rows follow it until the next row at its depth or above.
function sheetRows(tree: Row[]) {
  const rows: number[] = [];
  let depth: number | undefined;
  let open: number | undefined;
  for (const row of tree) {
    if (open !== undefined && (row.depth ?? -1) <= open) open = undefined;
    if (row.role === "AXSheet" && row.depth !== undefined) {
      depth = Math.max(depth ?? 0, row.depth);
      open ??= row.depth;
    } else if (open !== undefined && row.index !== undefined) rows.push(row.index);
  }
  return { rows, depth };
}

// `elements` holds only indexed rows, so depth can't say where a sheet ends. A row counts only if
// its parent_index chain reaches the AXSheet's own index; a parent the read lacks proves nothing.
function sheetElements(elements: z.infer<typeof rowSchema>[]) {
  const byIndex = new Map(elements.map((row) => [row.element_index, row]));
  const up = (row: z.infer<typeof rowSchema>) =>
    row.parent_index === undefined ? undefined : byIndex.get(row.parent_index);
  let depth: number | undefined;
  const rows = elements.flatMap((row) => {
    if (row.role === "AXSheet") {
      if (row.depth !== undefined) depth = Math.max(depth ?? 0, row.depth);
      return [];
    }
    let parent = up(row);
    for (let hops = 0; parent && hops < elements.length; hops++) {
      if (parent.role === "AXSheet") return row.element_index ?? [];
      parent = up(parent);
    }
    return [];
  });
  return { rows, depth };
}

// Update `sheets` from an agent's read of one window: get_window_state, or the end read of run_steps.
export function noteSheetWindow(
  sheets: Map<string, SheetWindow>,
  stdout: string,
) {
  if (sheets.size === 0 && !stdout.includes("AXSheet")) return;
  try {
    const read = parseDriverJson(stdout) as { observation?: { state?: unknown } };
    const state = windowStateSchema.parse(read.observation?.state ?? read);
    if (!state.snapshot_id) return;
    const key = `${state.pid}:${state.window_id}`;
    const prev = sheets.get(key);
    let depth: number | undefined;
    let rows: number[] = [];
    // A query that matched nothing returns an empty tree, which shows no sheet either.
    if (state.tree_markdown !== undefined) {
      ({ rows, depth } = sheetRows(treeRows(state.tree_markdown)));
    } else if (state.tree_diff !== undefined) {
      // Diff rows have no indentation and Cua lists every added row together, so a diff can't
      // show which rows sit under a sheet, even one it opens: it only keeps its base's sheet rows.
      // Rows the diff doesn't list keep their index unless a reindexed: line moves them.
      const lines = state.tree_diff.split("\n");
      const closed = lines.some((line) => DIFF_SHEET.exec(line)?.[1] === "-");
      const listed = lines.flatMap((line) => DIFF_ROW.exec(line)?.[2] ?? []);
      if (
        prev !== undefined &&
        prev.snapshotId === state.since &&
        !closed &&
        !/^reindexed:/m.test(state.tree_diff)
      ) {
        depth = prev.depth;
        rows = prev.rows.filter((row) => !listed.includes(String(row)));
      }
    } else if (state.elements) {
      if (prev?.snapshotId === state.snapshot_id) return;
      // An unindexed sheet sits in `observations`, which can't say what's under it, so the read
      // fails closed.
      ({ rows, depth } = sheetElements(state.elements));
    } else return;
    sheets.delete(key);
    if (depth === undefined || !rows.length) return;
    sheets.set(key, {
      pid: state.pid,
      windowId: state.window_id,
      snapshotId: state.snapshot_id,
      depth,
      rows,
    });
    if (sheets.size > 32) sheets.delete(sheets.keys().next().value!);
  } catch {}
}

export async function reconcileSheetPress(
  tool: string,
  input: Record<string, unknown>,
  result: DriverCallResult,
  sheets: Map<string, SheetWindow>,
  readWindow: (args: Record<string, unknown>) => Promise<DriverCallResult>,
): Promise<DriverCallResult> {
  if (tool !== "click" || result.exitCode === 0) return result;
  let driverError: string;
  try {
    driverError = refusalSchema.parse(parseDriverJson(result.stdout)).refusal.message;
  } catch {
    return result;
  }
  const failed = PRESS_FAILED.exec(driverError);
  if (!failed || !MAY_HAVE_ACTED.has(Number(failed[2]))) return result;
  const token =
    typeof input.element_token === "string" ? /^(.+):(\d+)$/.exec(input.element_token) : null;
  const sheet = [...sheets.values()].find((entry) => entry.snapshotId === token?.[1]);
  if (
    !sheet ||
    !sheet.rows.includes(Number(token?.[2])) ||
    input.pid !== sheet.pid ||
    (input.window_id !== undefined && input.window_id !== sheet.windowId)
  ) {
    return result;
  }
  try {
    // No session label: a read from another session leaves the agent's snapshot tokens valid.
    // full_output skips Cua's since-history store, so this read never becomes the agent's
    // since:"latest" baseline. full_output also walks every app menu, so max_depth stops at the
    // sheet.
    const fresh = await readWindow({
      pid: sheet.pid,
      window_id: sheet.windowId,
      include_screenshot: false,
      full_output: true,
      max_elements: 250,
      max_depth: Math.max(1, sheet.depth),
    });
    const state = windowStateSchema.parse(parseDriverJson(fresh.stdout));
    if (state.pid !== sheet.pid || state.window_id !== sheet.windowId)
      return result;
    const windowGone =
      fresh.exitCode !== 0 && state.code === "window_not_found";
    const rows =
      fresh.exitCode === 0 &&
      state.truncated === false &&
      state.degraded !== true
        ? treeRows(state.tree_markdown ?? "")
        : [];
    const sheetGone =
      rows.some((row) => row.depth === 0 && row.role === "AXWindow") &&
      !rows.some((row) => row.role === "AXSheet");
    if (!windowGone && !sheetGone) return result;
    // The sheet is gone, so no token from its snapshot is in a sheet any more.
    const key = `${sheet.pid}:${sheet.windowId}`;
    if (sheets.get(key) === sheet) sheets.delete(key);
    const closed = {
      effect: "unverifiable",
      code: "ax_press_error_sheet_closed",
      ax_action: failed[1],
      ax_error: Number(failed[2]),
      pid: sheet.pid,
      window_id: sheet.windowId,
      summary: `Pressed ${input.element_token}, and the sheet closed, though the app returned AX error ${failed[2]}. Confirm the result with a fresh get_window_state before acting again. Don't press again.`,
      driver_error: driverError,
    };
    // The driver's error stays in driver_error; Node's "Command failed" stderr would contradict exit 0.
    return {
      ...result,
      exitCode: 0,
      stdout: `${JSON.stringify(closed, null, 2)}\n`,
      stderr: "",
    };
  } catch {
    return result;
  }
}

export function createHostEntry() {
  let daemon: ChildProcess | null = null;
  let socket: string | null = null;
  let starting: Promise<string> | null = null;
  let installing: Promise<void> | null = null;
  let verified = false;
  let lastUsed = 0;
  let installMs: number | null = null;
  let driverExits = 0;
  let lease: ExperimentalHostWorkerLease | null = null;
  let paths: Paths | null = null;
  const sessions = new Set<string>();
  // Sessions ended at a turn's end while another thread kept the driver running.
  const ended = new Set<string>();
  // Windows whose last read showed an AXSheet (#1633). Snapshot IDs restart with the driver.
  const sheets = new Map<string, SheetWindow>();

  const dir = () => join(paths!.dataDir, "cua-driver", DRIVER.version);
  const binary = () => join(dir(), "cua-driver");
  const home = () => join(paths!.dataDir, "home");

  function unsupported(): string | null {
    if (process.platform === "win32") return "Computer use isn't available on Windows yet.";
    if (!assetFor(process.platform, process.arch))
      return `Computer use is not available on ${process.platform}-${process.arch}.`;
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
      return "This Linux machine has no desktop session (DISPLAY is not set).";
    return null;
  }

  async function waylandHint(installed: boolean) {
    if (!paths || !isGnomeWayland()) return null;
    const helper = join(dir(), "wayland-helper");
    const shell = await run("gnome-shell", ["--version"], { timeout: 5_000 }).catch(() => ({ stdout: "" }));
    const metadata = await readFile(join(helper, "winrects@cua", "metadata.json"), "utf8").catch(() => null);
    const unsupported = unsupportedGnomeHint(shell.stdout, metadata, installed);
    if (unsupported) return unsupported;
    const { stdout } = await run("gnome-extensions", ["info", "winrects@cua"], { timeout: 5_000 }).catch(() => ({ stdout: "" }));
    if (/State:\s*(ACTIVE|ENABLED)/.test(stdout)) return null;
    return `GNOME on Wayland hides app windows until the "cua WinRects" GNOME extension is on. With the user's OK, run ${join(helper, "install.sh")} (no sudo needed), then ask them to log out and back in once.`;
  }

  function selfBundleId(): string | null {
    if (process.platform !== "darwin") return null;
    const id = process.env.__CFBundleIdentifier?.trim();
    if (!id || id.toLowerCase() === "com.github.electron") return "dev.cloudroom.gui";
    return id;
  }

  async function status(includeBrowser = false, targetApp?: string): Promise<HostStatus> {
    const reason = unsupported();
    // One install snapshot for both fields, so the hint never contradicts `installed`.
    const installed = paths !== null && (await exists(join(dir(), "verified.json")));
    const [permissions, browserControl, hint, macosVersion] = await Promise.all([
      readPermissions(targetApp).catch(() => ({ accessibility: null, screenRecording: null })),
      includeBrowser ? inspectBrowserControl().catch(() => undefined) : Promise.resolve(undefined),
      waylandHint(installed),
      process.platform === "darwin"
        ? run("/usr/bin/sw_vers", ["-productVersion"]).then(({ stdout }) => stdout.trim() || null, () => null)
        : null,
    ]);
    return {
      platform: process.platform,
      supported: reason === null,
      reason,
      version: DRIVER.version,
      installed,
      running: daemon !== null && daemon.exitCode === null,
      permissions,
      ...(browserControl ? { browserControl } : {}),
      hint,
      selfBundleId: selfBundleId(),
      macosVersion,
    };
  }

  async function ensureInstalled(signal: AbortSignal) {
    if (verified) return;
    const record = join(dir(), "verified.json");
    const helperMissing = isGnomeWayland() && !(await exists(join(dir(), "wayland-helper")));
    if (!helperMissing && (await exists(record))) {
      const expected = (JSON.parse(await readFile(record, "utf8")) as { sha256: string }).sha256;
      if ((await sha256(binary()).catch(() => "")) === expected) {
        verified = true;
        return;
      }
    }
    const started = Date.now();
    installing ??= install(dir(), signal)
      .then(() => {
        installMs = Date.now() - started;
      })
      .finally(() => {
        installing = null;
      });
    await installing;
    verified = true;
  }

  function stopDaemon() {
    const child = daemon;
    child?.kill("SIGTERM");
    setTimeout(() => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 3_000).unref();
    sessions.clear();
    ended.clear();
    sheets.clear();
    pixelApps.clear();
    daemon = null;
    socket = null;
    void lease?.dispose();
    lease = null;
  }

  // Linux allows 107 bytes for a socket path, too few for some data folders. So the driver, its calls and ours reach
  // the private folder through this worker's handle to it, at most about 40 bytes. It stays open until the worker
  // exits, so the address can't come to mean another folder (#6145).
  let privateFolder: { dir: string; fd: number } | null = null;
  function socketAddress(root: string) {
    if (process.platform === "darwin") return root;
    if (privateFolder?.dir !== root)
      privateFolder = {
        dir: root,
        fd: openSync(root, constants.O_RDONLY | constants.O_DIRECTORY),
      };
    return `/proc/${process.pid}/fd/${privateFolder.fd}`;
  }

  async function reachable(path: string) {
    return new Promise<boolean>((resolve) => {
      const client = connect(path);
      client.once("connect", () => {
        client.end();
        resolve(true);
      });
      client.once("error", () => resolve(false));
    });
  }

  async function ensureDaemon(context: ExperimentalHostRpcContext) {
    const reason = unsupported();
    if (reason) throw new Error(reason);
    await ensureInstalled(context.lifecycle.signal);
    lastUsed = Date.now();
    // Concurrent sessions must share one driver and wait until its socket accepts calls.
    if (starting) return starting;
    if (daemon && daemon.exitCode === null && socket) return socket;
    starting = startDaemon(context).finally(() => {
      starting = null;
    });
    return starting;
  }

  async function startDaemon(context: ExperimentalHostRpcContext) {
    await mkdir(home(), { recursive: true });
    const root = driverSocketRoot(paths!);
    const address = socketAddress(root);
    const socketDir = await mkdtemp(join(root, "crcu-"));
    const path = join(address, basename(socketDir), "d.sock");
    const args = ["serve", "--socket", path];
    if (process.platform === "darwin")
      args.push("--embedded", "--host-bundle-id", process.env.__CFBundleIdentifier ?? "dev.cloudroom.gui");
    // stderr must be a file: when Cloudroom dies, the driver logs its shutdown, and a
    // broken stderr pipe kept it running forever (with screen capture on).
    const logFile = join(home(), "driver.log");
    const log = await open(logFile, "w");
    const xauthority = process.platform === "linux" ? await workingXauthority() : undefined;
    const child = spawn(binary(), args, {
      env: { ...driverEnv(home()), ...(xauthority && { XAUTHORITY: xauthority }), CUA_DRIVER_PARENT_LIVENESS_STDIN: "1" },
      stdio: ["pipe", "ignore", log.fd],
    });
    await log.close();
    child.stdin?.on("error", () => {});
    child.once("exit", () => {
      // After stopDaemon too: the driver leaves its lock file there.
      void rm(socketDir, { recursive: true, force: true }).catch(() => {});
      if (daemon !== child) return;
      driverExits++;
      stopDaemon();
    });
    daemon = child;
    socket = path;
    lease ??= context.experimental_retainWorker();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (daemon !== child || child.exitCode !== null) break;
      if (await reachable(path)) return path;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    stopDaemon();
    const tail = (await readFile(logFile, "utf8").catch(() => "")).slice(-2000);
    throw new Error(`Cua Driver did not start. ${tail.trim()}`.trim());
  }

  const timer = setInterval(() => {
    if (daemon && Date.now() - lastUsed > IDLE_STOP_MS) stopDaemon();
  }, 30_000);
  timer.unref();
  void reapOrphans().catch(() => {});

  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      async status(input, context) {
        paths = context.experimental_paths;
        return status(input.includeBrowser === true, input.targetApp);
      },
      async prepare(_input, context) {
        paths = context.experimental_paths;
        if (!unsupported()) await ensureInstalled(context.lifecycle.signal);
        const reported = installMs;
        installMs = null;
        return { ...(await status()), installMs: reported };
      },
      async call(input, context) {
        paths = context.experimental_paths;
        sessions.add(input.session);
        const path = await ensureDaemon(context);
        // A running driver keeps an ended label, and only start_session revives it (#1597).
        if (ended.delete(input.session)) {
          const start = JSON.stringify({ session: input.session });
          const argv = ["call", "--socket", path, "start_session", start];
          const env = driverEnv(home());
          await run(binary(), argv, { env, timeout: 10_000 }).catch(() => {});
        }
        const args = withoutFilteredSince(input.tool, { ...input.args });
        delete args.session;
        if (SESSION_TOOLS.has(input.tool)) args.session = input.session;
        const shotsDir = await screenshotFolder(paths!.dataDir);
        const mac = process.platform === "darwin";
        if (mac) notePixelClicks(input.tool, args);
        if (!input.inline) await shotToFile(input.tool, args, shotsDir);
        if (input.tool === "launch_app") {
          await withBundleId(args).catch(() => {});
          const prelaunch = await openWithUserHome(args, context.signal);
          if (!prelaunch.ok) {
            lastUsed = Date.now();
            const exits = driverExits;
            driverExits = 0;
            return {
              exitCode: 1,
              stdout: `${JSON.stringify({ error: "launch_failed", message: prelaunch.message })}\n`,
              stderr: "",
              driverExits: exits,
            };
          }
        }
        const runTool = (
          tool: string,
          toolArgs: Record<string, unknown>,
          timeout: number,
        ) =>
          run(
            binary(),
            ["call", "--socket", path, tool, JSON.stringify(toolArgs)],
            {
              env: driverEnv(home()),
              timeout,
              maxBuffer: 32 * 1024 * 1024,
              signal: context.signal,
            },
          ).then(
            ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
            (error: {
              code?: unknown;
              stdout?: string;
              stderr?: string;
              message: string;
            }) => ({
              exitCode: typeof error.code === "number" ? error.code : 1,
              stdout: error.stdout ?? "",
              stderr: error.stderr || error.message,
            }),
          );
        const raw = await runTool(input.tool, args, 120_000);
        if (input.tool === "get_window_state" || input.tool === "run_steps")
          noteSheetWindow(sheets, raw.stdout);
        // Spaces and AX focus are macOS's. Since 0.88 Linux answers in the same shape.
        const fronted = mac
          ? await reconcileBringToFront(input.tool, args, raw, (pid) =>
              runTool("list_windows", { pid }, 30_000),
            )
          : raw;
        const result = await reconcileSheetPress(
          input.tool,
          args,
          fronted,
          sheets,
          (state) => runTool("get_window_state", state, 10_000),
        );
        lastUsed = Date.now();
        const exits = driverExits;
        driverExits = 0;
        const reply = mac ? await withScreenText(result.stdout, args) : result.stdout;
        const stdout = input.inline ? reply : await saveImages(reply, shotsDir);
        return { ...result, stdout, driverExits: exits };
      },
      async release({ session }) {
        if (!sessions.delete(session) || !daemon || !socket) return null;
        if (sessions.size === 0) stopDaemon();
        else {
          ended.add(session);
          await run(binary(), ["call", "--socket", socket, "end_session", JSON.stringify({ session })], {
            env: driverEnv(home()),
            timeout: 10_000,
          }).catch(() => {});
        }
        return null;
      },
      async describe(input, context) {
        paths = context.experimental_paths;
        await ensureInstalled(context.lifecycle.signal);
        const args = input.tool ? ["describe", input.tool] : ["list-tools"];
        const { stdout } = await run(binary(), args, { env: driverEnv(home()), timeout: 30_000 });
        return stdout;
      },
      async appForPid({ pid }) {
        if (process.platform === "darwin") {
          const { stdout } = await run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", "-only", "name", String(pid)], {
            timeout: 10_000,
          }).catch(() => ({ stdout: "" }));
          const key = /"CFBundleIdentifier"\s*=\s*"([^"]+)"/.exec(stdout)?.[1];
          const name = /"LSDisplayName"\s*=\s*"([^"]+)"/.exec(stdout)?.[1];
          if (key) return { key, name: name ?? key };
          const app = JSON.parse(
            await osascript(
              `ObjC.import("AppKit");
(() => {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
  if (!app || app.isNil()) return "{}";
  const id = app.bundleIdentifier, name = app.localizedName;
  let key = id && !id.isNil() && id.js;
  if (!key) {
    const url = app.executableURL;
    if (!url || url.isNil()) return "{}";
    key = url.lastPathComponent.js;
  }
  return JSON.stringify({ key, name: name && !name.isNil() ? name.js : key });
})()`,
            ),
          ) as { key?: string; name?: string };
          return app.key ? { key: app.key, name: app.name ?? app.key } : null;
        }
        const name = (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")).trim();
        return name ? { key: name, name } : null;
      },
      async appForName({ name }) {
        if (process.platform !== "darwin") return { key: name, name };
        return resolveApp(name).catch(() => ({ key: name, name }));
      },
      async appIcon({ key }) {
        if (process.platform !== "darwin") return null;
        return appIcon(key).catch(() => null);
      },
      async requestPermission({ kind }, context) {
        paths = context.experimental_paths;
        if (process.platform !== "darwin") return status();
        if (kind === "fullDiskAccess") {
          await run("/usr/bin/open", [
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
          ]).catch(() => {});
          return status(true);
        }
        if (kind === "accessibility")
          await osascript('ObjC.import("ApplicationServices"); $.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true}))');
        else
          await osascript('ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]); $.CGRequestScreenCaptureAccess()');
        // From macOS 27.3 the request shows no prompt, but lists Cloudroom under + as recently requested, and
        // Privacy_Accessibility opens System & App Protection Override.
        const pane = kind === "accessibility" ? "Privacy_Accessibility" : "Privacy_ScreenCapture";
        await run("/usr/bin/open", [`x-apple.systempreferences:com.apple.preference.security?${pane}`]).catch(() => {});
        stopDaemon();
        const next = await status();
        if (next.permissions.accessibility !== false) return next;
        return {
          ...next,
          // #2891: a toggle that looks on can belong to another Cloudroom build, so trust stays false.
          hint: `macOS still doesn't let Cloudroom control apps. Walk the user through this, and recheck with the same computer-use status command you used for setup before you retry.\n${APP_CONTROL_STEPS}`,
        };
      },
      async openBrowserInspect(_input, context) {
        paths = context.experimental_paths;
        const current = await status(true);
        if (current.browserControl) {
          await openBrowserInspectPage(current.browserControl).catch(() => {});
        }
        return current;
      },
      async restart(_input, context) {
        paths = context.experimental_paths;
        stopDaemon();
        return status();
      },
    },
    dispose() {
      clearInterval(timer);
      stopDaemon();
    },
  });
}

export default process.platform === "win32"
  ? createWindowsHostEntry({
      saveImages,
      shotToFile,
      screenshotFolder,
      pruneOldVersions,
    })
  : createHostEntry();
