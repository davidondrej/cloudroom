import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "../src/auth.js";
import { DEFAULTS, loadConfig, type Config } from "../src/config.js";
import type { Account } from "../src/auth.js";
import { startServer } from "../src/server.js";
import { writeJson } from "../src/state.js";

export const PASSWORD = "test-password";
// Hashing is slow on purpose; one hash serves every test.
const passwordHash = hashPassword(PASSWORD);

export type TestHost = {
  url: string;
  account: Account;
  config: Config;
  stop(): Promise<void>;
};

/** Starts sandbox-host in-process on a loopback port, with a temp data folder and the test password. */
export async function startHost(
  overrides: Partial<Config> = {},
): Promise<TestHost> {
  const dataDir = await mkdtemp(join(tmpdir(), "sandbox-host-test-"));
  await writeJson(join(dataDir, "config.json"), {
    ...DEFAULTS,
    listen: "127.0.0.1:0",
    publicOrigin: "http://127.0.0.1:8790",
    email: "owner@example.invalid",
    passwordHash,
    ...overrides,
  });
  const config = await loadConfig(dataDir);
  const running = await startServer(config);
  const url = `http://127.0.0.1:${running.port}`;
  config.publicOrigin = url;
  return {
    url,
    account: running.host.account,
    config,
    async stop() {
      await running.close();
      await rm(dataDir, { recursive: true, force: true });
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
  token = host.account.sandboxToken,
): Promise<Response> {
  return fetch(`${host.url}/api/desktop/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: basic(host.account.id, token),
    },
    body: JSON.stringify(body),
  });
}
