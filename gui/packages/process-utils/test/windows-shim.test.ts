import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof fs>()) }));

const originalPlatform = process.platform;
Object.defineProperty(process, "platform", {
  configurable: true,
  value: "win32",
});
const {
  findCliExecutable,
  isClaudeNpmPlaceholder,
  resolvePortableCommand,
  resolveWindowsCommandFile,
  resolveWindowsShim,
} = await import("../src/index.js");

const NPM_SHIM_HEAD =
  "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
const PI_CMD = `${NPM_SHIM_HEAD}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n`;
const OPENCODE_CMD = `${NPM_SHIM_HEAD}"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n`;

let root: string;

function dir(files: Record<string, string>): string {
  const directory = mkdtempSync(join(root, "bin-"));
  for (const [name, content] of Object.entries(files)) {
    if (content === "<dir>") mkdirSync(join(directory, name));
    else writeFileSync(join(directory, name), content);
  }
  return directory;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cr-win-shim-"));
  vi.stubEnv("PATHEXT", ".com;.exe;.bat;.cmd");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: originalPlatform,
  });
});

it("runs a JS-target shim as node plus its script: the node.exe beside it, else PATH's, never the cwd's", () => {
  const npm = dir({ "pi.cmd": PI_CMD });
  const script = join(
    npm,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  // Never a bare `node`, which Windows looks up in the project folder first: PATH's node.exe, else ENOENT.
  const project = dir({ "node.exe": "" });
  const nodejs = dir({ "node.exe": "" });
  expect(
    resolveWindowsShim({ command: "pi", args: ["--version"], cwd: project, env: { PATH: `${npm};.;${nodejs}` } }),
  ).toEqual({ command: join(nodejs, "node.exe"), args: [script, "--version"] });
  expect(resolveWindowsShim({ command: "pi", args: [], cwd: project, env: { PATH: npm } })).toEqual({
    command: join(npm, "node.exe"),
    args: [script],
  });
  // An env without PATH searches the parent's PATH, as Windows does.
  vi.stubEnv("PATH", nodejs);
  expect(resolveWindowsShim({ command: join(npm, "pi.cmd"), args: [], cwd: project, env: {} }).command).toBe(
    join(nodejs, "node.exe"),
  );
  writeFileSync(join(npm, "node.exe"), "");
  expect(
    resolveWindowsShim({ command: "pi", args: [], env: { Path: `"${npm}"` } }),
  ).toEqual({
    command: join(npm, "node.exe"),
    args: [script],
  });
});

it("unwraps cmd-shim 9's pi.cmd but leaves a wrapper with extra Node arguments alone", () => {
  const shim = PI_CMD.replace("  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n", "")
    .replace('"%_prog%"', 'set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"');
  const npm = dir({ "pi.cmd": shim, "node.exe": "" });
  const request = { command: "pi", args: ["--mode", "rpc"] };
  const resolvePi = () => resolveWindowsShim({ ...request, env: { PATH: npm } });
  expect(resolvePi()).toEqual({
    command: join(npm, "node.exe"),
    args: [join(npm, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"), ...request.args],
  });
  writeFileSync(join(npm, "pi.cmd"), shim.replace('"%_prog%"  ', '"%_prog%" --require ./bootstrap.cjs '));
  expect(resolvePi()).toEqual(request);
});

// `\dir` and `C:dir` resolve against the working folder's drive, so they never count; a POSIX host can't express them.
it.runIf(originalPlatform === "win32")("skips PATH folders that aren't fully qualified", () => {
  const npm = dir({ "pi.cmd": PI_CMD });
  const nodejs = dir({ "node.exe": "" });
  const rooted = nodejs.slice(2);
  const driveRelative = `${nodejs.slice(0, 2)}${relative(resolve(nodejs.slice(0, 2)), nodejs)}`;
  expect(
    resolveWindowsShim({ command: join(npm, "pi.cmd"), args: [], cwd: root, env: { PATH: `${rooted};${driveRelative}` } }).command,
  ).toBe(join(npm, "node.exe"));
});

it("runs an exe-target shim's exe directly", () => {
  const npm = dir({ "opencode.cmd": OPENCODE_CMD });
  expect(
    resolveWindowsShim({
      command: join(npm, "opencode.cmd"),
      args: ["acp"],
      env: {},
    }),
  ).toEqual({
    command: join(npm, "node_modules", "opencode-ai", "bin", "opencode.exe"),
    args: ["acp"],
  });
});

it("leaves an earlier PATH exe and an unreadable shim alone, while ignoring cwd commands", () => {
  const unchanged = { command: "pi", args: [] };
  const npm = dir({ "pi.cmd": PI_CMD });
  const bun = dir({ "pi.exe": "" });
  expect(
    resolveWindowsShim({
      ...unchanged,
      env: { PATH: `${bun};${npm}` },
    }),
  ).toEqual(unchanged);
  const project = dir({ "pi.exe": "" });
  expect(
    resolveWindowsShim({ ...unchanged, cwd: project, env: { PATH: npm } }),
  ).toEqual({
    command: join(npm, "node.exe"),
    args: [join(npm, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")],
  });
  // Searches PATH with the child's PATHEXT (upper-case names match on POSIX hosts too), never cwd.
  const upperNpm = dir({ "pi.CMD": PI_CMD });
  const upperBun = dir({ "pi.EXE": "" });
  const upperProject = dir({ "pi.EXE": "" });
  expect(
    resolveWindowsShim({ ...unchanged, cwd: upperProject, env: { PATH: `${upperBun};${upperNpm}`, PATHEXT: ".CMD" } }),
  ).toEqual({
    command: join(upperNpm, "node.exe"),
    args: [join(upperNpm, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")],
  });
  // Windows' default PATHEXT lists .EXE before .CMD on PATH, while still ignoring cwd's .EXE.
  const windowsDefault = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
  expect(
    resolveWindowsShim({ ...unchanged, cwd: upperProject, env: { PATH: `${upperBun};${upperNpm}`, PATHEXT: windowsDefault } }),
  ).toEqual(unchanged);
  expect(
    resolveWindowsShim({ ...unchanged, cwd: upperProject, env: { PATH: upperNpm, PATHEXT: windowsDefault } }),
  ).toEqual({
    command: join(upperNpm, "node.exe"),
    args: [join(upperNpm, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")],
  });
  const broken = dir({ "pi.cmd": "<dir>" });
  expect(resolveWindowsShim({ ...unchanged, env: { PATH: broken } })).toEqual(
    unchanged,
  );
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: "linux",
  });
  expect(resolveWindowsShim({ ...unchanged, env: { PATH: npm } })).toEqual(
    unchanged,
  );
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: "win32",
  });
});

it("leaves any shim but npm's exact templates alone", () => {
  const unchanged = { command: "pi", args: [] };
  const script = '"%dp0%\\node_modules\\pi\\cli.js" %*';
  const variants = [
    PI_CMD.replace(
      '"%_prog%"  "%dp0%',
      '"%_prog%" --require ./bootstrap.cjs "%dp0%',
    ),
    PI_CMD.replace('  SET "_prog=node"', '  SET "_prog=bun"'),
    PI_CMD.replace("endLocal & goto", "REM endLocal & goto"),
    PI_CMD.replace(
      "SETLOCAL\r\n",
      "SETLOCAL\r\n@SET NODE_OPTIONS=--require=./bootstrap.cjs\r\n",
    ),
    PI_CMD.replace("\r\n\r\nendLocal", '\r\nSET "_prog=bun"\r\n\r\nendLocal'),
    OPENCODE_CMD.replace('"%dp0%', 'REM "%dp0%'),
    OPENCODE_CMD.replace('"   %*', '" --flag   %*'),
    `@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\pi\\cli.js" %*\r\n)\r\n`,
    `@echo off\r\n"C:\\node.exe" ${script}\r\n`,
  ];
  for (const shim of variants) {
    expect(
      resolveWindowsShim({
        ...unchanged,
        env: { PATH: dir({ "pi.cmd": shim }) },
      }),
    ).toEqual(unchanged);
  }
});

it("ignores cwd's extensionless command even when PATHEXT has an empty entry", () => {
  vi.stubEnv("PATHEXT", ".exe;.cmd;");
  const project = dir({ pi: "#!/usr/bin/env node\nconsole.log(1)\n" });
  const npm = dir({ "pi.cmd": PI_CMD });
  expect(
    resolveWindowsShim({
      command: "pi",
      args: [],
      cwd: project,
      env: { PATH: npm, PATHEXT: ".exe;.cmd;" },
    }),
  ).toEqual({
    command: join(npm, "node.exe"),
    args: [join(npm, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js")],
  });
});

it("finds a command in a quoted PATH entry", () => {
  const nodejs = dir({ "npm.cmd": "" });
  expect(
    resolvePortableCommand("npm.cmd", { env: { PATH: `"${nodejs}"` } }),
  ).toBe(join(nodejs, "npm.cmd"));
});

it("resolveWindowsCommandFile searches PATH only for bare names, never cwd or relative PATH entries", () => {
  const project = dir({ "pi.cmd": PI_CMD, "node.exe": "" });
  const relBin = join(project, "bin");
  mkdirSync(relBin);
  writeFileSync(join(relBin, "pi.cmd"), PI_CMD);
  const npm = dir({ "pi.cmd": PI_CMD });
  const nodejs = dir({ "node.exe": "" });

  // Clean PATH: must ignore project/pi.cmd and project/node.exe in cwd.
  expect(
    resolveWindowsCommandFile({ command: "pi", cwd: project, env: { PATH: npm } }),
  ).toBe(join(npm, "pi.cmd"));
  expect(
    resolveWindowsCommandFile({
      command: "node",
      cwd: project,
      env: { PATH: `${npm};${nodejs}` },
    }),
  ).toBe(join(nodejs, "node.exe"));

  // Relative PATH entries (`.` and `bin`) and missing PATH commands never fall back to cwd.
  expect(
    resolveWindowsCommandFile({ command: "pi", cwd: project, env: { PATH: ".;bin" } }),
  ).toBeUndefined();
  expect(
    resolveWindowsCommandFile({ command: "node", cwd: project, env: { PATH: "" } }),
  ).toBeUndefined();
});

it("skips npm's claude.cmd when it runs the unfinished Claude stub (#1148)", () => {
  const npm = dir({});
  const shim = join(npm, "claude.cmd");
  const stub = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin");
  mkdirSync(stub, { recursive: true });
  writeFileSync(
    join(stub, "claude.exe"),
    'echo "Error: claude native binary not installed." >&2\nexit 1\n',
  );
  writeFileSync(
    shim,
    `${NPM_SHIM_HEAD}"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`,
    { mode: 0o755 },
  );
  const native = dir({});
  writeFileSync(join(native, "claude.exe"), "", { mode: 0o755 });
  expect(isClaudeNpmPlaceholder(shim)).toBe(true);
  expect(
    findCliExecutable("claude", {
      PATH: [npm, native].join(delimiter),
      PATHEXT: ".exe;.cmd",
    }),
  ).toBe(join(native, "claude.exe"));
});

it("finds OpenCode Desktop's bundled Windows CLI after standalone installs", () => {
  const env = {
    PATH: "",
    USERPROFILE: root,
    LOCALAPPDATA: join(root, "Local App"),
  };
  const desktop = join(env.LOCALAPPDATA, "Programs", "ai.opencode.desktop");
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "opencode-desktop.exe"), "", { mode: 0o755 });
  writeFileSync(join(desktop, "opencode-cli.cmd"), "", { mode: 0o755 });
  expect(findCliExecutable("opencode", env)).toBeNull();

  const bundled = join(desktop, "opencode-cli.exe");
  writeFileSync(bundled, "", { mode: 0o755 });
  expect(findCliExecutable("opencode", env)).toBe(bundled);
  expect(findCliExecutable("opencode", { ...env, PATHEXT: ".cmd" })).toBeNull();

  const bin = join(root, ".opencode", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "opencode.exe"), "", { mode: 0o755 });
  expect(findCliExecutable("opencode", env)).toBe(join(bin, "opencode.exe"));
  const npm = dir({});
  writeFileSync(join(npm, "opencode.cmd"), OPENCODE_CMD, { mode: 0o755 });
  expect(findCliExecutable("opencode", { ...env, PATH: npm })).toBe(
    join(npm, "opencode.cmd"),
  );
});

it("finds Hermes in WindowsApps off PATH but prefers its own install (#5140)", () => {
  const env = { PATH: "", USERPROFILE: root, LOCALAPPDATA: root };
  const apps = join(root, "Microsoft", "WindowsApps");
  mkdirSync(apps, { recursive: true });
  const alias = join(apps, "hermes.exe");
  writeFileSync(alias, "", { mode: 0o755 });
  expect(findCliExecutable("hermes", env)).toBe(alias);

  const target = join(root, "store-hermes.exe");
  const stat = fs.statSync;
  vi.spyOn(fs, "statSync").mockImplementation((path) => {
    if (path === alias) throw Object.assign(new Error(), { code: "EACCES" });
    return stat(path);
  });
  vi.spyOn(fs, "readlinkSync").mockReturnValue(target);
  expect(findCliExecutable("hermes", env)).toBeNull();
  writeFileSync(target, "", { mode: 0o755 });
  expect(findCliExecutable("hermes", env)).toBe(alias);

  const bin = join(root, "hermes", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hermes.exe"), "", { mode: 0o755 });
  expect(findCliExecutable("hermes", env)).toBe(join(bin, "hermes.exe"));
});

it("finds Grok (#1256), Cursor (#1709), Hermes (#2715), and Antigravity (#3961) in their own folders off PATH", () => {
  const home = dir({});
  mkdirSync(join(home, ".grok", "bin"), { recursive: true });
  writeFileSync(join(home, ".grok", "bin", "grok.exe"), "", { mode: 0o755 });
  expect(
    findCliExecutable("grok", { PATH: "", USERPROFILE: home, PATHEXT: ".exe" }),
  ).toBe(join(home, ".grok", "bin", "grok.exe"));
  const cursor = join(home, "Local App", "cursor-agent");
  mkdirSync(cursor, { recursive: true });
  writeFileSync(join(cursor, "cursor-agent.cmd"), "", { mode: 0o755 });
  expect(
    findCliExecutable("cursor-agent", {
      PATH: "",
      LOCALAPPDATA: join(home, "Local App"),
      PATHEXT: ".exe;.cmd",
    }),
  ).toBe(join(cursor, "cursor-agent.cmd"));
  const agyBin = join(home, "Local App", "agy", "bin");
  mkdirSync(agyBin, { recursive: true });
  writeFileSync(join(agyBin, "agy.exe"), "", { mode: 0o755 });
  expect(
    findCliExecutable("agy", {
      PATH: "",
      LOCALAPPDATA: join(home, "Local App"),
      PATHEXT: ".exe;.cmd",
    }),
  ).toBe(join(agyBin, "agy.exe"));
  const hermesBin = join(home, "Local App", "hermes", "bin");
  mkdirSync(hermesBin, { recursive: true });
  writeFileSync(join(hermesBin, "hermes.exe"), "", { mode: 0o755 });
  expect(
    findCliExecutable("hermes", {
      PATH: "",
      LOCALAPPDATA: join(home, "Local App"),
      PATHEXT: ".exe;.cmd",
    }),
  ).toBe(join(hermesBin, "hermes.exe"));
  const customHermesBin = join(home, "custom-hermes", "bin");
  mkdirSync(customHermesBin, { recursive: true });
  writeFileSync(join(customHermesBin, "hermes.cmd"), "", { mode: 0o755 });
  expect(
    findCliExecutable("hermes", {
      PATH: "",
      HERMES_HOME: join(home, "custom-hermes"),
      LOCALAPPDATA: join(home, "Local App"),
      PATHEXT: ".exe;.cmd",
    }),
  ).toBe(join(customHermesBin, "hermes.cmd"));
});
