// The wake flow against a fake driver, judged by the app's SandboxDirectory: runs anywhere, no Docker needed.
import { afterEach, expect, it } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { containerName, coreEnv, imageEnvKeys } from "../src/sandboxes.js";
import { FakeDriver } from "./fake-driver.js";
import { desktopCall, startHost, type TestHost } from "./helpers.js";

const PROJECT = { id: "proj_test", repository: null, folder: "test" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});

async function sandboxHost(driver = new FakeDriver()) {
  const host = await startHost({ mode: "sandboxes" }, { driver });
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  return { host, driver };
}

const directoryFor = (target: TestHost) =>
  new SandboxDirectory(async () => ({
    website: target.url,
    userId: target.owner.id,
    token: target.owner.sandboxToken,
  }));

it("wakes a sandbox, writes its config, and starts Core in it", async () => {
  const { host, driver } = await sandboxHost();
  const directory = directoryFor(host);
  const connection = await directory.connection("thr_fake_a", PROJECT, true);
  expect(connection?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(connection?.token).toMatch(/^[a-f0-9]{64}$/);

  const record = host.host.sandboxes.record(host.owner.id, "thr_fake_a")!;
  const fake = driver.sandboxes.get(`room-${record.id}`)!;
  const env = fake.files.get("/etc/cloudroom/core.env")!;
  expect(env.mode).toBe(0o600);
  expect(env.owner).toBe("root:root");
  expect(env.content.toString()).toBe(
    `CLOUDROOM_TOKEN=${record.token}\nCLOUDROOM_STORE=self-hosted\nCLOUDROOM_INSTANCE=room-${record.id}\nCLOUDROOM_LOCAL_HISTORY=1\n`,
  );
  expect(
    fake.files.get("/etc/cloudroom/storage.json")!.content.toString(),
  ).toBe(
    '{"agent_uid":1000,"agent_gid":1000,"cache_dir":"/var/lib/cloudroom-cache","cgroup_root":null,"agent_sudo":true}',
  );
  expect(fake.files.has("/etc/cloudroom/vps")).toBe(true);
  // The stale supervisor pid goes before Core starts.
  const pid = fake.commands.indexOf("rm -f /run/cloudroom-supervisor.pid");
  const start = fake.commands.findIndex((command) =>
    command.includes("sandbox-start.sh"),
  );
  expect(pid).toBeGreaterThanOrEqual(0);
  expect(start).toBeGreaterThan(pid);
  expect(record).toMatchObject({ state: "awake", generation: 1 });
});

it("answers a second wake with the same sandbox and no startup", async () => {
  const { host, driver } = await sandboxHost();
  const first = await (
    await desktopCall(host, "sandboxes", {
      action: "wake",
      thread: "thr_fake_b",
    })
  ).json();
  expect(first).toMatchObject({
    state: "awake",
    generation: 1,
    startup: { source: "image" },
    reach: { keys: null, environment: null, allow_mac: true },
  });
  const second = await (
    await desktopCall(host, "sandboxes", {
      action: "wake",
      thread: "thr_fake_b",
    })
  ).json();
  expect(second.origin).toBe(first.origin);
  expect(second.token).toBe(first.token);
  expect(second.startup).toBeUndefined();
  expect(driver.sandboxes.size).toBe(1);
});

it("restarts a stopped sandbox as a resume and lists only awake ones", async () => {
  const { host, driver } = await sandboxHost();
  await desktopCall(host, "sandboxes", {
    action: "wake",
    thread: "thr_fake_c",
  });
  const record = host.host.sandboxes.record(host.owner.id, "thr_fake_c")!;
  await driver.stop(`room-${record.id}`);
  const resumed = await (
    await desktopCall(host, "sandboxes", {
      action: "wake",
      thread: "thr_fake_c",
    })
  ).json();
  expect(resumed).toMatchObject({
    state: "awake",
    generation: 2,
    startup: { source: "resume" },
  });
  const awake = await (
    await desktopCall(host, "sandboxes", { action: "awake" })
  ).json();
  expect(awake.sandboxes).toEqual([
    { thread: "thr_fake_c", origin: resumed.origin, token: resumed.token },
  ]);
  const lookup = await (
    await desktopCall(host, "sandboxes", {
      action: "lookup",
      thread: "thr_fake_c",
    })
  ).json();
  expect(lookup).toEqual({
    thread: "thr_fake_c",
    state: "awake",
    generation: 2,
    issue: null,
  });
});

it("keeps records across a restart, and marks a stopped container asleep", async () => {
  const driver = new FakeDriver();
  cleanup.push(() => driver.close());
  const first = await startHost({ mode: "sandboxes" }, { driver });
  await desktopCall(first, "sandboxes", {
    action: "wake",
    thread: "thr_fake_d",
  });
  const id = first.host.sandboxes.record(first.owner.id, "thr_fake_d")!.id;
  await first.stop({ keepData: true });
  await driver.stop(`room-${id}`);
  const second = await startHost({}, { driver, dataDir: first.dataDir });
  cleanup.push(() => second.stop());
  expect(
    second.host.sandboxes.view(second.owner.id, "thr_fake_d"),
  ).toMatchObject({
    state: "asleep",
    generation: 1,
  });
});

it("marks a sandbox failed when Core never answers", async () => {
  const driver = new FakeDriver();
  driver.coreStarts = false;
  const host = await startHost(
    { mode: "sandboxes" },
    { driver, readyTimeoutMs: 1_000 },
  );
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  const response = await desktopCall(host, "sandboxes", {
    action: "wake",
    thread: "thr_fake_e",
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "Core did not start in the sandbox.",
    code: "sandbox_outage",
  });
  expect(host.host.sandboxes.view(host.owner.id, "thr_fake_e")).toMatchObject({
    state: "failed",
    issue: "Core did not start in the sandbox.",
    generation: 0,
  });
  // The container it started is stopped, so a failed wake does not keep its memory.
  const record = host.host.sandboxes.record(host.owner.id, "thr_fake_e")!;
  expect(await driver.status(containerName(record))).toBe("stopped");
});

it("waits briefly for the image check, and asks the app to retry during a download", async () => {
  const quick = new FakeDriver();
  quick.pullDelayMs = 300;
  const { host } = await sandboxHost(quick);
  const woken = await desktopCall(host, "sandboxes", {
    action: "wake",
    thread: "thr_fake_g",
  });
  expect(woken.status).toBe(200);

  const slow = new FakeDriver();
  slow.pullDelayMs = 4_000;
  const downloading = await sandboxHost(slow);
  const refused = await desktopCall(downloading.host, "sandboxes", {
    action: "wake",
    thread: "thr_fake_h",
  });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({
    error: "The sandbox image is still downloading.",
    code: "sandbox_restarting",
  });
}, 10_000);

it("fills only the Core keys image.env lacks", () => {
  const record = {
    owner: "u1",
    thread: "t",
    id: "a".repeat(20),
    token: "b".repeat(64),
    port: 1,
    state: "new" as const,
    generation: 0,
    issue: null,
    lastActive: 0,
    createdAt: 0,
  };
  const keys = imageEnvKeys("CLOUDROOM_LISTEN=0.0.0.0:9840\n# x\nOTHER=1\n");
  expect([...keys]).toEqual(["CLOUDROOM_LISTEN"]);
  const env = coreEnv(record, keys);
  expect(env).not.toContain("CLOUDROOM_LISTEN=");
  expect(env).toContain("CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1\n");
  expect(env).toContain("CLOUDROOM_STATE_DIR=/var/lib/cloudroom/state\n");
});

it("refuses wake in vm mode and wakes nothing", async () => {
  const driver = new FakeDriver();
  const host = await startHost({ mode: "vm" }, { driver });
  cleanup.push(() => host.stop());
  const response = await desktopCall(host, "sandboxes", {
    action: "wake",
    thread: "thr_fake_f",
  });
  expect(response.status).toBe(503);
  expect(driver.sandboxes.size).toBe(0);
  expect(driver.pulled).toEqual([]);
});
