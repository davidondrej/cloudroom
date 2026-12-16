// The login store, and the app's own SandboxDirectory reading it back.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { DEFAULTS } from "../src/config.js";
import { DockerDriver } from "../src/driver/docker.js";
import { HttpError } from "../src/http.js";
import { LoginStore, type UserLogins } from "../src/logins.js";
import { containerName } from "../src/sandboxes.js";
import { FakeDriver } from "./fake-driver.js";
import { hasDocker, startHost, TEST_DRIVER, type TestHost } from "./helpers.js";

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

const USER = "u1";

/** A fresh store in a temp folder, with user `u1`'s logins. */
async function store(): Promise<{ logins: UserLogins; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-host-logins-"));
  folders.push(dir);
  return { logins: await open(dir), dir };
}

/** A store started again on the same folder, as after a restart. */
async function open(dir: string, user = USER): Promise<UserLogins> {
  const logins = new LoginStore(dir);
  await logins.load(USER);
  return logins.forUser(user);
}

it("stores a login encrypted, reads it back after a restart, and removes it", async () => {
  const { logins, dir } = await store();
  expect(await logins.put("claude", CLAUDE)).toBe(true);
  expect(await logins.put("claude", CLAUDE)).toBe(false);
  expect(logins.get("claude")).toBe(CLAUDE);

  const file = await readFile(join(dir, "logins", `${USER}.json`), "utf8");
  expect(file).not.toContain("sk-ant-");
  expect(file).not.toContain("a".repeat(40));
  expect((await stat(join(dir, "logins", `${USER}.json`))).mode & 0o777).toBe(
    0o600,
  );
  expect((await stat(join(dir, "logins.key"))).mode & 0o777).toBe(0o600);

  const again = await open(dir);
  expect(again.get("claude")).toBe(CLAUDE);
  expect(again.status()).toMatchObject({ claude: true, codex: false });

  await again.remove("claude");
  const third = await open(dir);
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
  const fresh = await open(dir);
  expect(fresh.get("codex")).toBeNull();
  expect(await fresh.put("codex", "{}")).toBe(true);
});

it("shows an uploaded login as connected to the app", async () => {
  const host = await startHost({ mode: "sandboxes" });
  hosts.push(host);
  const directory = new SandboxDirectory(async () => ({
    website: host.url,
    userId: host.owner.id,
    token: host.owner.sandboxToken,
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

it("writes the logins into a sandbox at wake, and a changed one into every awake sandbox", async () => {
  const logged: string[] = [];
  const capture = (...args: unknown[]) => logged.push(args.join(" "));
  const log = vi.spyOn(console, "log").mockImplementation(capture);
  const error = vi.spyOn(console, "error").mockImplementation(capture);
  const driver = new FakeDriver();
  const host = await startHost({ mode: "sandboxes" }, { driver });
  hosts.push(host);
  try {
    const directory = new SandboxDirectory(async () => ({
      website: host.url,
      userId: host.owner.id,
      token: host.owner.sandboxToken,
    }));
    await directory.saveLogin("claude", CLAUDE);
    await directory.saveLogin("hermes", "{}");
    await directory.connection(
      "thr_login_a",
      { id: "proj_test", repository: null, folder: "test" },
      true,
    );
    const record = host.host.sandboxes.record(host.owner.id, "thr_login_a")!;
    const posts = driver.sandboxes.get(`room-${record.id}`)!.posts;
    expect(posts.map((each) => each.path)).toEqual([
      "/v1/accounts/claude/token",
      "/v1/accounts/claude/switched",
    ]);
    expect(posts[0]!.body).toMatchObject({
      token: `sk-ant-oat01-${"a".repeat(40)}`,
      plan: "max",
      request_id: expect.stringMatching(/^sbx-[a-f0-9]{16}$/),
    });

    // A new Codex login reaches the awake sandbox without a wake; Claude is not sent again.
    posts.length = 0;
    const codexSent = driver.posted(`room-${record.id}`, 2);
    await directory.saveLogin("codex", JSON.stringify({ tokens: { a: 1 } }));
    await codexSent;
    expect(posts).toEqual([
      { path: "/v1/accounts/codex/import", body: { tokens: { a: 1 } } },
      { path: "/v1/accounts/codex/switched", body: {} },
    ]);

    // After a restart, the sandbox still running gets the logins again.
    posts.length = 0;
    const resent = driver.posted(`room-${record.id}`, 4);
    await host.stop({ keepData: true });
    hosts.splice(hosts.indexOf(host), 1);
    const restarted = await startHost({}, { driver, dataDir: host.dataDir });
    hosts.push(restarted);
    await resent;
    expect(posts.map((each) => each.path)).toEqual([
      "/v1/accounts/claude/token",
      "/v1/accounts/claude/switched",
      "/v1/accounts/codex/import",
      "/v1/accounts/codex/switched",
    ]);
  } finally {
    log.mockRestore();
    error.mockRestore();
    await driver.close();
  }
  expect(logged.join("\n")).not.toContain("sk-ant-");
});

/** Where Core keeps the Claude token: claude::token_path in core/src/runtime/claude.rs, under the image's state dir. */
const CORE_CLAUDE_TOKEN = "/var/lib/cloudroom/history/claude-oauth-token";

describe.skipIf(!hasDocker)(`logins in a real sandbox (${TEST_DRIVER})`, () => {
  it("gives a new sandbox's Core the uploaded Claude token", async () => {
    const driver = new DockerDriver({ name: TEST_DRIVER });
    await driver.pull(DEFAULTS.image);
    const host = await startHost({ mode: "sandboxes" }, { driver });
    hosts.push(host);
    const thread = `thr_login_docker${process.pid}`;
    try {
      const directory = new SandboxDirectory(async () => ({
        website: host.url,
        userId: host.owner.id,
        token: host.owner.sandboxToken,
      }));
      await directory.saveLogin("claude", CLAUDE);
      await directory.connection(
        thread,
        { id: "proj_test", repository: null, folder: "test" },
        true,
      );
      const name = containerName(
        host.host.sandboxes.record(host.owner.id, thread)!,
      );
      const token = await driver.readFile(name, CORE_CLAUDE_TOKEN);
      expect(
        token?.toString().startsWith(`sk-ant-oat01-${"a".repeat(40)}`),
      ).toBe(true);
    } finally {
      const record = host.host.sandboxes.record(host.owner.id, thread);
      if (record) await driver.remove(containerName(record));
    }
  }, 900_000);
});
