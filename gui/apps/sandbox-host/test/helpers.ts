import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "../src/auth.js";
import { DEFAULTS, loadConfig, type Config } from "../src/config.js";
import type { User } from "../src/users.js";
import type { Host } from "../src/context.js";
import type { Driver } from "../src/driver/index.js";
import { startServer } from "../src/server.js";
import { writeJson } from "../src/state.js";

export const PASSWORD = "test-password";
export const OWNER_EMAIL = "owner@example.invalid";
export const MEMBER_EMAIL = "member@example.invalid";
// Hashing is slow on purpose; one hash serves every test.
export const passwordHash = hashPassword(PASSWORD);

export const hasDocker = existsSync("/var/run/docker.sock");

/** The driver real-Docker tests run under: SANDBOX_HOST_TEST_DRIVER=kata on a Kata host, else runc. */
export const TEST_DRIVER: "runc" | "kata" =
  process.env.SANDBOX_HOST_TEST_DRIVER === "kata" ? "kata" : "runc";

export type TestHost = {
  url: string;
  owner: User;
  member: User;
  config: Config;
  host: Host;
  dataDir: string;
  /** Stops the server; `keepData` leaves the data folder for a restart. */
  stop(options?: { keepData?: boolean }): Promise<void>;
};

/** Starts sandbox-host in-process on a loopback port, with a temp data folder and the test password.
 *  `dataDir` reuses the folder of a host stopped with `keepData`. */
export async function startHost(
  overrides: Partial<Config> = {},
  options: { driver?: Driver; dataDir?: string; readyTimeoutMs?: number } = {},
): Promise<TestHost> {
  const dataDir =
    options.dataDir ?? (await mkdtemp(join(tmpdir(), "sandbox-host-test-")));
  if (!options.dataDir) {
    await writeJson(join(dataDir, "config.json"), {
      ...DEFAULTS,
      driver: TEST_DRIVER,
      listen: "127.0.0.1:0",
      publicOrigin: "http://127.0.0.1:8790",
      email: OWNER_EMAIL,
      passwordHash,
      ...overrides,
    });
  }
  const config = await loadConfig(dataDir);
  const running = await startServer(config, {
    ...(options.driver ? { driver: options.driver } : {}),
    ...(options.readyTimeoutMs
      ? { readyTimeoutMs: options.readyTimeoutMs }
      : {}),
  });
  const url = `http://127.0.0.1:${running.port}`;
  config.publicOrigin = url;
  const { users } = running.host;
  // A second user, for tests of what one user cannot see of another.
  const owner = users.owner();
  const member =
    users.byEmail(MEMBER_EMAIL) ?? (await users.create(MEMBER_EMAIL, "user"));
  for (const user of [owner, member]) {
    user.passwordHash = passwordHash;
    await users.update(user);
  }
  return {
    url,
    owner,
    member,
    config,
    host: running.host,
    dataDir,
    async stop(stopOptions = {}) {
      await running.close();
      if (!stopOptions.keepData) {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  };
}

export const basic = (id: string, token: string) =>
  `Basic ${Buffer.from(`${id}:${token}`).toString("base64")}`;

/** POSTs to /api/desktop/<path> the way the app does. */
export function desktopCall(
  host: TestHost,
  path: string,
  body: unknown = {},
  user: User = host.owner,
  token = user.sandboxToken,
): Promise<Response> {
  return fetch(`${host.url}/api/desktop/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: basic(user.id, token),
    },
    body: JSON.stringify(body),
  });
}
