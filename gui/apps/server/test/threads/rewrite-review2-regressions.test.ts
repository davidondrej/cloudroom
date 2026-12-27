import {
  createEnvironment,
  createProject,
  createThread,
  events,
  getThread,
  noopNotifier,
  openSession,
  upsertHost,
} from "@cloudroom/db";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@cloudroom/domain";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import { threadConversationOutlineResponseSchema } from "@cloudroom/server-contract";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createMockHubSocket } from "../helpers/mock-hub-socket.js";
import { seedEvent } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("Review 2 route regressions", () => {
  it("invalidates cached conversation outline after history-rewritten even when sequence numbers are reused", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, noopNotifier, {
        name: "outline-host",
      });
      const { project } = createProject(harness.db, noopNotifier, {
        name: "outline-project",
        source: { type: "local_path", hostId: host.id, path: "/tmp/outline" },
      });
      const environment = createEnvironment(harness.db, noopNotifier, {
        providerOwnsPath: false,
        projectId: project.id,
        hostId: host.id,
        path: "/tmp/outline-ws",
        status: "ready",
      });
      const thread = createThread(harness.db, noopNotifier, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });

      const seedSingleTurn = (text: string) => {
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          sequence: 1,
          type: "client/turn/requested",
          scope: threadScope(),
          data: {
            direction: "outbound",
            requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
            input: [{ type: "text", text }],
            target: { kind: "new-turn" },
            execution: {
              model: "gpt-5",
              reasoningLevel: "medium",
              permissionMode: "full",
              serviceTier: "default",
              source: "client/turn/requested",
            },
            initiator: "user",
            senderThreadId: null,
            request: { method: "turn/start", params: {} },
            source: "tell",
          },
        });
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-thread-outline",
          scope: turnScope("turn-1"),
          sequence: 2,
          type: "turn/started",
          data: {},
        });
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-thread-outline",
          scope: turnScope("turn-1"),
          sequence: 3,
          type: "item/completed",
          data: {
            item: {
              type: "agentMessage",
              id: "turn-1-assistant",
              text: `${text} reply`,
            },
          },
        });
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-thread-outline",
          scope: turnScope("turn-1"),
          sequence: 4,
          type: "turn/completed",
          data: { status: "completed" },
        });
      };

      seedSingleTurn("Original prompt");
      const firstResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/conversation-outline`,
      );
      expect(firstResponse.status).toBe(200);
      const firstOutline = threadConversationOutlineResponseSchema.parse(
        await firstResponse.json(),
      );
      expect(firstOutline.items.map((item) => item.preview)).toEqual([
        "Original prompt",
        "Original prompt reply",
      ]);

      // Simulate a history rewind that reuses sequences 1..4 with new content.
      harness.db.delete(events).where(eq(events.threadId, thread.id)).run();
      seedSingleTurn("Rewritten prompt");
      harness.hub.notifyThread(thread.id, ["history-rewritten"]);

      const secondResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/conversation-outline`,
      );
      expect(secondResponse.status).toBe(200);
      const secondOutline = threadConversationOutlineResponseSchema.parse(
        await secondResponse.json(),
      );
      expect(secondOutline.items.map((item) => item.preview)).toEqual([
        "Rewritten prompt",
        "Rewritten prompt reply",
      ]);
    });
  });

  it("revalidates thread parent hierarchy after async execution work to prevent overlapping cycle commits", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, noopNotifier, {
        name: "parent-race-host",
      });
      const session = openSession(harness.db, {
        hostId: host.id,
        instanceId: "parent-race-inst",
        hostName: host.name,
        dataDir: "/tmp/parent-race-host",
        protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
        heartbeatIntervalMs: 30_000,
        leaseTimeoutMs: 90_000,
      });
      harness.hub.registerDaemon(session.id, host.id, createMockHubSocket());
      const { project } = createProject(harness.db, noopNotifier, {
        name: "parent-race-project",
        source: {
          type: "local_path",
          hostId: host.id,
          path: "/tmp/parent-race",
        },
      });
      const environment = createEnvironment(harness.db, noopNotifier, {
        providerOwnsPath: false,
        projectId: project.id,
        hostId: host.id,
        path: "/tmp/parent-race-ws",
        status: "ready",
      });
      const threadA = createThread(harness.db, noopNotifier, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });
      const threadB = createThread(harness.db, noopNotifier, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });

      let markRpcEntered!: () => void;
      const rpcEntered = new Promise<void>((resolve) => {
        markRpcEntered = resolve;
      });
      let releaseRpc!: () => void;
      const rpcGate = new Promise<void>((resolve) => {
        releaseRpc = resolve;
      });

      const rpcSpy = vi
        .spyOn(harness.hub, "requestHostOnlineRpc")
        .mockImplementationOnce(async ({ message }) => {
          markRpcEntered();
          await rpcGate;
          return {
            type: "host-rpc.response",
            requestId: message.requestId,
            commandType: "provider.list_models",
            ok: true,
            result: {
              models: [],
              selectedOnlyModels: [],
            },
          };
        });

      // Thread A requests an async execution override + parentThreadId: threadB.id.
      const patchAPromise = harness.app.request(
        `/api/v1/threads/${threadA.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: null,
            parentThreadId: threadB.id,
          }),
        },
      );

      await rpcEntered;

      // While Thread A is paused in async execution work, Thread B becomes a child of Thread A.
      const patchB = await harness.app.request(
        `/api/v1/threads/${threadB.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parentThreadId: threadA.id }),
        },
      );
      expect(patchB.status).toBe(200);

      releaseRpc();
      const patchA = await patchAPromise;
      rpcSpy.mockRestore();

      expect(patchA.status).toBe(400);
      expect(getThread(harness.db, threadA.id)?.parentThreadId).toBeNull();
      expect(getThread(harness.db, threadB.id)?.parentThreadId).toBe(
        threadA.id,
      );
    });
  });

  it("validates relative file paths and list limits before workspace/thread resolution (400 precedence)", async () => {
    await withTestHarness(async (harness) => {
      const host = upsertHost(harness.db, noopNotifier, {
        name: "precedence-host",
      });
      const { project } = createProject(harness.db, noopNotifier, {
        name: "precedence-project",
        source: {
          type: "local_path",
          hostId: host.id,
          path: "/tmp/precedence",
        },
      });
      const envlessThread = createThread(harness.db, noopNotifier, {
        projectId: project.id,
        environmentId: null,
        providerId: "codex",
      });

      // Invalid path on worktreeFile with no environment -> 400 invalid_path (not 409)
      const worktreeRes = await harness.app.request(
        `/api/v1/threads/${envlessThread.id}/worktree/files/bad%5Cpath.txt`,
      );
      expect(worktreeRes.status).toBe(400);
      await expect(worktreeRes.json()).resolves.toMatchObject({
        code: "invalid_path",
      });

      // Invalid path on storageFile for nonexistent thread -> 400 invalid_path (not 404)
      const storageRes = await harness.app.request(
        "/api/v1/threads/thr_missing/thread-storage/files/bad%5Cpath.txt",
      );
      expect(storageRes.status).toBe(400);
      await expect(storageRes.json()).resolves.toMatchObject({
        code: "invalid_path",
      });

      // Invalid limit on projects.files & projects.paths with nonexistent environmentId -> 400 (not 404)
      const projectFilesRes = await harness.app.request(
        `/api/v1/projects/${project.id}/files?environmentId=env_missing&limit=0`,
      );
      expect(projectFilesRes.status).toBe(400);
      await expect(projectFilesRes.json()).resolves.toMatchObject({
        code: "invalid_request",
      });

      const projectPathsRes = await harness.app.request(
        `/api/v1/projects/${project.id}/paths?environmentId=env_missing&limit=0`,
      );
      expect(projectPathsRes.status).toBe(400);
      await expect(projectPathsRes.json()).resolves.toMatchObject({
        code: "invalid_request",
      });
    });
  });
});
