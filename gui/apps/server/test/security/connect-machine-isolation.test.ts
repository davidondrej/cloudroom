import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import { archiveThread, ensurePersonalProject, getThread } from "@cloudroom/db";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { HostDaemonOnlineRpcRequestMessage } from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedSession,
  seedThread,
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
      const macThread = seedThread(harness.deps, {
        environmentId: macEnv.id,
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
        (await call("GET", `${API}/threads/${macThread.id}/default-execution-options`))
          .status,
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
});
