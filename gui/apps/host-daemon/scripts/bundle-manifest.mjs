import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptsDir, "..");
const workspaceRoot = resolve(packageRoot, "..", "..");

const NODE_ESM_REQUIRE_BANNER = [
  'import { createRequire as __createRequire } from "node:module";',
  'import { dirname as __pathDirname } from "node:path";',
  'import { fileURLToPath as __fileURLToPath } from "node:url";',
  "const require = __createRequire(import.meta.url);",
  "const __filename = __fileURLToPath(import.meta.url);",
  "const __dirname = __pathDirname(__filename);",
].join("");

// Inside Cloudroom.app, the Linux app, or the Windows app (Git Bash), run room-cli
// on the app's own runtime, so the computer needs no Node (ADR 0202). Elsewhere,
// use `node`. Line 2 is valid sh and, to JS, a string plus a comment.
// Git Bash gives a /c/... path, and with MSYS_NO_PATHCONV=1 it hands that to the exe as is,
// which Node can't load, so pass the Windows form from cygpath when it names this file (#2004).
// Git's usr/bin/bash.exe started directly has no /usr/bin on PATH, hence the full path too.
// When Windows won't start Cloudroom.exe (Smart App Control, an IT policy), exec fails with 126,
// like the CLI's own 126. So on Windows (cygpath found), execfail keeps the shell after a failed
// exec, and it runs on node instead, as room-cli.cmd does (#1583). "|| exit" stops it reading
// the JS below as sh when node is missing too.
export const ROOM_CLI_HASHBANG = [
  "#!/bin/sh",
  '":" //; f=$(realpath "$0" 2>/dev/null || readlink "$0" || echo "$0"); for c in cygpath /usr/bin/cygpath; do command -v "$c" >/dev/null && w=$("$c" -m "$f" 2>/dev/null) && [ -f "$w" ] && f=$w && { shopt -s execfail 2>/dev/null; break; }; done; for e in "${f%/Contents/Resources/app.asar.unpacked/*}"/Contents/MacOS/* "${f%/resources/app.asar.unpacked/*}"/gui-cloudroom "${f%/resources/app.asar.unpacked/*}"/gui-cloudroom-nightly "${f%/resources/app.asar.unpacked/*}"/Cloudroom.exe "${f%/resources/app.asar.unpacked/*}/Cloudroom Nightly.exe"; do [ -x "$e" ] && { ELECTRON_RUN_AS_NODE=1 exec "$e" "$f" "$@"; unset ELECTRON_RUN_AS_NODE; echo "room-cli: Windows blocked Cloudroom.exe. Smart App Control or an IT policy can do this. Trying Node.js instead." >&2; }; done; exec node "$f" "$@" || exit',
].join("\n");

// The same for cmd.exe and PowerShell, from
// <app>\resources\app.asar.unpacked\node_modules\room-runtime\host-daemon\dist.
// %* stays outside parentheses: a ")" in an argument would end the block.
// When Windows won't start Cloudroom.exe, cmd.exe sets its error: 4551 for Smart App Control or
// App Control, 1260 for a group policy. The CLI never exits with these, so run it on node (#1583).
const APP_DIR = '"%~dp0..\\..\\..\\..\\..\\..\\';
export const ROOM_CLI_CMD = [
  "@echo off",
  "setlocal",
  "set NoDefaultCurrentDirectoryInExePath=1",
  'set "ROOM_CLI_APP="',
  `for %%e in (${APP_DIR}Cloudroom.exe" ${APP_DIR}Cloudroom Nightly.exe") do if not defined ROOM_CLI_APP if exist %%e set "ROOM_CLI_APP=%%~fe"`,
  "if defined ROOM_CLI_APP goto app",
  ":node",
  'node "%~dp0room-cli" %*',
  "exit /b %ERRORLEVEL%",
  ":app",
  "set ELECTRON_RUN_AS_NODE=1",
  '"%ROOM_CLI_APP%" "%~dp0room-cli" %*',
  "if %ERRORLEVEL% neq 4551 if %ERRORLEVEL% neq 1260 exit /b %ERRORLEVEL%",
  "set ELECTRON_RUN_AS_NODE=",
  ">&2 echo room-cli: Windows blocked Cloudroom.exe. Smart App Control or an IT policy can do this. Trying Node.js instead.",
  "goto node",
  "",
].join("\r\n");

// Cloudroom.exe is a GUI-subsystem exe, and PowerShell doesn't wait for one. cmd.exe
// does and passes the console's stdio, so the app path runs room-cli.cmd; the CLI
// still takes its arguments from ROOM_CLI_ARGV (#757). cmd.exe drops environment
// variables over 8,191 chars, so longer arguments keep the direct (silent) launch.
export const ROOM_CLI_PS1 = [
  "$app = @('Cloudroom.exe', 'Cloudroom Nightly.exe') | ForEach-Object { Join-Path $PSScriptRoot \"..\\..\\..\\..\\..\\..\\$_\" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1",
  "$cli = Join-Path $PSScriptRoot 'room-cli'",
  "$saved = $env:ELECTRON_RUN_AS_NODE, $env:ROOM_CLI_ARGV",
  // Windows PowerShell 5.1 pipes ASCII to programs by default, turning non-ASCII stdin into "?" (#1220).
  // Constrained Language Mode (AppLocker, WDAC) can't create the encoding, so it keeps the default there.
  "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { $OutputEncoding = [Text.UTF8Encoding]::new($false) }",
  "try {",
  '  $env:ROOM_CLI_ARGV = ConvertTo-Json -Compress -InputObject @($args | ForEach-Object { "$_" })',
  "  if (-not $app) { $app = 'node' } elseif ($env:ROOM_CLI_ARGV.Length -le 8000) { $app = Join-Path $PSScriptRoot 'room-cli.cmd'; $cli = @() } else {",
  "    [Console]::Error.WriteLine('room-cli: arguments too long to show output in PowerShell; use --prompt-file or --message-file')",
  "    $env:ELECTRON_RUN_AS_NODE = '1'",
  "  }",
  "  if ($MyInvocation.ExpectingInput) { $input | & $app $cli } else { & $app $cli }",
  "} finally {",
  "  $env:ELECTRON_RUN_AS_NODE, $env:ROOM_CLI_ARGV = $saved",
  "}",
  "exit $LASTEXITCODE",
  "",
].join("\r\n");

export const bundleTargets = [
  {
    banner: NODE_ESM_REQUIRE_BANNER,
    entryPoint: resolve(packageRoot, "src", "index.ts"),
    label: "daemon",
    outfile: resolve(packageRoot, "dist", "daemon-bundle.mjs"),
  },
  {
    // The bootstrap the runtime spawns for EVERY bridge: it imports the
    // bridge module out of a `bb.host` artifact and owns the process
    // boundary.
    banner: NODE_ESM_REQUIRE_BANNER,
    entryPoint: resolve(
      workspaceRoot,
      "packages",
      "provider-bridge-protocol",
      "src",
      "bridge-worker-entry.ts",
    ),
    label: "provider bridge worker",
    outfile: resolve(packageRoot, "dist", "room-provider-bridge-worker.mjs"),
  },
  {
    // Forked child that runs a plugin's `bb.host` entry (plugin-host-manager.ts).
    // Emitted next to the daemon bundle so defaultWorkerEntryPath resolves it as
    // a sibling in the packaged app.
    banner: NODE_ESM_REQUIRE_BANNER,
    entryPoint: resolve(packageRoot, "src", "plugin-host-worker.ts"),
    label: "plugin host worker",
    outfile: resolve(packageRoot, "dist", "room-plugin-host-worker.mjs"),
  },
  {
    banner: NODE_ESM_REQUIRE_BANNER,
    entryPoint: resolve(workspaceRoot, "apps", "cli", "src", "index.ts"),
    executable: true,
    hashbang: ROOM_CLI_HASHBANG,
    label: "room-cli",
    outfile: resolve(packageRoot, "dist", "room-cli"),
    // The CLI `import()`s each command group on demand; chunks land in
    // dist/room-cli-chunks, which packages/room-runtime ships next to this entry.
    splitting: true,
    // The packaged CLI has no workspace on disk, so `bb plugin types` for a
    // vendored-layout plugin gets the SDK declarations inlined (see
    // packages/templates/src/plugin-sdk-dts.ts). Dev bundles read them from
    // packages/plugin-sdk/bundled-types instead.
    inlinePluginSdkDeclarations: true,
  },
  {
    // Forked child that runs @parcel/watcher in isolation (ROOM_WATCHER_SUBPROCESS=1).
    // Emitted next to the daemon bundle so fork-channel resolves it as a sibling.
    banner: NODE_ESM_REQUIRE_BANNER,
    entryPoint: resolve(
      workspaceRoot,
      "packages",
      "host-watcher",
      "src",
      "parcel-subprocess",
      "parcel-child-entry.ts",
    ),
    label: "parcel watcher child",
    outfile: resolve(packageRoot, "dist", "room-parcel-watcher-child.mjs"),
  },
];
