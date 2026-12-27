import {
  createConnection,
  createEnvironment,
  createProject,
  createThread,
  migrate,
  noopNotifier,
  openSession,
  threads,
  updateThread,
  upsertHost,
} from "@cloudroom/db";
import {
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonServerWsMessageSchema,
  hostDaemonSessionOpenResponseSchema,
  type HostDaemonServerWsMessage,
} from "@cloudroom/host-daemon-contract";
import { inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  onDaemonSocketClose,
  onDaemonSocketOpen,
} from "../../src/ws/daemon-protocol.js";
import { HostSharedPortCoordinator } from "../../src/ws/host-shared-ports.js";
import { NotificationHub } from "../../src/ws/hub.js";
import { WatchInterestCoordinator } from "../../src/ws/watch-interests.js";
import { createMockHubSocket } from "../helpers/mock-hub-socket.js";
import {
  createTestDaemonHostKey,
  withTestHarness,
} from "../helpers/test-app.js";

function parseDaemonFrames(socket: {
  messages: string[];
}): HostDaemonServerWsMessage[] {
  return socket.messages.map((raw) =>
    hostDaemonServerWsMessageSchema.parse(JSON.parse(raw)),
  );
}

describe("WatchInterestCoordinator Goal 1 verification", () => {
  it("resolves 12 active thread subscriptions across 3 hosts with at most 24 DB lookups on environment metadata change", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const watchInterests = new WatchInterestCoordinator({ db, hub });

    const hosts = [1, 2, 3].map((index) =>
      upsertHost(db, noopNotifier, { name: `host-${index}` }),
    );
    const daemonSockets = hosts.map((host, index) => {
      const socket = createMockHubSocket();
      hub.registerDaemon(`session-${index}`, host.id, socket);
      return socket;
    });

    const project = createProject(db, noopNotifier, {
      name: "multi-host-project",
      source: { type: "local_path", hostId: hosts[0]!.id, path: "/tmp/proj" },
    }).project;

    // Give every thread its own distinct environment across 3 hosts (worst case: 12 unique envs).
    const envs = Array.from({ length: 12 }, (_, idx) => {
      const host = hosts[idx % hosts.length]!;
      return createEnvironment(db, noopNotifier, {
        providerOwnsPath: false,
        projectId: project.id,
        hostId: host.id,
        path: `/tmp/workspace-${idx}`,
        status: "ready",
      });
    });

    const clientSocket = createMockHubSocket();
    for (let idx = 0; idx < 12; idx += 1) {
      const thread = createThread(db, noopNotifier, {
        projectId: project.id,
        environmentId: envs[idx]!.id,
        providerId: "codex",
      });
      watchInterests.subscribe(clientSocket, {
        kind: "thread-detail",
        threadId: thread.id,
      });
    }

    const messageCountsBefore = daemonSockets.map((s) => s.messages.length);
    const prepareSpy = vi.spyOn(db.$client, "prepare");
    prepareSpy.mockClear();

    hub.notifyEnvironment(envs[0]!.id, ["metadata-changed"]);

    // Resolution ran for all 12 threads + 12 distinct environments (between 12 and 24, down from 96).
    expect(prepareSpy.mock.calls.length).toBeGreaterThanOrEqual(12);
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(24);
    expect(daemonSockets.map((s) => s.messages.length)).toEqual(
      messageCountsBefore,
    );
    prepareSpy.mockRestore();
  });

  it("memoizes shared environments across 12 threads on 3 shared environments (at most 15 DB lookups)", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const watchInterests = new WatchInterestCoordinator({ db, hub });

    const hosts = [1, 2, 3].map((index) =>
      upsertHost(db, noopNotifier, { name: `shared-host-${index}` }),
    );
    const daemonSockets = hosts.map((host, index) => {
      const socket = createMockHubSocket();
      hub.registerDaemon(`shared-session-${index}`, host.id, socket);
      return socket;
    });

    const { project } = createProject(db, noopNotifier, {
      name: "shared-env-project",
      source: { type: "local_path", hostId: hosts[0]!.id, path: "/tmp/shared" },
    });

    // 3 shared environments across 3 hosts, 4 watched threads per environment (12 total).
    const envs = hosts.map((host, idx) =>
      createEnvironment(db, noopNotifier, {
        providerOwnsPath: false,
        projectId: project.id,
        hostId: host.id,
        path: `/tmp/shared-ws-${idx}`,
        status: "ready",
      }),
    );

    const clientSocket = createMockHubSocket();
    for (let idx = 0; idx < 12; idx += 1) {
      const thread = createThread(db, noopNotifier, {
        projectId: project.id,
        environmentId: envs[idx % envs.length]!.id,
        providerId: "codex",
      });
      watchInterests.subscribe(clientSocket, {
        kind: "thread-detail",
        threadId: thread.id,
      });
    }

    const prepareSpy = vi.spyOn(db.$client, "prepare");
    prepareSpy.mockClear();

    hub.notifyEnvironment(envs[0]!.id, ["metadata-changed"]);

    // 12 thread lookups + 3 memoized environment lookups = 15 (proves per-pass env memoization).
    expect(prepareSpy.mock.calls.length).toBeGreaterThanOrEqual(15);
    expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(15);
    expect(daemonSockets[0]!.messages.length).toBeGreaterThan(0);
    prepareSpy.mockRestore();
  });

  it("updates both the previous and new host when a subscribed thread moves between hosts", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const watchInterests = new WatchInterestCoordinator({ db, hub });

    const hostA = upsertHost(db, noopNotifier, { name: "host-a" });
    const hostB = upsertHost(db, noopNotifier, { name: "host-b" });
    const daemonA = createMockHubSocket();
    const daemonB = createMockHubSocket();
    hub.registerDaemon("session-a", hostA.id, daemonA);
    hub.registerDaemon("session-b", hostB.id, daemonB);

    const { project } = createProject(db, noopNotifier, {
      name: "move-project",
      source: { type: "local_path", hostId: hostA.id, path: "/tmp/move" },
    });
    const envA = createEnvironment(db, noopNotifier, {
      providerOwnsPath: false,
      projectId: project.id,
      hostId: hostA.id,
      path: "/tmp/env-a",
      status: "ready",
    });
    const envB = createEnvironment(db, noopNotifier, {
      providerOwnsPath: false,
      projectId: project.id,
      hostId: hostB.id,
      path: "/tmp/env-b",
      status: "ready",
    });
    const thread = createThread(db, noopNotifier, {
      projectId: project.id,
      environmentId: envA.id,
      providerId: "codex",
    });

    const client = createMockHubSocket();
    watchInterests.subscribe(client, {
      kind: "thread-detail",
      threadId: thread.id,
    });
    expect(parseDaemonFrames(daemonA)).toEqual([
      {
        type: "watch-set.replace",
        generation: 1,
        workspaceTargets: [],
        threadStorageTargets: [{ environmentId: envA.id, threadId: thread.id }],
      },
    ]);
    expect(daemonB.messages).toHaveLength(0);

    updateThread(db, hub, thread.id, { environmentId: envB.id });

    expect(parseDaemonFrames(daemonA)).toEqual([
      {
        type: "watch-set.replace",
        generation: 1,
        workspaceTargets: [],
        threadStorageTargets: [{ environmentId: envA.id, threadId: thread.id }],
      },
      {
        type: "watch-set.replace",
        generation: 2,
        workspaceTargets: [],
        threadStorageTargets: [],
      },
    ]);
    expect(parseDaemonFrames(daemonB)).toEqual([
      {
        type: "watch-set.replace",
        generation: 1,
        workspaceTargets: [],
        threadStorageTargets: [{ environmentId: envB.id, threadId: thread.id }],
      },
    ]);
  });

  it("clears watches on EVERY affected host when threads on multiple hosts are deleted in one transaction with buffered notifications", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const watchInterests = new WatchInterestCoordinator({ db, hub });

    const hostA = upsertHost(db, noopNotifier, { name: "batch-host-a" });
    const hostB = upsertHost(db, noopNotifier, { name: "batch-host-b" });
    const daemonA = createMockHubSocket();
    const daemonB = createMockHubSocket();
    hub.registerDaemon("batch-session-a", hostA.id, daemonA);
    hub.registerDaemon("batch-session-b", hostB.id, daemonB);

    const { project } = createProject(db, noopNotifier, {
      name: "batch-delete-project",
      source: { type: "local_path", hostId: hostA.id, path: "/tmp/batch" },
    });
    const envA = createEnvironment(db, noopNotifier, {
      providerOwnsPath: false,
      projectId: project.id,
      hostId: hostA.id,
      path: "/tmp/batch-a",
      status: "ready",
    });
    const envB = createEnvironment(db, noopNotifier, {
      providerOwnsPath: false,
      projectId: project.id,
      hostId: hostB.id,
      path: "/tmp/batch-b",
      status: "ready",
    });
    const threadA = createThread(db, noopNotifier, {
      projectId: project.id,
      environmentId: envA.id,
      providerId: "codex",
    });
    const threadB = createThread(db, noopNotifier, {
      projectId: project.id,
      environmentId: envB.id,
      providerId: "codex",
    });

    const client = createMockHubSocket();
    watchInterests.subscribe(client, {
      kind: "thread-detail",
      threadId: threadA.id,
    });
    watchInterests.subscribe(client, {
      kind: "thread-detail",
      threadId: threadB.id,
    });
    expect(parseDaemonFrames(daemonA)).toHaveLength(1);
    expect(parseDaemonFrames(daemonB)).toHaveLength(1);

    // Single-host reconciliation must not clear host B's remembered ownership.
    watchInterests.reconcileWatchSetForHost(hostA.id);

    // Mark BOTH threads deleted in a single transaction, then flush buffered notifications sequentially.
    db.update(threads)
      .set({ deletedAt: Date.now() })
      .where(inArray(threads.id, [threadA.id, threadB.id]))
      .run();

    hub.notifyThread(threadA.id, ["thread-deleted"]);
    hub.notifyThread(threadB.id, ["thread-deleted"]);

    const lastA = parseDaemonFrames(daemonA).at(-1);
    const lastB = parseDaemonFrames(daemonB).at(-1);
    expect(lastA).toEqual({
      type: "watch-set.replace",
      generation: 2,
      workspaceTargets: [],
      threadStorageTargets: [],
    });
    expect(lastB).toEqual({
      type: "watch-set.replace",
      generation: 2,
      workspaceTargets: [],
      threadStorageTargets: [],
    });
  });

  it("retries failed watch-set delivery on the next sync or trigger without losing the update", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const watchInterests = new WatchInterestCoordinator({ db, hub });

    const host = upsertHost(db, noopNotifier, { name: "retry-host" });
    const { project } = createProject(db, noopNotifier, {
      name: "retry-project",
      source: { type: "local_path", hostId: host.id, path: "/tmp/retry" },
    });
    const env = createEnvironment(db, noopNotifier, {
      providerOwnsPath: false,
      projectId: project.id,
      hostId: host.id,
      path: "/tmp/retry-ws",
      status: "ready",
    });

    const daemon = createMockHubSocket();
    hub.registerDaemon("retry-session", host.id, daemon);

    const sendSpy = vi
      .spyOn(hub, "sendDaemonMessage")
      .mockReturnValueOnce(false);
    const client = createMockHubSocket();
    watchInterests.subscribe(client, {
      kind: "environment-detail",
      environmentId: env.id,
    });
    expect(daemon.messages).toHaveLength(0);
    sendSpy.mockRestore();

    // Retrying via connected-host sync delivers the exact pending snapshot at the same generation.
    expect(watchInterests.syncWatchSetForConnectedHost(host.id)).toBe(true);
    expect(parseDaemonFrames(daemon)).toEqual([
      {
        type: "watch-set.replace",
        generation: 1,
        workspaceTargets: [
          {
            environmentId: env.id,
            workspaceContext: { workspacePath: "/tmp/retry-ws" },
          },
        ],
        threadStorageTargets: [],
      },
    ]);
    // Once delivered, a subsequent sync is a no-op.
    expect(watchInterests.syncWatchSetForConnectedHost(host.id)).toBe(false);
  });

  it("delivers both additions and removals that occur between HTTP session open and daemon WebSocket registration", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, harness.hub, {
        id: "host-watch-gap",
        name: "Watch Gap Host",
      });
      const { project } = createProject(harness.db, noopNotifier, {
        name: "gap-project",
        source: { type: "local_path", hostId: host.id, path: "/tmp/gap" },
      });
      const environment = createEnvironment(harness.db, noopNotifier, {
        providerOwnsPath: false,
        projectId: project.id,
        hostId: host.id,
        path: "/tmp/gap-ws",
        status: "ready",
      });

      const openSessionRequest = async (instanceId: string) => {
        const response = await harness.app.request("/internal/session/open", {
          method: "POST",
          headers: {
            authorization: `Bearer ${createTestDaemonHostKey({ hostId: host.id })}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            hostId: host.id,
            instanceId,
            hostName: host.name,
            hasMachineCredential: false,
            platform: "darwin",
            dataDir: "/tmp/host-data",
            localApiPort: null,
            protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
            activeThreads: [],
          }),
        });
        expect(response.status).toBe(201);
        return hostDaemonSessionOpenResponseSchema.parse(await response.json());
      };

      // Case 1: Addition during HTTP/WS gap
      const opened = await openSessionRequest("instance-gap-1");
      expect(opened.watchSet).toEqual({
        generation: 0,
        workspaceTargets: [],
        threadStorageTargets: [],
      });

      const clientSocket = createMockHubSocket();
      harness.deps.watchInterests.subscribe(clientSocket, {
        kind: "environment-detail",
        environmentId: environment.id,
      });

      const daemonSocket = createMockHubSocket();
      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: opened.sessionId,
        socket: daemonSocket,
      });

      expect(parseDaemonFrames(daemonSocket)).toContainEqual({
        type: "watch-set.replace",
        generation: 1,
        workspaceTargets: [
          {
            environmentId: environment.id,
            workspaceContext: { workspacePath: "/tmp/gap-ws" },
          },
        ],
        threadStorageTargets: [],
      });

      // Case 2: Removal during HTTP/WS gap on a fresh-session reconnect
      const secondOpened = await openSessionRequest("instance-gap-2");
      expect(secondOpened.watchSet.workspaceTargets).toHaveLength(1);

      // Client unsubscribes AFTER HTTP session open returned the watch target and BEFORE WS attaches.
      harness.deps.watchInterests.unsubscribe(clientSocket, {
        kind: "environment-detail",
        environmentId: environment.id,
      });

      const secondSocket = createMockHubSocket();
      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: secondOpened.sessionId,
        socket: secondSocket,
      });

      expect(parseDaemonFrames(secondSocket)).toContainEqual({
        type: "watch-set.replace",
        generation: 2,
        workspaceTargets: [],
        threadStorageTargets: [],
      });

      // Late close of the first session does not disturb the fresh second session.
      onDaemonSocketClose(harness.deps, opened.sessionId, 1000, daemonSocket);
      expect(harness.hub.hasDaemonForHost(host.id)).toBe(true);
      expect(harness.hub.getDaemonSessionIdForHost(host.id)).toBe(
        secondOpened.sessionId,
      );
    });
  });

  it("ignores a late close from a superseded socket on the same session without rejecting replacement RPCs", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, harness.hub, {
        id: "host-replace-close",
        name: "Replace Close Host",
      });

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: {
          authorization: `Bearer ${createTestDaemonHostKey({ hostId: host.id })}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-replace-1",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-data",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });
      expect(response.status).toBe(201);
      const opened = hostDaemonSessionOpenResponseSchema.parse(
        await response.json(),
      );

      const originalSocket = createMockHubSocket();
      const replacementSocket = createMockHubSocket();

      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: opened.sessionId,
        socket: originalSocket,
      });
      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: opened.sessionId,
        socket: replacementSocket,
      });

      // Start an RPC on the replacement socket before the original socket's close arrives.
      const rpcPromise = harness.hub.requestHostOnlineRpc({
        hostId: host.id,
        message: {
          type: "host-rpc.request",
          requestId: "req-replace-1",
          command: { type: "host.paths_exist", paths: ["/tmp"] },
        },
        timeoutMs: 5_000,
      });

      // Late close from originalSocket must be ignored.
      onDaemonSocketClose(harness.deps, opened.sessionId, 1006, originalSocket);
      expect(harness.hub.hasDaemonForHost(host.id)).toBe(true);
      expect(
        harness.hub.isActiveDaemonSocket(opened.sessionId, replacementSocket),
      ).toBe(true);

      // Complete the RPC over the still-active replacement socket.
      const disposition = harness.hub.recordHostOnlineRpcResponse({
        message: {
          type: "host-rpc.response",
          requestId: "req-replace-1",
          commandType: "host.paths_exist",
          ok: true,
          result: { existence: { "/tmp": true } },
        },
        sessionId: opened.sessionId,
      });
      expect(disposition).toEqual({ handled: true });
      await expect(rpcPromise).resolves.toMatchObject({
        ok: true,
        requestId: "req-replace-1",
      });
    });
  });

  it("commits all host shared-port mutations atomically before broadcasting even if an early broadcast throws", () => {
    const db = createConnection(":memory:");
    migrate(db);
    const hub = new NotificationHub();
    const sharedPorts = new HostSharedPortCoordinator({ db, hub });

    const enrollOnlineHost = (hostId: string, machineId: string) => {
      const host = upsertHost(db, noopNotifier, {
        id: hostId,
        name: hostId,
        connectMachineId: machineId,
      });
      const session = openSession(db, {
        hostId: host.id,
        instanceId: `inst-${hostId}`,
        hostName: host.name,
        dataDir: `/tmp/${hostId}`,
        protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
        heartbeatIntervalMs: 30_000,
        leaseTimeoutMs: 90_000,
      });
      hub.registerDaemon(session.id, host.id, createMockHubSocket());
      sharedPorts.recordHostConnectCapability({
        hostId: host.id,
        sessionId: session.id,
        hasMachineCredential: true,
      });
      return host;
    };

    const hostA = enrollOnlineHost("shared-port-a", "machine-a");
    const hostB = enrollOnlineHost("shared-port-b", "machine-b");

    const sendSpy = vi
      .spyOn(hub, "sendDaemonMessage")
      .mockImplementationOnce(() => {
        throw new Error("simulated broadcast failure on first host");
      });

    expect(() =>
      sharedPorts.replaceDeclarationsForOwner("owner-1", [
        { hostId: hostA.id, ports: [3000] },
        { hostId: hostB.id, ports: [4000] },
      ]),
    ).toThrow("simulated broadcast failure on first host");
    sendSpy.mockRestore();

    // Both hosts must already reflect the new ports in memory before broadcasts ran.
    expect(sharedPorts.reconcileSharedPortsForHost(hostA.id).ports).toEqual([
      3000,
    ]);
    expect(sharedPorts.reconcileSharedPortsForHost(hostB.id).ports).toEqual([
      4000,
    ]);
  });
});
