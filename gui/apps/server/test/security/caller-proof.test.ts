import { once } from "node:events";
import { chmod, readFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  CALLER_PROOF_STATUS_HEADER,
  CALLER_TOKEN_HEADER,
  createServerProofFetch,
  isServerProofValid,
  LOOP_GRANT_HEADER,
  loopGrant,
  newServerChallenge,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
} from "@cloudroom/config/caller-proof";
import { HUMAN_CLICK_THREAD_HEADER } from "@cloudroom/config/human-click";
import Database from "better-sqlite3";
import { createNodeRoomSdk } from "@cloudroom/sdk/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { upsertHost } from "@cloudroom/db";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import {
  createAutomation,
  closeAutomationRun,
  createManualRun,
  markAutomationThread,
  setAutomationRunThread,
} from "../../../../plugins/automations/src/data.js";
import { loopbackPeer } from "../../src/caller-access.js";
import {
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import {
  createTestDaemonHostKey,
  startTestServer,
  type RunningTestServer,
} from "../helpers/test-app.js";

let server: RunningTestServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

function send(
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
  } = {},
): Promise<Response> {
  return fetch(new URL(path, server!.baseUrl), {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

describe("local caller proof", () => {
  it("refuses privileged requests that carry no caller token", async () => {
    server = await startTestServer();

    const terminal = await send("/api/v1/terminals", {
      body: {
        target: { kind: "host_path", cwd: "/" },
        start: { mode: "shell" },
        cols: 80,
        rows: 24,
      },
    });
    expect(terminal.status).toBe(401);
    expect(terminal.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe("required");
    expect((await send("/api/v1/hosts")).status).toBe(401);
    expect(
      (await send("/api/v1/settings/general", { method: "PUT", body: {} }))
        .status,
    ).toBe(401);
    expect(
      (await send("/internal/hosts/enroll-key", { body: {} })).status,
    ).toBe(401);

    // Windows can't name a loopback caller's OS user, so thread reads there
    // need a read token (the Windows test below).
    expect((await send("/api/v1/threads")).status).toBe(
      process.platform === "win32" ? 401 : 200,
    );
    expect((await send("/api/v1/system/version")).status).toBe(200);
  });

  const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) => entry && !entry.internal && entry.family === "IPv4",
    )?.address;

  it.skipIf(lanAddress === undefined)(
    "refuses a daemon key on the loopback port even from a LAN source address",
    async () => {
      server = await startTestServer();
      const hostId = "host-lan-source";
      upsertHost(server.db, server.hub, { id: hostId, name: "LAN source" });
      const url = new URL("/internal/session/open", server.baseUrl);
      const openSession = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const request = http.request(
            {
              host: url.hostname,
              port: url.port,
              path: url.pathname,
              method: "POST",
              localAddress: lanAddress,
              headers: {
                authorization: `Bearer ${createTestDaemonHostKey({ hostId })}`,
                "content-type": "application/json",
                ...headers,
              },
            },
            (response) => {
              response.resume();
              resolve(response.statusCode ?? 0);
            },
          );
          request.once("error", reject);
          request.end(
            JSON.stringify({
              hostId,
              instanceId: "instance-lan-source",
              hostName: "LAN source",
              hasMachineCredential: true,
              platform: "linux",
              dataDir: `/tmp/${hostId}`,
              localApiPort: 38_888,
              protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
              activeThreads: [],
              loadedEnvironments: [],
            }),
          );
        });

      expect(await openSession({})).toBe(401);
      expect(
        await openSession({ [CALLER_TOKEN_HEADER]: server!.callerToken }),
      ).toBe(201);
    },
  );

  it("lets an unsandboxed local process prove itself through the SDK", async () => {
    server = await startTestServer();
    const sdk = createNodeRoomSdk({ baseUrl: server.baseUrl });
    await expect(sdk.hosts.list()).resolves.toEqual(expect.any(Array));
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "gives no token to a process that cannot write the proof folder",
    async () => {
      server = await startTestServer();
      const directory = server.deps.callerProofs.directory;
      await chmod(directory, 0o500);
      try {
        const sdk = createNodeRoomSdk({ baseUrl: server.baseUrl });
        await expect(sdk.hosts.list()).rejects.toMatchObject({ status: 401 });
      } finally {
        await chmod(directory, 0o700);
      }
    },
  );

  // Linux and macOS tell which user owns each loopback connection. Here the server
  // takes another uid as its own, so this test's process is the other user.
  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "refuses open reads from another OS user on this computer",
    async () => {
      server = await startTestServer();
      vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      try {
        const refused = await send("/api/v1/threads");
        expect(refused.status).toBe(401);
        expect(refused.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe(
          "required",
        );
        // Starting a proof stays open: another user can't write the folder.
        expect((await send("/api/v1/caller-proofs", { body: {} })).status).toBe(
          200,
        );
        const proven = await send("/api/v1/threads", {
          headers: { [CALLER_TOKEN_HEADER]: server.callerToken },
        });
        expect(proven.status).toBe(200);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  // Windows can't name a loopback caller's account, and Read-only computer
  // access runs commands at Low integrity with no loopback block. Such a
  // command can't read the caller-proofs folder (NO_READ_UP), so here it is
  // a caller that never reads the proof file.
  it("on Windows, gives thread reads only to a caller that read the proof folder", async () => {
    server = await startTestServer();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      for (const path of [
        "/api/v1/threads",
        "/api/v1/threads/thread-1",
        "/api/v1/threads/thread-1/events",
        "/api/v1/threads/thread-1/timeline",
        "/api/v1/threads/thread-1/output",
        "/api/v1/system/config",
      ]) {
        const refused = await send(path);
        expect(refused.status, path).toBe(401);
        expect(refused.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe(
          "required",
        );
      }
      expect((await send("/api/v1/system/version")).status).toBe(200);

      const startRead = async () =>
        (await (
          await send("/api/v1/caller-proofs/reads", { body: {} })
        ).json()) as { directory: string; id: string };
      const finishRead = (id: string, secret: string) =>
        send(`/api/v1/caller-proofs/reads/${id}`, { body: { secret } });
      // A guess fails and uses the proof up.
      const guessed = await startRead();
      const secret = await readFile(
        join(guessed.directory, guessed.id),
        "utf8",
      );
      expect((await finishRead(guessed.id, "guess")).status).toBe(403);
      expect((await finishRead(guessed.id, secret)).status).toBe(403);

      const started = await startRead();
      const finished = await finishRead(
        started.id,
        await readFile(join(started.directory, started.id), "utf8"),
      );
      const { token } = (await finished.json()) as { token: string };
      const read = { [CALLER_TOKEN_HEADER]: token };
      expect((await send("/api/v1/threads", { headers: read })).status).toBe(
        200,
      );
      expect(
        (await send("/api/v1/threads/thread-1/events", { headers: read }))
          .status,
      ).toBe(404);
      // A read token opens these reads only.
      const hosts = await send("/api/v1/hosts", { headers: read });
      expect(hosts.status).toBe(401);
      expect(hosts.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe("required");
      expect(
        (await send("/api/v1/threads", { body: {}, headers: read })).status,
      ).toBe(401);

      // room-cli and the SDK prove it on their own.
      const sdk = createNodeRoomSdk({ baseUrl: server.baseUrl });
      await expect(sdk.threads.list()).resolves.toEqual(expect.any(Object));
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it.skipIf(lanAddress === undefined)(
    "checks a caller on this computer whichever of its addresses it reached",
    () => {
      const context = (socket: object) =>
        ({ env: { incoming: { socket } } }) as Parameters<
          typeof loopbackPeer
        >[0];
      const local = {
        localAddress: lanAddress,
        localPort: 39_886,
        remoteAddress: `::ffff:${lanAddress}`,
        remotePort: 50_000,
      };
      expect(loopbackPeer(context(local))).toBe(local);
      const remote = { ...local, remoteAddress: "192.0.2.7" };
      expect(loopbackPeer(context(remote))).toBeNull();
    },
  );

  it("survives clients that reset while their WebSocket upgrade is checked", async () => {
    server = await startTestServer();
    const url = new URL(server.baseUrl);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const client = net.connect(Number(url.port), url.hostname);
      client.on("error", () => client.destroy());
      await once(client, "connect");
      client.write(
        `GET /api/v1/threads HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      );
      client.resetAndDestroy();
    }
    // An unhandled socket error would have crashed the server before this.
    expect((await send("/api/v1/system/version")).status).toBe(200);
  });

  it("opens a thread's loop grant only for its own loop run's report and archive (#5023)", async () => {
    server = await startTestServer();
    server.pluginService.bindSdk({ baseUrl: server.baseUrl });
    try {
      const plugin = await server.pluginService.install("builtin:automations", {
        kind: "root",
      });
      expect(plugin.status).toBe("running");
      const { host } = seedHostSession(server.deps);
      const { project } = seedProjectWithSource(server.deps, {
        hostId: host.id,
      });
      const seed = () => seedThread(server!.deps, { projectId: project.id }).id;
      const [prompted, started, other, resumed, adopted, adoptedLive] = [
        seed(),
        seed(),
        seed(),
        seed(),
        seed(),
        seed(),
      ];
      // The running plugin's database: a run in a thread its loop prompts again, one in a thread a run started.
      const loops = new Database(
        join(server.config.dataDir, "plugins", "automations", "data.db"),
      );
      const run = (threadId: string, target: boolean) => {
        const loop = createAutomation(loops, {
          projectId: project.id,
          name: "Quiet check",
          enabled: true,
          trigger: {
            triggerType: "schedule",
            cron: "0 9 * * *",
            timezone: "UTC",
          },
          runMode: "agent",
          execution: {
            mode: "agent",
            prompt: "check CI",
            providerId: "codex",
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "auto",
            environment: { type: "project-default" },
            ...(target ? { targetThreadId: threadId } : {}),
          },
          origin: "human",
          createdByThreadId: null,
          nextRunAt: Date.now() + 3_600_000,
        });
        const { run } = createManualRun(loops, {
          automationId: loop.id,
          runMode: "agent",
          now: Date.now(),
        });
        setAutomationRunThread(loops, { runId: run.id, threadId });
        if (!target)
          markAutomationThread(loops, {
            automationId: loop.id,
            runId: run.id,
            threadId,
            now: Date.now(),
          });
        return { loop: loop.id, run: run.id };
      };
      const close = (runId: string, status: "succeeded" | "skipped") =>
        closeAutomationRun(loops, { runId, status, now: Date.now() });
      const promptedLoop = run(prompted, true).loop;
      run(started, false);
      // A plan-limit retry resumes a skipped run: its thread still reports to it.
      close(run(resumed, false).run, "skipped");
      // Another loop prompts a thread a finished run of the first started.
      close(run(adopted, false).run, "succeeded");
      run(adopted, true);
      // Another loop targets a thread while the run that started it is still running.
      run(adoptedLive, false);
      run(adoptedLive, true);
      loops.close();

      const grant = (threadId: string) => ({
        [LOOP_GRANT_HEADER]: loopGrant(server!.config.dataDir, threadId)!,
      });
      const report = [
        "report",
        "--outcome",
        "done",
        "--confidence",
        "high",
        "--reason",
        "quiet",
      ];
      const cli = (threadId: string, as = threadId, argv = report) =>
        send("/api/v1/plugins/automations/cli", {
          body: { argv, threadId },
          headers: grant(as),
        });
      const archive = (threadId: string, as = threadId) =>
        send(`/api/v1/threads/${threadId}/archive-all`, {
          body: {},
          headers: { ...grant(as), [HUMAN_CLICK_THREAD_HEADER]: threadId },
        });

      // Its own run's report reaches the plugin, which finds the run (and needs a sign-in to save it).
      const reported = await cli(prompted);
      expect(reported.status).toBe(200);
      expect(await reported.json()).toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining("Cloudroom sign-in"),
      });
      expect(await (await cli(resumed)).json()).toMatchObject({
        stderr: expect.stringContaining("Cloudroom sign-in"),
      });
      // Another thread's loop, one with no loop run, another command, another route: refused.
      expect((await cli(started, prompted)).status).toBe(401);
      expect((await cli(other)).status).toBe(401);
      for (const argv of [
        ["runs", promptedLoop, "--project", project.id],
        ["run", promptedLoop, "--project", project.id],
      ])
        expect((await cli(prompted, prompted, argv)).status).toBe(401);
      expect(
        (await send("/api/v1/hosts", { headers: grant(prompted) })).status,
      ).toBe(401);
      // Archive: only a thread the running run started, with no loop targeting it, by its own grant.
      expect((await archive(prompted)).status).toBe(401);
      expect((await archive(adopted)).status).toBe(401);
      expect((await archive(adoptedLive)).status).toBe(401);
      expect((await archive(started, prompted)).status).toBe(401);
      const archived = await archive(started);
      expect(archived.status).toBe(200);
      expect(await archived.json()).toMatchObject({
        archivedThreadIds: [started],
      });
    } finally {
      await server.pluginService.stop();
    }
  }, 30_000);

  it("tells a stale token apart from a missing or ignored one", async () => {
    server = await startTestServer();
    const marker = async (headers: Record<string, string>) =>
      (await send("/api/v1/hosts", { headers })).headers.get(
        CALLER_PROOF_STATUS_HEADER,
      );

    expect(await marker({})).toBe("required");
    expect(await marker({ [CALLER_TOKEN_HEADER]: "stale" })).toBe("invalid");
    expect(
      await marker({
        [CALLER_TOKEN_HEADER]: server.callerToken,
        "sec-fetch-site": "cross-site",
      }),
    ).toBe("required");
  });

  it("ignores a caller token on a cross-site browser request except preview reads", async () => {
    server = await startTestServer();
    const token = { [CALLER_TOKEN_HEADER]: server.callerToken };

    expect(
      (
        await send("/api/v1/hosts", {
          headers: { ...token, "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await send("/api/v1/threads/missing/worktree/files/index.html", {
          headers: { ...token, "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).not.toBe(401);
    expect(
      (await send("/api/v1/threads/missing/worktree/files/index.html")).status,
    ).toBe(401);
    expect(
      (
        await send("/api/v1/hosts", {
          headers: { ...token, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
  });
});

describe("server proof", () => {
  it("signs every reply and WebSocket handshake for the desktop app", async () => {
    server = await startTestServer();
    const { baseUrl } = server;
    const dataDir = server.config.dataDir;
    const verified = createServerProofFetch(() => dataDir);

    expect((await verified(`${baseUrl}/health`)).status).toBe(200);
    // Errors too: a request without a caller token, a refused cross-site write.
    expect((await verified(`${baseUrl}/api/v1/no-such-route`)).status).toBe(
      401,
    );
    expect(
      (
        await verified(`${baseUrl}/api/v1/projects`, {
          headers: { origin: "https://evil.example" },
          method: "POST",
        })
      ).status,
    ).toBe(403);

    // ws writes the handshake itself: an accepted one and a refused one.
    const handshake = (origin: string, token?: string) => {
      const challenge = newServerChallenge();
      const socket = new WebSocket(`${baseUrl.replace("http:", "ws:")}/ws`, {
        headers: {
          [SERVER_CHALLENGE_HEADER]: challenge,
          ...(token === undefined ? {} : { [CALLER_TOKEN_HEADER]: token }),
        },
        origin,
      });
      return new Promise<{ proof: unknown; status: number | undefined }>(
        (resolve) => {
          const done = (response: http.IncomingMessage) => {
            socket.terminate();
            resolve({
              proof: isServerProofValid({
                challenge,
                dataDir,
                proof: response.headers[SERVER_PROOF_HEADER] as string,
                serverUrl: baseUrl,
              }),
              status: response.statusCode,
            });
          };
          socket.once("upgrade", done);
          socket.once("unexpected-response", (_request, response) =>
            done(response),
          );
          socket.once("error", () => {});
        },
      );
    };
    expect(await handshake(baseUrl, server.callerToken)).toEqual({
      proof: true,
      status: 101,
    });
    expect(await handshake("https://evil.example")).toEqual({
      proof: true,
      status: 403,
    });
  });
});
