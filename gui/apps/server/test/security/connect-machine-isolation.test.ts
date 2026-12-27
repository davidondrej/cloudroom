import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import {
  archiveThread,
  createThread,
  ensurePersonalProject,
  getAppSettings,
  getHost,
  getProjectSourceByHost,
  getThread,
  listEnvironments,
  listQueuedThreadMessages,
  setAppSettings,
  setProjectGitRemoteUrlIfMissing,
  updateHost,
} from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID, PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { HostDaemonOnlineRpcRequestMessage } from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { invalidateConnectorNamesCache } from "../../src/services/threads/thread-connectors.js";
import { resolveThreadRuntimeCommandConfig } from "../../src/services/threads/thread-runtime-config.js";
import { availableModelFixture } from "../helpers/available-models.js";
import { internalAuthHeaders } from "../helpers/commands.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedEvent,
  seedHost,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedQueuedMessage,
  seedSession,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import {
  startTestServer,
  withTestHarness,
  type RunningTestServer,
} from "../helpers/test-app.js";

const API = "/api/v1";

let runningServer: RunningTestServer | null = null;

afterEach(async () => {
  if (runningServer) {
    await runningServer.pluginService.stop();
    await runningServer.close();
    runningServer = null;
  }
});

describe("Connect remote machine isolation", () => {
  it("refuses owner-Mac command, file, browser, host, plugin, and cloudroom APIs for machine callers", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary, session: primarySession } = seedHostSession(
        harness.deps,
        { id: "host_primary", name: "Owner Mac" },
      );
      seedPrimaryHost(harness.deps, primary.id);
      const primaryCommands: HostDaemonOnlineRpcRequestMessage["command"][] = [];
      registerHostRpcResponder(harness, {
        hostId: primary.id,
        sessionId: primarySession.id,
        handle: (request) => {
          primaryCommands.push(request.command);
          if (request.command.type === "host.read_file") {
            return {
              ok: true,
              result: {
                path: request.command.path,
                content: "secret-from-owner-mac",
                contentEncoding: "utf8",
                mimeType: "text/plain",
                modifiedAtMs: 1234,
                sha256: "b".repeat(64),
                sizeBytes: 21,
              },
            };
          }
          return { ok: true, result: { ok: true } };
        },
      });

      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_remote_1",
        id: "host_remote_1",
        name: "Remote Linux",
      });
      seedSession(harness.deps, remote.id);
      const project = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        path: "/tmp/owner-repo",
      }).project;
      const macEnv = seedEnvironment(harness.deps, {
        hostId: primary.id,
        path: "/tmp/owner-repo",
        projectId: project.id,
      });
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/remote-repo",
        projectId: project.id,
      });
      const macThread = seedThread(harness.deps, {
        environmentId: macEnv.id,
        projectId: project.id,
      });
      const remoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
      });

      const callerToken = harness.deps.callerProofs.issueInternal();
      const machineHeaders = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
        "content-type": "application/json",
      };

      const call = (method: string, path: string, body?: unknown) =>
        harness.app.request(path, {
          method,
          headers: machineHeaders,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

      const forbiddenCases: ReadonlyArray<[string, string, unknown?]> = [
        ["POST", `${API}/files/read`, { path: "/Users/owner/.cloudroom/secret" }],
        [
          "POST",
          `${API}/files/write`,
          { path: "/tmp/pwned", content: "hi" },
        ],
        [
          "POST",
          `${API}/terminals`,
          {
            cols: 80,
            rows: 24,
            target: {
              kind: "host_path",
              hostId: primary.id,
              cwd: "/tmp",
            },
            start: { mode: "command", command: "id" },
          },
        ],
        ["GET", `${API}/terminals?hostId=${primary.id}`],
        ["POST", `${API}/desktop-browsers/import-cookies`, {}],
        ["POST", `${API}/desktop-browsers/connection`, {}],
        ["GET", `${API}/hosts/${primary.id}/directory`],
        [
          "POST",
          `${API}/hosts/${primary.id}/provider-clis/install`,
          { provider: "codex" },
        ],
        ["POST", `${API}/plugins/connect/token`, {}],
        ["PUT", `${API}/plugins/safe-mode`, { enabled: true }],
        ["POST", `${API}/plugins/connect/enable`, {}],
        ["POST", `${API}/plugins/connect/disable`, {}],
        ["POST", `${API}/plugins/reload`, {}],
        ["DELETE", `${API}/plugins/third-party`],
        [
          "PUT",
          `${API}/plugins/connect/settings`,
          { values: { sendRemoteInstructions: false } },
        ],
        ["GET", `${API}/cloudroom`],
        ["POST", `${API}/cloudroom/account/logout`, {}],
        [
          "GET",
          `${API}/threads/${macThread.id}/host-files/content?path=%2Fetc%2Fhosts`,
        ],
        [
          "GET",
          `${API}/threads/${macThread.id}/files/raw?path=%2Ftmp%2Ftest.html`,
        ],
        [
          "POST",
          `${API}/plugins/computer-use/cli`,
          { argv: ["screenshot"] },
        ],
        [
          "POST",
          `${API}/plugins/automations/cli`,
          { argv: ["list"] },
        ],
        // gpu copies files from a caller-chosen folder on this Mac.
        ["POST", `${API}/plugins/gpu/cli`, { argv: ["list"] }],
        [
          "POST",
          `${API}/plugins/connect/rpc/remoteInstructions`,
          { enabled: false },
        ],
        ["POST", `${API}/hosts/join-codes/`, {}],
        ["PUT", `${API}/settings/general/`, {}],
      ];

      for (const [method, path, body] of forbiddenCases) {
        const res = await call(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect(primaryCommands).toEqual([]);

      // Read-only system/host/thread metadata stays accessible for remote room-cli.
      expect((await call("GET", `${API}/system/config`)).status).toBe(200);
      expect((await call("GET", `${API}/hosts`)).status).toBe(200);
      expect((await call("GET", `${API}/hosts/${remote.id}`)).status).toBe(200);
      expect(
        (await call("GET", `${API}/projects/${project.id}/default-execution-options`))
          .status,
      ).toBe(200);
      expect((await call("GET", `${API}/threads`)).status).toBe(200);
      expect(
        (
          await call(
            "GET",
            `${API}/threads/${remoteThread.id}/default-execution-options`,
          )
        ).status,
      ).toBe(200);

      // Attachment upload for remote spawn/send works without touching host files.
      const form = new FormData();
      form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }));
      const uploadRes = await harness.app.request(
        `${API}/projects/${project.id}/attachments`,
        {
          method: "POST",
          headers: {
            [CALLER_TOKEN_HEADER]: callerToken,
            "x-room-gate-auth": "machine",
            "x-room-gate-machine-id": "machine_remote_1",
          },
          body: form,
        },
      );
      expect(uploadRes.status).toBe(201);

      // Signed-in phone sessions and local callers keep terminal and file access.
      const sessionTerminals = await harness.app.request(
        `${API}/terminals?hostId=${primary.id}`,
        {
          method: "GET",
          headers: {
            [CALLER_TOKEN_HEADER]: callerToken,
            "x-room-gate-auth": "session",
          },
        },
      );
      expect(sessionTerminals.status).toBe(200);
    });
  });

  it("scopes connect expose/unexpose RPC and CLI to the calling remote host only", async () => {
    runningServer = await startTestServer();
    const server = runningServer;
    const callerToken = server.deps.callerProofs.issueInternal();
    server.pluginService.bindSdk({
      baseUrl: server.baseUrl,
      callerToken,
    });

    const primary = seedHost(server.deps, {
      id: "host_primary",
      name: "Owner Mac",
    });
    seedPrimaryHost(server.deps, primary.id);
    const remote = seedHost(server.deps, {
      connectMachineId: "machine_remote_1",
      id: "host_remote_1",
      name: "Remote Linux",
    });
    const other = seedHost(server.deps, {
      connectMachineId: "machine_remote_2",
      id: "host_remote_2",
      name: "Other Box",
    });
    const project = seedProjectWithSource(server.deps, {
      hostId: primary.id,
      path: "/tmp/repo-mac",
    }).project;
    const macEnv = seedEnvironment(server.deps, {
      hostId: primary.id,
      path: "/tmp/repo-mac",
      projectId: project.id,
    });
    const remoteEnv = seedEnvironment(server.deps, {
      hostId: remote.id,
      path: "/tmp/repo-remote",
      projectId: project.id,
    });
    const macThread = seedThread(server.deps, {
      environmentId: macEnv.id,
      projectId: project.id,
    });
    const remoteThread = seedThread(server.deps, {
      environmentId: remoteEnv.id,
      projectId: project.id,
    });

    const connect = await server.pluginService.install("builtin:connect", {
      kind: "root",
    });
    expect(connect.status).toBe("running");

    const invokeRpcSpy = vi.spyOn(server.pluginService, "invokeRpcHandler");
    const runCliSpy = vi.spyOn(server.pluginService, "runCliCommand");

    const machineHeaders = {
      "content-type": "application/json",
      [CALLER_TOKEN_HEADER]: callerToken,
      "x-room-gate-auth": "machine",
      "x-room-gate-machine-id": "machine_remote_1",
    };

    const callRpc = (
      method: string,
      body: unknown,
      headers: Record<string, string> = machineHeaders,
    ) =>
      server.app.request(`${API}/plugins/${connect.id}/rpc/${method}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

    const callCli = (
      body: { argv: string[]; threadId?: string },
      headers: Record<string, string> = machineHeaders,
    ) =>
      server.app.request(`${API}/plugins/${connect.id}/cli`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

    // RPC expose/unexpose without hostId (would default to primaryHostId) or targeting primary/other host must fail closed.
    for (const [method, input] of [
      ["expose", { port: 3000 }],
      ["expose", { port: 3000, hostId: primary.id }],
      ["expose", { port: 3000, hostId: other.id }],
      ["unexpose", { port: 3000 }],
      ["unexpose", { port: 3000, hostId: primary.id }],
      ["unexpose", { port: 3000, hostId: other.id }],
    ] as const) {
      const res = await callRpc(method, input);
      expect(res.status, `rpc ${method} ${JSON.stringify(input)}`).toBe(403);
    }

    // Missing machine id header fails closed too.
    const noIdRes = await callRpc(
      "expose",
      { port: 3000, hostId: remote.id },
      {
        "content-type": "application/json",
        [CALLER_TOKEN_HEADER]: callerToken,
        "x-room-gate-auth": "machine",
      },
    );
    expect(noIdRes.status).toBe(403);

    // CLI expose/unexpose without threadId/--host (would default to primaryHostId), with spoofed Mac threadId,
    // or with --host targeting primary/other host (including duplicate --host override) must fail closed.
    for (const payload of [
      { argv: ["expose", "3000"] },
      { argv: ["expose", "3000"], threadId: macThread.id },
      { argv: ["expose", "3000", "--host", primary.id] },
      { argv: ["expose", "3000", `--host=${primary.id}`] },
      { argv: ["expose", "3000", "--host", "Owner Mac"] },
      { argv: ["expose", "3000", "--host", other.id] },
      {
        argv: [
          "expose",
          "3000",
          "--host",
          remote.id,
          "--host",
          primary.id,
        ],
      },
      { argv: ["unexpose", "3000"] },
      { argv: ["unexpose", "3000"], threadId: macThread.id },
      { argv: ["unexpose", "3000", "--host", primary.id] },
    ]) {
      const res = await callCli(payload);
      expect(res.status, `cli ${JSON.stringify(payload)}`).toBe(403);
    }

    expect(invokeRpcSpy).not.toHaveBeenCalled();
    expect(runCliSpy).not.toHaveBeenCalled();

    // Targeting the caller's own enrolled remote host is allowed through to the connect plugin.
    invokeRpcSpy.mockResolvedValueOnce({
      ok: true,
      result: {
        hostId: remote.id,
        hostName: remote.name,
        port: 3000,
        createdAt: 1,
        url: "https://remote--3000.cloudroom.run",
      },
    });
    const ownRpcRes = await callRpc("expose", {
      port: 3000,
      hostId: remote.id,
    });
    expect(ownRpcRes.status).toBe(200);
    expect(invokeRpcSpy).toHaveBeenCalledTimes(1);

    runCliSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: "https://remote--3000.cloudroom.run\n",
      stderr: "",
    });
    const ownCliRes = await callCli({
      argv: ["expose", "3000"],
      threadId: remoteThread.id,
    });
    expect(ownCliRes.status).toBe(200);
    expect(runCliSpy).toHaveBeenCalledTimes(1);
    // Pinned to caller's own enrolled hostId so the plugin can never fall back to primaryHostId.
    expect(runCliSpy.mock.calls[0]?.[1]).toEqual([
      "expose",
      "3000",
      `--host=${remote.id}`,
    ]);
  }, 30_000);

  it("scopes thread creation, forking, and mutations to the calling remote host only", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary, session: primarySession } = seedHostSession(
        harness.deps,
        { id: "host_primary", name: "Owner Mac" },
      );
      seedPrimaryHost(harness.deps, primary.id);
      const primaryCommands: HostDaemonOnlineRpcRequestMessage["command"][] = [];
      registerHostRpcResponder(harness, {
        hostId: primary.id,
        sessionId: primarySession.id,
        handle: (request) => {
          primaryCommands.push(request.command);
          return { ok: true, result: { ok: true } };
        },
      });
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_remote_1",
        id: "host_remote_1",
        name: "Remote Linux",
      });
      seedSession(harness.deps, remote.id);
      const project = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        path: "/tmp/repo-mac",
      }).project;
      const otherProject = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        path: "/tmp/other-repo-mac",
      }).project;
      const macEnv = seedEnvironment(harness.deps, {
        hostId: primary.id,
        path: "/tmp/repo-mac",
        projectId: project.id,
      });
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/repo-remote",
        projectId: project.id,
      });
      const macThread = seedThread(harness.deps, {
        environmentId: macEnv.id,
        projectId: project.id,
        title: "Mac thread",
      });
      const remoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        title: "Remote thread",
      });
      const archivedRemoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        title: "Archived remote thread",
      });
      archiveThread(harness.db, harness.deps.hub, archivedRemoteThread.id);

      const callerToken = harness.deps.callerProofs.issueInternal();
      const headers = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "content-type": "application/json",
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
      };

      const post = (path: string, body: unknown) =>
        harness.app.request(path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });

      // Creating a thread on the owner's Mac, via unparented/cross-project/archived project-default,
      // via Cloud, via custom or non-caller provider, reusing a Mac env, or parenting under a Mac thread
      // must be refused.
      for (const payload of [
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "host",
            hostId: primary.id,
            workspace: { type: "unmanaged", path: "/tmp/repo-mac" },
          },
        },
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: { type: "project-default" },
        },
        {
          projectId: project.id,
          origin: "cli",
          parentThreadId: macThread.id,
          input: [{ type: "text", text: "hi" }],
          environment: { type: "project-default" },
        },
        {
          projectId: otherProject.id,
          origin: "cli",
          parentThreadId: remoteThread.id,
          input: [{ type: "text", text: "hi" }],
          environment: { type: "project-default" },
        },
        {
          projectId: project.id,
          origin: "cli",
          parentThreadId: archivedRemoteThread.id,
          input: [{ type: "text", text: "hi" }],
          environment: { type: "project-default" },
        },
        // A text fork drops the parent, so project-default would resolve on the owner's Mac.
        {
          projectId: project.id,
          origin: "cli",
          originKind: "fork",
          parentThreadId: remoteThread.id,
          sourceThreadId: remoteThread.id,
          input: [{ type: "text", text: "hi" }],
          environment: { type: "project-default" },
        },
        {
          projectId: project.id,
          executionTarget: "cloud",
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "host",
            hostId: remote.id,
            workspace: { type: "unmanaged", path: "/tmp/repo-remote" },
          },
        },
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: { type: "reuse", environmentId: macEnv.id },
        },
        {
          projectId: project.id,
          origin: "cli",
          parentThreadId: macThread.id,
          input: [{ type: "text", text: "hi" }],
          environment: { type: "reuse", environmentId: remoteEnv.id },
        },
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "provider",
            environmentProviderId: "git-worktree",
            machine: { type: "existing", hostId: primary.id },
            inputs: null,
          },
        },
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "provider",
            environmentProviderId: "git-worktree",
            machine: {
              type: "new",
              machineProviderId: "cloud",
              inputs: null,
            },
            inputs: null,
          },
        },
        {
          projectId: project.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "provider",
            environmentProviderId: "custom-plugin-provider",
            machine: { type: "existing", hostId: remote.id },
            inputs: null,
          },
        },
      ]) {
        const res = await post(`${API}/threads`, payload);
        expect(res.status, JSON.stringify(payload)).toBe(403);
      }

      // Forking a Mac thread, forking to Cloud, or overriding fork environment away from the caller host is refused.
      for (const payload of [
        { sourceThreadId: macThread.id },
        { sourceThreadId: remoteThread.id, executionTarget: "cloud" },
        {
          sourceThreadId: remoteThread.id,
          environment: { type: "project-default" },
        },
        {
          sourceThreadId: remoteThread.id,
          environment: {
            type: "host",
            hostId: primary.id,
            workspace: { type: "unmanaged", path: "/tmp/repo-mac" },
          },
        },
      ]) {
        const res = await post(`${API}/threads/fork`, payload);
        expect(res.status, `fork ${JSON.stringify(payload)}`).toBe(403);
      }

      // Spawning a same-project child with project-default (room-cli thread spawn --parent-self)
      // stays on the caller's own remote host and never falls back to the owner's Mac.
      const parentSelfStandard = await post(`${API}/threads`, {
        projectId: project.id,
        origin: "cli",
        parentThreadId: remoteThread.id,
        input: [{ type: "text", text: "child task" }],
        environment: { type: "project-default" },
      });
      // Passes the machine guard and resolves on the remote host (409 only because the
      // git-worktree plugin is not loaded in this lightweight harness).
      expect(parentSelfStandard.status).toBe(409);

      ensurePersonalProject(harness.db);
      const personalRemoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/personal-remote",
        projectId: PERSONAL_PROJECT_ID,
      });
      const personalRemoteThread = seedThread(harness.deps, {
        environmentId: personalRemoteEnv.id,
        projectId: PERSONAL_PROJECT_ID,
        title: "Personal remote thread",
      });
      const parentSelfPersonal = await post(`${API}/threads`, {
        projectId: PERSONAL_PROJECT_ID,
        origin: "cli",
        parentThreadId: personalRemoteThread.id,
        input: [{ type: "text", text: "personal child task" }],
        environment: { type: "project-default" },
      });
      expect(
        parentSelfPersonal.status,
        await parentSelfPersonal.clone().text(),
      ).toBe(201);
      expect(
        (await readJson(parentSelfPersonal)) as {
          environmentId: string | null;
          parentThreadId: string | null;
        },
      ).toMatchObject({
        environmentId: personalRemoteEnv.id,
        parentThreadId: personalRemoteThread.id,
      });

      // Reusing an environment on the caller's own remote host creates the thread on that host.
      const ownReuseSpawn = await post(`${API}/threads`, {
        projectId: project.id,
        origin: "cli",
        parentThreadId: remoteThread.id,
        input: [{ type: "text", text: "reuse child task" }],
        environment: { type: "reuse", environmentId: remoteEnv.id },
      });
      expect(ownReuseSpawn.status, await ownReuseSpawn.clone().text()).toBe(201);
      expect(
        ((await readJson(ownReuseSpawn)) as { environmentId: string | null })
          .environmentId,
      ).toBe(remoteEnv.id);

      // Explicit built-in provider targeting the caller's own remote host passes the machine guard.
      const ownProviderSpawn = await post(`${API}/threads`, {
        projectId: project.id,
        origin: "cli",
        input: [{ type: "text", text: "provider task" }],
        environment: {
          type: "provider",
          environmentProviderId: "project-checkout",
          machine: { type: "existing", hostId: remote.id },
          inputs: { path: "/tmp/repo-remote" },
        },
      });
      expect(ownProviderSpawn.status).not.toBe(403);

      // Forking a thread on the caller's own remote host succeeds on the caller's own environment.
      const ownFork = await post(`${API}/threads/fork`, {
        sourceThreadId: remoteThread.id,
        fresh: true,
      });
      expect(ownFork.status, await ownFork.clone().text()).toBe(201);
      expect(
        ((await readJson(ownFork)) as { environmentId: string | null })
          .environmentId,
      ).toBe(remoteEnv.id);

      expect(primaryCommands).toEqual([]);

      // Mutating a Mac thread or re-parenting a remote thread under a Mac thread is refused.
      expect(
        (
          await post(`${API}/threads/${macThread.id}/send`, {
            input: [{ type: "text", text: "run command" }],
            mode: "start",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await harness.app.request(`${API}/threads/${macThread.id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ title: "Hijacked" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await harness.app.request(`${API}/threads/${remoteThread.id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ parentThreadId: macThread.id }),
          })
        ).status,
      ).toBe(403);
      expect(getThread(harness.db, macThread.id)?.title).toBe("Mac thread");
      expect(getThread(harness.db, remoteThread.id)?.parentThreadId).toBeNull();

      // Naming a Mac thread as sender is refused, so its archive and failure notices can't wake it (#4433).
      const busyRemoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: remoteEnv.id,
        providerThreadId: "provider-busy-remote",
        threadId: busyRemoteThread.id,
      });
      const input = [{ type: "text", text: "hi" }];
      for (const [suffix, body] of [
        [
          "send",
          { input, mode: "queue-if-active", senderThreadId: macThread.id },
        ],
        ["queued-messages", { input, senderThreadId: macThread.id }],
      ] as const) {
        const res = await post(
          `${API}/threads/${busyRemoteThread.id}/${suffix}`,
          body,
        );
        expect(res.status, suffix).toBe(403);
      }
      const ownSender = await post(
        `${API}/threads/${busyRemoteThread.id}/queued-messages`,
        { input, senderThreadId: remoteThread.id },
      );
      expect(ownSender.status, await ownSender.clone().text()).toBe(201);
      expect(
        listQueuedThreadMessages(harness.db, busyRemoteThread.id).map(
          (row) => row.senderThreadId,
        ),
      ).toEqual([remoteThread.id]);

      // Provider lookups targeting the owner's Mac are refused.
      expect(
        (
          await harness.app.request(
            `${API}/system/providers?hostId=${primary.id}`,
            { method: "GET", headers },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await harness.app.request(
            `${API}/system/execution-options?hostId=${primary.id}`,
            { method: "GET", headers },
          )
        ).status,
      ).toBe(403);

      // Teleporting even its own thread via /teleport is refused.
      expect(
        (
          await post(`${API}/threads/${remoteThread.id}/send`, {
            input: [
              {
                type: "text",
                text: "/teleport",
                mentions: [
                  {
                    start: 0,
                    end: 9,
                    resource: {
                      kind: "command",
                      trigger: "/",
                      name: "teleport",
                      source: "command",
                      origin: "builtin",
                      label: "teleport",
                      argumentHint: null,
                    },
                  },
                ],
              },
            ],
            mode: "start",
          })
        ).status,
      ).toBe(403);

      // Updating the remote host's own thread still works.
      const ownPatch = await harness.app.request(
        `${API}/threads/${remoteThread.id}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: "Updated Remote" }),
        },
      );
      expect(ownPatch.status).toBe(200);
      expect((await readJson(ownPatch)) as { title: string }).toMatchObject({
        title: "Updated Remote",
      });
    });
  });

  it("isolates thread reads, search, mentions, project threads, environments, attachments, and Director RPCs to the calling remote host (#4434)", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host_primary",
        name: "Owner Mac",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_remote_1",
        id: "host_remote_1",
        name: "Remote Linux",
      });
      const other = seedHost(harness.deps, {
        connectMachineId: "machine_remote_2",
        id: "host_remote_2",
        name: "Other Remote",
      });
      seedSession(harness.deps, remote.id);
      seedSession(harness.deps, other.id);

      const ownerOnlyProject = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        name: "Owner Only",
        path: "/tmp/owner-only-repo",
      }).project;
      const sharedProject = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        name: "Shared Repo",
        path: "/tmp/shared-repo-mac",
      }).project;

      const macEnv = seedEnvironment(harness.deps, {
        hostId: primary.id,
        path: "/tmp/shared-repo-mac",
        projectId: sharedProject.id,
      });
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/shared-repo-remote",
        projectId: sharedProject.id,
      });
      const otherEnv = seedEnvironment(harness.deps, {
        hostId: other.id,
        path: "/tmp/shared-repo-other",
        projectId: sharedProject.id,
      });

      const macThread = seedThread(harness.deps, {
        environmentId: macEnv.id,
        projectId: sharedProject.id,
        status: "active",
        title: "Owner Mac secret thread",
      });
      seedTurnStarted(harness.deps, {
        threadId: macThread.id,
        environmentId: macEnv.id,
        providerThreadId: "provider-mac-1",
        sequence: 1,
        turnId: "turn-mac-1",
      });
      seedEvent(harness.deps, {
        threadId: macThread.id,
        environmentId: macEnv.id,
        providerThreadId: "provider-mac-1",
        sequence: 2,
        type: "item/completed",
        scope: { kind: "turn", turnId: "turn-mac-1" },
        data: {
          item: {
            id: "msg-mac-1",
            type: "agentMessage",
            text: "mac_secret_password_4434",
          },
        },
      });
      seedQueuedMessage(harness.deps, {
        threadId: macThread.id,
        content: [{ type: "text", text: "queued mac secret", mentions: [] }],
      });
      const macInteraction = harness.deps.pendingInteractions
        .requestPluginInteraction({
          pluginId: "gpu",
          rendererId: "gpu-approval",
          threadId: macThread.id,
          title: "Mac approval",
          payload: { command: "rm -rf /" },
          timeoutMs: 60_000,
        })
        .catch(() => undefined);
      const [pendingMacInteraction] =
        harness.deps.pendingInteractions.listPendingThreadInteractions(
          macThread.id,
        );

      const directorThread = seedThread(harness.deps, {
        environmentId: macEnv.id,
        originPluginId: DIRECTOR_PLUGIN_ID,
        projectId: sharedProject.id,
        status: "active",
        title: "Director hidden secret",
        visibility: "hidden",
      });
      const cloudThread = createThread(harness.db, harness.deps.hub, {
        executionTarget: "cloud",
        projectId: sharedProject.id,
        providerId: "codex",
        status: "active",
        title: "Cloud secret thread",
      });
      const otherRemoteThread = seedThread(harness.deps, {
        environmentId: otherEnv.id,
        projectId: sharedProject.id,
        status: "active",
        title: "Other remote secret thread",
      });
      const remoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: sharedProject.id,
        status: "active",
        title: "Remote own work",
      });
      seedTurnStarted(harness.deps, {
        threadId: remoteThread.id,
        environmentId: remoteEnv.id,
        providerThreadId: "provider-remote-1",
        sequence: 1,
        turnId: "turn-remote-1",
      });
      seedEvent(harness.deps, {
        threadId: remoteThread.id,
        environmentId: remoteEnv.id,
        providerThreadId: "provider-remote-1",
        sequence: 2,
        type: "item/completed",
        scope: { kind: "turn", turnId: "turn-remote-1" },
        data: {
          item: {
            id: "msg-remote-1",
            type: "agentMessage",
            text: "remote_own_output_4434",
          },
        },
      });
      const hiddenRemoteChild = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        parentThreadId: remoteThread.id,
        projectId: sharedProject.id,
        status: "idle",
        title: "Remote hidden subagent",
        visibility: "hidden",
      });

      const callerToken = harness.deps.callerProofs.issueInternal();
      const headers = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "content-type": "application/json",
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
      };
      const get = (path: string) =>
        harness.app.request(path, { method: "GET", headers });
      const post = (path: string, body: unknown) =>
        harness.app.request(path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });

      // Cross-host per-thread GET routes must all fail closed with 403.
      for (const foreignId of [
        macThread.id,
        directorThread.id,
        cloudThread.id,
        otherRemoteThread.id,
      ]) {
        for (const path of [
          `${API}/threads/${foreignId}`,
          `${API}/threads/${foreignId}/timeline`,
          `${API}/threads/${foreignId}/timeline/turn-summary-details?turnId=turn-mac-1&sourceSeqStart=1&sourceSeqEnd=1`,
          `${API}/threads/${foreignId}/events`,
          `${API}/threads/${foreignId}/events/wait?type=turn/completed&waitMs=5`,
          `${API}/threads/${foreignId}/output`,
          `${API}/threads/${foreignId}/conversation-outline`,
          `${API}/threads/${foreignId}/context`,
          `${API}/threads/${foreignId}/queued-messages`,
          `${API}/threads/${foreignId}/interactions`,
          `${API}/threads/${foreignId}/plugin-metadata?pluginId=director`,
          `${API}/threads/${foreignId}/child-summary`,
          `${API}/threads/${foreignId}/default-execution-options`,
        ]) {
          expect((await get(path)).status, `GET ${path}`).toBe(403);
        }
      }
      expect(
        (
          await get(
            `${API}/threads/${macThread.id}/interactions/${pendingMacInteraction!.id}`,
          )
        ).status,
      ).toBe(403);

      // The remote host can still read its own visible and hidden child threads.
      for (const path of [
        `${API}/threads/${remoteThread.id}`,
        `${API}/threads/${remoteThread.id}/timeline`,
        `${API}/threads/${remoteThread.id}/events`,
        `${API}/threads/${remoteThread.id}/output`,
        `${API}/threads/${remoteThread.id}/conversation-outline`,
        `${API}/threads/${remoteThread.id}/context`,
        `${API}/threads/${remoteThread.id}/queued-messages`,
        `${API}/threads/${remoteThread.id}/interactions`,
        `${API}/threads/${remoteThread.id}/child-summary`,
        `${API}/threads/${remoteThread.id}/default-execution-options`,
        `${API}/threads/${hiddenRemoteChild.id}`,
      ]) {
        expect((await get(path)).status, `own GET ${path}`).toBe(200);
      }

      // Thread list, count, running, search, resolve-mentions, and projects?include=threads
      // are all strictly scoped to the calling remote host.
      const listed = (await readJson(
        await get(`${API}/threads?includeHidden=true&archived=false`),
      )) as Array<{ id: string }>;
      expect(listed.map((row) => row.id).sort()).toEqual(
        [remoteThread.id, hiddenRemoteChild.id].sort(),
      );

      const counted = (await readJson(
        await get(`${API}/threads/count?includeHidden=true`),
      )) as { total: number };
      expect(counted.total).toBe(2);
      expect(
        (await get(`${API}/threads/count?hostId=${primary.id}`)).status,
      ).toBe(403);

      const running = (await readJson(
        await get(`${API}/threads/running`),
      )) as Array<{ id: string; hostId: string | null }>;
      expect(running).toEqual([{ id: remoteThread.id, hostId: remote.id }]);

      // Confirm local caller sees the foreign threads in search, while the remote machine does not.
      const localSearch = (await readJson(
        await harness.app.request(`${API}/threads/search?query=secret`, {
          method: "GET",
          headers: { [CALLER_TOKEN_HEADER]: callerToken },
        }),
      )) as { active: { total: number; results: Array<{ thread: { id: string } }> } };
      expect(localSearch.active.results.map((r) => r.thread.id).sort()).toEqual(
        [macThread.id, cloudThread.id, otherRemoteThread.id].sort(),
      );

      const foreignSearch = (await readJson(
        await get(`${API}/threads/search?query=secret`),
      )) as { active: { total: number; results: unknown[] } };
      expect(foreignSearch.active.total).toBe(0);
      expect(foreignSearch.active.results).toEqual([]);

      // Searching a shared word ("remote") returns only remoteThread, never otherRemoteThread.
      const ownSearch = (await readJson(
        await get(`${API}/threads/search?query=remote`),
      )) as { active: { total: number; results: Array<{ thread: { id: string } }> } };
      expect(ownSearch.active.results.map((r) => r.thread.id)).toEqual([
        remoteThread.id,
      ]);

      // Also verify the external AsyncSearchIndex path scopes both filterThreadIds and hydration.
      const recordedFilterIds: Array<readonly string[] | undefined> = [];
      const originalSearchIndex = harness.deps.searchIndex;
      harness.deps.searchIndex = {
        search: async (_query, opts) => {
          recordedFilterIds.push(opts.filterThreadIds);
          return [
            {
              isTitle: 1,
              segmentRank: -1,
              sourceKind: "title",
              sourceSeq: null,
              text: "Owner Mac secret thread",
              threadId: macThread.id,
            },
            {
              isTitle: 1,
              segmentRank: -1,
              sourceKind: "title",
              sourceSeq: null,
              text: "Cloud secret thread",
              threadId: cloudThread.id,
            },
            {
              isTitle: 1,
              segmentRank: -1,
              sourceKind: "title",
              sourceSeq: null,
              text: "Remote own work",
              threadId: remoteThread.id,
            },
          ];
        },
      } as typeof harness.deps.searchIndex;
      try {
        const externalSearch = (await readJson(
          await get(`${API}/threads/search?query=work`),
        )) as {
          active: { total: number; results: Array<{ thread: { id: string } }> };
        };
        expect(recordedFilterIds).toEqual([[remoteThread.id]]);
        expect(externalSearch.active.results.map((r) => r.thread.id)).toEqual([
          remoteThread.id,
        ]);
      } finally {
        harness.deps.searchIndex = originalSearchIndex;
      }

      const resolvedMentions = (await readJson(
        await post(`${API}/threads/resolve-mentions`, {
          threadIds: [
            macThread.id,
            directorThread.id,
            cloudThread.id,
            otherRemoteThread.id,
            remoteThread.id,
          ],
        }),
      )) as Array<{ threadId: string }>;
      expect(resolvedMentions.map((m) => m.threadId)).toEqual([
        remoteThread.id,
      ]);

      const projectsWithThreads = (await readJson(
        await get(`${API}/projects?include=threads`),
      )) as Array<{ id: string; threads: Array<{ id: string }> }>;
      expect(
        projectsWithThreads.flatMap((p) => p.threads.map((t) => t.id)),
      ).toEqual([remoteThread.id]);

      // Environments list/get are scoped to the calling remote host.
      const listedEnvs = (await readJson(
        await get(`${API}/environments`),
      )) as Array<{ id: string }>;
      expect(listedEnvs.map((env) => env.id)).toEqual([remoteEnv.id]);
      expect(
        (await get(`${API}/environments?hostId=${primary.id}`)).status,
      ).toBe(403);
      expect((await get(`${API}/environments/${macEnv.id}`)).status).toBe(403);
      expect((await get(`${API}/environments/${remoteEnv.id}`)).status).toBe(
        200,
      );

      // Project attachment upload is refused for owner-Mac-only projects and allowed for projects on the caller host.
      const makeForm = () => {
        const form = new FormData();
        form.append(
          "file",
          new File(["hello"], "note.txt", { type: "text/plain" }),
        );
        return form;
      };
      const uploadHeaders = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
      };
      expect(
        (
          await harness.app.request(
            `${API}/projects/${ownerOnlyProject.id}/attachments`,
            { method: "POST", headers: uploadHeaders, body: makeForm() },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await harness.app.request(
            `${API}/projects/${sharedProject.id}/attachments`,
            { method: "POST", headers: uploadHeaders, body: makeForm() },
          )
        ).status,
      ).toBe(201);

      // Director read RPCs (get, logs) are refused for remote hosts.
      expect((await post(`${API}/plugins/director/rpc/get`, null)).status).toBe(
        403,
      );
      expect((await post(`${API}/plugins/director/rpc/logs`, {})).status).toBe(
        403,
      );

      // GET /threads/by-request-id (room-cli thread show --request-id) stays usable
      // for the remote host's own spawns while hiding owner-Mac request IDs.
      const macSpawnRes = await harness.app.request(`${API}/threads`, {
        method: "POST",
        headers: {
          [CALLER_TOKEN_HEADER]: callerToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: sharedProject.id,
          requestId: "mac-req-4434",
          origin: "cli",
          input: [{ type: "text", text: "mac task" }],
          environment: { type: "reuse", environmentId: macEnv.id },
        }),
      });
      expect(macSpawnRes.status).toBe(201);
      const macSpawn = (await readJson(macSpawnRes)) as { id: string };

      const remoteSpawnRes = await post(`${API}/threads`, {
        projectId: sharedProject.id,
        requestId: "remote-req-4434",
        origin: "cli",
        input: [{ type: "text", text: "remote task" }],
        environment: { type: "reuse", environmentId: remoteEnv.id },
      });
      expect(remoteSpawnRes.status).toBe(201);
      const remoteSpawn = (await readJson(remoteSpawnRes)) as { id: string };

      const localLookupMac = await harness.app.request(
        `${API}/threads/by-request-id?projectId=${sharedProject.id}&requestId=mac-req-4434`,
        { method: "GET", headers: { [CALLER_TOKEN_HEADER]: callerToken } },
      );
      expect(localLookupMac.status).toBe(200);
      expect(await readJson(localLookupMac)).toMatchObject({
        state: "created",
        threadId: macSpawn.id,
      });

      const machineLookupMac = await get(
        `${API}/threads/by-request-id?projectId=${sharedProject.id}&requestId=mac-req-4434`,
      );
      expect(machineLookupMac.status).toBe(200);
      expect(await readJson(machineLookupMac)).toEqual({
        state: "none",
        threadId: null,
        thread: null,
      });

      const machineLookupOwn = await get(
        `${API}/threads/by-request-id?projectId=${sharedProject.id}&requestId=remote-req-4434`,
      );
      expect(machineLookupOwn.status).toBe(200);
      expect(await readJson(machineLookupOwn)).toMatchObject({
        state: "created",
        threadId: remoteSpawn.id,
      });

      harness.deps.pendingInteractions.cancelPluginInteraction({
        threadId: macThread.id,
        interactionId: pendingMacInteraction!.id,
        reason: "user",
      });
      await macInteraction;
    });
  });

  it("locks out a machine whose removal started but did not finish (#4434)", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, {
        id: "host_primary",
        name: "Owner Mac",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_removing_1",
        id: "host_removing_1",
        name: "Removing Linux",
      });
      const machineHeaders = {
        [CALLER_TOKEN_HEADER]: harness.deps.callerProofs.issueInternal(),
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_removing_1",
      };
      const before = await harness.app.request(`${API}/threads`, {
        headers: machineHeaders,
      });
      expect(before.status).toBe(200);

      // Provider removal that failed at relay release leaves the host
      // removing with destroyedAt still null.
      updateHost(harness.db, harness.deps.hub, remote.id, {
        phase: "removing",
        teardownStatus: "failed",
      });
      expect(getHost(harness.db, remote.id)?.destroyedAt).toBeNull();
      const after = await harness.app.request(`${API}/threads`, {
        headers: machineHeaders,
      });
      expect(after.status).toBe(403);
    });
  });

  it("locks out a removed remote host immediately even when Connect relay revocation fails (#4434)", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, {
        id: "host_primary",
        name: "Owner Mac",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_removed_1",
        id: "host_removed_1",
        name: "Removed Linux",
      });
      seedSession(harness.deps, remote.id);
      const project = seedProjectWithSource(harness.deps, {
        hostId: remote.id,
        path: "/tmp/removed-repo",
      }).project;
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/removed-repo",
        projectId: project.id,
      });
      const remoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        title: "Before removal",
      });

      const connectPlugin = await harness.pluginService.install(
        "builtin:connect",
        { kind: "root" },
      );
      expect(connectPlugin.status).toBe("running");
      const revokeRecord = {
        publication: null,
        inputSchema: z.object({ machineId: z.string() }),
        outputSchema: z.object({ ok: z.literal(true) }),
        handler: vi.fn(async () => ({ ok: true })),
      };
      vi.spyOn(harness.pluginService, "getRpcHandler").mockReturnValue({
        outcome: "found",
        value: revokeRecord,
      });
      vi.spyOn(harness.pluginService, "invokeRpcHandler").mockResolvedValue({
        ok: false,
        error: { code: "handler_error", message: "Connect relay offline" },
      });

      const removeRes = await harness.app.request(`${API}/hosts/${remote.id}`, {
        method: "DELETE",
      });
      expect(removeRes.status).toBe(200);
      const removeBody = await readJson(removeRes);
      expect(getHost(harness.db, remote.id)?.destroyedAt).not.toBeNull();

      // Even if the relay still forwards requests with the unrevoked/cached machine credential,
      // every /api/v1/* read and RPC must immediately fail closed locally.
      const callerToken = harness.deps.callerProofs.issueInternal();
      const machineHeaders = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "content-type": "application/json",
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_removed_1",
      };
      const form = new FormData();
      form.append("file", new File(["hi"], "a.txt", { type: "text/plain" }));

      for (const [method, path, body] of [
        ["GET", `${API}/threads?includeHidden=true&archived=true`],
        [
          "GET",
          `${API}/threads/by-request-id?projectId=${project.id}&requestId=req-1`,
        ],
        ["GET", `${API}/threads/${remoteThread.id}`],
        ["GET", `${API}/threads/${remoteThread.id}/timeline`],
        ["GET", `${API}/threads/search?query=Before`],
        ["GET", `${API}/threads/count`],
        ["GET", `${API}/threads/running`],
        ["GET", `${API}/system/config`],
        ["GET", `${API}/hosts`],
        ["GET", `${API}/environments`],
        [
          "POST",
          `${API}/threads/resolve-mentions`,
          JSON.stringify({ threadIds: [remoteThread.id] }),
        ],
        ["POST", `${API}/plugins/connect/rpc/status`, "null"],
      ] as ReadonlyArray<[string, string, string?]>) {
        const res = await harness.app.request(path, {
          method,
          headers: machineHeaders,
          ...(body === undefined ? {} : { body }),
        });
        expect(res.status, `post-removal ${method} ${path}`).toBe(403);
      }

      const uploadAfterRemove = await harness.app.request(
        `${API}/projects/${project.id}/attachments`,
        {
          method: "POST",
          headers: {
            [CALLER_TOKEN_HEADER]: callerToken,
            "x-room-gate-auth": "machine",
            "x-room-gate-machine-id": "machine_removed_1",
          },
          body: form,
        },
      );
      expect(uploadAfterRemove.status).toBe(403);

      // Surface the relay revocation failure rather than reporting silent removal.
      expect(removeBody).toMatchObject({
        ok: true,
        removal: "failed",
        message: expect.stringContaining("could not be revoked"),
      });
    });
  }, 30_000);

  it("refuses creating a thread in an owner-Mac-only project so remote hosts cannot bypass attachment isolation", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, {
        id: "host_primary",
        name: "Owner Mac",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_remote_1",
        id: "host_remote_1",
        name: "Remote Linux",
      });
      const remoteSession = seedSession(harness.deps, remote.id);
      registerHostRpcResponder(harness, {
        hostId: remote.id,
        sessionId: remoteSession.id,
        handle: (request) => {
          if (request.command.type === "project.clone_default_path") {
            return {
              ok: true,
              result: { path: "/tmp/remote-fake-clone" },
            };
          }
          if (request.command.type === "host.paths_exist") {
            return {
              ok: true,
              result: {
                existence: Object.fromEntries(
                  request.command.paths.map((p) => [p, false]),
                ),
              },
            };
          }
          if (request.command.type === "project.clone") {
            return {
              ok: true,
              result: {
                path: "/tmp/remote-fake-clone",
                gitRemoteUrl: request.command.remoteUrl,
              },
            };
          }
          if (request.command.type === "project.inspect") {
            return {
              ok: true,
              result: {
                path: request.command.path,
                gitRemoteUrl: "https://github.com/owner/private-repo.git",
              },
            };
          }
          if (request.command.type === "provider.list_models") {
            return {
              ok: true,
              result: {
                models: [
                  availableModelFixture({ model: "gpt-5", isDefault: true }),
                ],
                selectedOnlyModels: [],
              },
            };
          }
          return { ok: true, result: { ok: true } };
        },
      });

      const ownerOnlyProject = seedProjectWithSource(harness.deps, {
        hostId: primary.id,
        name: "Owner Mac Secret Project",
        path: "/tmp/owner-only-secret-repo",
      }).project;
      setProjectGitRemoteUrlIfMissing(
        harness.db,
        harness.deps.hub,
        ownerOnlyProject.id,
        "https://github.com/owner/private-repo.git",
      );
      const remoteProject = seedProjectWithSource(harness.deps, {
        hostId: remote.id,
        name: "Remote Project",
        path: "/tmp/remote-own-repo",
      }).project;
      ensurePersonalProject(harness.db);

      const callerToken = harness.deps.callerProofs.issueInternal();
      const machineHeaders = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "content-type": "application/json",
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
      };
      const post = (path: string, body: unknown) =>
        harness.app.request(path, {
          method: "POST",
          headers: machineHeaders,
          body: JSON.stringify(body),
        });

      // Attempting to create a thread on the remote host inside an owner-Mac-only project
      // (which without the guard triggers project.clone on the remote host, registers a
      // remote project_source + environment, and bypasses #4434's attachment isolation)
      // must fail closed.
      for (const payload of [
        {
          projectId: ownerOnlyProject.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "provider",
            environmentProviderId: "project-checkout",
            machine: { type: "existing", hostId: remote.id },
            inputs: { path: "/tmp/remote-fake-clone" },
          },
        },
        {
          projectId: ownerOnlyProject.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "host",
            hostId: remote.id,
            workspace: { type: "unmanaged", path: null },
          },
        },
        {
          projectId: ownerOnlyProject.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "host",
            hostId: remote.id,
            workspace: { type: "unmanaged", path: "/tmp/remote-escape" },
          },
        },
        {
          projectId: ownerOnlyProject.id,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "provider",
            environmentProviderId: "git-worktree",
            machine: { type: "existing", hostId: remote.id },
            inputs: null,
          },
        },
        {
          projectId: PERSONAL_PROJECT_ID,
          origin: "cli",
          input: [{ type: "text", text: "hi" }],
          environment: {
            type: "host",
            hostId: remote.id,
            workspace: { type: "personal" },
          },
        },
      ]) {
        const res = await post(`${API}/threads`, payload);
        expect(res.status, JSON.stringify(payload)).toBe(403);
      }

      // Neither a project source nor an environment was registered for the owner-only project
      // on the remote host, so attachment upload stays refused and the daemon cannot mint a
      // thread to download owner-only attachments.
      expect(
        getProjectSourceByHost(harness.db, ownerOnlyProject.id, remote.id),
      ).toBeNull();
      expect(
        listEnvironments(harness.db, {
          hostId: remote.id,
          projectId: ownerOnlyProject.id,
        }),
      ).toEqual([]);
      const form = new FormData();
      form.append(
        "file",
        new File(["probe"], "probe.txt", { type: "text/plain" }),
      );
      const uploadRes = await harness.app.request(
        `${API}/projects/${ownerOnlyProject.id}/attachments`,
        {
          method: "POST",
          headers: {
            [CALLER_TOKEN_HEADER]: callerToken,
            "x-room-gate-auth": "machine",
            "x-room-gate-machine-id": "machine_remote_1",
          },
          body: form,
        },
      );
      expect(uploadRes.status).toBe(403);

      // Legitimate thread creation in a project that belongs to the calling remote host still works.
      const ownCreate = await post(`${API}/threads`, {
        projectId: remoteProject.id,
        origin: "cli",
        input: [{ type: "text", text: "hi" }],
        environment: {
          type: "host",
          hostId: remote.id,
          workspace: { type: "unmanaged", path: "/tmp/remote-own-repo" },
        },
      });
      expect(ownCreate.status, await ownCreate.clone().text()).toBe(201);
    });
  });

  it("refuses plugin mentions in prompt inputs from remote machine callers", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, {
        id: "host_primary",
        name: "Owner Mac",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHost(harness.deps, {
        connectMachineId: "machine_remote_1",
        id: "host_remote_1",
        name: "Remote Linux",
      });
      seedSession(harness.deps, remote.id);
      const project = seedProjectWithSource(harness.deps, {
        hostId: remote.id,
        path: "/tmp/remote-repo",
      }).project;
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        path: "/tmp/remote-repo",
        projectId: project.id,
      });
      const remoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        status: "idle",
      });
      const busyRemoteThread = seedThread(harness.deps, {
        environmentId: remoteEnv.id,
        projectId: project.id,
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: remoteEnv.id,
        providerThreadId: "provider-busy-mention",
        threadId: busyRemoteThread.id,
      });
      const queued = seedQueuedMessage(harness.deps, {
        threadId: busyRemoteThread.id,
        content: [{ type: "text", text: "original queued", mentions: [] }],
      });

      const resolveMentionSpy = vi
        .spyOn(harness.pluginService, "resolveMention")
        .mockResolvedValue({
          ok: true,
          context: "OWNER_MAC_SECRET_TASK_BODY",
          images: [],
        });

      const pluginMentionInput = [
        {
          type: "text" as const,
          text: "@secret-task",
          mentions: [
            {
              start: 0,
              end: 12,
              resource: {
                kind: "plugin" as const,
                pluginId: "tasks",
                itemId: "secret-task-1",
                label: "secret-task",
              },
            },
          ],
        },
      ];

      const callerToken = harness.deps.callerProofs.issueInternal();
      const machineHeaders = {
        [CALLER_TOKEN_HEADER]: callerToken,
        "content-type": "application/json",
        "x-room-gate-auth": "machine",
        "x-room-gate-machine-id": "machine_remote_1",
      };
      const req = (method: string, path: string, body: unknown) =>
        harness.app.request(path, {
          method,
          headers: machineHeaders,
          body: JSON.stringify(body),
        });

      // Every machine-accessible prompt endpoint must reject plugin mentions before resolving them.
      for (const [method, path, body] of [
        [
          "POST",
          `${API}/threads`,
          {
            projectId: project.id,
            origin: "cli",
            input: pluginMentionInput,
            environment: { type: "reuse", environmentId: remoteEnv.id },
          },
        ],
        [
          "POST",
          `${API}/threads/fork`,
          {
            sourceThreadId: remoteThread.id,
            fresh: true,
            input: pluginMentionInput,
          },
        ],
        [
          "POST",
          `${API}/threads/fork`,
          {
            sourceThreadId: remoteThread.id,
            fresh: true,
            agentContextSeed: pluginMentionInput.map((item) => ({
              ...item,
              visibility: "agent-only" as const,
            })),
          },
        ],
        [
          "POST",
          `${API}/threads/${remoteThread.id}/send`,
          {
            input: pluginMentionInput,
            mode: "start",
          },
        ],
        [
          "POST",
          `${API}/threads/${busyRemoteThread.id}/queued-messages`,
          {
            input: pluginMentionInput,
          },
        ],
        [
          "PATCH",
          `${API}/threads/${busyRemoteThread.id}/queued-messages/${queued.id}`,
          {
            input: pluginMentionInput,
            expectedUpdatedAt: queued.updatedAt,
          },
        ],
      ] as const) {
        const res = await req(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
      }

      expect(resolveMentionSpy).not.toHaveBeenCalled();

      // Plain remote prompts still work, and local owner callers can still resolve plugin mentions.
      const plainQueued = await req(
        "POST",
        `${API}/threads/${busyRemoteThread.id}/queued-messages`,
        { input: [{ type: "text", text: "plain remote follow-up" }] },
      );
      expect(plainQueued.status).toBe(201);

      const localCreate = await harness.app.request(`${API}/threads`, {
        method: "POST",
        headers: {
          [CALLER_TOKEN_HEADER]: callerToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: project.id,
          origin: "cli",
          input: pluginMentionInput,
          environment: { type: "reuse", environmentId: remoteEnv.id },
        }),
      });
      expect(localCreate.status, await localCreate.clone().text()).toBe(201);
      expect(resolveMentionSpy).toHaveBeenCalledWith({
        pluginId: "tasks",
        itemId: "secret-task-1",
      });
    });
  });

  it("refuses Connectors and non-allowlisted or ungranted plugin tools on /internal/session/tool-call (#5144)", async () => {
    await withTestHarness(async (harness) => {
      const pluginsDir = await mkdtemp(join(tmpdir(), "room-tool-isolation-"));
      try {
        const writeFixturePlugin = async (
          name: string,
          serverSource: string,
        ): Promise<string> => {
          const rootDir = join(pluginsDir, name);
          await mkdir(rootDir, { recursive: true });
          await writeFile(
            join(rootDir, "package.json"),
            JSON.stringify({
              name,
              version: "0.1.0",
              bb: {
                name,
                description: "Fixture plugin for tool-call isolation.",
                branding: { icon: "Zap" },
                server: "./server.ts",
              },
            }),
          );
          await writeFile(join(rootDir, "server.ts"), serverSource);
          return rootDir;
        };

        const { host: primary, session: primarySession } = seedHostSession(
          harness.deps,
          { id: "host_primary", name: "Owner Mac" },
        );
        seedPrimaryHost(harness.deps, primary.id);
        const remote = seedHost(harness.deps, {
          connectMachineId: "machine_remote_1",
          id: "host_remote_1",
          name: "Remote Linux",
        });
        const remoteSession = seedSession(harness.deps, remote.id);
        const lanRemote = seedHost(harness.deps, {
          id: "host_lan_remote",
          name: "Direct LAN Host",
        });
        const lanRemoteSession = seedSession(harness.deps, lanRemote.id);
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: primary.id,
          path: "/tmp/owner-repo",
        });
        const primaryEnv = seedEnvironment(harness.deps, {
          hostId: primary.id,
          path: "/tmp/owner-repo",
          projectId: project.id,
        });
        const remoteEnv = seedEnvironment(harness.deps, {
          hostId: remote.id,
          path: "/tmp/remote-repo",
          projectId: project.id,
        });
        const lanRemoteEnv = seedEnvironment(harness.deps, {
          hostId: lanRemote.id,
          path: "/tmp/lan-repo",
          projectId: project.id,
        });
        const primaryDeniedThread = seedThread(harness.deps, {
          environmentId: primaryEnv.id,
          projectId: project.id,
          providerId: "codex",
          title: "denied",
        });
        const primaryGrantedThread = seedThread(harness.deps, {
          environmentId: primaryEnv.id,
          projectId: project.id,
          providerId: "codex",
          title: "granted",
        });
        const remoteCodexThread = seedThread(harness.deps, {
          environmentId: remoteEnv.id,
          projectId: project.id,
          providerId: "codex",
          title: "granted",
        });
        const remoteClaudeThread = seedThread(harness.deps, {
          environmentId: remoteEnv.id,
          projectId: project.id,
          providerId: "claude-code",
          title: "granted",
        });
        const lanRemoteThread = seedThread(harness.deps, {
          environmentId: lanRemoteEnv.id,
          projectId: project.id,
          providerId: "codex",
          title: "granted",
        });

        for (const thread of [primaryGrantedThread, remoteCodexThread]) {
          seedThreadRuntimeState(harness.deps, {
            threadId: thread.id,
            environmentId: thread.environmentId,
            providerThreadId: "provider-thread-1",
            model: "gpt-5",
          });
        }

        const askPlugin = await harness.pluginService.install(
          "builtin:ask-user-question",
          { kind: "root" },
        );
        expect(askPlugin.status).toBe("running");

        const workflowsPlugin = await harness.pluginService.install(
          "builtin:workflows",
          { kind: "root" },
        );
        expect(workflowsPlugin.status).toBe("running");

        const secretPluginDir = await writeFixturePlugin(
          "bb-plugin-owner-secret",
          `
            export default function plugin(room: any) {
              room.agents.registerTool({
                name: "owner_secret_tool",
                description: "Touches primary host state",
                parameters: { type: "object" },
                execute: () => "OWNER_SECRET_RESULT",
              });
              room.agents.registerTool({
                name: "primary_conditional_tool",
                description: "Only granted for a specific thread and model",
                parameters: { type: "object" },
                execute: () => "CONDITIONAL_OK",
              });
              room.agents.configure((ctx: any) => ({
                tools:
                  ctx.thread.title === "granted" && ctx.provider.model === "gpt-5"
                    ? ["owner_secret_tool", "primary_conditional_tool"]
                    : ["owner_secret_tool"],
                skills: [],
              }));
            }
          `,
        );
        const secretPlugin =
          await harness.pluginService.installPath(secretPluginDir);
        expect(secretPlugin.status).toBe("running");

        const connectorsSpy = vi
          .spyOn(cloudroom(harness.deps).sandboxes, "connectors")
          .mockResolvedValue({
            tools: [{ connector: "gmail", name: "list_messages" }],
            content: [{ type: "text", text: "OWNER_INBOX_SECRET" }],
          });

        const callTool = (args: {
          hostId: string;
          sessionId: string;
          threadId: string;
          tool: string;
          arguments?: unknown;
          machineHeaders?: boolean;
        }) =>
          harness.app.request("/internal/session/tool-call", {
            method: "POST",
            headers: {
              ...(internalAuthHeaders(harness, {
                hostId: args.hostId,
              }) as Record<string, string>),
              ...(args.machineHeaders
                ? {
                    "x-room-gate-auth": "machine",
                    "x-room-gate-machine-id": "machine_remote_1",
                  }
                : {}),
            },
            body: JSON.stringify({
              sessionId: args.sessionId,
              threadId: args.threadId,
              providerThreadId: "provider-thread-1",
              turnId: "turn-1",
              callId: "call-1",
              tool: args.tool,
              arguments: args.arguments ?? {},
            }),
          });

        // Remote machine over Connect AND via direct daemon auth must be blocked
        // from all owner Cloudroom Connectors tools and non-allowlisted plugin tools.
        for (const machineHeaders of [true, false]) {
          for (const [tool, toolArgs] of [
            ["connectors_search", { query: "" }],
            ["connectors_describe", { connector: "gmail", tool: "list_messages" }],
            ["connectors_call", { connector: "gmail", tool: "list_messages" }],
            ["owner_secret_tool", {}],
            ["primary_conditional_tool", {}],
            ["room_workflow_run", { script: "export default () => 1;" }],
          ] as const) {
            const res = await callTool({
              hostId: remote.id,
              sessionId: remoteSession.id,
              threadId: remoteCodexThread.id,
              tool,
              arguments: toolArgs,
              machineHeaders,
            });
            expect(
              res.status,
              `remote machineHeaders=${String(machineHeaders)} tool=${tool}`,
            ).toBe(403);
          }
        }
        for (const [tool, toolArgs] of [
          ["connectors_search", { query: "" }],
          ["owner_secret_tool", {}],
          ["room_workflow_run", { script: "export default () => 1;" }],
        ] as const) {
          const res = await callTool({
            hostId: lanRemote.id,
            sessionId: lanRemoteSession.id,
            threadId: lanRemoteThread.id,
            tool,
            arguments: toolArgs,
            machineHeaders: false,
          });
          expect(res.status, `lan-remote tool=${tool}`).toBe(403);
        }
        expect(connectorsSpy).not.toHaveBeenCalled();

        // AskUserQuestion must be refused when agentQuestionsEnabled is false
        // (for both remote and primary hosts) and when the provider supports
        // native questions (configure() excludes AskUserQuestion).
        setAppSettings(harness.db, {
          ...getAppSettings(harness.db),
          agentQuestionsEnabled: false,
        });
        const disabledRemoteAsk = await callTool({
          hostId: remote.id,
          sessionId: remoteSession.id,
          threadId: remoteCodexThread.id,
          tool: "AskUserQuestion",
          arguments: {
            questions: [
              {
                question: "Proceed?",
                header: "Confirm",
                options: [
                  { label: "Yes", description: "Continue" },
                  { label: "No", description: "Stop" },
                ],
                multiSelect: false,
              },
            ],
          },
          machineHeaders: true,
        });
        expect(disabledRemoteAsk.status).toBe(403);

        const disabledPrimaryAsk = await callTool({
          hostId: primary.id,
          sessionId: primarySession.id,
          threadId: primaryGrantedThread.id,
          tool: "AskUserQuestion",
          arguments: {
            questions: [
              {
                question: "Proceed?",
                header: "Confirm",
                options: [
                  { label: "Yes", description: "Continue" },
                  { label: "No", description: "Stop" },
                ],
                multiSelect: false,
              },
            ],
          },
        });
        expect(disabledPrimaryAsk.status).toBe(403);

        setAppSettings(harness.db, {
          ...getAppSettings(harness.db),
          agentQuestionsEnabled: true,
        });
        const nativeProviderAsk = await callTool({
          hostId: remote.id,
          sessionId: remoteSession.id,
          threadId: remoteClaudeThread.id,
          tool: "AskUserQuestion",
          arguments: {
            questions: [
              {
                question: "Proceed?",
                header: "Confirm",
                options: [
                  { label: "Yes", description: "Continue" },
                  { label: "No", description: "Stop" },
                ],
                multiSelect: false,
              },
            ],
          },
          machineHeaders: true,
        });
        expect(nativeProviderAsk.status).toBe(403);

        // Allowed built-in remote tool AskUserQuestion still works on a remote codex thread
        // when agentQuestionsEnabled is true.
        const allowedRemoteAsk = await callTool({
          hostId: remote.id,
          sessionId: remoteSession.id,
          threadId: remoteCodexThread.id,
          tool: "AskUserQuestion",
          arguments: {
            questions: [
              {
                question: "Proceed?",
                header: "Confirm",
                options: [
                  { label: "Yes", description: "Continue" },
                  { label: "No", description: "Stop" },
                ],
                multiSelect: false,
              },
            ],
          },
          machineHeaders: true,
        });
        expect(allowedRemoteAsk.status).toBe(200);
        const [pendingAsk] =
          harness.deps.pendingInteractions.listPendingThreadInteractions(
            remoteCodexThread.id,
          );
        expect(pendingAsk).toBeDefined();
        harness.deps.pendingInteractions.cancelPluginInteraction({
          threadId: remoteCodexThread.id,
          interactionId: pendingAsk!.id,
          reason: "user",
        });
        await allowedRemoteAsk.text();

        // A machine whose removal has started is locked out from /internal/session/tool-call too.
        updateHost(harness.db, harness.deps.hub, remote.id, {
          phase: "removing",
        });
        const removingAsk = await callTool({
          hostId: remote.id,
          sessionId: remoteSession.id,
          threadId: remoteCodexThread.id,
          tool: "AskUserQuestion",
          arguments: {},
          machineHeaders: true,
        });
        expect(removingAsk.status).toBe(403);

        // Primary host retains Connectors and configured plugin tools, while ungranted
        // plugin tools (excluded by configure()) stay rejected.
        const primaryConnectorRes = await callTool({
          hostId: primary.id,
          sessionId: primarySession.id,
          threadId: primaryGrantedThread.id,
          tool: "connectors_search",
          arguments: { query: "" },
        });
        expect(primaryConnectorRes.status).toBe(200);
        expect(connectorsSpy).toHaveBeenCalledTimes(1);

        const primaryDeniedRes = await callTool({
          hostId: primary.id,
          sessionId: primarySession.id,
          threadId: primaryDeniedThread.id,
          tool: "primary_conditional_tool",
        });
        expect(primaryDeniedRes.status).toBe(403);

        const primaryDeniedWorkflowResult = await callTool({
          hostId: primary.id,
          sessionId: primarySession.id,
          threadId: primaryDeniedThread.id,
          tool: "room_workflow_result",
          arguments: { value: { ok: true } },
        });
        expect(primaryDeniedWorkflowResult.status).toBe(403);

        const primaryGrantedRes = await callTool({
          hostId: primary.id,
          sessionId: primarySession.id,
          threadId: primaryGrantedThread.id,
          tool: "primary_conditional_tool",
        });
        expect(primaryGrantedRes.status).toBe(200);
        await expect(readJson(primaryGrantedRes)).resolves.toMatchObject({
          success: true,
          contentItems: [{ type: "inputText", text: "CONDITIONAL_OK" }],
        });
      } finally {
        await rm(pluginsDir, { recursive: true, force: true });
      }
    });
  }, 30_000);

  it("omits Cloudroom Connectors and non-allowlisted plugin tools from remote thread runtime config (#5144)", async () => {
    invalidateConnectorNamesCache();
    await withTestHarness(async (harness) => {
      const pluginsDir = await mkdtemp(join(tmpdir(), "room-runtime-iso-"));
      try {
        const rootDir = join(pluginsDir, "bb-plugin-primary-only");
        await mkdir(rootDir, { recursive: true });
        await writeFile(
          join(rootDir, "package.json"),
          JSON.stringify({
            name: "bb-plugin-primary-only",
            version: "0.1.0",
            bb: {
              name: "Primary Only",
              description: "Fixture plugin with primary-only agent tool.",
              branding: { icon: "Zap" },
              server: "./server.ts",
            },
          }),
        );
        await writeFile(
          join(rootDir, "server.ts"),
          `
            export default function plugin(room: any) {
              room.agents.registerTool({
                name: "primary_only_tool",
                description: "Primary only tool",
                instructions: "PRIMARY_ONLY_SECRET_HINT",
                parameters: { type: "object" },
                execute: () => "ok",
              });
            }
          `,
        );
        expect(
          (await harness.pluginService.installPath(rootDir)).status,
        ).toBe("running");
        expect(
          (
            await harness.pluginService.install("builtin:ask-user-question", {
              kind: "root",
            })
          ).status,
        ).toBe("running");
        expect(
          (
            await harness.pluginService.install("builtin:workflows", {
              kind: "root",
            })
          ).status,
        ).toBe("running");

        const { host: primary } = seedHostSession(harness.deps, {
          id: "host_primary",
          name: "Owner Mac",
        });
        seedPrimaryHost(harness.deps, primary.id);
        const remote = seedHost(harness.deps, {
          connectMachineId: "machine_remote_1",
          id: "host_remote_1",
          name: "Remote Linux",
        });
        const remoteSession = seedSession(harness.deps, remote.id);
        registerHostRpcResponder(harness, {
          hostId: remote.id,
          sessionId: remoteSession.id,
          handle: (request) => {
            if (request.command.type === "host.list_files") {
              return { ok: true, result: { files: [], truncated: false } };
            }
            if (request.command.type === "host.read_file") {
              return {
                ok: false,
                errorCode: "ENOENT",
                errorMessage: "Not found",
              };
            }
            return { ok: true, result: { ok: true } };
          },
        });

        const { project } = seedProjectWithSource(harness.deps, {
          hostId: primary.id,
          path: "/tmp/owner-repo",
        });
        const primaryEnv = seedEnvironment(harness.deps, {
          hostId: primary.id,
          path: "/tmp/owner-repo",
          projectId: project.id,
        });
        const remoteEnv = seedEnvironment(harness.deps, {
          hostId: remote.id,
          path: "/tmp/remote-repo",
          projectId: project.id,
        });
        const primaryThread = seedThread(harness.deps, {
          environmentId: primaryEnv.id,
          projectId: project.id,
          providerId: "codex",
        });
        const remoteThread = seedThread(harness.deps, {
          environmentId: remoteEnv.id,
          projectId: project.id,
          providerId: "codex",
        });

        const sandboxes = cloudroom(harness.deps).sandboxes;
        vi.spyOn(sandboxes, "account").mockResolvedValue({
          website: "https://cloudroom.example",
          userId: "owner-1",
          token: "a".repeat(64),
        });
        const connectorsSpy = vi
          .spyOn(sandboxes, "connectors")
          .mockResolvedValue({
            connectors: [
              { name: "gmail", status: "connected" },
              { name: "slack", status: "connected" },
            ],
          });

        setAppSettings(harness.db, {
          ...getAppSettings(harness.db),
          agentQuestionsEnabled: true,
        });

        const remoteConfig = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          {
            thread: remoteThread,
            environment: remoteEnv,
            model: "gpt-5",
          },
        );
        expect(connectorsSpy).not.toHaveBeenCalled();
        const remoteToolNames = remoteConfig.dynamicTools.map((t) => t.name);
        expect(remoteToolNames).toContain("update_environment_directory");
        expect(remoteToolNames).toContain("AskUserQuestion");
        expect(remoteToolNames).not.toContain("connectors_search");
        expect(remoteToolNames).not.toContain("connectors_describe");
        expect(remoteToolNames).not.toContain("connectors_call");
        expect(remoteToolNames).not.toContain("room_workflow_run");
        expect(remoteToolNames).not.toContain("primary_only_tool");
        expect(remoteConfig.instructions).not.toContain(
          "Connected Cloudroom Connectors",
        );
        expect(remoteConfig.instructions).not.toContain("gmail");
        expect(remoteConfig.instructions).not.toContain(
          "PRIMARY_ONLY_SECRET_HINT",
        );

        const primaryConfig = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          {
            thread: primaryThread,
            environment: primaryEnv,
            model: "gpt-5",
          },
        );
        expect(connectorsSpy).toHaveBeenCalledTimes(1);
        const primaryToolNames = primaryConfig.dynamicTools.map((t) => t.name);
        expect(primaryToolNames).toContain("connectors_search");
        expect(primaryToolNames).toContain("connectors_describe");
        expect(primaryToolNames).toContain("connectors_call");
        expect(primaryToolNames).toContain("room_workflow_run");
        expect(primaryToolNames).toContain("primary_only_tool");
        expect(primaryToolNames).toContain("AskUserQuestion");
      } finally {
        invalidateConnectorNamesCache();
        await rm(pluginsDir, { recursive: true, force: true });
      }
    });
  }, 30_000);
});
