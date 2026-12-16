// Sandboxes and logins belong to the user who made them: two users can share a thread id and never see each other's.
import { createCipheriv, randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { readJson, writeJson } from "../src/state.js";
import { LoginStore } from "../src/logins.js";
import type { SandboxRecord } from "../src/sandboxes.js";
import type { User } from "../src/users.js";
import { FakeDriver } from "./fake-driver.js";
import { desktopCall, startHost, type TestHost } from "./helpers.js";

const PROJECT = { id: "proj_test", repository: null, folder: "test" };
// Fake, never valid.
const CLAUDE = JSON.stringify({
  token: `sk-ant-oat01-${"b".repeat(40)}`,
  plan: "max",
});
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

const directoryFor = (target: TestHost, user: User) =>
  new SandboxDirectory(async () => ({
    website: target.url,
    userId: user.id,
    token: user.sandboxToken,
  }));

const states = (driver: FakeDriver) =>
  [...driver.sandboxes.values()].map((fake) => fake.running);

it("gives two users the same thread id as two sandboxes with different tokens", async () => {
  const { host, driver } = await sandboxHost();
  const mine = await directoryFor(host, host.owner).connection(
    "thr_same",
    PROJECT,
    true,
  );
  const theirs = await directoryFor(host, host.member).connection(
    "thr_same",
    PROJECT,
    true,
  );
  expect(driver.sandboxes.size).toBe(2);
  expect(mine?.token).not.toBe(theirs?.token);
  const owners = host.host.sandboxes.awakeRecords().map((r) => r.owner);
  expect(owners.sort()).toEqual([host.owner.id, host.member.id].sort());
});

it("lists only the caller's awake sandboxes", async () => {
  const { host } = await sandboxHost();
  await directoryFor(host, host.owner).connection("thr_a", PROJECT, true);
  await directoryFor(host, host.member).connection("thr_b", PROJECT, true);
  const awake = async (user: User) =>
    (
      (await (
        await desktopCall(host, "sandboxes", { action: "awake" }, user)
      ).json()) as { sandboxes: { thread: string }[] }
    ).sandboxes.map((each) => each.thread);
  expect(await awake(host.owner)).toEqual(["thr_a"]);
  expect(await awake(host.member)).toEqual(["thr_b"]);
});

it("does not let one user look up, archive or remove another's thread", async () => {
  const { host, driver } = await sandboxHost();
  await directoryFor(host, host.owner).connection("thr_mine", PROJECT, true);
  const call = async (action: string) =>
    (await (
      await desktopCall(
        host,
        "sandboxes",
        { action, thread: "thr_mine" },
        host.member,
      )
    ).json()) as { state: string };
  expect((await call("lookup")).state).toBe("new");
  await call("archive");
  await call("restore");
  expect((await call("remove")).state).toBe("deleted");
  expect(driver.sandboxes.size).toBe(1);
  expect(states(driver)).toEqual([true]);
  expect(host.host.sandboxes.view(host.owner.id, "thr_mine").state).toBe(
    "awake",
  );
});

it("applies a user's login only to that user's sandboxes", async () => {
  const { host, driver } = await sandboxHost();
  await directoryFor(host, host.owner).connection("thr_o", PROJECT, true);
  await directoryFor(host, host.member).connection("thr_m", PROJECT, true);
  const nameOf = (user: User, thread: string) =>
    `room-${host.host.sandboxes.record(user.id, thread)!.id}`;
  const memberPosts = driver.sandboxes.get(nameOf(host.member, "thr_m"))!.posts;
  const sent = driver.posted(nameOf(host.member, "thr_m"), 2);
  await directoryFor(host, host.member).saveLogin("claude", CLAUDE);
  await sent;
  expect(memberPosts[0]).toMatchObject({
    path: "/v1/accounts/claude/token",
    body: { token: `sk-ant-oat01-${"b".repeat(40)}` },
  });
  expect(driver.sandboxes.get(nameOf(host.owner, "thr_o"))!.posts).toEqual([]);
  expect((await directoryFor(host, host.owner).logins()).claude).toBe(false);
  expect((await directoryFor(host, host.member).logins()).claude).toBe(true);
});

it("moves a legacy logins.json and ownerless records to the owner", async () => {
  const driver = new FakeDriver();
  const first = await startHost({ mode: "sandboxes" }, { driver });
  cleanup.push(() => driver.close());
  await directoryFor(first, first.owner).connection("thr_old", PROJECT, true);
  const record = first.host.sandboxes.record(first.owner.id, "thr_old")!;
  const { dataDir } = first;
  await first.stop({ keepData: true });

  // The files an older sandbox-host left: no owner on the record, and a login sealed with the name alone.
  const recordPath = join(dataDir, "sandboxes", `${record.id}.json`);
  const { owner: _owner, ...old } =
    (await readJson<SandboxRecord>(recordPath))!;
  await writeJson(recordPath, old);
  const key = await readFile(join(dataDir, "logins.key"));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("claude"));
  const data = Buffer.concat([cipher.update(CLAUDE, "utf8"), cipher.final()]);
  await writeJson(join(dataDir, "logins.json"), {
    version: 1,
    values: {
      claude: {
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      },
    },
  });

  driver.sandboxes.get(`room-${record.id}`)!.posts.length = 0;
  const resent = driver.posted(`room-${record.id}`, 2);
  const restarted = await startHost({}, { driver, dataDir });
  cleanup.push(() => restarted.stop());
  await resent;
  expect(
    restarted.host.sandboxes.record(restarted.owner.id, "thr_old"),
  ).toMatchObject({
    owner: restarted.owner.id,
  });
  expect((await readdir(dataDir)).sort()).toEqual(
    expect.arrayContaining(["logins", "logins.json.migrated"]),
  );
  expect((await readdir(dataDir)).includes("logins.json")).toBe(false);
  expect(
    (await restarted.host.logins.forUser(restarted.owner.id)).status().claude,
  ).toBe(true);
  expect(
    (await restarted.host.logins.forUser(restarted.member.id)).status().claude,
  ).toBe(false);
  expect(
    driver.sandboxes.get(`room-${record.id}`)!.posts.map((each) => each.path),
  ).toEqual(["/v1/accounts/claude/token", "/v1/accounts/claude/switched"]);
});

it("does not open a sealed value copied to another user's file", async () => {
  const { host } = await sandboxHost();
  const dir = host.dataDir;
  await (await host.host.logins.forUser("ua")).put("claude", CLAUDE);
  await mkdir(join(dir, "logins"), { recursive: true });
  await copyFile(
    join(dir, "logins", "ua.json"),
    join(dir, "logins", "ub.json"),
  );
  const store = new LoginStore(dir);
  await store.load(host.owner.id);
  expect((await store.forUser("ua")).get("claude")).toBe(CLAUDE);
  expect((await store.forUser("ub")).get("claude")).toBeNull();
  await rm(join(dir, "logins", "ub.json"));
});
