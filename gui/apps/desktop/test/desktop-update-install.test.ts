import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appOnOtherVolume,
  IDLE_INSTALL_AFTER_MS,
  listShipItStaging,
  removeShipItStaging,
  shipItGaveUp,
  startIdleInstall,
  type IdleInstallArgs,
} from "../src/desktop-update-install.js";

const MINUTE = 60_000;
let stop: () => void = () => {};

// A Mac with a downloaded update: `time` is the clock, `lastInput` the last keyboard or mouse use.
function mac(overrides: Partial<IdleInstallArgs> = {}) {
  const state = { time: 0, lastInput: 0, running: false, installs: 0, reports: [] as Array<number | null> };
  const idleInstall = startIdleInstall({
    isUpdateDownloaded: () => true,
    systemIdleSeconds: () => (state.time - state.lastInput) / 1000,
    hasRunningThreads: async () => state.running,
    report: async (installAt) => {
      state.reports.push(installAt);
      return false;
    },
    install: async () => {
      state.installs += 1;
    },
    now: () => state.time,
    ...overrides,
  });
  stop = idleInstall.stop;
  return { state, check: idleInstall.check };
}

afterEach(() => stop());

describe("idle update install", () => {
  it("installs once, 10 minutes after the last keyboard or mouse use", async () => {
    const { state, check } = mac();
    state.time = 5 * MINUTE;
    state.lastInput = 5 * MINUTE;
    await check();
    expect(state.reports).toEqual([5 * MINUTE + IDLE_INSTALL_AFTER_MS]);

    state.time = 15 * MINUTE - 1;
    await check();
    expect(state.installs).toBe(0);

    state.time = 15 * MINUTE;
    await check();
    state.time = 30 * MINUTE;
    await check();
    expect(state.installs).toBe(1);
  });

  it("waits while Local agents run, and 10 minutes after they stop", async () => {
    const { state, check } = mac();
    state.running = true;
    state.time = 60 * MINUTE;
    await check();
    expect(state.reports).toEqual([null]);
    expect(state.installs).toBe(0);

    state.running = false;
    state.time = 69 * MINUTE;
    await check();
    expect(state.installs).toBe(0);
    state.time = 70 * MINUTE;
    await check();
    expect(state.installs).toBe(1);
  });

  it("waits while an idle thread's background job runs, and 10 minutes after its last end (#1114)", async () => {
    let background = true;
    const { state, check } = mac({ hasBackgroundWork: async () => background });
    // Checks every 15 s; `at` flips the job at those minutes, until the install or `until`.
    async function run(until: number, at: Record<number, boolean> = {}) {
      for (; state.time <= until && state.installs === 0; state.time += 15_000) {
        background = at[state.time / MINUTE] ?? background;
        await check();
      }
    }
    state.time = 10 * MINUTE;
    // Ends at 11, starts again during the grace at 12, ends for good at 20:45.
    await run(32 * MINUTE, { 11: false, 12: true, 20.75: false });
    expect(state.installs).toBe(1);
    expect(state.time - 15_000).toBe(30.75 * MINUTE);
  });

  it("installs as before when the background work check fails", async () => {
    const { state, check } = mac({ hasBackgroundWork: () => Promise.reject(new Error("list timed out")) });
    state.time = 10 * MINUTE;
    await check();
    expect(state.installs).toBe(1);
  });

  it("stops waiting 24 h after the first wait, even when the work flaps or a check fails", async () => {
    let calls = 0;
    // Mostly running, but one check in 40 says it ended and one in 40 fails: neither may restart the 24 h.
    const { state, check } = mac({
      hasBackgroundWork: async () => {
        calls += 1;
        if (calls % 40 === 0) return false;
        if (calls % 40 === 20) throw new Error("list timed out");
        return true;
      },
    });
    for (state.time = 10 * MINUTE; state.time < (24 * 60 + 10) * MINUTE; state.time += 15_000) await check();
    expect(state.installs).toBe(0);
    await check();
    expect(state.installs).toBe(1);
  });

  it("treats a failed agent check as busy", async () => {
    const { state, check } = mac({ hasRunningThreads: () => Promise.reject(new Error("server down")) });
    state.time = 60 * MINUTE;
    await check();
    expect(state.installs).toBe(0);
  });

  it("installs at once when a window asks to restart", async () => {
    const { state, check } = mac({ report: async () => true });
    state.running = true;
    await check();
    expect(state.installs).toBe(1);
  });

  it("after a failed restart, still reports the update but installs only when a window asks", async () => {
    let asked = false;
    const { state, check } = mac({
      autoInstall: false,
      report: async (installAt) => {
        state.reports.push(installAt);
        return asked;
      },
    });
    state.time = 60 * MINUTE;
    await check();
    expect(state.reports).toEqual([null]);
    expect(state.installs).toBe(0);
    asked = true;
    await check();
    expect(state.installs).toBe(1);
  });

  it("installs only once when a slow check overlaps the next one", async () => {
    let answer: (running: boolean) => void = () => {};
    const slow = new Promise<boolean>((resolve) => (answer = resolve));
    const { state, check } = mac({ hasRunningThreads: () => slow, report: async () => true });
    const first = check();
    const second = check();
    answer(false);
    await Promise.all([first, second]);
    expect(state.installs).toBe(1);
  });
});

describe("app on another disk (#2511)", () => {
  // /Applications sits on the boot disk's data volume (16); an external drive is 42.
  const devs: Record<string, number> = {
    "/Applications": 16,
    "/Applications/Cloudroom.app": 16,
    "/Users/a/Applications/Cloudroom.app": 16,
    "/Volumes/T7/Cloudroom.app": 42,
  };
  const stat = (path: string) => {
    if (devs[path] === undefined) throw new Error("ENOENT");
    return { dev: devs[path] };
  };
  const onOther = (bundle: string) =>
    appOnOtherVolume(`${bundle}/Contents/MacOS/Cloudroom`, stat);

  it("turns self-update off only for a bundle off the boot disk", () => {
    expect(onOther("/Applications/Cloudroom.app")).toBe(false);
    expect(onOther("/Users/a/Applications/Cloudroom.app")).toBe(false);
    expect(onOther("/Volumes/T7/Cloudroom.app")).toBe(true);
    expect(onOther("/Volumes/Gone/Cloudroom.app")).toBe(true);
    expect(appOnOtherVolume("/usr/bin/node", stat)).toBe(false);
  });
});

describe("Squirrel.Mac's ShipIt folder (#4305)", () => {
  const since = new Date(2026, 11, 10, 20).getTime();
  const line = (hour: number, message: string) =>
    `2026-12-10 ${hour}:28:45.196 ShipIt[19134:8009766] ${message}`;

  it("says ShipIt gave up only when its last outcome since this version first ran was an abort or a cancel", () => {
    const tooMany = line(21, "Too many attempts to install, aborting update");
    const gone = line(
      21,
      "Update bundle /x/update.Ji0yavW/Cloudroom.app no longer exists, aborting update",
    );
    const cancelled = line(
      21,
      'Installation cancelled: Error Domain=SQRLInstallerErrorDomain Code=-9 "App Still Running Error"',
    );
    expect(
      shipItGaveUp(
        `${line(20, "Beginning installation")}\n${tooMany}\nShipIt quitting`,
        since,
      ),
    ).toBe(true);
    expect(shipItGaveUp(gone, since)).toBe(true);
    expect(shipItGaveUp(cancelled, since)).toBe(true);
    expect(
      shipItGaveUp(
        `${tooMany}\n${line(22, "Installation completed successfully")}`,
        since,
      ),
    ).toBe(false);
    expect(
      shipItGaveUp(
        line(19, "Too many attempts to install, aborting update"),
        since,
      ),
    ).toBe(false);
    expect(
      shipItGaveUp(
        `${line(21, "Installation error: x")}\n    , aborting update`,
        since,
      ),
    ).toBe(false);
  });

  it("removes only the listed update.* folders, never the staged one, the running app, or a symlink's target", async () => {
    // Resolved like process.execPath: macOS temp folders sit behind a symlink.
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "shipit-"));
    const dir = join(root, "dev.cloudroom.gui.ShipIt");
    for (const name of [
      "update.Old0001",
      "update.Staged1",
      "update.Runs001/Cloudroom.app/Contents/MacOS",
      "other",
      "user/keep",
    ]) {
      await fs.mkdir(join(dir, name), { recursive: true });
    }
    await fs.writeFile(join(dir, "update.file"), "");
    await fs.symlink(join(dir, "user"), join(dir, "update.link"));
    await fs.writeFile(
      join(dir, "ShipItState.plist"),
      JSON.stringify({
        updateBundleURL: `file://${dir}/update.Staged1/Cloudroom.app/`,
      }).replaceAll("/", "\\/"),
    );
    const listed = await listShipItStaging(dir, fs);
    expect(listed.sort()).toEqual([
      "update.Old0001",
      "update.Runs001",
      "update.Staged1",
    ]);
    await fs.mkdir(join(dir, "update.NewOne1"));
    const execPath = join(
      dir,
      "update.Runs001/Cloudroom.app/Contents/MacOS/Cloudroom",
    );
    expect(await removeShipItStaging(dir, listed, execPath, fs)).toBe(1);
    expect((await fs.readdir(dir)).sort()).toEqual([
      "ShipItState.plist",
      "other",
      "update.NewOne1",
      "update.Runs001",
      "update.Staged1",
      "update.file",
      "update.link",
      "user",
    ]);
    expect(await fs.readdir(join(dir, "user"))).toEqual(["keep"]);
    // A symlinked ShipIt folder is never followed.
    await fs.symlink(dir, join(root, "linked.ShipIt"));
    expect(await listShipItStaging(join(root, "linked.ShipIt"), fs)).toEqual(
      [],
    );
    await fs.rm(root, { recursive: true, force: true });
  });
});
