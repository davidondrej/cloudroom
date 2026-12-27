import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const SCRIPT_PATH = new URL(
  "../../src/assets/install-machine.sh",
  import.meta.url,
);
const createdDirectories: string[] = [];
// A host package with no dependencies and the real installer, which then runs
// the fake npm below.
const fixtureTarballDir = mkdtempSync(join(tmpdir(), "room-install-tarball-"));
const FIXTURE_TARBALL = join(fixtureTarballDir, "room-runtime.tgz");
mkdirSync(join(fixtureTarballDir, "package/dist"), { recursive: true });
writeFileSync(
  join(fixtureTarballDir, "package/package.json"),
  '{"name":"room-runtime","version":"0.0.0-test"}\n',
);
copyFileSync(
  new URL(
    "../../../../packages/room-runtime/scripts/install-locked.mjs",
    import.meta.url,
  ),
  join(fixtureTarballDir, "package/dist/install-locked.mjs"),
);
execFileSync("tar", [
  "-czf",
  FIXTURE_TARBALL,
  "-C",
  fixtureTarballDir,
  "package",
]);
const FIXTURE_ARTIFACT_DIGEST = createHash("sha256")
  .update(readFileSync(FIXTURE_TARBALL))
  .digest("hex");
afterAll(() => rmSync(fixtureTarballDir, { force: true, recursive: true }));

function createFixture(): { binDir: string; dataDir: string; homeDir: string } {
  const root = mkdtempSync(join(tmpdir(), "room-install-script-test-"));
  createdDirectories.push(root);
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"commonjs"}\n');
  symlinkSync(process.execPath, join(binDir, "node"));
  return { binDir, dataDir, homeDir };
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

type Fixture = ReturnType<typeof createFixture>;

function createScriptEnv(
  fixture: Fixture,
  env: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ROOM_DATA_DIR: fixture.dataDir,
    HOME: fixture.homeDir,
    PATH: [fixture.binDir, "/usr/bin", "/bin"].join(delimiter),
    ...env,
  };
}

function runScript(
  args: string[],
  fixture: Fixture,
  env: Record<string, string | undefined> = {},
) {
  return spawnSync("sh", [SCRIPT_PATH.pathname, ...args], {
    encoding: "utf8",
    env: createScriptEnv(fixture, env),
  });
}

const JOIN_ARGS = [
  "--join-code",
  "join-secret",
  "--host-id",
  "host-test",
  "--server",
  "https://machine.cloudroom.dev",
];

function writeJoinedState(
  fixture: ReturnType<typeof createFixture>,
  serverUrl = "https://machine.cloudroom.dev",
  hostId = "host-test",
): void {
  writeFileSync(
    join(fixture.dataDir, "auth.json"),
    JSON.stringify({ hostId, hostKey: "secret", hostType: "persistent" }),
  );
  writeFileSync(
    join(fixture.dataDir, "config.json"),
    JSON.stringify({ serverUrl }),
  );
}

function createEnrollingRoomAppScript(args: {
  hostId: string;
  invocationPath?: string;
  statusServerUrl?: string;
}): string {
  const recordInvocation =
    args.invocationPath === undefined
      ? ""
      : `fs.writeFileSync(${JSON.stringify(args.invocationPath)}, cliArgs.join("\\n") + "\\n");`;
  return `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const cliArgs = process.argv.slice(2);
const option = (name) => {
  const index = cliArgs.indexOf(name);
  return index === -1 ? undefined : cliArgs[index + 1];
};
${recordInvocation}
const dataDir = process.env.ROOM_DATA_DIR;
const hostId = ${JSON.stringify(args.hostId)};
const port = Number(option("--host-daemon-port"));
const serverUrl = option("--server-url");
const statusServerUrl = ${JSON.stringify(args.statusServerUrl)} ?? serverUrl;
fs.writeFileSync(
  path.join(dataDir, "auth.json"),
  JSON.stringify({ hostId, hostKey: "secret" }) + "\\n",
);
const configPath = path.join(dataDir, "config.json");
if (!fs.existsSync(configPath)) {
  fs.writeFileSync(configPath, JSON.stringify({ serverUrl }) + "\\n");
}
const server = http.createServer((request, response) => {
  if (request.url !== "/status") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ connected: true, hostId, serverUrl: statusServerUrl }));
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;
}

function writeServerInstallTools(
  fixture: ReturnType<typeof createFixture>,
  artifactStatus: 200 | 404,
  artifactDigest = FIXTURE_ARTIFACT_DIGEST,
  transientFailures = 0,
): void {
  const curlLog = join(fixture.dataDir, "curl.log");
  const curlAttemptsLog = join(fixture.dataDir, "curl-attempts.log");
  const npmLog = join(fixture.dataDir, "npm.log");
  writeExecutable(
    join(fixture.binDir, "curl"),
    `#!/bin/sh
case "$*" in *internal/hosts/enroll*) printf '%s' 400; exit 0 ;; esac
printf '%s\n' "$*" >>"${curlLog}"
case "$*" in
  *)
    output=
    headers=
    retries=0
    unchanged=no
    case "$*" in *'If-None-Match: "sha256-${artifactDigest}"'*) unchanged=yes ;; esac
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --output ]; then output=$2; shift 2
      elif [ "$1" = --dump-header ]; then headers=$2; shift 2
      elif [ "$1" = --retry ]; then retries=$2; shift 2
      else shift
      fi
    done
    attempt=0
    while [ "$attempt" -lt '${transientFailures}' ]; do
      printf '%s\n' 504 >>"${curlAttemptsLog}"
      if [ "$attempt" -ge "$retries" ]; then
        printf '%s' 504
        exit 0
      fi
      attempt=$((attempt + 1))
    done
    printf '%s\n' '${artifactStatus}' >>"${curlAttemptsLog}"
    [ -z "$headers" ] || printf '%s\n' 'HTTP/1.1 ${artifactStatus}' 'x-room-artifact-sha256: ${artifactDigest}' >"$headers"
    if [ "$unchanged" = yes ] && [ '${artifactStatus}' = 200 ]; then
      printf '%s' 304
    else
      [ -z "$output" ] || cp "${FIXTURE_TARBALL}" "$output"
      printf '%s' '${artifactStatus}'
    fi
    ;;
esac
`,
  );
  const roomAppTemplatePath = join(fixture.dataDir, "room-runtime-template");
  writeExecutable(
    roomAppTemplatePath,
    createEnrollingRoomAppScript({ hostId: "host-test" }),
  );
  writeExecutable(
    join(fixture.binDir, "npm"),
    `#!/bin/sh
printf '%s\n' "$*" >>"${npmLog}"
prefix=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --prefix ]; then prefix=$2; shift 2; else shift; fi
done
[ -n "$prefix" ] || exit 2
mkdir -p "$prefix/bin"
cp "${roomAppTemplatePath}" "$prefix/bin/room-runtime"
chmod +x "$prefix/bin/room-runtime"
cp "${roomAppTemplatePath}" "$prefix/bin/room-cli"
chmod +x "$prefix/bin/room-cli"
mkdir -p "$prefix/lib/node_modules/room-runtime/host-daemon/dist"
printf '%s\n' 'fixture' >"$prefix/lib/node_modules/room-runtime/host-daemon/dist/daemon-bundle.mjs"
for module in node-pty @parcel/watcher; do
  mkdir -p "$prefix/lib/node_modules/room-runtime/node_modules/$module"
  if [ -z "$FAKE_NPM_SKIP_NATIVE_MODULES" ]; then
    printf '%s\n' 'module.exports = {};' >"$prefix/lib/node_modules/room-runtime/node_modules/$module/index.js"
  fi
done
`,
  );
}

function writeNpmInstallingFixtureRoomApp(fixture: Fixture): void {
  const roomApp = join(fixture.binDir, "room-runtime");
  const cli = join(fixture.binDir, "room-cli");
  writeExecutable(
    join(fixture.binDir, "npm"),
    `#!/bin/sh
prefix=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --prefix ]; then prefix=$2; shift 2; else shift; fi
done
[ -n "$prefix" ] || exit 2
mkdir -p "$prefix/bin"
cp "${roomApp}" "$prefix/bin/room-runtime"
if [ -x "${cli}" ]; then cp "${cli}" "$prefix/bin/room-cli"; else cp "${roomApp}" "$prefix/bin/room-cli"; fi
for module in node-pty @parcel/watcher; do
  mkdir -p "$prefix/lib/node_modules/room-runtime/node_modules/$module"
  printf '%s\n' 'module.exports = {};' >"$prefix/lib/node_modules/room-runtime/node_modules/$module/index.js"
done
`,
  );
}

function writeEnrollingRoomApp(
  fixture: ReturnType<typeof createFixture>,
  invocationPath: string,
  hostId = "host-test",
  statusServerUrl?: string,
): void {
  writeExecutable(
    join(fixture.binDir, "room-runtime"),
    createEnrollingRoomAppScript({ hostId, invocationPath, statusServerUrl }),
  );
  writeNpmInstallingFixtureRoomApp(fixture);
}

function writeCurlArtifactMock(
  fixture: ReturnType<typeof createFixture>,
  artifactStatus: number,
  relayKey?: string,
  enrollStatus = 400,
): void {
  const capture =
    relayKey === undefined
      ? ""
      : `cat >"${join(fixture.dataDir, "curl-stdin")}"
grep -rl -- '${relayKey}' "$TMPDIR" >"${join(fixture.dataDir, "curl-key-files")}" || true
`;
  writeExecutable(
    join(fixture.binDir, "curl"),
    `#!/bin/sh
case "$*" in *internal/hosts/enroll*) printf '%s' '${enrollStatus}'; exit 0 ;; esac
${capture}output=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then output=$2; shift 2; else shift; fi
done
[ -z "$output" ] || cp "${FIXTURE_TARBALL}" "$output"
printf '%s' '${artifactStatus}'
`,
  );
}

afterEach(() => {
  for (const directory of createdDirectories.splice(0)) {
    try {
      const servicePid = Number(
        readFileSync(join(directory, "data/service-daemon.pid"), "utf8"),
      );
      process.kill(servicePid, "SIGTERM");
    } catch {}
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("machine install script", () => {
  it.each([
    { uid: 0, unset: true },
    { uid: 501, unset: true },
    { uid: 501, unset: false },
  ])(
    "resolves an unset HOME and preserves explicit HOME: %j",
    ({ uid, unset }) => {
      const fixture = createFixture();
      const homeScript =
        'const home = require("node:os").homedir(); if (!require("node:path").isAbsolute(home)) process.exit(1); process.stdout.write(home);';
      rmSync(join(fixture.binDir, "node"));
      writeExecutable(
        join(fixture.binDir, "node"),
        `#!/bin/sh
if [ "$1" = -e ] && [ "$2" = '${homeScript}' ]; then
  : >'${join(fixture.dataDir, "resolved-home")}'
  printf '%s' '${fixture.homeDir}'
  exit 0
fi
exec '${process.execPath}' "$@"
`,
      );
      writeExecutable(join(fixture.binDir, "id"), `#!/bin/sh\necho ${uid}\n`);
      writeCurlArtifactMock(fixture, 404);
      const result = runScript(JOIN_ARGS, fixture, {
        HOME: unset ? undefined : fixture.homeDir,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("HOME");
      expect(existsSync(join(fixture.dataDir, "resolved-home"))).toBe(unset);
      expect(existsSync(join(fixture.homeDir, ".local/bin/room-cli"))).toBe(true);
      expect(existsSync(join(fixture.dataDir, "auth.json"))).toBe(false);
    },
  );

  it("rejects missing required flags with usage", () => {
    const fixture = createFixture();
    const result = runScript(["--join-code", "code-only"], fixture);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "Usage: install.sh --join-code <code> --host-id <host-id> --server <url>",
    );
  });

  it("reports a missing node before parsing a bootstrap bundle (#3897)", () => {
    const fixture = createFixture();
    rmSync(join(fixture.binDir, "node"));
    symlinkSync("/bin/sh", join(fixture.binDir, "sh"));
    const result = runScript(["--bootstrap-env", "TEST_BUNDLE"], fixture, {
      PATH: fixture.binDir,
      TEST_BUNDLE: '{"hostId":"host-test","serverUrl":"https://x.test"}',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("but node is not on PATH.");
    expect(result.stderr).not.toContain("Usage:");
  });

  it("stops and uninstalls an owned Linux service through installer flags", () => {
    const fixture = createFixture();
    mkdirSync(join(fixture.homeDir, ".cloudroom-machines", "owned"), {
      recursive: true,
    });
    const dataDir = realpathSync(
      join(fixture.homeDir, ".cloudroom-machines", "owned"),
    );
    writeJoinedState({ ...fixture, dataDir });
    writeFileSync(join(dataDir, "host-daemon-port"), "40000\n");
    const serviceDir = join(fixture.homeDir, ".config", "systemd", "user");
    const serviceName = "cloudroom-host-daemon-machine-cloudroom-dev-host-test.service";
    const servicePath = join(serviceDir, serviceName);
    mkdirSync(serviceDir, { recursive: true });
    writeFileSync(
      servicePath,
      `[Service]\nEnvironment="ROOM_DATA_DIR=${dataDir}"\n`,
    );
    writeExecutable(
      join(fixture.binDir, "uname"),
      "#!/bin/sh\nprintf '%s\\n' Linux\n",
    );
    const systemctlLog = join(fixture.homeDir, "systemctl.log");
    writeExecutable(
      join(fixture.binDir, "systemctl"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >>${JSON.stringify(systemctlLog)}\n`,
    );
    const stopped = runScript(
      ["--stop", "--host-id", "host-test", "--data-dir", dataDir],
      fixture,
    );
    expect(stopped.status, stopped.stderr).toBe(0);
    expect(existsSync(dataDir)).toBe(true);
    expect(readFileSync(systemctlLog, "utf8")).toContain(
      `--user stop ${serviceName}`,
    );
    const uninstalled = runScript(
      ["--uninstall", "--host-id", "host-test", "--data-dir", dataDir],
      fixture,
    );
    expect(uninstalled.status, uninstalled.stderr).toBe(0);
    expect(existsSync(dataDir)).toBe(false);
    expect(readFileSync(systemctlLog, "utf8")).toContain(
      `--user disable --now ${serviceName}`,
    );
    // A failed disable still aborts and keeps the data.
    mkdirSync(dataDir);
    writeJoinedState({ ...fixture, dataDir });
    writeFileSync(join(dataDir, "host-daemon-port"), "40000\n");
    writeFileSync(
      servicePath,
      `[Service]\nEnvironment="BB_DATA_DIR=${dataDir}"\n`,
    );
    writeExecutable(join(fixture.binDir, "systemctl"), "#!/bin/sh\nexit 1\n");
    const failed = runScript(
      ["--uninstall", "--host-id", "host-test", "--data-dir", dataDir],
      fixture,
    );
    expect(failed.status).not.toBe(0);
    expect(existsSync(dataDir)).toBe(true);
  });

  it("stops a clashing install before touching the old detached daemon's folder (#1027)", () => {
    const home = createFixture();
    mkdirSync(join(home.homeDir, ".cloudroom-machines", "machine.cloudroom.dev"), {
      recursive: true,
    });
    const fixture = {
      ...home,
      dataDir: realpathSync(
        join(home.homeDir, ".cloudroom-machines", "machine.cloudroom.dev"),
      ),
    };
    writeCurlArtifactMock(fixture, 200);
    writeEnrollingRoomApp(
      fixture,
      join(home.dataDir, "invocation"),
      "host-old",
    );
    const install = (hostId: string) =>
      runScript(
        [...JOIN_ARGS.slice(0, 3), hostId, ...JOIN_ARGS.slice(4)],
        fixture,
        { ROOM_INSTALL_SKIP_SERVICE: "1" },
      );
    const pidPath = join(fixture.dataDir, "install-daemon.pid");
    expect(install("host-old").status).toBe(0);
    const pid = Number(readFileSync(pidPath, "utf8"));
    try {
      const portPath = join(fixture.dataDir, "host-daemon-port");
      const port = readFileSync(portPath, "utf8");
      const clash = install("host-new");
      expect(clash.status).toBe(1);
      expect(clash.stderr).toContain(
        "Remove host-old in Settings → Machines, then run this here and try again: curl -q -fsSg 'https://machine.cloudroom.dev/install.sh' | sh -s -- --uninstall --host-id 'host-old'",
      );
      expect(readFileSync(portPath, "utf8")).toBe(port);
      // No systemd here: a detached uninstall must not need it.
      writeExecutable(
        join(home.binDir, "systemctl"),
        "#!/bin/sh\nexit 1\n",
      );
      const uninstalled = runScript(
        ["--uninstall", "--host-id", "host-old"],
        fixture,
      );
      expect(uninstalled.status, uninstalled.stderr).toBe(0);
      expect(existsSync(fixture.dataDir)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  });

  it("rejects an invalid explicit host-daemon port", () => {
    const fixture = createFixture();
    writeCurlArtifactMock(fixture, 404);
    const result = runScript(
      [...JOIN_ARGS, "--host-daemon-port", "0"],
      fixture,
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "--host-daemon-port must be an integer between 1 and 65535",
    );
  });

  it("renders an invalid server URL as an installer failure", () => {
    const fixture = createFixture();
    const result = runScript(
      [
        "--join-code",
        "join-secret",
        "--host-id",
        "host-test",
        "--server",
        "not-a-url",
      ],
      fixture,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "  ✗  Could not parse the server URL not-a-url.",
    );
    expect(result.stderr).not.toContain("TypeError");
  });

  it("prefers the newly installed CLI and honors an explicit machine directory", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "npm"), "#!/bin/sh\nexit 19\n");
    runScript(JOIN_ARGS, fixture, { ROOM_INSTALL_SKIP_SERVICE: "1" });
    const shim = join(fixture.homeDir, ".local", "bin", "room-cli");
    // A rerun adds the marker line to an older wrapper (#2430).
    const marked = readFileSync(shim, "utf8");
    expect(marked.split("\n")[1]).toMatch(/^# Cloudroom machine installer /u);
    writeExecutable(
      shim,
      marked.replace(/\n# Cloudroom machine installer.*/u, ""),
    );
    runScript(JOIN_ARGS, fixture, { ROOM_INSTALL_SKIP_SERVICE: "1" });
    expect(readFileSync(shim, "utf8")).toBe(marked);
    const olderCli = join(
      fixture.homeDir,
      ".cloudroom-machines",
      "older",
      "npm",
      "bin",
      "room-cli",
    );
    mkdirSync(dirname(olderCli), { recursive: true });
    writeExecutable(olderCli, "#!/bin/sh\necho wrong-installation\n");
    const installedCli = join(fixture.dataDir, "npm", "bin", "room-cli");
    mkdirSync(dirname(installedCli), { recursive: true });
    writeExecutable(installedCli, '#!/bin/sh\nprintf "%s" "$ROOM_DATA_DIR"\n');
    const explicit = spawnSync(
      shim,
      ["machine", "uninstall", "--host-id", "host-test"],
      {
        env: createScriptEnv(fixture, { ROOM_DATA_DIR: fixture.dataDir }),
        encoding: "utf8",
      },
    );
    expect(explicit.status).toBe(0);
    expect(explicit.stdout).toBe(fixture.dataDir);
    writeExecutable(installedCli, "#!/bin/sh\necho current-installation\n");
    const env = createScriptEnv(fixture, {});
    delete env.ROOM_DATA_DIR;
    const selected = spawnSync(shim, ["machine", "enroll"], {
      env,
      encoding: "utf8",
    });
    expect(selected.status).toBe(0);
    expect(selected.stdout.trim()).toBe("current-installation");
  });

  it("publishes cleanup before package installation can fail", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "npm"), "#!/bin/sh\nexit 19\n");
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not install room-runtime");
    expect(
      readdirSync(fixture.dataDir).filter((name) =>
        name.startsWith("room-runtime-download"),
      ),
    ).toEqual([]);
    const shim = join(fixture.homeDir, ".local", "bin", "room-cli");
    expect(existsSync(shim)).toBe(true);
    const cleanup = spawnSync(
      shim,
      ["machine", "uninstall", "--host-id", "host-test"],
      { env: createScriptEnv(fixture, {}), encoding: "utf8" },
    );
    expect(cleanup.status, cleanup.stderr).toBe(0);
    expect(existsSync(join(fixture.dataDir, "auth.json"))).toBe(false);
    expect(existsSync(join(fixture.dataDir, "install-daemon.pid"))).toBe(false);
  });

  it.each([{ container: false }, { container: true }])(
    "enrolls privately with portable service selection (%j)",
    ({ container }) => {
      const fixture = createFixture();
      const tempDir = join(fixture.homeDir, "tmp");
      mkdirSync(tempDir);
      writeCurlArtifactMock(fixture, 200, "relay-key-test");
      rmSync(join(fixture.binDir, "node"));
      writeExecutable(
        join(fixture.binDir, "node"),
        `#!/bin/sh
if env | grep -q relay-key-test; then printf '%s\\n' "$*" >>"${join(fixture.dataDir, "node-env-leaks")}"; fi
exec "${process.execPath}" "$@"
`,
      );
      writeEnrollingRoomApp(
        fixture,
        join(fixture.dataDir, "daemon-invocation"),
        "host-test",
      );
      writeExecutable(
        join(fixture.binDir, "room-cli"),
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const bundle = JSON.parse(fs.readFileSync(args[args.indexOf("--bootstrap-file") + 1], "utf8"));
fs.writeFileSync(path.join(process.env.ROOM_DATA_DIR, "enrollment-argv"), JSON.stringify(args));
fs.writeFileSync(path.join(process.env.ROOM_DATA_DIR, "auth.json"), JSON.stringify({hostId: bundle.hostId, hostKey: "durable-test"}));
fs.writeFileSync(path.join(process.env.ROOM_DATA_DIR, "config.json"), JSON.stringify({serverUrl: bundle.serverUrl}));
`,
      );
      if (container) {
        writeExecutable(
          join(fixture.binDir, "uname"),
          "#!/bin/sh\necho Linux\n",
        );
        writeExecutable(join(fixture.binDir, "id"), "#!/bin/sh\necho 0\n");
        writeExecutable(
          join(fixture.binDir, "ps"),
          "#!/bin/sh\necho systemd\n",
        );
        writeExecutable(
          join(fixture.binDir, "systemd-detect-virt"),
          "#!/bin/sh\nexit 0\n",
        );
        writeExecutable(
          join(fixture.binDir, "systemctl"),
          "#!/bin/sh\nexit 1\n",
        );
      }
      const result = runScript(["--bootstrap-env", "TEST_BUNDLE"], fixture, {
        ROOM_INSTALL_SKIP_SERVICE: container ? "0" : "1",
        TMPDIR: tempDir,
        TEST_BUNDLE: JSON.stringify({
          hostId: "host-test",
          serverUrl: "https://machine.cloudroom.dev",
          headers: { "x-room-connect-machine": "relay-key-test" },
          credential: "private-bootstrap-test",
          expiresAt: Date.now() + 60_000,
        }),
      });
      const pidPath = join(fixture.dataDir, "install-daemon.pid");
      try {
        expect(result.status, result.stderr).toBe(0);
        expect(
          JSON.parse(
            readFileSync(join(fixture.dataDir, "enrollment-argv"), "utf8"),
          ),
        ).toEqual(["machine", "enroll", "--bootstrap-file", "/dev/stdin"]);
        expect(existsSync(join(fixture.dataDir, "node-env-leaks"))).toBe(false);
        expect(result.stdout + result.stderr).not.toContain(
          "private-bootstrap-test",
        );
        expect(readFileSync(join(fixture.dataDir, "curl-stdin"), "utf8")).toBe(
          'header = "x-room-connect-machine: relay-key-test"\n',
        );
        expect(
          readFileSync(join(fixture.dataDir, "curl-key-files"), "utf8"),
        ).toBe("");
        expect(result.stdout + result.stderr).not.toContain("relay-key-test");
        expect(
          spawnSync("sh", ["-n", join(fixture.homeDir, ".local/bin/room-cli")])
            .status,
        ).toBe(0);
      } finally {
        if (existsSync(pidPath)) {
          try {
            process.kill(Number(readFileSync(pidPath, "utf8")), "SIGTERM");
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                "code" in error &&
                error.code === "ESRCH"
              )
            )
              throw error;
          }
        }
      }
    },
  );

  it("installs the server's package and passes the launcher join flags verbatim", () => {
    const fixture = createFixture();
    const invocationPath = join(fixture.dataDir, "invocation");
    writeCurlArtifactMock(fixture, 200);
    writeEnrollingRoomApp(fixture, invocationPath);
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(
      result.status,
      `${result.stderr}\n${readFileSync(join(fixture.dataDir, "install-join.log"), "utf8")}`,
    ).toBe(0);
    const selectedPort = readFileSync(
      join(fixture.dataDir, "host-daemon-port"),
      "utf8",
    ).trim();
    expect(readFileSync(invocationPath, "utf8").trim().split("\n")).toEqual([
      "host-daemon",
      "join",
      "--auto-update",
      "--host-daemon-port",
      selectedPort,
      "--join-code",
      "join-secret",
      "--host-id",
      "host-test",
      "--server-url",
      "https://machine.cloudroom.dev",
    ]);
    expect(
      JSON.parse(readFileSync(join(fixture.dataDir, "auth.json"), "utf8")),
    ).toEqual({ hostId: "host-test", hostKey: "secret" });
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("starts the daemon for an existing enrollment when service setup is skipped", () => {
    const fixture = createFixture();
    const invocationPath = join(fixture.dataDir, "invocation");
    const daemonPidPath = join(fixture.dataDir, "install-daemon.pid");
    writeCurlArtifactMock(fixture, 200);
    writeEnrollingRoomApp(fixture, invocationPath);
    writeJoinedState(fixture);

    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("already joined");
    try {
      expect(existsSync(daemonPidPath)).toBe(true);
      expect(readFileSync(invocationPath, "utf8").trim().split("\n")).toEqual([
        "host-daemon",
        "--auto-update",
        "--host-daemon-port",
        readFileSync(join(fixture.dataDir, "host-daemon-port"), "utf8").trim(),
        "--server-url",
        "https://machine.cloudroom.dev",
      ]);
    } finally {
      if (existsSync(daemonPidPath)) {
        process.kill(Number(readFileSync(daemonPidPath, "utf8")), "SIGTERM");
      }
    }
  });

  it("accepts the daemon's normalized loopback server URL", () => {
    const fixture = createFixture();
    const invocationPath = join(fixture.dataDir, "invocation");
    writeCurlArtifactMock(fixture, 200);
    writeEnrollingRoomApp(
      fixture,
      invocationPath,
      "host-test",
      "http://127.0.0.1:20101",
    );
    const result = runScript(
      [
        "--join-code",
        "join-secret",
        "--host-id",
        "host-test",
        "--server",
        "http://localhost:20101",
      ],
      fixture,
      { ROOM_INSTALL_SKIP_SERVICE: "1" },
    );

    expect(result.status, result.stderr).toBe(0);
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("installs the server tarball even when a same-version room-runtime is on PATH", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "room-runtime"), "#!/bin/sh\nexit 99\n");
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    const npmInvocation = readFileSync(
      join(fixture.dataDir, "npm.log"),
      "utf8",
    );
    expect(npmInvocation).toMatch(
      /^install -g --allow-scripts=better-sqlite3,node-pty,@parcel\/watcher --prefix \/.*\/data\/npm \/.*\/data\/room-runtime-download\.[^/]+\/dependencies-[^/]+\/locked\.tgz$/mu,
    );
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("prefers the server-matched tarball when room-runtime is absent", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    const npmInvocation = readFileSync(
      join(fixture.dataDir, "npm.log"),
      "utf8",
    );
    // npm runs the package's install scripts outside any sandbox, so the
    // package waits in the data folder, never the OS temp folder.
    expect(npmInvocation).toMatch(
      /^install -g --allow-scripts=better-sqlite3,node-pty,@parcel\/watcher --prefix \/.*\/data\/npm \/.*\/data\/room-runtime-download\.[^/]+\/dependencies-[^/]+\/locked\.tgz$/mu,
    );
    expect(
      readdirSync(fixture.dataDir).filter((name) =>
        name.startsWith("room-runtime-download"),
      ),
    ).toEqual([]);
    expect(npmInvocation).not.toContain("room-runtime\n");
    expect(readFileSync(join(fixture.dataDir, "curl.log"), "utf8")).toContain(
      "--silent --show-error --location --connect-timeout 10 --max-time 300 --retry 3",
    );
    expect(result.stdout).toContain(
      "Setting up this machine as host-test for https://machine.cloudroom.dev",
    );
    expect(result.stdout).toContain("\n  Cloudroom machine setup\n\n");
    expect(result.stdout).toContain(
      "  ○  Setting up this machine as host-test for https://machine.cloudroom.dev",
    );
    expect(result.stdout).toContain(
      "Downloading the server's room-runtime package (timeout: 5 minutes)",
    );
    expect(result.stdout).toContain(
      "  ✓  Downloaded the server's room-runtime package",
    );
    expect(result.stdout).toContain(
      "  ○  Installing the server's room-runtime build",
    );
    expect(result.stdout).toContain("  ✓  Installed the server's room-runtime build");
    expect(result.stdout).toContain(
      "Waiting for the temporary host daemon to connect",
    );
    expect(result.stdout).toContain("Join progress is logged to");
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("retries a transient server artifact download failure", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200, FIXTURE_ARTIFACT_DIGEST, 1);

    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(
      readFileSync(join(fixture.dataDir, "curl-attempts.log"), "utf8")
        .trim()
        .split("\n"),
    ).toEqual(["504", "200"]);
    expect(result.stdout).toContain("Downloaded the server's room-runtime package");
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("skips downloading and installing an identical host artifact", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const first = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });
    expect(first.status, first.stderr).toBe(0);

    const second = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain(
      "The identical server host artifact is already installed",
    );
    expect(
      readFileSync(join(fixture.dataDir, "host-artifact.sha256"), "utf8"),
    ).toBe(`${FIXTURE_ARTIFACT_DIGEST}\n`);
    expect(
      readFileSync(join(fixture.dataDir, "npm.log"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
    expect(readFileSync(join(fixture.dataDir, "curl.log"), "utf8")).toContain(
      `If-None-Match: "sha256-${FIXTURE_ARTIFACT_DIGEST}"`,
    );
    const daemonPid = Number(
      readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("reinstalls a machine joined before the rename through its bb-app package (#3421)", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const legacy = join(fixture.dataDir, "npm/lib/node_modules/bb-app");
    for (const module of ["node-pty", "@parcel/watcher"]) {
      mkdirSync(join(legacy, "node_modules", module), { recursive: true });
      writeFileSync(join(legacy, "node_modules", module, "index.js"), "");
    }
    mkdirSync(join(legacy, "dist"));
    mkdirSync(join(fixture.dataDir, "npm/bin"));
    symlinkSync(
      "../lib/node_modules/bb-app/dist/room-cli.js",
      join(fixture.dataDir, "npm/bin/room-cli"),
    );

    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(fixture.dataDir, "curl.log"), "utf8")).toContain(
      "/install/bb-app.tgz",
    );
    process.kill(
      Number(readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8")),
      "SIGTERM",
    );
  });

  it("repairs a stalled legacy machine found by its host ID and restarts its daemon (#3421)", () => {
    const home = createFixture();
    const dataDir = join(
      home.homeDir,
      ".cloudroom-machines/machine.cloudroom.dev",
    );
    const legacy = join(dataDir, "npm/lib/node_modules/bb-app");
    for (const module of ["node-pty", "@parcel/watcher"]) {
      mkdirSync(join(legacy, "node_modules", module), { recursive: true });
      writeFileSync(join(legacy, "node_modules", module, "index.js"), "");
    }
    mkdirSync(join(dataDir, "npm/bin"));
    symlinkSync(
      "../lib/node_modules/bb-app/dist/room-cli.js",
      join(dataDir, "npm/bin/room-cli"),
    );
    const fixture = { ...home, dataDir: realpathSync(dataDir) };
    writeServerInstallTools(fixture, 200);
    const pidPath = join(fixture.dataDir, "install-daemon.pid");
    const pids: number[] = [];
    try {
      const installed = runScript(JOIN_ARGS, fixture, {
        ROOM_INSTALL_SKIP_SERVICE: "1",
      });
      expect(installed.status, installed.stderr).toBe(0);
      pids.push(Number(readFileSync(pidPath, "utf8")));

      const repaired = runScript(
        ["--repair", "--host-id", "host-test"],
        fixture,
        { ROOM_DATA_DIR: undefined },
      );
      expect(repaired.status, repaired.stderr).toBe(0);
      pids.push(Number(readFileSync(pidPath, "utf8")));
      expect(repaired.stdout).toContain("Installing the server's bb-app build");
      expect(repaired.stdout).toContain("already joined");
      expect(
        readFileSync(join(fixture.dataDir, "curl.log"), "utf8").match(
          /\/install\/bb-app\.tgz/gu,
        ),
      ).toHaveLength(2);
      expect(() => process.kill(pids[0]!, 0)).toThrow();
      expect(() => process.kill(pids[1]!, 0)).not.toThrow();
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
    }
  });

  it("rejects a server host artifact whose digest does not match", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200, "a".repeat(64));

    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("failed SHA-256 verification");
    expect(existsSync(join(fixture.dataDir, "npm.log"))).toBe(false);
    expect(existsSync(join(fixture.dataDir, "host-artifact.sha256"))).toBe(
      false,
    );
  });

  it("refuses a join code before installing when the address hides enrollment", () => {
    const fixture = createFixture();
    writeCurlArtifactMock(fixture, 200, undefined, 404);
    const result = runScript(JOIN_ARGS, fixture);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "room-cli machine create --provider manual",
    );
    expect(readdirSync(fixture.dataDir)).toEqual([]);
    expect(existsSync(join(fixture.homeDir, ".local"))).toBe(false);
  });

  it("never falls back to other software when the server has no package", () => {
    const fixture = createFixture();
    const pathRoomAppRan = join(fixture.dataDir, "path-room-runtime-ran");
    writeServerInstallTools(fixture, 404);
    writeExecutable(
      join(fixture.binDir, "room-runtime"),
      `#!/bin/sh\n: >"${pathRoomAppRan}"\n`,
    );
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Could not download the server's room-runtime package",
    );
    expect(existsSync(join(fixture.dataDir, "npm.log"))).toBe(false);
    expect(existsSync(pathRoomAppRan)).toBe(false);
  });

  it("fails loudly when npm skipped the native add-on install scripts", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
      FAKE_NPM_SKIP_NATIVE_MODULES: "1",
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      "npm installed room-runtime, but its host native add-ons (node-pty, @parcel/watcher) did not load.",
    );
    expect(result.stderr).toContain(
      "npm_config_allow_scripts=better-sqlite3,node-pty,@parcel/watcher",
    );
    expect(existsSync(join(fixture.dataDir, "install-daemon.pid"))).toBe(false);
  });

  it("defaults the data dir to a per-server directory under ~/.cloudroom-machines", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_DATA_DIR: "",
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    const defaultDataDir = join(
      fixture.homeDir,
      ".cloudroom-machines/machine.cloudroom.dev",
    );
    expect(
      JSON.parse(readFileSync(join(defaultDataDir, "auth.json"), "utf8")),
    ).toMatchObject({ hostId: "host-test" });
    const daemonPid = Number(
      readFileSync(join(defaultDataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("reuses an existing legacy ~/.bb-machines/<host> enrollment instead of creating a duplicate install", () => {
    const fixture = createFixture();
    writeServerInstallTools(fixture, 200);
    const legacyDataDir = join(
      fixture.homeDir,
      ".bb-machines/machine.cloudroom.dev",
    );
    mkdirSync(legacyDataDir, { recursive: true });
    writeFileSync(
      join(legacyDataDir, "auth.json"),
      JSON.stringify({ hostId: "host-test", hostKey: "secret", hostType: "persistent" }),
    );
    writeFileSync(
      join(legacyDataDir, "config.json"),
      JSON.stringify({ serverUrl: "https://machine.cloudroom.dev" }),
    );
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_DATA_DIR: "",
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(fixture.homeDir, ".cloudroom-machines/machine.cloudroom.dev"))).toBe(false);
    const daemonPid = Number(
      readFileSync(join(legacyDataDir, "install-daemon.pid"), "utf8"),
    );
    process.kill(daemonPid, "SIGTERM");
  });

  it("refuses a data dir enrolled for a different host instead of faking success", () => {
    const fixture = createFixture();
    writeCurlArtifactMock(fixture, 200);
    writeExecutable(join(fixture.binDir, "room-runtime"), "#!/bin/sh\nexit 99\n");
    writeNpmInstallingFixtureRoomApp(fixture);
    writeJoinedState(fixture, "https://machine.cloudroom.dev", "host-other");
    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("credentials for a different host");
    expect(result.stdout).not.toContain("Joined successfully");
  });

  it("assigns a different port when the first enrolled-daemon port is occupied", async () => {
    const occupied = createNetServer();
    let occupiedByTest = false;
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", (error) => {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? error.code
            : undefined;
        if (code === "EADDRINUSE") {
          resolve();
          return;
        }
        reject(error);
      });
      occupied.listen(38888, "127.0.0.1", () => {
        occupiedByTest = true;
        resolve();
      });
    });
    const fixture = createFixture();
    const invocationPath = join(fixture.dataDir, "invocation");
    writeCurlArtifactMock(fixture, 200);
    writeEnrollingRoomApp(fixture, invocationPath);

    try {
      const result = runScript(JOIN_ARGS, fixture, {
        ROOM_INSTALL_SKIP_SERVICE: "1",
      });

      expect(result.status, result.stderr).toBe(0);
      const selectedPort = readFileSync(
        join(fixture.dataDir, "host-daemon-port"),
        "utf8",
      ).trim();
      expect(selectedPort).not.toBe("38888");
      expect(readFileSync(invocationPath, "utf8")).toContain(
        `--host-daemon-port\n${selectedPort}\n`,
      );
      const daemonPid = Number(
        readFileSync(join(fixture.dataDir, "install-daemon.pid"), "utf8"),
      );
      process.kill(daemonPid, "SIGTERM");
    } finally {
      if (occupiedByTest) {
        await new Promise<void>((resolve, reject) => {
          occupied.close((error) => (error ? reject(error) : resolve()));
        });
      }
    }
  });

  it("reports periodic progress while a host daemon is still joining", () => {
    const fixture = createFixture();
    writeCurlArtifactMock(fixture, 200);
    writeExecutable(
      join(fixture.binDir, "room-runtime"),
      `#!/usr/bin/env node
setInterval(() => {}, 1000);
`,
    );
    writeNpmInstallingFixtureRoomApp(fixture);
    writeExecutable(join(fixture.binDir, "sleep"), "#!/bin/sh\nexit 0\n");

    const result = runScript(JOIN_ARGS, fixture, {
      ROOM_INSTALL_SKIP_SERVICE: "1",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      "Still waiting for the temporary host daemon (5/60 checks)",
    );
    expect(result.stdout).toContain(
      "Still waiting for the temporary host daemon (60/60 checks)",
    );
    expect(result.stderr).toContain("Timed out waiting for host daemon");
  });

  it("starts a fresh macOS launch agent once and replaces it with one new process", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Darwin\n");
    writeExecutable(
      join(fixture.binDir, "launchctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "launchctl.log")}"
if [ "$1" = bootout ] && [ -f "${join(fixture.dataDir, "service-daemon.pid")}" ]; then
  service_pid=$(sed -n '1p' "${join(fixture.dataDir, "service-daemon.pid")}")
  kill "$service_pid" 2>/dev/null || true
  attempts=0
  while kill -0 "$service_pid" 2>/dev/null && [ "$attempts" -lt 100 ]; do
    attempts=$((attempts + 1))
    sleep 0.01
  done
  rm -f "${join(fixture.dataDir, "service-daemon.pid")}"
fi
if [ "$1" = bootstrap ]; then
  port=$(sed -n '1p' "${join(fixture.dataDir, "host-daemon-port")}")
  ROOM_DATA_DIR="${fixture.dataDir}" "${join(fixture.dataDir, "npm/bin/room-runtime")}" host-daemon --host-daemon-port "$port" --server-url https://machine.cloudroom.dev >/dev/null 2>&1 &
  echo $! >"${join(fixture.dataDir, "service-daemon.pid")}"
  printf 'start\n' >>"${join(fixture.dataDir, "launchctl-starts.log")}"
fi
if [ "$1" = kickstart ]; then
  printf '%s\n' 'unexpected kickstart' >&2
  exit 70
fi
`,
    );

    const firstResult = runScript([...JOIN_ARGS], fixture);
    const secondResult = runScript(
      [
        "--join-code",
        "unused-reinstall-code",
        "--host-id",
        "host-test",
        "--server",
        "https://machine.cloudroom.dev",
      ],
      fixture,
    );

    expect(firstResult.status, firstResult.stderr).toBe(0);
    expect(firstResult.stdout).toContain("already joined");
    expect(firstResult.stdout).toContain(
      "Installing the persistent Cloudroom host daemon service",
    );
    expect(firstResult.stdout).toContain(
      "Waiting for the launch agent to connect",
    );
    expect(firstResult.stdout).toContain("  ●  Cloudroom machine is ready");
    expect(secondResult.status, secondResult.stderr).toBe(0);
    expect(secondResult.stdout).toContain("already joined");
    expect(secondResult.stdout).toContain("  ●  Cloudroom machine is ready");
    expect(secondResult.stdout).toContain("server  https://machine.cloudroom.dev");
    expect(secondResult.stdout).toContain(
      "service " +
        join(
          fixture.homeDir,
          "Library/LaunchAgents/dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.plist",
        ),
    );
    const plist = readFileSync(
      join(
        fixture.homeDir,
        "Library/LaunchAgents/dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.plist",
      ),
      "utf8",
    );
    expect(plist).toContain(
      "<string>dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test</string>",
    );
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<string>host-daemon</string>");
    expect(plist).toContain("<string>--auto-update</string>");
    const selectedPort = readFileSync(
      join(fixture.dataDir, "host-daemon-port"),
      "utf8",
    ).trim();
    expect(plist).toContain(
      `<string>--host-daemon-port</string>\n    <string>${selectedPort}</string>`,
    );
    expect(plist).toContain("<string>https://machine.cloudroom.dev</string>");
    expect(plist).toContain(
      `<key>ROOM_APP_NPM_PREFIX</key><string>${realpathSync(fixture.dataDir)}/npm</string>`,
    );
    const serviceFile = join(
      fixture.homeDir,
      "Library/LaunchAgents/dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.plist",
    );
    const domain = `gui/${process.getuid?.()}`;
    expect(readFileSync(join(fixture.dataDir, "launchctl.log"), "utf8")).toBe(
      `bootout ${domain} ${serviceFile}\nbootstrap ${domain} ${serviceFile}\nbootout ${domain} ${serviceFile}\nbootstrap ${domain} ${serviceFile}\n`,
    );
    expect(
      readFileSync(join(fixture.dataDir, "launchctl-starts.log"), "utf8"),
    ).toBe("start\nstart\n");
  });

  it("replaces a matching legacy macOS launch agent with exactly one host service", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Darwin\n");
    const serviceDir = join(fixture.homeDir, "Library/LaunchAgents");
    mkdirSync(serviceDir, { recursive: true });
    const legacyServiceFile = join(
      serviceDir,
      "app.getbb.host-daemon.machine-cloudroom-dev.plist",
    );
    writeFileSync(join(fixture.dataDir, "host-daemon-port"), "45123\n");
    writeFileSync(
      legacyServiceFile,
      `<plist><dict>
<key>ProgramArguments</key><array><string>host-daemon</string><string>--host-daemon-port</string><string>45123</string></array>
<key>EnvironmentVariables</key><dict><key>ROOM_DATA_DIR</key><string>${fixture.dataDir}</string></dict>
</dict></plist>
`,
    );
    writeExecutable(
      join(fixture.binDir, "launchctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "launchctl.log")}"
if [ "$1" = bootstrap ]; then
  ROOM_DATA_DIR="${fixture.dataDir}" "${join(fixture.dataDir, "npm/bin/room-runtime")}" host-daemon --host-daemon-port 45123 --server-url https://machine.cloudroom.dev >/dev/null 2>&1 &
  echo $! >"${join(fixture.dataDir, "service-daemon.pid")}"
fi
`,
    );

    const result = runScript(JOIN_ARGS, fixture);

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(legacyServiceFile)).toBe(false);
    expect(
      readdirSync(serviceDir).filter((file) => file.endsWith(".plist")),
    ).toEqual(["dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.plist"]);
    const serviceFile = join(
      serviceDir,
      "dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.plist",
    );
    const domain = `gui/${process.getuid?.()}`;
    expect(readFileSync(join(fixture.dataDir, "launchctl.log"), "utf8")).toBe(
      `bootout ${domain} ${legacyServiceFile}\nbootout ${domain} ${serviceFile}\nbootstrap ${domain} ${serviceFile}\n`,
    );
  });

  it("reports launchctl bootstrap failures", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Darwin\n");
    writeExecutable(
      join(fixture.binDir, "launchctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "launchctl.log")}"
if [ "$1" = bootstrap ]; then
  printf '%s\n' 'fixture bootstrap failure' >&2
  exit 36
fi
`,
    );

    const result = runScript(JOIN_ARGS, fixture);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Could not register the Cloudroom host-daemon launch agent dev.cloudroom.host-daemon.machine-cloudroom-dev-host-test.",
    );
    expect(result.stderr).toContain("launchctl: fixture bootstrap failure");
  });

  it("treats launch-agent readiness as authoritative after bootstrap", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Darwin\n");
    writeExecutable(
      join(fixture.binDir, "launchctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "launchctl.log")}"
`,
    );
    writeExecutable(join(fixture.binDir, "sleep"), "#!/bin/sh\nexit 0\n");

    const result = runScript(JOIN_ARGS, fixture);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "The Cloudroom host-daemon launch agent started but did not connect to https://machine.cloudroom.dev.",
    );
    expect(result.stderr).toContain(
      `See ${fixture.dataDir}/logs/launchd.log for the daemon error.`,
    );
    expect(result.stdout).toContain(
      "Still waiting for the launch agent (60/60 checks)",
    );
  }, 15_000);

  it("restarts an active Linux systemd user unit after replacing it", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Linux\n");
    writeExecutable(
      join(fixture.binDir, "systemctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "systemctl.log")}"
if [ "$*" = "--user restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service" ]; then
  port=$(sed -n '1p' "${join(fixture.dataDir, "host-daemon-port")}")
  ROOM_DATA_DIR="${fixture.dataDir}" "${join(fixture.dataDir, "npm/bin/room-runtime")}" host-daemon --host-daemon-port "$port" --server-url https://machine.cloudroom.dev >/dev/null 2>&1 &
  echo $! >"${join(fixture.dataDir, "service-daemon.pid")}"
fi
`,
    );

    const result = runScript(
      [
        "--join-code",
        "unused-fresh-code",
        "--host-id",
        "host-test",
        "--server",
        "https://machine.cloudroom.dev",
      ],
      fixture,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("already joined");
    expect(result.stdout).toContain(
      "Waiting for the systemd service to connect",
    );
    const unit = readFileSync(
      join(
        fixture.homeDir,
        ".config/systemd/user/cloudroom-host-daemon-machine-cloudroom-dev-host-test.service",
      ),
      "utf8",
    );
    const selectedPort = readFileSync(
      join(fixture.dataDir, "host-daemon-port"),
      "utf8",
    ).trim();
    expect(unit).toContain(
      `host-daemon --auto-update --host-daemon-port "${selectedPort}" --server-url "https://machine.cloudroom.dev"`,
    );
    expect(unit).toContain(
      `Environment="ROOM_APP_NPM_PREFIX=${realpathSync(fixture.dataDir)}/npm"`,
    );
    expect(readFileSync(join(fixture.dataDir, "systemctl.log"), "utf8")).toBe(
      "--user daemon-reload\n--user enable cloudroom-host-daemon-machine-cloudroom-dev-host-test.service\n--user restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service\n",
    );
  });

  it.each([false, true])(
    "installs a persistent root system unit (container=%s)",
    (container) => {
      const fixture = createFixture();
      writeJoinedState(fixture);
      writeServerInstallTools(fixture, 200);
      writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Linux\n");
      writeExecutable(join(fixture.binDir, "id"), "#!/bin/sh\necho 0\n");
      writeExecutable(join(fixture.binDir, "ps"), "#!/bin/sh\necho systemd\n");
      writeExecutable(
        join(fixture.binDir, "systemd-detect-virt"),
        `#!/bin/sh\nexit ${container ? 0 : 1}\n`,
      );
      const scope = container ? "--user" : "--system";
      writeExecutable(
        join(fixture.binDir, "systemctl"),
        `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "systemctl.log")}"
if [ "$*" = "${scope} restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service" ]; then
  port=$(sed -n '1p' "${join(fixture.dataDir, "host-daemon-port")}")
  ROOM_DATA_DIR="${fixture.dataDir}" "${join(fixture.dataDir, "npm/bin/room-runtime")}" host-daemon --host-daemon-port "$port" --server-url https://machine.cloudroom.dev >/dev/null 2>&1 &
  echo $! >"${join(fixture.dataDir, "service-daemon.pid")}"
fi
`,
      );

      const result = runScript(
        [
          "--join-code",
          "unused-fresh-code",
          "--host-id",
          "host-test",
          "--server",
          "https://machine.cloudroom.dev",
        ],
        fixture,
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("already joined");
      expect(result.stdout).toContain(
        "Waiting for the systemd service to connect",
      );
      const unit = readFileSync(
        container
          ? join(
              fixture.homeDir,
              ".config/systemd/user/cloudroom-host-daemon-machine-cloudroom-dev-host-test.service",
            )
          : join(
              fixture.dataDir,
              "systemd/cloudroom-host-daemon-machine-cloudroom-dev-host-test.service",
            ),
        "utf8",
      );
      const selectedPort = readFileSync(
        join(fixture.dataDir, "host-daemon-port"),
        "utf8",
      ).trim();
      expect(unit).toContain(
        `host-daemon --auto-update --host-daemon-port "${selectedPort}" --server-url "https://machine.cloudroom.dev"`,
      );
      expect(unit).toContain(
        `Environment="ROOM_APP_NPM_PREFIX=${realpathSync(fixture.dataDir)}/npm"`,
      );
      expect(unit).toContain(
        container ? "WantedBy=default.target" : "WantedBy=multi-user.target",
      );
      // Root system services start with no HOME (#3834).
      expect(unit).toContain(`Environment="HOME=${fixture.homeDir}"`);
      const enableUnit = container
        ? "cloudroom-host-daemon-machine-cloudroom-dev-host-test.service"
        : join(
            realpathSync(fixture.dataDir),
            "systemd/cloudroom-host-daemon-machine-cloudroom-dev-host-test.service",
          );
      expect(readFileSync(join(fixture.dataDir, "systemctl.log"), "utf8")).toBe(
        `${scope} daemon-reload\n${scope} enable ${enableUnit}\n${scope} restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service\n`,
      );
    },
  );

  it("replaces a matching legacy systemd unit with exactly one host service", () => {
    const fixture = createFixture();
    writeJoinedState(fixture);
    writeServerInstallTools(fixture, 200);
    writeExecutable(join(fixture.binDir, "uname"), "#!/bin/sh\necho Linux\n");
    const serviceDir = join(fixture.homeDir, ".config/systemd/user");
    mkdirSync(serviceDir, { recursive: true });
    const legacyServiceFile = join(
      serviceDir,
      "bb-host-daemon-machine-cloudroom-dev.service",
    );
    writeFileSync(join(fixture.dataDir, "host-daemon-port"), "45123\n");
    writeFileSync(
      legacyServiceFile,
      `[Service]
ExecStart="node" "bb-app" host-daemon --auto-update --host-daemon-port "45123" --server-url "https://machine.cloudroom.dev"
Environment="ROOM_DATA_DIR=${fixture.dataDir}"
`,
    );
    writeExecutable(
      join(fixture.binDir, "systemctl"),
      `#!/bin/sh
printf '%s\n' "$*" >>"${join(fixture.dataDir, "systemctl.log")}"
if [ "$*" = "--user restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service" ]; then
  ROOM_DATA_DIR="${fixture.dataDir}" "${join(fixture.dataDir, "npm/bin/room-runtime")}" host-daemon --host-daemon-port 45123 --server-url https://machine.cloudroom.dev >/dev/null 2>&1 &
  echo $! >"${join(fixture.dataDir, "service-daemon.pid")}"
fi
`,
    );

    const result = runScript(JOIN_ARGS, fixture);

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(legacyServiceFile)).toBe(false);
    expect(
      readdirSync(serviceDir).filter((file) => file.endsWith(".service")),
    ).toEqual(["cloudroom-host-daemon-machine-cloudroom-dev-host-test.service"]);
    expect(readFileSync(join(fixture.dataDir, "systemctl.log"), "utf8")).toBe(
      "--user disable --now bb-host-daemon-machine-cloudroom-dev.service\n--user daemon-reload\n--user enable cloudroom-host-daemon-machine-cloudroom-dev-host-test.service\n--user restart cloudroom-host-daemon-machine-cloudroom-dev-host-test.service\n",
    );
  });
});

describe("install-locked.mjs", () => {
  const sha512 = (text: string) =>
    `sha512-${createHash("sha512").update(text).digest("base64")}`;
  const prefixArgs = [
    "--allow-scripts=@s/dep,other",
    "--prefix",
    "/machine/npm",
  ];

  // Runs the script from <work>/package beside a caller's file, with a fake npm.
  function run(served: string, args: string[], onPack = "", dir = "package") {
    const fixture = createFixture();
    const work = join(realpathSync(fixture.dataDir), "work");
    const script = join(work, dir, "dist/install-locked.mjs");
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync(
      join(fixtureTarballDir, "package/dist/install-locked.mjs"),
      script,
    );
    writeFileSync(join(work, "room-runtime.tgz"), "the caller's");
    writeFileSync(
      join(work, dir, "package.json"),
      JSON.stringify({
        name: "room-runtime",
        version: "1.0.0",
        dependencies: { "@s/dep": "1.0.0" },
        dependencyIntegrity: { "@s/dep": sha512("locked") },
      }),
    );
    const npmLog = join(fixture.dataDir, "npm.log");
    const installed = join(fixture.dataDir, "installed.tgz");
    writeExecutable(
      join(fixture.binDir, "npm"),
      `#!/bin/sh
printf '%s\\n' "$*" >>"${npmLog}"
for arg; do
  [ "$1 $previous" != "pack --pack-destination" ] || { ${onPack} printf '%s' '${served}' >"$arg/s-dep-1.0.0.tgz"; }
  previous=$arg
done
[ "$1" != install ] || cp "$arg" "${installed}"
`,
    );
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
    const calls = existsSync(npmLog)
      ? readFileSync(npmLog, "utf8").trim().split("\n")
      : [];
    const dependencies = calls[0]?.split(" ").at(-2) ?? "";
    return { calls, dependencies, installed, result, work };
  }

  it.each([
    ["installs from the tarballs it checked", "locked", 0],
    ["refuses a tarball whose sha512 isn't the lock's", "changed", 1],
  ])("%s", (_, served, status) => {
    const { calls, dependencies, installed, result, work } = run(
      served,
      prefixArgs,
    );

    expect(result.status, result.stderr).toBe(status);
    expect(dirname(dependencies)).toBe(work);
    expect(calls[0]).toBe(
      `pack -g ${prefixArgs.join(" ")} --loglevel=warn --pack-destination ${dependencies} @s/dep@1.0.0`,
    );
    const dep = `file:${dependencies}/s-dep-1.0.0.tgz`;
    if (status === 0) {
      expect(calls[1]).toBe(
        `install -g --allow-scripts=@s/dep,other,${dep} --prefix /machine/npm ${dependencies}/locked.tgz`,
      );
      const locked = execFileSync(
        "tar",
        ["-xzOf", installed, "package/package.json"],
        { encoding: "utf8" },
      );
      expect(JSON.parse(locked).dependencies).toEqual({ "@s/dep": dep });
    } else {
      expect(result.stderr).toContain(
        "@s/dep@1.0.0 from the npm registry doesn't match Cloudroom's lock",
      );
      expect(calls).toHaveLength(1);
    }
    // It removes what it unpacked and fetched, and nothing of the caller's.
    expect(readdirSync(work)).toEqual(["room-runtime.tgz"]);
  });

  it("packs with npm's own config when the caller passes none", () => {
    const { calls, dependencies, result } = run("locked", []);

    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual([
      `pack -g --loglevel=warn --pack-destination ${dependencies} @s/dep@1.0.0`,
      `install -g ${dependencies}/locked.tgz`,
    ]);
  });

  it("still cleans up when a stop signals npm and the installer", () => {
    const { calls, result, work } = run(
      "locked",
      prefixArgs,
      "kill -TERM $PPID; kill -TERM $$;",
    );

    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(calls).toHaveLength(1);
    expect(readdirSync(work)).toEqual(["room-runtime.tgz"]);
  });

  it("refuses to run from a source or installed copy", () => {
    const { calls, result, work } = run(
      "locked",
      prefixArgs,
      "",
      "room-runtime",
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not an unpacked tarball");
    expect(calls).toEqual([]);
    expect(readdirSync(work).sort()).toEqual([
      "room-runtime",
      "room-runtime.tgz",
    ]);
  });
});
