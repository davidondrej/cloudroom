// Read-only shared folders: config rules, the folder check at start, the binds a wake passes, and the admin list.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULTS, validate, type Config } from "../src/config.js";
import { containerName } from "../src/sandboxes.js";
import { FakeDriver } from "./fake-driver.js";
import { OWNER_EMAIL, PASSWORD, startHost } from "./helpers.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});

describe("config.shares", () => {
  const base = {
    ...DEFAULTS,
    publicOrigin: "http://127.0.0.1:8790",
    sandboxDomain: "",
    dataDir: "/x",
    passwordHash: "",
    email: "a@b.c",
  } as unknown as Config;
  const check = (shares: unknown) => () =>
    validate({ ...base, shares } as Config);

  it("defaults to none and accepts a good list", () => {
    expect(check([])).not.toThrow();
    expect(
      check([
        { name: "photos", hostPath: "/srv/shared/photos" },
        { name: "docs-2", hostPath: "/srv/shared/docs" },
      ]),
    ).not.toThrow();
  });

  it.each([
    [[{ name: "Photos", hostPath: "/srv/p" }], /shares\[0\]\.name/],
    [[{ name: "", hostPath: "/srv/p" }], /shares\[0\]\.name/],
    [[{ name: "a".repeat(33), hostPath: "/srv/p" }], /shares\[0\]\.name/],
    [
      [
        { name: "p", hostPath: "/srv/p" },
        { name: "p", hostPath: "/srv/q" },
      ],
      /shares\[1\]\.name: must be unique/,
    ],
    [[{ name: "p", hostPath: "srv/p" }], /shares\[0\]\.hostPath/],
    [[{ name: "p", hostPath: "/srv/../etc" }], /shares\[0\]\.hostPath/],
    [[{ name: "p", hostPath: "/srv/a:rw" }], /shares\[0\]\.hostPath/],
    [[{ name: "p", hostPath: "/srv/a,b" }], /shares\[0\]\.hostPath/],
    [{ name: "p", hostPath: "/srv/p" }, /shares/],
  ])("refuses %j", (shares, message) => {
    expect(check(shares)).toThrow(message);
  });
});

it("exits before serving when a share is not a folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shares-"));
  const file = join(dir, "file.txt");
  await writeFile(file, "x");
  await expect(
    startHost({ shares: [{ name: "a", hostPath: file }] }),
  ).rejects.toThrow("config.shares[0].hostPath: not a folder");
  await expect(
    startHost({ shares: [{ name: "a", hostPath: join(dir, "missing") }] }),
  ).rejects.toThrow("config.shares[0].hostPath: not a folder");
});

async function shareHost() {
  const dir = await mkdtemp(join(tmpdir(), "shares-"));
  const driver = new FakeDriver();
  const host = await startHost(
    {
      mode: "sandboxes",
      shares: [{ name: "photos", hostPath: dir }],
    },
    { driver },
  );
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  return { host, driver, dir };
}

it("passes each share to create as a read-only bind", async () => {
  const { host, driver, dir } = await shareHost();
  await host.host.sandboxes.wake(host.owner, "thr_share");
  const fake = driver.sandboxes.get(
    containerName(host.host.sandboxes.record(host.owner.id, "thr_share")!),
  )!;
  expect(fake.opts.binds).toEqual([`${dir}:/shared/photos:ro`]);
});

it("passes no binds when there are no shares", async () => {
  const driver = new FakeDriver();
  const host = await startHost({ mode: "sandboxes" }, { driver });
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  await host.host.sandboxes.wake(host.owner, "thr_none");
  const fake = driver.sandboxes.get(
    containerName(host.host.sandboxes.record(host.owner.id, "thr_none")!),
  )!;
  expect(fake.opts.binds).toBeUndefined();
});

it("lists the shared folders on the admin page, and nothing when there are none", async () => {
  const { host } = await shareHost();
  const login = await fetch(`${host.url}/admin/login`, {
    method: "POST",
    body: new URLSearchParams({ email: OWNER_EMAIL, password: PASSWORD }),
    redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const html = await (
    await fetch(`${host.url}/admin`, { headers: { cookie } })
  ).text();
  expect(html).toContain("Shared folders");
  expect(html).toContain("/shared/photos");

  const plain = await startHost(
    { mode: "sandboxes" },
    { driver: new FakeDriver() },
  );
  cleanup.push(() => plain.stop());
  const other = await fetch(`${plain.url}/admin/login`, {
    method: "POST",
    body: new URLSearchParams({ email: OWNER_EMAIL, password: PASSWORD }),
    redirect: "manual",
  });
  const otherCookie = other.headers.get("set-cookie")!.split(";")[0]!;
  expect(
    await (
      await fetch(`${plain.url}/admin`, { headers: { cookie: otherCookie } })
    ).text(),
  ).not.toContain("Shared folders");
});
