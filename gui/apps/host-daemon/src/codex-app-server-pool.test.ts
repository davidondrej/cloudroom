import { once } from "node:events";
import { get } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCodexAppServerPool } from "./codex-app-server-pool.js";

/** Checks the token like Codex does, and answers each message with its own process id and that message. */
const FAKE_APP_SERVER = `
const { createHash } = require("node:crypto");
const { WebSocketServer } = require(${JSON.stringify(createRequire(import.meta.url).resolve("ws"))});
const hash = process.argv[process.argv.indexOf("--ws-token-sha256") + 1];
const verifyClient = ({ req }) =>
  "Bearer " + hash === "Bearer " + createHash("sha256").update(req.headers.authorization.slice(7)).digest("hex");
const server = new WebSocketServer({ host: "127.0.0.1", port: 0, verifyClient });
server.on("connection", (ws) => ws.on("message", (data) => ws.send(process.pid + " " + data)));
server.on("listening", () => console.error("listening on: ws://127.0.0.1:" + server.address().port));
`;

let pool: Awaited<ReturnType<typeof startCodexAppServerPool>>;
const getBaseEnv = vi.fn(() => process.env);

async function startPool(script: string): Promise<void> {
  getBaseEnv.mockClear();
  pool = await startCodexAppServerPool({
    getBaseEnv,
    logger: { debug: vi.fn() },
    launch: [process.execPath, "-e", script, "--"],
  });
}

function join(
  key: string,
  token = pool.env.ROOM_CODEX_POOL_TOKEN,
): Promise<Duplex | null> {
  return new Promise((resolve) => {
    get(`${pool.env.ROOM_CODEX_POOL_URL}/${key}`, {
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "codex",
      },
    })
      .on("response", () => resolve(null))
      .on("upgrade", (_response, socket) => resolve(socket));
  });
}

async function ask(socket: Duplex | null, message: string): Promise<string[]> {
  socket!.write(`${message}\n`);
  const [reply] = await once(socket!, "data");
  return String(reply).trimEnd().split(" ");
}

afterEach(() => pool.close());

describe("startCodexAppServerPool", () => {
  it("shares one app-server per key, and only with the pool token", async () => {
    await startPool(FAKE_APP_SERVER);
    const [a1, a2, b, stranger] = await Promise.all([
      join("a"),
      join("a"),
      join("b"),
      join("a", "wrong"),
    ]);
    expect(stranger).toBeNull();
    const [pid, echo] = await ask(a1, '{"text":"\u2028"}');
    expect(echo).toBe('{"text":"\\u2028"}');
    expect((await ask(a2, "{}"))[0]).toBe(pid);
    expect((await ask(b, "{}"))[0]).not.toBe(pid);
    expect(getBaseEnv).toHaveBeenCalledTimes(2);
  });

  it("kills an app-server that ignores SIGTERM and waits for it on close", async () => {
    await startPool(`process.on("SIGTERM", () => {});${FAKE_APP_SERVER}`);
    const [pid] = await ask(await join("stubborn"), "{}");
    await pool.close();
    expect(() => process.kill(Number(pid), 0)).toThrow("ESRCH");
  });

  it("refuses a Codex without these flags, and does not start it again", async () => {
    await startPool(
      `console.error("error: unexpected argument '--listen' found"); process.exit(2);`,
    );
    expect(await join("old")).toBeNull();
    expect(await join("old")).toBeNull();
    expect(getBaseEnv).toHaveBeenCalledTimes(1);
  });
});
