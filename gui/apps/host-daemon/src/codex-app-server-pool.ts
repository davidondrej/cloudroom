import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
  CODEX_CLI,
  findCliExecutable,
  killPortableProcess,
  spawnPortableOutputProcess,
} from "@cloudroom/process-utils";
import { WebSocket } from "ws";
import type { HostDaemonLogger } from "./logger.js";

const WS_URL_RE = /ws:\/\/127\.0\.0\.1:\d+(?=\D)/u;
const UNSUPPORTED_RE =
  /unexpected argument ['"]--(?:listen|ws-)|unknown flag|unrecognized option/iu;
const STARTUP_TIMEOUT_MS = 8_000;
const IDLE_SHUTDOWN_GRACE_MS = 5_000;
const STOP_GRACE_MS = 2_000;
const STOP_KILL_WAIT_MS = 500;

interface PooledServer {
  child: ChildProcess;
  exited: Promise<unknown>;
  token: string;
  url: Promise<string>;
  leases: number;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Lets Codex chats with the same key share one `codex app-server` (~236 MB each). A bridge's open socket is its lease,
 * so a dead bridge never holds a server. A bridge only sends a key: the command, its environment and the server's own
 * token stay in this process.
 */
export async function startCodexAppServerPool(args: {
  getBaseEnv: () => NodeJS.ProcessEnv;
  logger: Pick<HostDaemonLogger, "debug">;
  /** Test seam: a fake Codex. */
  launch?: readonly string[];
}): Promise<{ env: Record<string, string>; close(): Promise<void> }> {
  const poolToken = randomBytes(32).toString("hex");
  const servers = new Map<string, PooledServer>();
  const unsupportedKeys = new Set<string>();

  const stop = async (key: string, server: PooledServer): Promise<void> => {
    if (servers.get(key) === server) servers.delete(key);
    clearTimeout(server.idleTimer);
    for (const [signal, waitMs] of [
      ["SIGTERM", STOP_GRACE_MS],
      ["SIGKILL", STOP_KILL_WAIT_MS],
    ] as const) {
      void killPortableProcess(server.child, signal);
      await Promise.race([
        server.exited,
        delay(waitMs, undefined, { ref: false }),
      ]);
    }
  };

  const start = (key: string): PooledServer | null => {
    const env = args.getBaseEnv();
    const command = args.launch?.[0] ?? findCliExecutable(CODEX_CLI, env);
    if (!command) return null;
    const token = randomBytes(32).toString("hex");
    const child = spawnPortableOutputProcess({
      command,
      args: [
        ...(args.launch?.slice(1) ?? ["app-server"]),
        "--listen",
        "ws://127.0.0.1:0",
        "--ws-auth",
        "capability-token",
        "--ws-token-sha256",
        createHash("sha256").update(token).digest("hex"),
      ],
      cwd: tmpdir(),
      env,
    });
    let output = "";
    const url = new Promise<string>((resolve, reject) => {
      const read = (chunk: Buffer) => {
        output = `${output}${chunk}`.slice(-2048);
        const match = WS_URL_RE.exec(output);
        if (match) resolve(match[0]);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("error", reject);
      child.on("close", () => reject(new Error("exited during startup")));
      setTimeout(
        () => reject(new Error("startup timed out")),
        STARTUP_TIMEOUT_MS,
      ).unref();
    });
    const exited = once(child, "exit").catch(() => undefined);
    const server: PooledServer = { child, exited, token, url, leases: 0 };
    servers.set(key, server);
    void exited.then(() => stop(key, server));
    url.catch((error: Error) => {
      if (UNSUPPORTED_RE.test(output)) unsupportedKeys.add(key);
      args.logger.debug(
        { err: error.message, output },
        "Pooled codex app-server failed to start; falling back to stdio",
      );
      return stop(key, server);
    });
    return server;
  };

  const http = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  http.on("upgrade", (request, socket) => {
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.on("error", () => undefined);
    socket.on("end", () => socket.destroy());
    if (request.headers.authorization !== `Bearer ${poolToken}`) {
      refuse("401 Unauthorized");
      return;
    }
    const key = request.url ?? "";
    const server =
      http.listening && !unsupportedKeys.has(key)
        ? (servers.get(key) ?? start(key))
        : null;
    if (!server) {
      refuse("503 Service Unavailable");
      return;
    }
    clearTimeout(server.idleTimer);
    server.leases += 1;
    socket.on("close", () => {
      server.leases -= 1;
      if (server.leases > 0) return;
      server.idleTimer = setTimeout(
        () => void stop(key, server),
        IDLE_SHUTDOWN_GRACE_MS,
      ).unref();
    });
    const connect = (url: string) => {
      if (socket.destroyed) return;
      const upstream = new WebSocket(url, {
        headers: { authorization: `Bearer ${server.token}` },
        maxPayload: 0,
      });
      socket.on("close", () => upstream.close());
      upstream.on("error", () => undefined);
      upstream.on("close", () => socket.destroy());
      // One message per line. Not readline: it also splits on U+2028 and U+2029, which JSON leaves raw in strings.
      upstream.on("message", (data) => {
        const line = String(data)
          .replaceAll("\u2028", "\\u2028")
          .replaceAll("\u2029", "\\u2029");
        socket.write(`${line}\n`);
      });
      upstream.on("open", () => {
        const decoder = new StringDecoder();
        let pending = "";
        socket.on("data", (chunk: Buffer) => {
          pending += decoder.write(chunk);
          if (!chunk.includes("\n")) return;
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) upstream.send(line);
        });
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codex\r\n\r\n",
        );
      });
    };
    server.url.then(connect, () => refuse("503 Service Unavailable"));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  http.unref();

  return {
    env: {
      ROOM_CODEX_POOL_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      ROOM_CODEX_POOL_TOKEN: poolToken,
    },
    async close() {
      http.close();
      await Promise.all([...servers].map((entry) => stop(...entry)));
    },
  };
}
