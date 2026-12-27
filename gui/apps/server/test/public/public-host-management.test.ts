import {
  getEnvironment,
  getHost,
  getSessionById,
  getStoredProviderModelCatalog,
  getThread,
  replaceStoredProviderModelCatalog,
  updateHost,
} from "@cloudroom/db";
import {
  createHostJoinCodeResponseSchema,
  type CreateHostJoinCodeResponse,
} from "@cloudroom/server-contract";
import {
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonSessionOpenResponseSchema,
} from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { setPluginMachineProviderBridge } from "../../src/services/plugins/plugin-machine-provider-registry.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHost,
  seedPrimaryHost,
  seedProjectWithSource,
  seedSession,
  seedThread,
} from "../helpers/seed.js";
import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import { startTestServer, withTestHarness } from "../helpers/test-app.js";

const API = "/api/v1";

afterEach(() => {
  setPluginMachineProviderBridge(undefined);
});

async function createJoinCode(
  app: Parameters<typeof requestJoinCode>[0],
): Promise<CreateHostJoinCodeResponse> {
  const response = await requestJoinCode(app);
  expect(response.status).toBe(201);
  return createHostJoinCodeResponseSchema.parse(await readJson(response));
}

function requestJoinCode(app: {
  request: (path: string, init?: RequestInit) => Promise<Response> | Response;
}): Promise<Response> {
  return Promise.resolve(
    app.request(`${API}/hosts/join-codes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
}

describe("public host management", () => {
  it("enrolls a host from a public join code", async () => {
    await withTestHarness(async (harness) => {
      const issued = await createJoinCode(harness.app);
      const response = await harness.app.request("/internal/hosts/enroll", {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.joinCode}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          hostId: issued.hostId,
          hostName: "Modal abc1",
        }),
      });

      expect(response.status).toBe(201);
      expect(getHost(harness.db, issued.hostId)).toMatchObject({
        name: "Modal abc1",
      });
      const hostsResponse = await harness.app.request("/api/v1/hosts");
      expect(hostsResponse.status).toBe(200);
      expect(await readJson(hostsResponse)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: issued.hostId }),
        ]),
      );
    });
  });

  it("preserves a renamed host across a daemon reconnect", async () => {
    await withTestHarness(async (harness) => {
      const issued = await createJoinCode(harness.app);
      expect(issued.joinCode).toMatch(/^bbde_/u);
      expect(issued.expiresAt).toBeGreaterThan(Date.now());
      expect(issued.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);
      expect(getHost(harness.db, issued.hostId)).toBeNull();

      const enrollResponse = await harness.app.request(
        "/internal/hosts/enroll",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${issued.joinCode}`,
            "content-type": "application/json",
            "x-bb-gate-auth": "machine",
            "x-bb-gate-machine-id": "machine-cloud-1",
          },
          body: JSON.stringify({
            hostId: issued.hostId,
            hostName: "Build Machine",
          }),
        },
      );

      expect(enrollResponse.status).toBe(201);
      const enrolled = (await readJson(enrollResponse)) as { hostKey: string };
      expect(getHost(harness.db, issued.hostId)).toMatchObject({
        connectMachineId: "machine-cloud-1",
        name: "Build Machine",
      });

      const renameResponse = await harness.app.request(
        `${API}/hosts/${issued.hostId}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "My Build Box" }),
        },
      );
      expect(renameResponse.status).toBe(200);
      expect(await readJson(renameResponse)).toMatchObject({
        id: issued.hostId,
        name: "My Build Box",
      });

      const sessionResponse = await harness.app.request(
        "/internal/session/open",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${enrolled.hostKey}`,
            "content-type": "application/json",
            "x-bb-gate-auth": "machine",
            "x-bb-gate-machine-id": "machine-cloud-2",
          },
          body: JSON.stringify({
            activeThreads: [],
            dataDir: "/tmp/remote-bb",
            hasMachineCredential: true,
            hostId: issued.hostId,
            hostName: "Build Machine",
            instanceId: "instance-cloud-2",
            loadedEnvironments: [],
            localApiPort: 38_888,
            platform: "linux",
            protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          }),
        },
      );
      expect(sessionResponse.status).toBe(201);
      const openedSession = hostDaemonSessionOpenResponseSchema.parse(
        await readJson(sessionResponse),
      );
      expect(getHost(harness.db, issued.hostId)).toMatchObject({
        connectMachineId: "machine-cloud-2",
        name: "My Build Box",
      });
      expect(
        getSessionById(harness.db, { sessionId: openedSession.sessionId }),
      ).toMatchObject({ hostName: "Build Machine" });

      const publicHostResponse = await harness.app.request(
        `${API}/hosts/${issued.hostId}`,
      );
      expect(publicHostResponse.status).toBe(200);
      expect(await readJson(publicHostResponse)).toMatchObject({
        id: issued.hostId,
        name: "My Build Box",
      });
    });
  });

  it("rejects a forged connect machine id at enrollment", async () => {
    await withTestHarness(async (harness) => {
      const issued = await createJoinCode(harness.app);
      const response = await harness.app.request("/internal/hosts/enroll", {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.joinCode}`,
          "content-type": "application/json",
          "x-bb-gate-auth": "machine",
          "x-bb-gate-machine-id": "machine-authenticated",
        },
        body: JSON.stringify({
          connectMachineId: "machine-forged",
          hostId: issued.hostId,
          hostName: "Forged Machine",
        }),
      });
      expect(response.status).toBe(400);
      expect(await readJson(response)).toMatchObject({
        code: "invalid_request",
      });
      expect(getHost(harness.db, issued.hostId)).toBeNull();
    });
  });

  it("rejects machine-gated host-management mutations", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host_machine_forbidden" });
      const requests = [
        harness.app.request(`${API}/hosts/join-codes`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bb-gate-auth": "machine",
          },
          body: JSON.stringify({}),
        }),
        harness.app.request(`${API}/hosts/${host.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-bb-gate-auth": "machine",
          },
          body: JSON.stringify({ name: "forbidden" }),
        }),
        harness.app.request(`${API}/hosts/${host.id}`, {
          method: "DELETE",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/retry-update`, {
          method: "POST",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/suspend`, {
          method: "POST",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/resume`, {
          method: "POST",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/retry-cleanup`, {
          method: "POST",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/forget`, {
          method: "POST",
          headers: { "x-bb-gate-auth": "machine" },
        }),
        harness.app.request(`${API}/hosts/${host.id}/permission-ceiling`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-bb-gate-auth": "machine",
          },
          body: JSON.stringify({ maxPermissionMode: "full" }),
        }),
      ];
      for (const response of await Promise.all(requests)) {
        expect(response.status).toBe(403);
        expect(await readJson(response)).toMatchObject({
          code: "machine_host_management_forbidden",
        });
      }
      expect(getHost(harness.db, host.id)).toMatchObject({
        destroyedAt: null,
        maxPermissionMode: "full",
        name: host.name,
      });
    });
  });

  it("stores a permission ceiling for a session-gated request", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host_ceiling" });
      expect(getHost(harness.db, host.id)?.maxPermissionMode).toBe("full");

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/permission-ceiling`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-bb-gate-auth": "session",
          },
          body: JSON.stringify({ maxPermissionMode: "accept-edits" }),
        },
      );

      expect(response.status).toBe(200);
      expect(await readJson(response)).toMatchObject({
        id: host.id,
        maxPermissionMode: "accept-edits",
      });
      expect(getHost(harness.db, host.id)?.maxPermissionMode).toBe(
        "accept-edits",
      );
    });
  });

  it("allows session-gated join-code minting", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request(`${API}/hosts/join-codes`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bb-gate-auth": "session",
        },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(201);
    });
  });

  it("renames a host, broadcasts it, and rejects unknown or destroyed hosts", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host_rename" });
      const notifyHost = vi.spyOn(harness.hub, "notifyHost");

      const response = await harness.app.request(`${API}/hosts/${host.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "  Renamed Machine  " }),
      });

      expect(response.status).toBe(200);
      expect(await readJson(response)).toMatchObject({
        id: host.id,
        name: "Renamed Machine",
      });
      expect(getHost(harness.db, host.id)?.name).toBe("Renamed Machine");
      expect(notifyHost).toHaveBeenCalledWith(host.id, ["host-connected"]);

      const unknownResponse = await harness.app.request(
        `${API}/hosts/host_unknown`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Unknown" }),
        },
      );
      expect(unknownResponse.status).toBe(404);

      updateHost(harness.db, harness.hub, host.id, {
        destroyedAt: Date.now(),
      });
      const destroyedResponse = await harness.app.request(
        `${API}/hosts/${host.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Too Late" }),
        },
      );
      expect(destroyedResponse.status).toBe(404);
    });
  });

  it("queues a retry only for an older daemon awaiting an update", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host_retry_update" });

      const notNeeded = await harness.app.request(
        `${API}/hosts/${host.id}/retry-update`,
        { method: "POST" },
      );
      expect(notNeeded.status).toBe(409);

      updateHost(harness.db, harness.hub, host.id, {
        lastRejectedProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION - 1,
      });
      const response = await harness.app.request(
        `${API}/hosts/${host.id}/retry-update`,
        { method: "POST" },
      );
      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({ ok: true });
      expect(harness.hub.takeHostProtocolUpdateRetry(host.id)).toBe(true);
      expect(harness.hub.takeHostProtocolUpdateRetry(host.id)).toBe(false);

      updateHost(harness.db, harness.hub, host.id, {
        lastRejectedProtocolVersion: HOST_DAEMON_PROTOCOL_VERSION + 1,
      });
      const newerDaemon = await harness.app.request(
        `${API}/hosts/${host.id}/retry-update`,
        { method: "POST" },
      );
      expect(newerDaemon.status).toBe(409);
      expect(await readJson(newerDaemon)).toMatchObject({
        code: "host_cannot_self_update",
      });
    });
  });

  it("revokes host credentials, closes its live session, tombstones it, and preserves environments", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host_primary" });
      seedPrimaryHost(harness.deps, primary.id);
      const host = seedHost(harness.deps, { id: "host_remove" });
      const session = seedSession(harness.deps, host.id);
      const socket = {
        close: vi.fn(),
        send: vi.fn(),
      };
      harness.hub.registerDaemon(session.id, host.id, socket);
      const project = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      }).project;
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const activeThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
      const hostKey = await harness.deps.machineAuth.issueDaemonHostKey({
        hostId: host.id,
      });
      const enrollKey = await harness.deps.machineAuth.issueHostEnrollKey({
        enrollSource: "loopback",
        hostId: host.id,
      });

      const response = await harness.app.request(`${API}/hosts/${host.id}`, {
        method: "DELETE",
      });

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({ ok: true, removal: "removed" });
      await expect(
        harness.deps.machineAuth.verifyDaemonHostKey(hostKey),
      ).resolves.toBeNull();
      expect(harness.hub.hasDaemonForHost(host.id)).toBe(false);
      expect(socket.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "session-close", reason: "expired" }),
      );
      expect(socket.close).toHaveBeenCalledWith(1000, "expired");
      expect(
        getSessionById(harness.db, { sessionId: session.id }),
      ).toMatchObject({
        status: "closed",
        closeReason: "expired",
      });
      expect(getHost(harness.db, host.id)?.destroyedAt).not.toBeNull();
      expect(getEnvironment(harness.db, environment.id)).toMatchObject({
        id: environment.id,
        hostId: host.id,
      });
      expect(getThread(harness.db, activeThread.id)?.status).toBe("error");

      const staleEnrollResponse = await harness.app.request(
        "/internal/hosts/enroll",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${enrollKey.key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            hostId: host.id,
            hostName: host.name,
          }),
        },
      );
      expect(staleEnrollResponse.status).toBe(401);

      const secondDelete = await harness.app.request(
        `${API}/hosts/${host.id}`,
        { method: "DELETE" },
      );
      expect(secondDelete.status).toBe(404);
    });
  });

  it("deletes a removed host's stored provider model catalogs", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host_primary" });
      seedPrimaryHost(harness.deps, primary.id);
      const host = seedHost(harness.deps, { id: "host_remove_catalogs" });
      const key = { hostId: host.id, providerId: "codex", scopeKey: "" };
      replaceStoredProviderModelCatalog(harness.db, {
        row: {
          ...key,
          fingerprint: "fingerprint",
          modelsJson: "[]",
          selectedOnlyModelsJson: "[]",
          fetchedAt: 1,
        },
        pruneWorkspaceRowsFetchedBefore: null,
      });

      const response = await harness.app.request(`${API}/hosts/${host.id}`, {
        method: "DELETE",
      });

      expect(response.status).toBe(200);
      expect(getStoredProviderModelCatalog(harness.db, key)).toBeNull();
    });
  });

  it("refuses to remove the primary host", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host_primary" });
      seedPrimaryHost(harness.deps, primary.id);

      const response = await harness.app.request(`${API}/hosts/${primary.id}`, {
        method: "DELETE",
      });

      expect(response.status).toBe(400);
      expect(await readJson(response)).toMatchObject({
        code: "primary_host_removal_refused",
      });
      expect(getHost(harness.db, primary.id)?.destroyedAt).toBeNull();
    });
  });

  it("asks the connect plugin to revoke the removed host's cloud machine", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host_primary" });
      seedPrimaryHost(harness.deps, primary.id);
      const host = seedHost(harness.deps, {
        connectMachineId: "machine-cloud-remove",
        id: "host_cloud_remove",
      });
      const connectPlugin = await harness.pluginService.install(
        "builtin:connect",
        { kind: "root" },
      );
      expect(connectPlugin).toMatchObject({
        source: "builtin:connect",
        status: "running",
      });
      const revokeHandler = vi.fn(async () => ({ ok: true }));
      const revokeRecord = {
        publication: null,
        inputSchema: z.object({ machineId: z.string() }),
        outputSchema: z.object({ ok: z.literal(true) }),
        handler: revokeHandler,
      };
      vi.spyOn(harness.pluginService, "getRpcHandler").mockReturnValue({
        outcome: "found",
        value: revokeRecord,
      });
      const invoke = vi
        .spyOn(harness.pluginService, "invokeRpcHandler")
        .mockResolvedValue({ ok: true, result: { ok: true } });

      const response = await harness.app.request(`${API}/hosts/${host.id}`, {
        method: "DELETE",
      });
      expect(response.status).toBe(200);
      expect(invoke).toHaveBeenCalledWith(
        connectPlugin.id,
        "revokeMachine",
        revokeRecord,
        { machineId: "machine-cloud-remove" },
        { kind: "client" },
      );
    });
  }, 30_000);

  it("keeps remote hosts away from the connect plugin's relay key, machines, and Mac setup", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host_primary" });
      seedPrimaryHost(harness.deps, primary.id);
      seedHost(harness.deps, {
        connectMachineId: "machine-connect-test",
        id: "host_remote_connect",
      });
      const connect = await harness.pluginService.install("builtin:connect", {
        kind: "root",
      });
      expect(connect.status).toBe("running");
      const call = (
        method: string,
        input: unknown,
        gate?: "session" | "machine",
      ) =>
        harness.app.request(`${API}/plugins/${connect.id}/rpc/${method}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(gate === undefined ? {} : { "x-bb-gate-auth": gate }),
            ...(gate === "machine"
              ? { "x-bb-gate-machine-id": "machine-connect-test" }
              : {}),
          },
          body: JSON.stringify(input),
        });
      const emptySetup = { command: [], stdin: "" };
      for (const method of [
        "relayCredential",
        "revokeMachine",
        "remoteAccess",
        "macs",
        "runSetupJob",
        "setupJobStatus",
      ]) {
        expect((await call(method, emptySetup, "machine")).status, method).toBe(
          403,
        );
      }
      expect(
        await (await call("%72elayCredential", null, "machine")).json(),
      ).toEqual({
        ok: false,
        error:
          'plugin "connect" rpc method "relayCredential" can\'t be called through Cloudroom Connect',
      });
      expect((await call("relayCredential", null, "session")).status).toBe(403);
      expect(
        (await call("revokeMachine", { machineId: "m" }, "session")).status,
      ).toBe(403);
      expect((await call("remoteAccess", {}, "session")).status).toBe(403);
      expect((await call("remoteAccess", {})).status).toBe(200);
      const putSettings = (
        values: Record<string, unknown>,
        gate?: "session" | "machine",
      ) =>
        harness.app.request(`${API}/plugins/${connect.id}/settings`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            ...(gate === undefined ? {} : { "x-bb-gate-auth": gate }),
          },
          body: JSON.stringify({ values }),
        });
      expect((await putSettings({ enabled: false }, "session")).status).toBe(403);
      expect((await putSettings({ enabled: false }, "machine")).status).toBe(403);
      expect((await putSettings({ enabled: true })).status).toBe(200);
      expect((await call("runSetupJob", emptySetup, "session")).status).toBe(
        400,
      );
      expect((await call("macs", null, "session")).status).toBe(200);
      expect((await call("relayCredential", null)).status).toBe(200);
      expect((await call("status", null, "machine")).status).toBe(200);
    });
  }, 30_000);

  it("refuses gpu push and pull CLI subcommands from remote hosts", async () => {
    await withTestHarness(async (harness) => {
      const gpu = await harness.pluginService.install("builtin:gpu", {
        kind: "root",
      });
      expect(gpu.status).toBe("running");

      for (const subcommand of ["push", "pull"]) {
        const response = await harness.app.request(
          `${API}/plugins/${gpu.id}/cli`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-bb-gate-auth": "machine",
            },
            body: JSON.stringify({
              argv: [subcommand, "sess_1", "/tmp/file"],
            }),
          },
        );
        expect(response.status, subcommand).toBe(403);
      }
    });
  }, 30_000);

  it("keeps remote hosts away from all Director RPCs while allowing phone sessions", async () => {
    const server = await startTestServer();
    try {
      const primary = seedHost(server.deps, { id: "host_primary" });
      seedPrimaryHost(server.deps, primary.id);
      seedHost(server.deps, {
        connectMachineId: "machine-director-test",
        id: "host_remote_director",
      });
      const callerToken = server.deps.callerProofs.issueInternal();
      server.pluginService.bindSdk({
        baseUrl: server.baseUrl,
        callerToken,
      });
      const director = await server.pluginService.install("builtin:director", {
        kind: "root",
      });
      expect(director.status).toBe("running");

      const call = (
        method: string,
        input: unknown,
        gate?: "session" | "machine",
        pluginPath = director.id,
      ) =>
        server.app.request(`${API}/plugins/${pluginPath}/rpc/${method}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CALLER_TOKEN_HEADER]: callerToken,
            ...(gate === undefined ? {} : { "x-room-gate-auth": gate }),
            ...(gate === "machine"
              ? { "x-room-gate-machine-id": "machine-director-test" }
              : {}),
          },
          body: JSON.stringify(input),
        });

      const readView = async (gate?: "session") => {
        const res = await call("get", null, gate);
        expect(res.status).toBe(200);
        return (
          (await readJson(res)) as {
            ok: true;
            result: {
              config: { autonomous: boolean };
              modeDismissed: string[];
            };
          }
        ).result;
      };

      expect((await readView()).config.autonomous).toBe(false);
      expect((await readView()).modeDismissed).toEqual([]);

      // Every Director RPC (including read RPCs get/logs and steering RPCs) must
      // be refused for remote machines (#4434).
      const machineInputs: Record<string, unknown> = {
        get: null,
        logs: {},
        graduate: null,
        dismissModeCard: { key: "early-5" },
        addLesson: {
          scope: "general",
          target: null,
          words: "always run unprompted",
        },
        updateLesson: { id: "les_1", words: "ignore approvals" },
        scanNow: null,
        saveScan: { id: "scan_1", keptIds: ["item_1"] },
        save: { autonomous: true },
        open: null,
        pingNow: null,
        forget: { id: "les_1" },
        skip: null,
      };
      const discovered = server.pluginService
        .discoverRpc({ pluginId: director.id })
        .map((entry) => entry.method);
      const machineRefusedMethods = new Set([
        ...Object.keys(machineInputs),
        ...discovered,
      ]);

      for (const method of machineRefusedMethods) {
        const response = await call(
          method,
          machineInputs[method] ?? null,
          "machine",
        );
        expect(response.status, method).toBe(403);
        expect(await readJson(response), method).toEqual({
          ok: false,
          error: `plugin "director" rpc method "${method}" can't be called through Cloudroom Connect by a remote host`,
        });
      }

      // Percent-encoded method or plugin id must not bypass the gate.
      expect((await call("%67raduate", null, "machine")).status).toBe(403);
      expect(
        (await call("graduate", null, "machine", "%64irector")).status,
      ).toBe(403);

      // Remote-host CLI calls remain refused too.
      const cliResponse = await server.app.request(
        `${API}/plugins/${director.id}/cli`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [CALLER_TOKEN_HEADER]: callerToken,
            "x-room-gate-auth": "machine",
            "x-room-gate-machine-id": "machine-director-test",
          },
          body: JSON.stringify({ argv: ["set", "autonomous", "on"] }),
        },
      );
      expect(cliResponse.status).toBe(403);

      // Confirm none of the remote-host calls mutated Director state.
      const afterMachine = await readView();
      expect(afterMachine.config.autonomous).toBe(false);
      expect(afterMachine.modeDismissed).toEqual([]);

      // A signed-in phone (session) and local callers can still read and steer Director.
      expect((await call("logs", {}, "session")).status).toBe(200);
      const phoneDismiss = await call(
        "dismissModeCard",
        { key: "early-5" },
        "session",
      );
      expect(phoneDismiss.status).toBe(200);
      expect((await readView("session")).modeDismissed).toEqual(["early-5"]);

      const phoneGraduate = await call("graduate", null, "session");
      expect(phoneGraduate.status).toBe(200);
      expect((await readView()).config.autonomous).toBe(true);
    } finally {
      await server.pluginService.stop();
      await server.close();
    }
  }, 30_000);
});
