import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRoomAppRuntimeFile } from "@cloudroom/config/app-runtime-file";
import {
  createCallerProofIssuer,
  LOOP_GRANT_ENV,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
  ServerProofError,
} from "@cloudroom/config/caller-proof";
import { afterEach, expect, it, vi } from "vitest";
import { cliFetch } from "../client.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// A throwaway server with a temp data folder (#4456): `signs` is the user's own Cloudroom; without it, another
// program on its port that passes on the real server's challenges.
async function listen(dataDir: string, signs: boolean, port = 0) {
  const issuer = await createCallerProofIssuer({ dataDir });
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", async () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      const challenge = req.headers[SERVER_CHALLENGE_HEADER];
      const proof = signs
        ? issuer.serverProof(
            typeof challenge === "string" ? challenge : undefined,
            req.socket,
          )
        : null;
      if (proof) res.setHeader(SERVER_PROOF_HEADER, proof);
      const id = req.url?.match(/^\/api\/v1\/caller-proofs\/(.+)$/u)?.[1];
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          req.url === "/api/v1/caller-proofs"
            ? issuer.start()
            : id
              ? { token: await issuer.finish(id, JSON.parse(body).claim) }
              : { ok: true },
        ),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  cleanups.push(stop);
  return { seen, stop, url };
}

// `record`: written by this app (it signs), by an app from before signing, or none (a joined or tunneled machine).
async function start(signs: boolean, record: "app" | "old" | "none" = "app") {
  const dataDir = await mkdtemp(join(tmpdir(), "cli-server-proof-"));
  cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
  vi.stubEnv("ROOM_DATA_DIR", dataDir);
  const server = await listen(dataDir, signs);
  const fields = {
    entryPath: "x",
    pid: process.pid,
    serverUrl: server.url,
    startedAt: "now",
    surface: "web",
    version: "1",
  };
  if (record === "app") await writeRoomAppRuntimeFile({ dataDir, ...fields });
  if (record === "old")
    await writeFile(join(dataDir, "room-runtime.json"), JSON.stringify(fields));
  const post = () =>
    cliFetch(`${server.url}/api/v1/threads`, {
      body: '{"prompt":"hi"}',
      method: "POST",
    });
  return { dataDir, post, ...server };
}

const paths = (seen: string[]) =>
  seen.map((line) => line.split(" ")[1]?.replace(/\/[0-9a-f-]{45}$/u, "/:id"));

it("the user's own server: proof and request go as before, with no extra request", async () => {
  const { post, seen } = await start(true);
  expect((await post()).status).toBe(200);
  expect(paths(seen)).toEqual([
    "/api/v1/caller-proofs",
    "/api/v1/caller-proofs/:id",
    "/api/v1/threads",
  ]);
});

it("another program on its port gets no proof file, no claim and no content", async () => {
  const { dataDir, post, seen } = await start(false);
  await expect(post()).rejects.toBeInstanceOf(ServerProofError);
  expect(seen).toEqual(["POST /api/v1/caller-proofs {}", "GET /health"]);
  expect(await readdir(join(dataDir, "caller-proofs"))).toEqual(["server-key"]);
});

it("another program on its port gets no loop grant or authorization header on a bodyless request", async () => {
  const { seen, url } = await start(false);
  vi.stubEnv("ROOM_THREAD_ID", "thr_1");
  vi.stubEnv(LOOP_GRANT_ENV, "secret-loop-grant");
  await expect(
    cliFetch(`${url}/api/v1/threads/thr_1/archive-all`, { method: "POST" }),
  ).rejects.toBeInstanceOf(ServerProofError);
  await expect(
    cliFetch(`${url}/api/v1/threads`, {
      headers: { authorization: "Bearer secret-token" },
    }),
  ).rejects.toBeInstanceOf(ServerProofError);
  expect(seen).toEqual([
    "POST /api/v1/caller-proofs {}",
    "GET /health",
    "GET /health",
  ]);
});

it("a restart mid-command: the new server re-proves itself with the same key and still passes", async () => {
  const { dataDir, post, stop, url } = await start(true);
  expect((await post()).status).toBe(200);
  await stop();
  const restarted = await listen(dataDir, true, Number(new URL(url).port));
  expect((await post()).status).toBe(200);
  expect(restarted.seen).toEqual([
    "GET /health",
    'POST /api/v1/threads {"prompt":"hi"}',
  ]);
});

it("a restart mid-command replaced by another program gets no body or caller token", async () => {
  const { dataDir, post, stop, url } = await start(true);
  expect((await post()).status).toBe(200);
  await stop();
  const rogue = await listen(dataDir, false, Number(new URL(url).port));
  await expect(post()).rejects.toBeInstanceOf(ServerProofError);
  expect(rogue.seen).toEqual(["GET /health"]);
});

it.each([
  ["a record from an app before signing", "old"],
  ["no record (a joined or tunneled machine)", "none"],
] as const)(
  "%s: an unsigned server is reached as before",
  async (_, record) => {
    const { post, seen } = await start(false, record);
    expect((await post()).status).toBe(200);
    expect(seen.at(-1)).toBe('POST /api/v1/threads {"prompt":"hi"}');
  },
);
