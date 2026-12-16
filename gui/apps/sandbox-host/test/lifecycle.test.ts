// Sleep, archive, restore and remove: with a fake driver anywhere, and with real containers where Docker is.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { DEFAULTS } from "../src/config.js";
import { DockerDriver } from "../src/driver/docker.js";
import { FORCE_AFTER_MS } from "../src/lifecycle.js";
import { containerName } from "../src/sandboxes.js";
import { FakeDriver } from "./fake-driver.js";
import { hasDocker, startHost, TEST_DRIVER, type TestHost } from "./helpers.js";

const PROJECT = { id: "proj_test", repository: null, folder: "test" };
const IDLE_MS = 1_000;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const each of cleanup.splice(0).reverse()) await each();
});

const directoryFor = (target: TestHost) =>
  new SandboxDirectory(async () => ({
    website: target.url,
    userId: target.owner.id,
    token: target.owner.sandboxToken,
  }));

async function fakeHost() {
  const driver = new FakeDriver();
  const host = await startHost(
    { mode: "sandboxes", idleMs: IDLE_MS },
    { driver },
  );
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  return { host, driver, directory: directoryFor(host) };
}

it("sleeps an idle sandbox, and wakes it again as a resume", async () => {
  const { host, driver, directory } = await fakeHost();
  const first = await directory.connection("thr_life_a", PROJECT, true);
  const record = host.host.sandboxes.record(host.owner.id, "thr_life_a")!;

  // Not idle long enough yet.
  await host.host.lifecycle.sweep(record.lastActive + IDLE_MS / 2);
  expect(await directory.state("thr_life_a")).toBe("awake");

  await host.host.lifecycle.sweep(record.lastActive + IDLE_MS + 1);
  expect(await directory.state("thr_life_a")).toBe("asleep");
  expect(await driver.status(containerName(record))).toBe("stopped");
  expect(host.host.sandboxes.awake(host.owner.id)).toEqual([]);

  // The app drops a thread's cached connection once the thread leaves the awake list; a fresh directory has none.
  const again = await directoryFor(host).connection(
    "thr_life_a",
    PROJECT,
    true,
  );
  expect(again).toEqual(first);
  expect(record.generation).toBe(2);
});

it("keeps a busy sandbox awake, tries again after another idle period, and stops it after two hours", async () => {
  const { host, driver, directory } = await fakeHost();
  await directory.connection("thr_life_b", PROJECT, true);
  const record = host.host.sandboxes.record(host.owner.id, "thr_life_b")!;
  const name = containerName(record);
  driver.drainAnswer = { drained: false, reason: "background_jobs" };
  const start = record.lastActive;

  await host.host.lifecycle.sweep(start + IDLE_MS + 1);
  expect(record.state).toBe("awake");
  const drains = () =>
    driver.sandboxes
      .get(name)!
      .posts.filter((each) => each.path.startsWith("/v1/drain")).length;
  expect(drains()).toBe(1);

  // Within the next idle period it is not asked again.
  await host.host.lifecycle.sweep(start + IDLE_MS + 2);
  expect(drains()).toBe(1);
  await host.host.lifecycle.sweep(start + 2 * IDLE_MS + 2);
  expect(drains()).toBe(2);
  expect(record.state).toBe("awake");

  await host.host.lifecycle.sweep(start + FORCE_AFTER_MS + 1);
  expect(record.state).toBe("asleep");
  expect(await driver.status(name)).toBe("stopped");
});

it("archives with an archive drain, restores to asleep, and removes the container and record", async () => {
  const { host, driver, directory } = await fakeHost();
  await directory.connection("thr_life_c", PROJECT, true);
  const record = host.host.sandboxes.record(host.owner.id, "thr_life_c")!;
  const name = containerName(record);
  // Busy does not stop an archive.
  driver.drainAnswer = { drained: false, reason: "session_busy" };

  await directory.archive("thr_life_c");
  expect(await directory.state("thr_life_c")).toBe("archived");
  expect(await driver.status(name)).toBe("stopped");
  expect(
    driver.sandboxes
      .get(name)!
      .posts.filter((each) => each.path.startsWith("/v1/drain")),
  ).toEqual([{ path: "/v1/drain?archive=true", body: { hold: true } }]);

  await directory.restore("thr_life_c", "ses_x");
  expect(await directory.state("thr_life_c")).toBe("asleep");

  await directory.remove("thr_life_c");
  expect(await driver.status(name)).toBe("missing");
  expect(await directory.state("thr_life_c")).toBe("new");
  expect(
    host.host.sandboxes.record(host.owner.id, "thr_life_c"),
  ).toBeUndefined();
  // An unknown thread gets the same replies.
  await directory.remove("thr_life_unknown");
  await directory.archive("thr_life_unknown");
});

it("counts a host restart as activity for the sandboxes still running", async () => {
  const { host, driver, directory } = await fakeHost();
  await directory.connection("thr_life_e", PROJECT, true);
  const before = host.host.sandboxes.record(
    host.owner.id,
    "thr_life_e",
  )!.lastActive;
  await host.stop({ keepData: true });
  const restarted = await startHost({}, { driver, dataDir: host.dataDir });
  cleanup.push(() => restarted.stop());
  const record = restarted.host.sandboxes.record(
    restarted.owner.id,
    "thr_life_e",
  )!;
  expect(record.lastActive).toBeGreaterThanOrEqual(before);
  await restarted.host.lifecycle.sweep(before + IDLE_MS + 1);
  expect(record.state).toBe("awake");
});

it("keeps a sandbox in use awake: proxied requests move lastActive", async () => {
  const { host, directory } = await fakeHost();
  await directory.connection("thr_life_d", PROJECT, true);
  const record = host.host.sandboxes.record(host.owner.id, "thr_life_d")!;
  const later = record.lastActive + IDLE_MS + 1;
  record.lastActive = later;
  await host.host.lifecycle.sweep(later + 10);
  expect(record.state).toBe("awake");
});

describe.skipIf(!hasDocker)(`lifecycle (${TEST_DRIVER})`, () => {
  it("sleeps, wakes, archives, restores and removes a real sandbox", async () => {
    const driver = new DockerDriver({ name: TEST_DRIVER });
    await driver.pull(DEFAULTS.image);
    const host = await startHost(
      { mode: "sandboxes", idleMs: IDLE_MS },
      { driver },
    );
    const thread = `thr_life${process.pid}`;
    cleanup.push(async () => {
      const record = host.host.sandboxes.record(host.owner.id, thread);
      if (record) await driver.remove(containerName(record));
      await host.stop();
    });
    const directory = directoryFor(host);
    const drains: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/v1/drain")) drains.push(new URL(url).search);
      return realFetch(input, init);
    });

    const first = await directory.connection(thread, PROJECT, true);
    const record = host.host.sandboxes.record(host.owner.id, thread)!;
    const name = containerName(record);
    await driver.writeFiles(name, [
      {
        path: "/home/cloudroom-agent/marker",
        content: Buffer.from("kept"),
        mode: 0o600,
        owner: "cloudroom-agent:cloudroom-agent",
      },
    ]);

    // The sweep is told the time, rather than the test waiting for the idle period to pass.
    await host.host.lifecycle.sweep(record.lastActive + IDLE_MS + 1);
    expect(await directory.state(thread)).toBe("asleep");
    expect(await driver.status(name)).toBe("stopped");

    // A fresh directory, as the app's cache drops a thread that left the awake list.
    const again = await directoryFor(host).connection(thread, PROJECT, true);
    expect(again?.url).toBe(first?.url);
    expect(again?.token).toBe(first?.token);
    expect(record.generation).toBe(2);
    expect(
      (await driver.readFile(name, "/home/cloudroom-agent/marker"))?.toString(),
    ).toBe("kept");

    await directory.archive(thread);
    expect(await directory.state(thread)).toBe("archived");
    expect(await driver.status(name)).toBe("stopped");
    expect(drains).toEqual(["", "?archive=true"]);

    await directory.restore(thread);
    expect(await directory.state(thread)).toBe("asleep");

    await directory.remove(thread);
    expect(await driver.status(name)).toBe("missing");
  }, 900_000);
});
