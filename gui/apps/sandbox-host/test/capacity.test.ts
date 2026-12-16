// Awake caps: a user's own, and the host's memory budget. FakeDriver, 1 GiB sandboxes, a 3 GiB budget: 3 slots.
import { afterEach, expect, it } from "vitest";
import { CloudroomError } from "../../server/src/services/cloudroom/client.js";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { globalCap } from "../src/config.js";
import { containerName } from "../src/sandboxes.js";
import type { User } from "../src/users.js";
import { FakeDriver } from "./fake-driver.js";
import { startHost } from "./helpers.js";

const GIB = 1024 ** 3;
const PROJECT = { id: "proj_test", repository: null, folder: "test" };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});

async function fakeHost() {
  const driver = new FakeDriver();
  const host = await startHost(
    { mode: "sandboxes", memoryBytes: GIB, memoryBudgetBytes: 3 * GIB },
    { driver, readyTimeoutMs: 1_000 },
  );
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  const sandboxes = host.host.sandboxes;
  /** Wakes a thread and makes its last activity `at`, so the order of use is exact. */
  const wake = async (user: User, thread: string, at: number) => {
    const view = await sandboxes.wake(user, thread);
    sandboxes.record(user.id, thread)!.lastActive = at;
    return view;
  };
  const status = async (user: User, thread: string) =>
    driver.status(containerName(sandboxes.record(user.id, thread)!));
  return { host, driver, wake, status };
}

const full = (promise: Promise<unknown>) =>
  expect(promise).rejects.toMatchObject({ status: 503, code: "sandbox_full" });

it("derives the host's slots from the memory budget", () => {
  expect(globalCap({ memoryBytes: 4 * GIB, memoryBudgetBytes: 12 * GIB })).toBe(
    3,
  );
  expect(globalCap({ memoryBytes: 4 * GIB, memoryBudgetBytes: 15 * GIB })).toBe(
    3,
  );
});

it("puts a user's least recently active sandbox to sleep at their cap", async () => {
  const { host, wake, status } = await fakeHost();
  const user = host.member;
  expect(host.host.capacity.capOf(user)).toBe(2);
  await wake(user, "t1", 1_000);
  await wake(user, "t2", 2_000);
  await wake(user, "t3", 3_000);
  expect(await status(user, "t1")).toBe("stopped");
  expect(await status(user, "t2")).toBe("running");
  expect(await status(user, "t3")).toBe("running");
  expect(host.host.sandboxes.view(user.id, "t1").state).toBe("asleep");
});

it("refuses the wake when the user's other sandboxes will not drain", async () => {
  const { host, driver, wake, status } = await fakeHost();
  const user = host.member;
  await wake(user, "t1", 1_000);
  await wake(user, "t2", 2_000);
  driver.drainAnswer = { drained: false, reason: "session_busy" };
  await full(host.host.sandboxes.wake(user, "t3"));
  expect(await status(user, "t1")).toBe("running");
  expect(await status(user, "t2")).toBe("running");
});

it("refuses a user's wake at the host's budget, whoever holds the slots", async () => {
  const { host, wake } = await fakeHost();
  await wake(host.owner, "o1", 1_000);
  await wake(host.owner, "o2", 2_000);
  await wake(host.member, "m1", 3_000);
  await full(host.host.sandboxes.wake(host.member, "m2"));
  expect(host.host.sandboxes.awakeRecords()).toHaveLength(3);
});

it("lets a cap of 0 wake nothing and sleeps nothing for it", async () => {
  const { host, wake, status } = await fakeHost();
  const user = host.member;
  await wake(user, "t1", 1_000);
  user.awakeCap = 0;
  await full(host.host.sandboxes.wake(user, "t2"));
  expect(await status(user, "t1")).toBe("running");
});

it("lets a raised cap hold more", async () => {
  const { host, wake, status } = await fakeHost();
  const user = host.member;
  user.awakeCap = 3;
  await wake(user, "t1", 1_000);
  await wake(user, "t2", 2_000);
  await wake(user, "t3", 3_000);
  expect(await status(user, "t1")).toBe("running");
});

it("does not count an awake sandbox against its own wake", async () => {
  const { host, wake } = await fakeHost();
  const user = host.member;
  await wake(user, "t1", 1_000);
  await wake(user, "t2", 2_000);
  await expect(wake(user, "t2", 3_000)).resolves.toMatchObject({
    state: "awake",
  });
  expect(host.host.sandboxes.view(user.id, "t1").state).toBe("awake");
});

it("admits exactly one of two concurrent wakes at the last slot", async () => {
  const { host, wake } = await fakeHost();
  await wake(host.owner, "o1", 1_000);
  await wake(host.owner, "o2", 2_000);
  const results = await Promise.allSettled([
    host.host.sandboxes.wake(host.member, "m1"),
    host.host.sandboxes.wake(host.member, "m2"),
  ]);
  expect(results.filter((each) => each.status === "fulfilled")).toHaveLength(1);
  const refused = results.find((each) => each.status === "rejected");
  expect(refused).toMatchObject({ reason: { code: "sandbox_full" } });
  expect(host.host.sandboxes.awakeRecords()).toHaveLength(3);
});

it("does not hold a slot after a wake that failed", async () => {
  const { host, driver, wake } = await fakeHost();
  const user = host.member;
  user.awakeCap = 1;
  driver.coreStarts = false;
  await expect(host.host.sandboxes.wake(user, "t1")).rejects.toMatchObject({
    code: "sandbox_outage",
  });
  driver.coreStarts = true;
  await expect(wake(user, "t2", 1_000)).resolves.toMatchObject({
    state: "awake",
  });
});

it("reports the limit to the app as sandbox_full, a wait code the app understands", async () => {
  const { host, wake } = await fakeHost();
  await wake(host.owner, "o1", 1_000);
  await wake(host.owner, "o2", 2_000);
  await wake(host.member, "m1", 3_000);
  const directory = new SandboxDirectory(async () => ({
    website: host.url,
    userId: host.member.id,
    token: host.member.sandboxToken,
  }));
  const error = await directory
    .connection("thr_wait", PROJECT, true)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CloudroomError);
  expect((error as CloudroomError).code).toBe("sandbox_full");
});

it("shows usage and the limit per user", async () => {
  const { host, wake } = await fakeHost();
  await wake(host.member, "m1", 1_000);
  host.member.awakeCap = 5;
  const response = await fetch(`${host.url}/api/desktop/sandboxes`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${host.member.id}:${host.member.sandboxToken}`).toString("base64")}`,
    },
    body: JSON.stringify({ action: "usage" }),
  });
  expect(await response.json()).toMatchObject({ agents: 1, agents_limit: 5 });
});
