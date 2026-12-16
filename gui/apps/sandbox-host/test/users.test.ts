import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hashPassword, SignInThrottle } from "../src/auth.js";
import { DEFAULTS, type Config } from "../src/config.js";
import { readJson, writeJson } from "../src/state.js";
import { Users, type User } from "../src/users.js";
import { basic } from "./helpers.js";

const hash = hashPassword("right-password");
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "sandbox-host-users-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

const configWith = (overrides: Partial<Config> = {}): Config =>
  ({
    ...DEFAULTS,
    dataDir,
    publicOrigin: "http://127.0.0.1:8790",
    sandboxDomain: "",
    email: "owner@example.invalid",
    passwordHash: hash,
    ...overrides,
  }) as Config;

async function loaded(overrides: Partial<Config> = {}): Promise<Users> {
  const users = new Users(configWith(overrides));
  await users.load();
  return users;
}

const stored = (id: string, email: string, role: User["role"]): User => ({
  id,
  email,
  role,
  passwordHash: "",
  sandboxToken: id.repeat(64).slice(0, 64),
  awakeCap: null,
  extraDomains: [],
  tailnetDomains: [],
  disabled: false,
  createdAt: 0,
});

it("migrates account.json into an owner with the same id and token", async () => {
  await writeJson(join(dataDir, "account.json"), {
    id: "old-id",
    sandboxToken: "t".repeat(64),
  });
  const owner = (await loaded()).owner();
  expect(owner).toMatchObject({
    id: "old-id",
    email: "owner@example.invalid",
    role: "owner",
    sandboxToken: "t".repeat(64),
    passwordHash: hash,
  });
  const files = await readdir(dataDir);
  expect(files).toContain("account.json.migrated");
  expect(files).not.toContain("account.json");
  expect(files).toContain("users.json");
  // A second start reads users.json and changes nothing.
  expect((await loaded()).owner().id).toBe("old-id");
});

it("makes the owner on a fresh data folder", async () => {
  const owner = (await loaded()).owner();
  expect(owner.email).toBe("owner@example.invalid");
  expect(owner.id).toMatch(/^[0-9a-f-]{36}$/);
});

it("keeps exactly one owner: the user whose email is config.email", async () => {
  await writeJson(join(dataDir, "users.json"), {
    version: 1,
    users: [
      stored("a", "first@example.invalid", "owner"),
      { ...stored("b", "owner@example.invalid", "user"), disabled: true },
    ],
  });
  const users = await loaded();
  expect(users.owner().id).toBe("b");
  expect(users.owner().disabled).toBe(false);
  expect(users.byId("a")?.role).toBe("admin");
  expect(users.list().filter((user) => user.role === "owner")).toHaveLength(1);
  const saved = await readJson<{ users: User[] }>(join(dataDir, "users.json"));
  expect(saved?.users.map((user) => user.role)).toEqual(["admin", "owner"]);
});

it("creates an owner when no user has config.email", async () => {
  await writeJson(join(dataDir, "users.json"), {
    version: 1,
    users: [stored("a", "first@example.invalid", "admin")],
  });
  const users = await loaded();
  expect(users.owner().email).toBe("owner@example.invalid");
  expect(users.owner().passwordHash).toBe("");
  expect(users.list()).toHaveLength(2);
});

it("authenticates id:token for enabled users only", async () => {
  const users = await loaded();
  const owner = users.owner();
  const other = await users.create("kid@example.invalid", "user");
  expect(users.authenticate(basic(owner.id, owner.sandboxToken))).toBe(owner);
  expect(users.authenticate(basic(owner.id, "wrong"))).toBeNull();
  // Another user's token does not work for this id.
  expect(users.authenticate(basic(owner.id, other.sandboxToken))).toBeNull();
  expect(
    users.authenticate(basic("no-such-id", other.sandboxToken)),
  ).toBeNull();
  expect(users.authenticate(undefined)).toBeNull();
  expect(users.authenticate("Bearer x")).toBeNull();
  other.disabled = true;
  expect(users.authenticate(basic(other.id, other.sandboxToken))).toBeNull();
});

it("checks email and password", async () => {
  const users = await loaded();
  const kid = await users.create("Kid@Example.invalid", "user");
  expect(kid.email).toBe("kid@example.invalid");
  expect(
    await users.checkPassword("owner@example.invalid", "right-password"),
  ).toBe(users.owner());
  expect(
    await users.checkPassword("OWNER@example.invalid", "right-password"),
  ).toBe(users.owner());
  expect(
    await users.checkPassword("owner@example.invalid", "wrong"),
  ).toBeNull();
  expect(
    await users.checkPassword("nobody@example.invalid", "right-password"),
  ).toBeNull();
  // An invited user has no password until they accept.
  expect(await users.checkPassword("kid@example.invalid", "")).toBeNull();
  kid.passwordHash = hash;
  expect(
    await users.checkPassword("kid@example.invalid", "right-password"),
  ).toBe(kid);
  kid.disabled = true;
  expect(
    await users.checkPassword("kid@example.invalid", "right-password"),
  ).toBeNull();
});

it("refuses a bad or duplicate email and more than maxUsers", async () => {
  const users = await loaded({ maxUsers: 2 });
  await expect(users.create("not-an-email", "user")).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    users.create("OWNER@example.invalid", "user"),
  ).rejects.toMatchObject({ status: 409 });
  await users.create("a@example.invalid", "user");
  await expect(users.create("b@example.invalid", "user")).rejects.toMatchObject(
    { status: 409, message: "The host already has its most users." },
  );
});

it("never removes the owner", async () => {
  const users = await loaded();
  await expect(users.remove(users.owner())).rejects.toMatchObject({
    status: 403,
  });
});

// The service and the CLI are two processes on one users.json.
it("keeps a user another process added when this one saves", async () => {
  const service = await loaded();
  const cli = await loaded();
  const kid = await cli.create("kid@example.invalid", "user");
  kid.passwordHash = hash;
  await cli.update(kid);

  // The service sees the new user and password without a restart.
  expect(
    (await service.checkPassword("kid@example.invalid", "right-password"))?.id,
  ).toBe(kid.id);
  // Its own save (a sign-out) does not erase the user.
  await service.rotateToken(service.owner());
  expect((await loaded()).byEmail("kid@example.invalid")?.id).toBe(kid.id);
  expect(service.byId(kid.id)?.passwordHash).toBe(hash);
});

it("keeps this process's own change when another process saved first", async () => {
  const service = await loaded();
  const cli = await loaded();
  await cli.create("kid@example.invalid", "user");
  const owner = service.owner();
  owner.awakeCap = 5;
  await service.update(owner);
  const again = await loaded();
  expect(again.owner().awakeCap).toBe(5);
  expect(again.byEmail("kid@example.invalid")).toBeDefined();
});

it("forgets a user another process removed", async () => {
  const service = await loaded();
  const cli = await loaded();
  const kid = await service.create("kid@example.invalid", "user");
  expect(cli.byId(kid.id)).toBeDefined();
  await cli.remove(cli.byId(kid.id)!);
  expect(service.byId(kid.id)).toBeUndefined();
});

it("slows the try after five wrong passwords, for that email only, even a right one", async () => {
  const users = await loaded();
  const kid = await users.create("kid@example.invalid", "user");
  kid.passwordHash = hash;
  await users.update(kid);
  for (let i = 0; i < 5; i += 1) {
    expect(
      await users.checkPassword("kid@example.invalid", "wrong"),
    ).toBeNull();
  }
  await expect(
    users.checkPassword("kid@example.invalid", "right-password"),
  ).rejects.toMatchObject({ status: 429 });
  // Someone else is not slowed.
  expect(
    await users.checkPassword("owner@example.invalid", "right-password"),
  ).not.toBeNull();
});

it("waits longer each time, caps the wait, and forgets after a good sign-in or time", () => {
  let now = 0;
  const throttle = new SignInThrottle(() => now);
  for (let i = 0; i < 4; i += 1) {
    throttle.check("a");
    throttle.fail("a");
  }
  throttle.check("a");
  throttle.fail("a"); // the fifth wrong one: the next try waits 5 s
  expect(() => throttle.check("a")).toThrow(/5 seconds/);
  now += 5_000;
  throttle.check("a");
  throttle.fail("a"); // the sixth: 10 s
  expect(() => throttle.check("a")).toThrow(/10 seconds/);
  for (let i = 0; i < 10; i += 1) {
    now += 61_000;
    throttle.fail("a");
  }
  expect(() => throttle.check("a")).toThrow(/60 seconds/);
  throttle.succeed("a");
  throttle.check("a");
  // Idle entries are forgotten.
  for (let i = 0; i < 6; i += 1) throttle.fail("b");
  now += 16 * 60_000;
  throttle.fail("c");
  throttle.check("b");
});

it("gives a user created before tailnet lists their own .ts.net names", async () => {
  const before = await loaded();
  const kid = await before.create("kid@example.invalid", "user");
  kid.extraDomains = ["example.com", "nas.tail1234.ts.net"];
  await before.update(kid);
  // users.json as an older version wrote it: no tailnetDomains.
  const stored = await readJson<{ users: Record<string, unknown>[] }>(
    join(dataDir, "users.json"),
  );
  for (const each of stored!.users) delete each.tailnetDomains;
  await writeJson(join(dataDir, "users.json"), stored);
  const after = await loaded();
  expect(after.byEmail("kid@example.invalid")?.tailnetDomains).toEqual([
    "nas.tail1234.ts.net",
  ]);
  expect(after.owner().tailnetDomains).toEqual([]);
});
