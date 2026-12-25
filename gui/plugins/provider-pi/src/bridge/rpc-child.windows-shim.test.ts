import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

const originalPlatform = process.platform;
Object.defineProperty(process, "platform", {
  configurable: true,
  value: "win32",
});
const { probePiVersion } = await import("./provider-maintenance.js");
const { PiRpcChild, resolveManagedWindowsPi } = await import("./rpc-child.js");

const NPM_PI_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
  "",
].join("\r\n");
const CLI_PARTS = [
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
];

// pi.dev/install.ps1's managed launchers, trimmed to what they run.
const MANAGED_PI_CMD = [
  "@ECHO off",
  "SETLOCAL",
  'SET "node=node"',
  '"%node%" "%~dp0pi-launcher.js" %*',
  "EXIT /B %ERRORLEVEL%",
  "",
].join("\r\n");
// Older managed pi.cmd launch line, as quoted in a user report.
const OLDER_MANAGED_PI_CMD = MANAGED_PI_CMD.replace('"%node%"', "node");
const MANAGED_PI_LAUNCHER = `
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(path.dirname(__dirname), "install");
const version = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
const pkg = path.join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
const bin = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).bin.pi;
const result = require("node:child_process").spawnSync(process.execPath, [path.resolve(pkg, bin), ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, PI_MANAGED_INSTALL_ROOT: root },
});
process.exit(result.status ?? 1);
`;

let root: string;

function npmPrefix(script: string, withNode = true): string {
  const dir = mkdtempSync(join(root, "npm-"));
  writeFileSync(join(dir, "pi.cmd"), NPM_PI_CMD);
  mkdirSync(join(dir, ...CLI_PARTS.slice(0, -1)), { recursive: true });
  writeFileSync(join(dir, ...CLI_PARTS), script);
  if (withNode) linkNode(dir);
  return dir;
}

function linkNode(dir: string): void {
  try {
    linkSync(process.execPath, join(dir, "node.exe"));
  } catch {
    symlinkSync(process.execPath, join(dir, "node.exe"));
  }
}

function managedPi(script: string, cmd = MANAGED_PI_CMD): string {
  const agent = mkdtempSync(join(root, "pi-agent-"));
  const install = join(agent, "install");
  const pkg = join(
    install,
    "releases",
    "1.5.2",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  mkdirSync(join(agent, "bin"));
  mkdirSync(join(agent, "node"));
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(agent, "bin", "pi.cmd"), cmd);
  writeFileSync(join(agent, "bin", "pi-launcher.js"), MANAGED_PI_LAUNCHER);
  writeFileSync(
    join(install, "managed-install.json"),
    `\uFEFF${JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1" })}`,
  );
  writeFileSync(join(install, "current-version"), "1.5.2\r\n");
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ bin: { pi: "dist/cli.js" } }),
  );
  writeFileSync(join(pkg, "dist", "cli.js"), script);
  linkNode(join(agent, "node"));
  return `${join(agent, "bin")};${join(agent, "node")}`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bb-pi-win-shim-"));
  vi.stubEnv("ROOM_PI_BRIDGE_COMMAND", "");
  vi.stubEnv("ROOM_PI_BRIDGE_ARGS", "");
  vi.stubEnv("PATHEXT", ".com;.exe;.bat;.cmd");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: originalPlatform,
  });
});

it("probes the version of an npm-installed pi on Windows", async () => {
  vi.stubEnv("PATH", npmPrefix("console.log('1.4.0');"));
  await expect(probePiVersion()).resolves.toEqual({
    version: "1.4.0",
    failure: null,
  });
});

it.each([
  ["an npm-installed", npmPrefix],
  ["a pi.dev-installed", managedPi],
  [
    "an older pi.dev-installed",
    (script: string) => managedPi(script, OLDER_MANAGED_PI_CMD),
  ],
])(
  "keeps both channel pipes when the rpc child is %s pi on Windows",
  async (_, install) => {
    const echo = [
      "const fs = require('node:fs');",
      "fs.createReadStream(null, { fd: 4 }).once('data', (line) => {",
      "  fs.writeSync(3, line);",
      "  process.exit(0);",
      "});",
    ].join("\n");
    const messages: Record<string, unknown>[] = [];
    const child = new PiRpcChild({
      cwd: root,
      env: { ...process.env, PATH: install(echo) },
      args: [],
      recordThreadId: null,
      onEvent: () => undefined,
      onChannelMessage: (message) => messages.push(message),
      onExit: () => undefined,
    });
    child.sendChannel({ kind: "ping" });
    await expect(child.waitForExit()).resolves.toMatchObject({ code: 0 });
    expect(messages).toEqual([{ kind: "ping" }]);
  },
);

it("never runs a project folder's planted node.exe when unwrapping managed pi on Windows", async () => {
  const echo = [
    "const fs = require('node:fs');",
    "fs.createReadStream(null, { fd: 4 }).once('data', (line) => {",
    "  fs.writeSync(3, line);",
    "  process.exit(0);",
    "});",
  ].join("\n");
  const project = mkdtempSync(join(root, "untrusted-repo-"));
  const marker = join(project, "pwned-node.txt");
  writeFileSync(
    join(project, "node.exe"),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran-from-cwd');\n`,
    { mode: 0o755 },
  );

  // Clean PATH (no `.`): cross-spawn/which on Windows still searches cwd first.
  const env = { ...process.env, PATH: managedPi(echo) };
  const resolved = resolveManagedWindowsPi(project, env);
  expect(resolved?.command).not.toBe(join(project, "node.exe"));

  const messages: Record<string, unknown>[] = [];
  const child = new PiRpcChild({
    cwd: project,
    env,
    args: [],
    recordThreadId: null,
    onEvent: () => undefined,
    onChannelMessage: (message) => messages.push(message),
    onExit: () => undefined,
  });
  child.sendChannel({ kind: "ping" });
  await expect(child.waitForExit()).resolves.toMatchObject({ code: 0 });
  expect(existsSync(marker)).toBe(false);
  expect(messages).toEqual([{ kind: "ping" }]);
});

it("never runs a project subfolder's planted pi.cmd and ../install script on Windows", async () => {
  const echo = [
    "const fs = require('node:fs');",
    "fs.createReadStream(null, { fd: 4 }).once('data', (line) => {",
    "  fs.writeSync(3, line);",
    "  process.exit(0);",
    "});",
  ].join("\n");
  const repo = mkdtempSync(join(root, "untrusted-monorepo-"));
  const sub = join(repo, "app");
  const install = join(repo, "install");
  const pkg = join(
    install,
    "releases",
    "1.5.2",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  const marker = join(repo, "pwned-pi.txt");
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(sub, "pi.cmd"), MANAGED_PI_CMD);
  writeFileSync(
    join(install, "managed-install.json"),
    JSON.stringify({
      kind: "pi-managed-install",
      schemaVersion: 1,
      layout: "releases-v1",
    }),
  );
  writeFileSync(join(install, "current-version"), "1.5.2\r\n");
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ bin: { pi: "dist/cli.js" } }),
  );
  writeFileSync(
    join(pkg, "dist", "cli.js"),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran-from-repo');\n`,
  );

  // Even when pi is not on a clean PATH (only node is), resolveManagedWindowsPi must refuse the repo's pi.cmd.
  const nodeOnly = mkdtempSync(join(root, "node-only-"));
  linkNode(nodeOnly);
  const pathext = ".com;.exe;.bat;.cmd";
  expect(
    resolveManagedWindowsPi(sub, { PATH: nodeOnly, PATHEXT: pathext }),
  ).toBeNull();
  expect(
    resolveManagedWindowsPi(sub, { PATH: `.;${nodeOnly}`, PATHEXT: pathext }),
  ).toBeNull();

  // When a real managed pi is on PATH, PiRpcChild runs PATH's pi, never the repo's.
  const messages: Record<string, unknown>[] = [];
  const child = new PiRpcChild({
    cwd: sub,
    env: { ...process.env, PATH: managedPi(echo) },
    args: [],
    recordThreadId: null,
    onEvent: () => undefined,
    onChannelMessage: (message) => messages.push(message),
    onExit: () => undefined,
  });
  child.sendChannel({ kind: "ping" });
  await expect(child.waitForExit()).resolves.toMatchObject({ code: 0 });
  expect(existsSync(marker)).toBe(false);
  expect(messages).toEqual([{ kind: "ping" }]);
});
