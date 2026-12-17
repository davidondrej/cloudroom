import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  WORKSPACE_OPEN_TARGET_ICON_DATA_URL_MAX_LENGTH,
  type WorkspaceOpenTarget,
} from "@cloudroom/host-daemon-contract";
import { pathExists } from "@cloudroom/process-utils";
import {
  APPS,
  findApp,
  findAppByBundleId,
  findAppByName,
  targetPathFor,
  type App,
} from "./apps.js";
import {
  appTarget,
  canOpenOverSsh,
  findAppPath,
  findBundlePaths,
  isInAppFolder,
  lineInvocation,
  pathInvocation,
  sshInvocation,
} from "./commands.js";
import {
  BASIC,
  fail,
  hasExecutable,
  launch,
  requireOpenablePath,
  type ExistingPath,
  type Invocation,
  type ListWorkspaceOpenTargetsOptions,
  type Location,
  type OpenPathInTargetArgs,
  type WorkspaceOpenTargetRuntime,
} from "./system.js";

type Runtime = WorkspaceOpenTargetRuntime;

const GENERIC_PREFIX = "mac-app:";
const FILE_APP_LIMIT = 5;
// What macOS knows about a name, read from the name alone (argv: its extension, and "file" or
// "directory"). Asked about the item on disk, macOS lets whoever wrote it pick: for `chart.png`
// that links to an app, the app opens itself. A file with no extension counts as plain text.
// `types`: which of TYPE_CHECKS the name's type is. `runners`: the apps macOS lists for Unix
// executables. `UTType` is reached through NSClassFromString: JXA can't import its framework.
const TYPE_CHECKS = [
  "com.apple.application",
  "com.apple.bundle",
  "public.stored-url",
  "public.executable",
  "public.script",
  "public.source-code",
];
const APPS_FOR_NAME_SCRIPT = `
function run(argv) {
  ObjC.import("AppKit");
  const UTType = $.NSClassFromString($("UTType"));
  const workspace = $.NSWorkspace.sharedWorkspace;
  const typeOf = (identifier) => UTType.typeWithIdentifier($(identifier));
  const appOf = (url) => {
    const bundle = $.NSBundle.bundleWithURL(url);
    const bundleId = bundle.isNil() ? null : ObjC.unwrap(bundle.bundleIdentifier);
    return {
      appPath: ObjC.unwrap(url.path),
      bundleId: typeof bundleId === "string" && bundleId !== "" ? bundleId : null,
    };
  };
  const appsOf = (urls) => {
    const apps = [];
    for (let index = 0; index < urls.count; index += 1) {
      apps.push(appOf(urls.objectAtIndex(index)));
    }
    return apps;
  };
  const extension = argv[0];
  const kind = argv[1];
  const type =
    extension === ""
      ? typeOf(kind === "directory" ? "public.folder" : "public.plain-text")
      : UTType.typeWithFilenameExtensionConformingToType(
          $(extension),
          typeOf(kind === "directory" ? "public.directory" : "public.data"),
        );
  const runners = appsOf(
    workspace.URLsForApplicationsToOpenContentType(typeOf("public.unix-executable")),
  );
  if (type === null || type.isNil()) {
    return JSON.stringify({ types: [], defaultApp: null, apps: [], runners });
  }
  const preferred = workspace.URLForApplicationToOpenContentType(type);
  return JSON.stringify({
    types: ${JSON.stringify(TYPE_CHECKS)}.filter((identifier) =>
      type.conformsToType(typeOf(identifier)),
    ),
    defaultApp: preferred.isNil() ? null : appOf(preferred),
    apps: appsOf(workspace.URLsForApplicationsToOpenContentType(type)),
    runners,
  });
}
`;
// Apps that run or install what they open, apart from the terminals in `runners`.
const RUNS_OR_INSTALLS = new Set([
  "com.apple.AutomatorInstaller",
  "com.apple.JarLauncher",
  "com.apple.JavaLauncher",
  "com.apple.installer",
  "com.apple.mcx.ProfileHelper",
  "com.apple.shortcuts",
  "com.apple.systempreferences",
  "org.python.PythonLauncher",
]);
// "folder" only when macOS reads the path as a real folder: no package, no symlink, no error.
const PLAIN_FOLDER_SCRIPT = `
function run(argv) {
  ObjC.import("Foundation");
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const flag = (key) => {
    const value = Ref();
    if (!url.getResourceValueForKeyError(value, key, null)) return null;
    const object = value[0];
    return object === undefined || object === null || object.isNil()
      ? null
      : object.boolValue;
  };
  return flag($.NSURLIsDirectoryKey) === true &&
    flag($.NSURLIsPackageKey) === false &&
    flag($.NSURLIsSymbolicLinkKey) === false
    ? "folder"
    : "other";
}
`;
const nameAppSchema = z
  .object({
    appPath: z.string().min(1),
    bundleId: z.string().min(1).nullable(),
  })
  .strict();
type NameApp = z.infer<typeof nameAppSchema>;
const appsForNameSchema = z
  .object({
    types: z.array(z.string()),
    defaultApp: nameAppSchema.nullable(),
    apps: z.array(nameAppSchema),
    runners: z.array(nameAppSchema),
  })
  .strict();
type AppsForName = z.infer<typeof appsForNameSchema>;

// The extension macOS reads from a name: after its last dot, unless that dot starts the name.
function nameExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1);
}

async function appsForName(
  existing: ExistingPath,
  runtime: Runtime,
): Promise<AppsForName> {
  const result = await runtime.execFile("osascript", [
    "-l",
    "JavaScript",
    "-e",
    APPS_FOR_NAME_SCRIPT,
    "--",
    nameExtension(path.basename(existing.path)),
    existing.type,
  ]);
  return appsForNameSchema.parse(JSON.parse(result.stdout.trim()));
}

// Apps, code bundles, programs that aren't scripts, and location files: opened, they launch.
function isLaunchable({ types }: AppsForName) {
  const is = (identifier: string) => types.includes(identifier);
  return (
    is("com.apple.application") ||
    is("com.apple.bundle") ||
    is("public.stored-url") ||
    (is("public.executable") &&
      !is("public.script") &&
      !is("public.source-code"))
  );
}

// Why a file isn't handed to an app macOS lists for its name, or null when it can be. Terminals
// and installers run or install what they open, whatever its name.
function appProblem(
  app: NameApp,
  { runners }: AppsForName,
  runtime: Runtime,
): string | null {
  const label = path.basename(app.appPath, ".app");
  if (!isInAppFolder(app.appPath, runtime)) {
    return `${label} isn't in an app folder`;
  }
  const runsFiles = runners.some((runner) =>
    runner.bundleId === null
      ? runner.appPath === app.appPath
      : runner.bundleId === app.bundleId,
  );
  return runsFiles ||
    RUNS_OR_INSTALLS.has(app.bundleId ?? "") ||
    findAppByBundleId(app.bundleId ?? "")?.kind === "terminal"
    ? `${label} runs or installs files`
    : null;
}

async function plistValue(appPath: string, key: string, runtime: Runtime) {
  try {
    const result = await runtime.execFile("plutil", [
      "-extract",
      key,
      "raw",
      "-o",
      "-",
      path.join(appPath, "Contents", "Info.plist"),
    ]);
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

async function appIcon(appPath: string, runtime: Runtime) {
  const iconFile = await plistValue(appPath, "CFBundleIconFile", runtime);
  if (iconFile === null) return null;
  const iconPath = path.join(
    appPath,
    "Contents",
    "Resources",
    path.extname(iconFile) === "" ? `${iconFile}.icns` : iconFile,
  );
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "open-target-icon-"));
  try {
    await runtime.execFile("qlmanage", [
      "-t",
      "-s",
      "32",
      "-o",
      tempDir,
      iconPath,
    ]);
    const png = await fs.readFile(
      path.join(tempDir, `${path.basename(iconPath)}.png`),
    );
    const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
    return dataUrl.length > WORKSPACE_OPEN_TARGET_ICON_DATA_URL_MAX_LENGTH
      ? null
      : dataUrl;
  } catch {
    return null;
  } finally {
    await fs.rm(tempDir, { force: true, recursive: true });
  }
}

async function knownTarget(
  app: App,
  runtime: Runtime,
  appPath: string | null,
): Promise<WorkspaceOpenTarget> {
  const icon =
    appPath !== null && app.mac !== undefined && !app.mac.builtIn
      ? await appIcon(appPath, runtime)
      : null;
  const target: WorkspaceOpenTarget = {
    ...appTarget(app),
    icon: icon === null ? app.icon : { kind: "data-url", dataUrl: icon },
  };
  if (app.mac !== undefined && (await canOpenOverSsh(app, runtime))) {
    target.remoteSshCapabilities = app.ssh!.caps;
  }
  return target;
}

async function appsForFile(filePath: string, runtime: Runtime) {
  let found: NameApp[];
  try {
    const lookup = await appsForName(
      await requireOpenablePath(filePath),
      runtime,
    );
    found = isLaunchable(lookup)
      ? []
      : lookup.apps.filter((app) => appProblem(app, lookup, runtime) === null);
  } catch {
    return [];
  }
  const apps: { appPath: string; bundleId: string | null; label: string }[] =
    [];
  const seen = new Set<string>();
  for (const { appPath, bundleId } of found) {
    const key = bundleId === null ? `path:${appPath}` : `bundle:${bundleId}`;
    if (!appPath.endsWith(".app") || seen.has(key)) continue;
    seen.add(key);
    apps.push({
      appPath,
      bundleId,
      label:
        (await plistValue(appPath, "CFBundleDisplayName", runtime)) ??
        (await plistValue(appPath, "CFBundleName", runtime)) ??
        path.basename(appPath, ".app"),
    });
    if (apps.length >= FILE_APP_LIMIT) break;
  }
  return apps;
}

export async function listMacTargets(
  runtime: Runtime,
  options: ListWorkspaceOpenTargetsOptions,
): Promise<WorkspaceOpenTarget[]> {
  const targets: WorkspaceOpenTarget[] = [];
  const add = (target: WorkspaceOpenTarget) => {
    if (!targets.some((existing) => existing.id === target.id)) {
      targets.push(target);
    }
  };
  for (const app of APPS) {
    if (app.mac === undefined || app.mac.builtIn) {
      add(await knownTarget(app, runtime, null));
      continue;
    }
    const appPath = await findAppPath(app, runtime);
    if (appPath !== null) add(await knownTarget(app, runtime, appPath));
  }
  const fileApps =
    options.path === undefined ? [] : await appsForFile(options.path, runtime);
  for (const found of fileApps) {
    const app =
      (found.bundleId === null
        ? undefined
        : findAppByBundleId(found.bundleId)) ?? findAppByName(found.label);
    if (app !== undefined) {
      add(await knownTarget(app, runtime, found.appPath));
    } else if (found.bundleId !== null) {
      const icon = await appIcon(found.appPath, runtime);
      add({
        id: `${GENERIC_PREFIX}${found.bundleId}`,
        label: found.label,
        kind: "native-app",
        icon:
          icon === null
            ? { kind: "symbol", name: "app" }
            : { kind: "data-url", dataUrl: icon },
        capabilities: BASIC,
      });
    }
  }
  return targets;
}

async function isInstalled(app: App, runtime: Runtime) {
  if (app.mac === undefined || app.mac.builtIn) return true;
  for (const bundleId of app.mac.bundleIds) {
    if ((await findBundlePaths(bundleId, runtime)).length > 0) return true;
  }
  return (await findAppPath(app, runtime)) !== null;
}

async function xedPath(app: App, runtime: Runtime) {
  if (await hasExecutable("xed", runtime)) return "xed";
  try {
    const developer = (
      await runtime.execFile("xcode-select", ["-p"])
    ).stdout.trim();
    const selected = path.join(developer, "usr", "bin", "xed");
    if (developer.length > 0 && (await pathExists(selected))) return selected;
  } catch {}
  const appPath = await findAppPath(app, runtime);
  if (appPath === null) return null;
  const bundled = path.join(
    appPath,
    "Contents",
    "Developer",
    "usr",
    "bin",
    "xed",
  );
  return (await pathExists(bundled)) ? bundled : null;
}

async function xcodeProject(existing: ExistingPath) {
  let directory =
    existing.type === "directory" ? existing.path : path.dirname(existing.path);
  let swiftPackage: string | null = null;
  for (;;) {
    const entries = await fs.readdir(directory).catch(() => [] as string[]);
    const container =
      entries.find((entry) => entry.endsWith(".xcworkspace")) ??
      entries.find((entry) => entry.endsWith(".xcodeproj"));
    if (container !== undefined) return path.join(directory, container);
    if (swiftPackage === null && entries.includes("Package.swift")) {
      swiftPackage = directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return swiftPackage;
    directory = parent;
  }
}

async function xcodeInvocation(
  app: App,
  existing: ExistingPath,
  at: Location,
  runtime: Runtime,
): Promise<Invocation | null> {
  const xed = await xedPath(app, runtime);
  if (xed === null) return null;
  const project = await xcodeProject(existing);
  return {
    file: xed,
    args: [
      ...(project === null ? [] : ["--project", project]),
      ...(at.lineNumber === null || existing.type !== "file"
        ? []
        : ["--line", String(at.lineNumber)]),
      existing.path,
    ],
    env: runtime.env,
  };
}

// Asked to open a package (an app, an installer, a document bundle), Finder opens it like a
// double-click, so an app runs. An agent can turn a checked folder into a package before Finder
// acts: it can swap in a symlink or set the folder's package bit. So Finder is only asked to select
// items (`open -R`), which never runs anything. A real folder shows its contents through its first
// visible item. Anything else, or a folder with nothing to select, is selected in its parent.
async function finderInvocation(
  existing: ExistingPath,
  runtime: Runtime,
): Promise<Invocation> {
  const folder =
    existing.type === "directory"
      ? await fs.realpath(existing.path).catch(() => null)
      : null;
  const item =
    folder !== null && (await isPlainFolder(folder, runtime))
      ? await firstVisibleItem(folder)
      : null;
  return { file: "open", args: ["-R", "--", item ?? existing.path] };
}

async function isPlainFolder(folder: string, runtime: Runtime) {
  try {
    const result = await runtime.execFile("osascript", [
      "-l",
      "JavaScript",
      "-e",
      PLAIN_FOLDER_SCRIPT,
      "--",
      folder,
    ]);
    return result.stdout.trim() === "folder";
  } catch {
    return false;
  }
}

// The item Finder's name sort puts first, skipping hidden names and symlinks.
async function firstVisibleItem(folder: string) {
  const entries = await fs
    .readdir(folder, { withFileTypes: true })
    .catch(() => []);
  const [first] = entries
    .filter(
      (entry) =>
        (entry.isFile() || entry.isDirectory()) &&
        /^[^.\p{Cc}]\P{Cc}*$/u.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );
  return first === undefined ? null : path.join(folder, first);
}

async function terminalEditor(runtime: Runtime) {
  const configured = runtime.env?.VISUAL?.trim() || runtime.env?.EDITOR?.trim();
  if (configured) return configured;
  for (const candidate of ["nvim", "vim", "nano", "less"]) {
    if (await hasExecutable(candidate, runtime)) return candidate;
  }
  return null;
}

async function terminalInvocation(
  app: App,
  existing: ExistingPath,
  at: Location,
  runtime: Runtime,
): Promise<Invocation | null> {
  if (!app.terminal) return null;
  return {
    file: app.terminal.exe,
    args: app.terminal.args({
      columnNumber: app.caps.openFileAtColumn ? at.columnNumber : null,
      editorCommand:
        existing.type === "file" ? await terminalEditor(runtime) : null,
      lineNumber: at.lineNumber,
      path: existing.path,
      pathType: existing.type,
      shellPath: runtime.env?.SHELL?.trim() || "/bin/zsh",
    }),
  };
}

async function localInvocation(
  app: App,
  existing: ExistingPath,
  at: Location,
  runtime: Runtime,
): Promise<Invocation> {
  const target = targetPathFor(app, existing);
  return (
    (app.id === "xcode"
      ? await xcodeInvocation(app, existing, at, runtime)
      : null) ??
    (await lineInvocation(app, existing, at, runtime)) ??
    (await pathInvocation(app, existing, runtime)) ??
    (await terminalInvocation(app, existing, at, runtime)) ??
    // Never a bare `open -- <path>`: it lets the item on disk pick the app.
    (app.mac === undefined
      ? fail(
          "target_unavailable",
          `Workspace open target is unavailable: ${app.label}`,
        )
      : { file: "open", args: ["-a", app.mac.name, "--", target] })
  );
}

// Default App used to run `open -- <path>`, so macOS picked the app from the item on disk, which an
// agent controls: a `chart.png` that links to an app launched the app. Default App (bundleId null)
// and the apps listed for a file now take the app from the name and hand it the path as a document,
// so an item swapped after any check launches nothing. They never open apps, programs, or location
// files, and never use an app `appProblem` rules out. Default App only reveals folders.
async function nameAppInvocation(
  args: OpenPathInTargetArgs,
  bundleId: string | null,
  runtime: Runtime,
): Promise<Invocation> {
  const existing = await requireOpenablePath(args.path);
  const name = path.basename(existing.path);
  const lookup = await appsForName(existing, runtime).catch(() =>
    fail("target_unavailable", `Can't find the apps for ${name}`),
  );
  if (isLaunchable(lookup)) {
    fail(
      "path_not_openable",
      `Can't open ${name}: it's an app, a program, or a location file.`,
    );
  }
  const app =
    bundleId === null
      ? lookup.defaultApp
      : (lookup.apps.find(
          (candidate) =>
            candidate.bundleId === bundleId &&
            appProblem(candidate, lookup, runtime) === null,
        ) ??
        lookup.apps.find((candidate) => candidate.bundleId === bundleId) ??
        null);
  if (app === null) {
    if (bundleId === null && existing.type === "directory") {
      return finderInvocation(existing, runtime);
    }
    fail(
      "target_unavailable",
      bundleId === null
        ? `No default app opens ${name}. Pick an app in Open in.`
        : `Workspace open target is unavailable: ${bundleId}`,
    );
  }
  if (findAppByBundleId(app.bundleId ?? "")?.kind === "file-manager") {
    return finderInvocation(existing, runtime);
  }
  const problem = appProblem(app, lookup, runtime);
  if (problem !== null) {
    fail(
      "path_not_openable",
      `Can't open ${name}: ${problem}. Pick another app in Open in.`,
    );
  }
  return { file: "open", args: ["-a", app.appPath, "--", existing.path] };
}

export async function openOnMac(
  args: OpenPathInTargetArgs,
  runtime: Runtime,
): Promise<void> {
  if (args.targetId === "default-app" && args.context.kind === "local") {
    return launch(await nameAppInvocation(args, null, runtime), runtime);
  }
  const bundleId = args.targetId.startsWith(GENERIC_PREFIX)
    ? args.targetId.slice(GENERIC_PREFIX.length)
    : null;
  const knownByBundle =
    bundleId !== null && args.context.kind === "local"
      ? findAppByBundleId(bundleId)
      : undefined;
  // Finder and terminals keep their own launch rules below, even when asked for by bundle ID.
  if (
    bundleId !== null &&
    knownByBundle?.kind !== "terminal" &&
    knownByBundle?.kind !== "file-manager"
  ) {
    if (args.context.kind === "remote-ssh") {
      fail(
        "remote_target_unsupported",
        `${args.targetId} cannot open remote SSH paths`,
      );
    }
    return launch(await nameAppInvocation(args, bundleId, runtime), runtime);
  }
  const app =
    knownByBundle ??
    findApp(args.targetId) ??
    fail(
      "target_unavailable",
      `Workspace open target is unavailable: ${args.targetId}`,
    );
  if (!(await isInstalled(app, runtime))) {
    fail(
      "target_unavailable",
      `Workspace open target is unavailable: ${app.label}`,
    );
  }
  if (args.context.kind === "remote-ssh") {
    return launch(
      await sshInvocation(
        app,
        { ...args, sshAuthority: args.context.sshAuthority },
        runtime,
      ),
      runtime,
    );
  }
  const existing = await requireOpenablePath(args.path);
  return launch(
    app.id === "finder"
      ? await finderInvocation(existing, runtime)
      : await localInvocation(app, existing, args, runtime),
    runtime,
  );
}
