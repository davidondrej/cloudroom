import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appImageRoomCliShim,
  ensureRoomCliShim,
  ensureWindowsRoomCliShims,
  resolveBundledRoomCliPath,
  windowsRoomCliShims,
} from "../src/room-cli-shim.js";

let root: string;
let homeDir: string;
let shimPath: string;

async function installApp(
  appDir: string,
  resources = "Contents/Resources",
): Promise<string> {
  const cliPath = resolveBundledRoomCliPath(
    join(root, appDir, resources, "app.asar"),
  );
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(
    cliPath,
    "console.log(JSON.stringify(process.argv.slice(1)));\n",
  );
  await chmod(cliPath, 0o755);
  return cliPath;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "room-cli-shim-"));
  homeDir = join(root, "home");
  shimPath = join(homeDir, ".local/bin/room-cli");
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

describe("room-cli shim", () => {
  it("resolves the CLI bundled beside the app asar", () => {
    expect(
      resolveBundledRoomCliPath(
        "/Applications/Cloudroom.app/Contents/Resources/app.asar",
      ),
    ).toBe(
      "/Applications/Cloudroom.app/Contents/Resources/app.asar.unpacked/node_modules/room-runtime/host-daemon/dist/room-cli",
    );
  });

  it("creates the shim, then leaves it alone on the next startup", async () => {
    const cliPath = await installApp("Cloudroom.app");

    await expect(
      ensureRoomCliShim({ cliPath, homeDir }),
    ).resolves.toMatchObject({ kind: "created" });
    await expect(
      ensureRoomCliShim({ cliPath, homeDir }),
    ).resolves.toMatchObject({ kind: "unchanged" });
    expect(await readlink(shimPath)).toBe(cliPath);
  });

  it("runs room-cli by name from mac run without replacing a user's local CLI", async () => {
    const cliPath = await installApp("Cloudroom.app");
    const dataDir = join(homeDir, "app data");
    await writeFile(cliPath, '#!/bin/sh\necho "bundled $*"\n');
    await mkdir(dirname(shimPath), { recursive: true });
    await writeFile(shimPath, "#!/bin/sh\necho mine\n", { mode: 0o755 });

    await ensureRoomCliShim({ cliPath, homeDir, dataDir });
    const run = (PATH: string) =>
      execFileSync("/bin/sh", ["-c", "room-cli loop list --cloud"], {
        env: { PATH },
        encoding: "utf8",
      });
    expect(run(join(dataDir, "bin"))).toBe("bundled loop list --cloud\n");
    expect(run(dirname(shimPath))).toBe("mine\n");
  });

  it("repoints a link left by a moved app or an old CLI name", async () => {
    const cliPath = await installApp("Moved/Cloudroom.app");
    await mkdir(dirname(shimPath), { recursive: true });
    await symlink(
      "/Applications/Cloudroom.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/room",
      shimPath,
    );

    await expect(
      ensureRoomCliShim({ cliPath, homeDir }),
    ).resolves.toMatchObject({ kind: "repaired" });
    expect(await readlink(shimPath)).toBe(cliPath);
  });

  it("never replaces a file or link the user owns", async () => {
    const cliPath = await installApp("Cloudroom.app");
    await mkdir(dirname(shimPath), { recursive: true });
    await writeFile(shimPath, "#!/bin/sh\necho mine\n");

    await expect(
      ensureRoomCliShim({ cliPath, homeDir }),
    ).resolves.toMatchObject({
      kind: "skipped",
      reason: "user-owned",
    });
    expect(await readFile(shimPath, "utf8")).toBe("#!/bin/sh\necho mine\n");

    const appImagePath = "/opt/Cloudroom.AppImage";
    const ours = appImageRoomCliShim(appImagePath);
    const mine = ours
      .replace(/\n# Managed by Cloudroom.*/u, "")
      .replace("exec ", "exec env ROOM_SERVER_URL=http://127.0.0.1:9 ");
    await writeFile(shimPath, mine);
    await expect(
      ensureRoomCliShim({ appImagePath, cliPath, homeDir }),
    ).resolves.toMatchObject({ reason: "user-owned" });
    expect(await readFile(shimPath, "utf8")).toBe(mine);

    await writeFile(shimPath, ours.replace("exec ", "exec env OLD=1 "));
    await expect(
      ensureRoomCliShim({ appImagePath, cliPath, homeDir }),
    ).resolves.toMatchObject({ kind: "repaired" });
    expect(await readFile(shimPath, "utf8")).toBe(ours);

    await rm(shimPath);
    await symlink("/Users/me/code/room-cli-dev", shimPath);
    await expect(
      ensureRoomCliShim({ cliPath, homeDir }),
    ).resolves.toMatchObject({ reason: "user-owned" });
    expect(await readlink(shimPath)).toBe("/Users/me/code/room-cli-dev");
  });

  it("runs the AppImage itself, so a new mount after a restart still works", async () => {
    const appImagePath = join(root, "Apps/Cloud'room.AppImage");
    const oldCli = await installApp(".mount_old", "resources");
    const newCli = await installApp(".mount_new", "resources");
    await mkdir(dirname(appImagePath), { recursive: true });
    await writeFile(
      appImagePath,
      `#!/bin/sh\ns=--no-sandbox\nfor a in "$@"; do [ "$a" = --no-sandbox ] && s=; done\nAPPDIR='${join(root, ".mount_new")}' exec '${process.execPath}' \${s:+"$s"} "$@"\n`,
    );
    await chmod(appImagePath, 0o755);

    await expect(
      ensureRoomCliShim({ appImagePath, cliPath: oldCli, homeDir }),
    ).resolves.toMatchObject({ kind: "created" });
    await expect(
      ensureRoomCliShim({ appImagePath, cliPath: newCli, homeDir }),
    ).resolves.toMatchObject({ kind: "unchanged" });
    expect(
      JSON.parse(
        execFileSync(shimPath, ["thread", "show", "Ada's thread"], {
          encoding: "utf8",
        }),
      ),
    ).toEqual([newCli, "thread", "show", "Ada's thread"]);

    await chmod(shimPath, 0o644);
    await expect(
      ensureRoomCliShim({ appImagePath, cliPath: newCli, homeDir }),
    ).resolves.toMatchObject({ kind: "repaired" });
    expect((await lstat(shimPath)).mode & 0o100).not.toBe(0);
    await expect(
      ensureRoomCliShim({ cliPath: newCli, homeDir }),
    ).resolves.toMatchObject({ kind: "repaired" });
    expect(await readlink(shimPath)).toBe(newCli);
  });

  it("prefers a bundled ROOM_CLI over mounting the AppImage", async () => {
    const appImagePath = join(root, "Cloudroom.AppImage");
    const envCli = join(root, "bundled room-cli");
    await writeFile(appImagePath, "#!/bin/sh\necho appimage\n", {
      mode: 0o755,
    });
    await writeFile(
      envCli,
      '#!/bin/sh\necho "$ROOM_CLI_REEXEC" "$@"\nexit 3\n',
      { mode: 0o755 },
    );
    await ensureRoomCliShim({
      appImagePath,
      cliPath: await installApp("a"),
      homeDir,
    });
    for (const [env, stdout, status] of [
      [{ ROOM_CLI: envCli }, "1 status Ada's thread\n", 3],
      [{ ROOM_CLI: join(root, "gone") }, "appimage\n", 0],
      [{ ROOM_CLI: envCli, ROOM_CLI_REEXEC: "1" }, "appimage\n", 0],
    ] as const) {
      const run = spawnSync(shimPath, ["status", "Ada's thread"], {
        encoding: "utf8",
        env,
      });
      expect([run.stdout, run.status]).toEqual([stdout, status]);
    }
  });

  it("writes Windows shims that reach a non-ASCII user folder through %~dp0", () => {
    const home = "C:\\Users\\Дмитрий";
    const dist =
      "AppData\\Local\\Programs\\Cloudroom\\resources\\app.asar.unpacked\\node_modules\\room-runtime\\host-daemon\\dist";
    const note =
      "Managed by Cloudroom, which rewrites it on launch. Delete this line to keep your own edits.";
    expect(
      windowsRoomCliShims(
        win32.join(home, ".local", "bin"),
        win32.join(home, dist, "room-cli"),
      ),
    ).toEqual({
      cmd: `@echo off\r\nrem ${note}\r\n"%~dp0..\\..\\${dist}\\room-cli.cmd" %*\r\n`,
      sh: `#!/bin/sh\n# ${note}\nexec 'C:/Users/Дмитрий/${dist.replaceAll("\\", "/")}/room-cli' "$@"\n`,
    });
    expect(
      windowsRoomCliShims("C:\\Users\\a\\.local\\bin", "D:\\100%\\room-cli")
        .cmd,
    ).toContain('\r\n"D:\\100%%\\room-cli.cmd" %*\r\n');
  });

  it("keeps Windows shims and the user Path up to date, never a user's own file", async () => {
    const cliPath = await installApp("Cloud'room", "resources");
    await writeFile(cliPath, "#!/bin/sh\nprintf '%s|' \"$@\"\n");
    await writeFile(`${cliPath}.cmd`, "");
    const cmdPath = `${shimPath}.cmd`;
    const dir = dirname(shimPath);
    let added = 0;
    const ensure = (path = "C:\\Windows") =>
      ensureWindowsRoomCliShims({
        addToUserPath: async () => {
          added += 1;
          return "added\r\n";
        },
        cliPath,
        homeDir,
        path,
      });

    await expect(ensure()).resolves.toMatchObject([
      { kind: "created", shimPath: cmdPath },
      { kind: "created", shimPath },
      { kind: "added-to-path", shimPath: dir },
    ]);
    await expect(ensure(`C:\\Windows;${dir}\\`)).resolves.toMatchObject([
      { kind: "unchanged" },
      { kind: "unchanged" },
    ]);
    expect(added).toBe(1);
    expect(
      execFileSync(shimPath, ["thread", "show", "Ada's thread"], {
        encoding: "utf8",
      }),
    ).toBe("thread|show|Ada's thread|");
    // Windows reports no execute bit, so that alone must not rewrite a shim on every start.
    await chmod(cmdPath, 0o644);
    await expect(ensure(dir)).resolves.toMatchObject([
      { kind: "unchanged" },
      { kind: "unchanged" },
    ]);

    const ours = await readFile(shimPath, "utf8");
    await writeFile(shimPath, ours.replace("exec ", "exec env OLD=1 "));
    await writeFile(cmdPath, "@echo off\r\nmine.exe %*\r\n");
    await expect(ensure(dir)).resolves.toMatchObject([
      { kind: "skipped", reason: "user-owned" },
      { kind: "repaired" },
    ]);
    expect(await readFile(shimPath, "utf8")).toBe(ours);
    expect(await readFile(cmdPath, "utf8")).toBe(
      "@echo off\r\nmine.exe %*\r\n",
    );

    // With neither shim ours, or no bundled launcher, the user Path is left alone.
    await writeFile(shimPath, "#!/bin/sh\necho mine\n");
    await expect(ensure()).resolves.toMatchObject([
      { reason: "user-owned" },
      { reason: "user-owned" },
    ]);
    await rm(`${cliPath}.cmd`);
    await expect(ensure()).resolves.toMatchObject([
      { reason: "missing-cli" },
      { reason: "missing-cli" },
    ]);
    expect(added).toBe(1);
  });

  it("does not link to a missing or translocated app", async () => {
    await expect(
      ensureRoomCliShim({ cliPath: join(root, "missing/room-cli"), homeDir }),
    ).resolves.toMatchObject({ reason: "missing-cli" });
    const translocated = await installApp(
      "AppTranslocation/ABC/d/Cloudroom.app",
    );
    await expect(
      ensureRoomCliShim({ cliPath: translocated, homeDir }),
    ).resolves.toMatchObject({
      reason: "translocated",
    });
    await expect(lstat(shimPath)).rejects.toThrow();
  });
});
