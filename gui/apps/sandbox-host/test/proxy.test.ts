import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
} from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxRecord } from "../src/sandboxes.js";
import { isActivity } from "../src/proxy.js";
import { writeJson } from "../src/state.js";
import { startHost, type TestHost } from "./helpers.js";

const DOMAIN = "sbx.test";
const AWAKE = "a".repeat(20);
const ASLEEP = "b".repeat(20);
const DOWN = "d".repeat(20);

let core: Server;
let host: TestHost;
/** When the fake Core wrote its second SSE event. */
let secondSentAt = 0;

function record(
  id: string,
  port: number,
  state: "awake" | "asleep",
): SandboxRecord {
  return {
    owner: "u1",
    thread: `thr_${id.slice(0, 4)}`,
    id,
    token: "c".repeat(64),
    port,
    state,
    generation: 1,
    issue: null,
    lastActive: 0,
    createdAt: 0,
  };
}

beforeAll(async () => {
  core = createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
      setTimeout(() => {
        secondSentAt = Date.now();
        res.end("data: 2\n\n");
      }, 200);
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          authorization: req.headers.authorization ?? null,
          body,
        }),
      );
    });
  });
  core.on("upgrade", (req: IncomingMessage, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: upgrade\r\n\r\n",
    );
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
  const port = (core.address() as AddressInfo).port;
  // A port that was free a moment ago: nothing answers there.
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
  const downPort = (spare.address() as AddressInfo).port;
  await new Promise((resolve) => spare.close(resolve));
  host = await startHost({ sandboxDomain: DOMAIN });
  for (const each of [
    record(AWAKE, port, "awake"),
    record(ASLEEP, port, "asleep"),
    record(DOWN, downPort, "awake"),
  ]) {
    await writeJson(join(host.dataDir, "sandboxes", `${each.id}.json`), each);
  }
  await host.host.sandboxes.load(host.owner.id);
});

afterAll(async () => {
  await host.stop();
  await new Promise((resolve) => core.close(resolve));
});

/** node:http, because fetch does not let a caller set Host. */
function send(
  id: string,
  path: string,
  options: {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${host.url}${path}`,
      {
        method: options.method ?? "GET",
        headers: { host: `${id}.${DOMAIN}:443`, ...options.headers },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const sandbox = () => host.host.sandboxes.byId(AWAKE)!;

it("passes a request to the sandbox's Core with its Authorization", async () => {
  const answer = await send(AWAKE, "/v1/threads?x=1", {
    method: "POST",
    body: "hello",
    headers: { authorization: "Bearer core-token" },
  });
  expect(answer.status).toBe(200);
  const seen = JSON.parse(answer.text) as Record<string, unknown>;
  expect(seen).toMatchObject({
    method: "POST",
    url: "/v1/threads?x=1",
    authorization: "Bearer core-token",
    body: "hello",
  });
  expect(seen.host).toMatch(/^127\.0\.0\.1:\d+$/);
});

it("streams SSE events as Core writes them", async () => {
  secondSentAt = 0;
  const secondSentBeforeFirst = await new Promise<number>((resolve, reject) => {
    const req = request(
      `${host.url}/events`,
      { headers: { host: `${AWAKE}.${DOMAIN}`, accept: "text/event-stream" } },
      (res) => {
        res.once("data", () => resolve(secondSentAt));
        res.resume();
      },
    );
    req.on("error", reject);
    req.end();
  });
  // The first event arrived while Core was still holding back the second.
  expect(secondSentBeforeFirst).toBe(0);
});

it("joins an upgrade to Core's socket", async () => {
  const echoed = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(new URL(host.url).port), "127.0.0.1");
    let seen = "";
    socket.on("data", (chunk) => {
      seen += chunk.toString();
      if (seen.includes("\r\n\r\n") && !seen.includes("ping"))
        socket.write("ping");
      if (seen.endsWith("ping")) {
        socket.destroy();
        resolve(seen);
      }
    });
    socket.on("error", reject);
    socket.write(
      `GET /v1/terminal HTTP/1.1\r\nHost: ${AWAKE}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n`,
    );
  });
  expect(echoed).toMatch(/^HTTP\/1\.1 101/);
  expect(echoed.endsWith("ping")).toBe(true);
});

it("answers an unknown sandbox with 404 and an asleep one with 410, which the app takes as a stale address", async () => {
  expect((await send("f".repeat(20), "/v1/ready")).status).toBe(404);
  expect((await send("nope", "/v1/ready")).status).toBe(404);
  const asleep = await send(ASLEEP, "/v1/ready");
  expect(asleep.status).toBe(410);
  expect(JSON.parse(asleep.text)).toEqual({ error: "The sandbox is asleep." });
});

it("answers 502 when the sandbox's Core does not answer", async () => {
  const answer = await send(DOWN, "/v1/ready");
  expect(answer.status).toBe(502);
  expect(JSON.parse(answer.text)).toEqual({
    error: "The sandbox did not answer.",
  });
});

it("keeps serving the API on its own host", async () => {
  const answer = await fetch(`${host.url}/health`);
  expect(answer.status).toBe(200);
});

it("counts real use as activity, and timed checks not", async () => {
  sandbox().lastActive = 0;
  await send(AWAKE, "/v1/ready");
  await send(AWAKE, "/v1/health");
  await send(AWAKE, "/v1/capabilities");
  await send(AWAKE, "/v1/previews/abc");
  await send(AWAKE, "/v1/previews/report", { method: "POST", body: "{}" });
  await send(AWAKE, "/v1/mac/helper", { method: "POST", body: "{}" });
  await send(AWAKE, "/", { method: "HEAD" });
  expect(sandbox().lastActive).toBe(0);
  await send(AWAKE, "/v1/threads", { method: "POST", body: "{}" });
  expect(sandbox().lastActive).toBeGreaterThan(0);
});

it("tells the Mac helpers' traffic from a person's, by path, method and upgrade", () => {
  const request = (
    method: string,
    url: string,
    headers: Record<string, string> = {},
  ) => ({ method, url, headers }) as unknown as IncomingMessage;
  // Measured from a live sandbox: what the preview helper and the app send on their own, even with the thread open.
  for (const background of [
    request("GET", "/v1/previews"),
    request("POST", "/v1/previews/device"),
    request("POST", "/v1/previews/report"),
    request("GET", "/v1/previews/3000/tunnel", { upgrade: "websocket" }),
    request("POST", "/v1/mac/helper"),
    request("HEAD", "/"),
    request("GET", "/v1/ready?x=1"),
    request("GET", "/v1/sessions/cr_7928ea6c/workspace"),
    request("GET", "/v1/sessions/ses_a/events", {
      accept: "text/event-stream",
    }),
  ]) {
    expect(
      isActivity(background),
      `${background.method} ${background.url}`,
    ).toBe(false);
  }
  for (const use of [
    request("POST", "/v1/sessions/ses_a/prompts"),
    request("GET", "/v1/sessions/ses_a"),
    request("GET", "/v1/terminal", { upgrade: "websocket" }),
    request("POST", "/v1/previewsX"),
    request("GET", "/v1/sessions/cr_a/workspace/files"),
    request("POST", "/v1/sessions/cr_a/workspace"),
  ]) {
    expect(isActivity(use), `${use.method} ${use.url}`).toBe(true);
  }
});
