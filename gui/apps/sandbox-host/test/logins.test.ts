// The login store, and the app's own SandboxDirectory reading it back.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { HttpError } from "../src/http.js";
import { Logins } from "../src/logins.js";
import { startHost, type TestHost } from "./helpers.js";

// Fake, never valid.
const CLAUDE = JSON.stringify({
  token: `sk-ant-oat01-${"a".repeat(40)}`,
  plan: "max",
});

const folders: string[] = [];
const hosts: TestHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
  await Promise.all(
    folders.splice(0).map((each) => rm(each, { recursive: true, force: true })),
  );
});

async function store(): Promise<{ logins: Logins; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-host-logins-"));
  folders.push(dir);
  const logins = new Logins(dir);
  await logins.load();
  return { logins, dir };
}

it("stores a login encrypted, reads it back after a restart, and removes it", async () => {
  const { logins, dir } = await store();
  expect(await logins.put("claude", CLAUDE)).toBe(true);
  expect(await logins.put("claude", CLAUDE)).toBe(false);
  expect(logins.get("claude")).toBe(CLAUDE);

  const file = await readFile(join(dir, "logins.json"), "utf8");
  expect(file).not.toContain("sk-ant-");
  expect(file).not.toContain("a".repeat(40));
  expect((await stat(join(dir, "logins.json"))).mode & 0o777).toBe(0o600);
  expect((await stat(join(dir, "logins.key"))).mode & 0o777).toBe(0o600);

  const again = new Logins(dir);
  await again.load();
  expect(again.get("claude")).toBe(CLAUDE);
  expect(again.status()).toMatchObject({ claude: true, codex: false });

  await again.remove("claude");
  const third = new Logins(dir);
  await third.load();
  expect(third.get("claude")).toBeNull();
});

it("refuses an unknown name and an empty value", async () => {
  const { logins } = await store();
  await expect(logins.put("nope", "x")).rejects.toBeInstanceOf(HttpError);
  await expect(logins.put("claude", "")).rejects.toBeInstanceOf(HttpError);
  expect(logins.get("nope")).toBeNull();
});

it("drops logins it can no longer decrypt, and keeps working", async () => {
  const { logins, dir } = await store();
  await logins.put("codex", "{}");
  await rm(join(dir, "logins.key"));
  const fresh = new Logins(dir);
  await fresh.load();
  expect(fresh.get("codex")).toBeNull();
  expect(await fresh.put("codex", "{}")).toBe(true);
});

it("shows an uploaded login as connected to the app", async () => {
  const host = await startHost({ mode: "sandboxes" });
  hosts.push(host);
  const directory = new SandboxDirectory(async () => ({
    website: host.url,
    userId: host.account.id,
    token: host.account.sandboxToken,
  }));
  expect((await directory.logins()).claude).toBe(false);
  expect(await directory.saveLogin("claude", CLAUDE)).toBe(true);
  expect(await directory.logins()).toMatchObject({
    claude: true,
    codex: false,
  });
  await directory.removeLogin("claude");
  expect((await directory.logins()).claude).toBe(false);
});
