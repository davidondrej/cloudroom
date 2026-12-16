// One thread, one container: the app's SandboxDirectory and CloudroomClient against real sandboxes.
// Skipped where /var/run/docker.sock is missing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloudroomClient } from "../../server/src/services/cloudroom/client.js";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { DEFAULTS } from "../src/config.js";
import { DockerDriver } from "../src/driver/docker.js";
import { containerName } from "../src/sandboxes.js";
import { hasDocker, startHost, TEST_DRIVER, type TestHost } from "./helpers.js";

const PROJECT = { id: "proj_test", repository: null, folder: "test" };
const THREAD_A = `thr_test_a${process.pid}`;
const THREAD_B = `thr_test_b${process.pid}`;

describe.skipIf(!hasDocker)(`wake (${TEST_DRIVER})`, () => {
  const driver = new DockerDriver({ name: TEST_DRIVER });
  let host: TestHost;
  let directory: SandboxDirectory;

  beforeAll(async () => {
    await driver.pull(DEFAULTS.image);
    host = await startHost({ mode: "sandboxes" }, { driver });
    directory = new SandboxDirectory(async () => ({
      website: host.url,
      userId: host.owner.id,
      token: host.owner.sandboxToken,
    }));
  }, 900_000);

  afterAll(async () => {
    for (const thread of [THREAD_A, THREAD_B]) {
      const record = host?.host.sandboxes.record(host?.owner.id, thread);
      if (record) await driver.remove(containerName(record));
    }
    await host?.stop();
  });

  const nameOf = (thread: string) =>
    containerName(host.host.sandboxes.record(host.owner.id, thread)!);

  it("gives each thread its own Core, and the same one on a second wake", async () => {
    const a = await directory.connection(THREAD_A, PROJECT, true);
    expect(a?.url).toMatch(/^http:\/\/127\.0\.0\.1:2\d{4}$/);
    const capabilities = await new CloudroomClient({
      url: a!.url,
      token: a!.token,
    }).capabilities();
    expect(capabilities.version).toBe(1);

    const again = await directory.connection(THREAD_A, PROJECT, true);
    expect(again?.url).toBe(a!.url);
    expect(
      (await driver.list("room-")).filter(
        (each) => each.name === nameOf(THREAD_A),
      ),
    ).toHaveLength(1);

    const b = await directory.connection(THREAD_B, PROJECT, true);
    expect(b?.url).not.toBe(a!.url);
    const hostname = async (thread: string) =>
      (await driver.exec(nameOf(thread), "hostname")).output;
    expect(await hostname(THREAD_A)).not.toBe(await hostname(THREAD_B));

    await driver.writeFiles(nameOf(THREAD_A), [
      {
        path: "/home/cloudroom-agent/isolation-check",
        content: Buffer.from("a"),
        mode: 0o600,
        owner: "cloudroom-agent:cloudroom-agent",
      },
    ]);
    expect(
      await driver.readFile(
        nameOf(THREAD_B),
        "/home/cloudroom-agent/isolation-check",
      ),
    ).toBeNull();

    // A fresh directory knows the sandboxes only from the awake list.
    const fresh = new SandboxDirectory(async () => ({
      website: host.url,
      userId: host.owner.id,
      token: host.owner.sandboxToken,
    }));
    expect(
      await fresh.connection(THREAD_A, PROJECT, false, undefined, true),
    ).toEqual(a);
    expect(
      await fresh.connection(THREAD_B, PROJECT, false, undefined, true),
    ).toEqual(b);
    expect(
      fresh
        .awakeSandboxes()
        .map((each) => each.thread)
        .sort(),
    ).toEqual([THREAD_A, THREAD_B].sort());
  }, 300_000);
});
