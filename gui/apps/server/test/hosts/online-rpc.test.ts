import {
  hostDaemonOnlineRpcResponseMessageSchema,
  hostDaemonServerWsMessageSchema,
  type HostDaemonOnlineRpcRequestMessage,
  type HostDaemonOnlineRpcResult,
} from "@cloudroom/host-daemon-contract";
import { hostDaemonSessions, updateHost } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import {
  callHostOnlineRpc,
  callHostRetryableOnlineRpc,
  callHostRetryableOnlineRpcForWork,
} from "../../src/services/hosts/online-rpc.js";
import {
  HostOnlineRpcCancelledError,
  type NotificationHub,
} from "../../src/ws/hub.js";
import {
  feedRawDaemonWebSocketMessage,
  type TestDaemonWebSocket,
} from "../helpers/daemon-ws.js";
import { TRANSPORT_TEST_BRIDGE_LAUNCH } from "../helpers/provider-registry.js";
import { seedHostSession, seedSession } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

type TestHostRpcSocket = TestDaemonWebSocket;

interface DaemonSocketCloseRecord {
  code: number | undefined;
  reason: string | undefined;
}

interface DropThenReplaceSocketArgs {
  hostId: string;
  hub: NotificationHub;
  requests: HostDaemonOnlineRpcRequestMessage[];
  sessionId: string;
  successResult: HostDaemonOnlineRpcResult;
}

function parseHostRpcRequest(data: string): HostDaemonOnlineRpcRequestMessage {
  const message = hostDaemonServerWsMessageSchema.parse(JSON.parse(data));
  if (message.type !== "host-rpc.request") {
    throw new Error(`Expected host-rpc.request, got ${message.type}`);
  }
  return message;
}

const EMPTY_MODELS = { models: [], selectedOnlyModels: [] };

function listModels(harness: TestAppHarness, hostId: string, timeoutMs: number) {
  return callHostRetryableOnlineRpc(harness.deps, {
    hostId,
    timeoutMs,
    command: {
      type: "provider.list_models",
      env: {},
      providerId: "codex",
      bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
    },
  });
}

function replyOk(
  harness: TestAppHarness,
  sessionId: string,
  request: HostDaemonOnlineRpcRequestMessage,
) {
  return harness.hub.recordHostOnlineRpcResponse({
    sessionId,
    message: hostDaemonOnlineRpcResponseMessageSchema.parse({
      type: "host-rpc.response",
      requestId: request.requestId,
      commandType: request.command.type,
      ok: true,
      result: EMPTY_MODELS,
    }),
  });
}

function registerDropThenReplaceSocket(args: DropThenReplaceSocketArgs): void {
  const retrySocket: TestHostRpcSocket = {
    close() {},
    send(data) {
      const request = parseHostRpcRequest(data);
      args.requests.push(request);
      args.hub.recordHostOnlineRpcResponse({
        sessionId: args.sessionId,
        message: hostDaemonOnlineRpcResponseMessageSchema.parse({
          type: "host-rpc.response",
          requestId: request.requestId,
          commandType: request.command.type,
          ok: true,
          result: args.successResult,
        }),
      });
    },
  };
  const droppedSocket: TestHostRpcSocket = {
    close() {},
    send(data) {
      args.requests.push(parseHostRpcRequest(data));
      args.hub.unregisterDaemon(args.sessionId);
      args.hub.registerDaemon(args.sessionId, args.hostId, retrySocket);
    },
  };
  args.hub.unregisterDaemon(args.sessionId);
  args.hub.registerDaemon(args.sessionId, args.hostId, droppedSocket);
}

describe("host online RPC retry semantics", () => {
  it("classifies suspended hosts before sending read-only RPCs", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-online-rpc-suspended-read",
      });
      updateHost(harness.db, harness.hub, host.id, {
        phase: "suspended",
        suspendedAt: 123,
      });
      const request = vi.spyOn(harness.hub, "requestHostOnlineRpc");

      await expect(
        callHostRetryableOnlineRpc(harness.deps, {
          hostId: host.id,
          timeoutMs: 1_000,
          command: {
            type: "provider.list_models",
            env: {},
            providerId: "codex",
            bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
          },
        }),
      ).rejects.toMatchObject({
        status: 502,
        body: {
          code: "host_unavailable",
          message: "Host is suspended",
          details: {
            reason: "suspended",
            hostStatus: "disconnected",
            suspendedAt: 123,
            destroyedAt: null,
          },
          retryable: false,
        },
      });
      expect(request).not.toHaveBeenCalled();
    });
  });

  // A daemon silent past its lease has dropped the socket the server still holds.
  // Waiting commands leave in order, so a cancel never overtakes its command (#2171).
  it.each([{ speaks: true }, { speaks: false }])(
    "sends retryable RPCs to a socket with a stale lease in order, once the daemon speaks (speaks: $speaks)",
    async ({ speaks }) => {
      await withTestHarness(async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-online-rpc-stale-lease-live-socket",
        });
        const requests: HostDaemonOnlineRpcRequestMessage[] = [];
        harness.hub.unregisterDaemon(session.id);
        const socket: TestHostRpcSocket = {
          close() {},
          send(data) {
            const request = parseHostRpcRequest(data);
            requests.push(request);
            harness.hub.recordHostOnlineRpcResponse({
              sessionId: session.id,
              message: hostDaemonOnlineRpcResponseMessageSchema.parse({
                type: "host-rpc.response",
                requestId: request.requestId,
                commandType: request.command.type,
                ok: true,
                result: { models: [], selectedOnlyModels: [] },
              }),
            });
          },
        };
        harness.hub.registerDaemon(session.id, host.id, socket);
        harness.db
          .update(hostDaemonSessions)
          .set({ leaseExpiresAt: Date.now() - 1000 })
          .where(eq(hostDaemonSessions.id, session.id))
          .run();
        if (speaks) {
          setTimeout(() => {
            harness.db
              .update(hostDaemonSessions)
              .set({ leaseExpiresAt: Date.now() + 30_000 })
              .where(eq(hostDaemonSessions.id, session.id))
              .run();
          }, 600);
        }

        const listModels = (providerId: string) =>
          callHostRetryableOnlineRpc(harness.deps, {
            hostId: host.id,
            timeoutMs: speaks ? 4_000 : 1_000,
            command: {
              type: "provider.list_models",
              env: {},
              providerId,
              bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
            },
          });
        const result = listModels("codex");
        if (speaks) {
          // Polls out of phase with the first, so it sees the lease first.
          await new Promise((resolve) => setTimeout(resolve, 200));
          const empty = { models: [], selectedOnlyModels: [] };
          await expect(
            Promise.all([result, listModels("claude-code")]),
          ).resolves.toEqual([empty, empty]);
        } else {
          await expect(result).rejects.toMatchObject({
            status: 502,
            body: {
              code: "host_unavailable",
              message: expect.stringContaining("Nothing was sent to it"),
            },
          });
        }

        const updatedSession = harness.db
          .select()
          .from(hostDaemonSessions)
          .where(eq(hostDaemonSessions.id, session.id))
          .get();
        expect(updatedSession?.status).toBe("active");
        expect(
          requests.map((request) =>
            request.command.type === "provider.list_models"
              ? request.command.providerId
              : request.command.type,
          ),
        ).toEqual(speaks ? ["codex", "claude-code"] : []);
      });
    },
  );

  it("waits briefly for retryable work when the session is active before the daemon websocket registers", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-registration-race",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      harness.hub.unregisterDaemon(session.id);

      setTimeout(() => {
        const socket: TestHostRpcSocket = {
          close() {},
          send(data) {
            const request = parseHostRpcRequest(data);
            requests.push(request);
            harness.hub.recordHostOnlineRpcResponse({
              sessionId: session.id,
              message: hostDaemonOnlineRpcResponseMessageSchema.parse({
                type: "host-rpc.response",
                requestId: request.requestId,
                commandType: request.command.type,
                ok: true,
                result: { models: [], selectedOnlyModels: [] },
              }),
            });
          },
        };
        harness.hub.registerDaemon(session.id, host.id, socket);
      }, 10);

      await expect(
        callHostRetryableOnlineRpcForWork(harness.deps, {
          hostId: host.id,
          timeoutMs: 1_000,
          command: {
            type: "provider.list_models",
            env: {},
            providerId: "codex",
            bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
          },
        }),
      ).resolves.toEqual({ models: [], selectedOnlyModels: [] });
      expect(requests.map((request) => request.command.type)).toEqual([
        "provider.list_models",
      ]);
    });
  });

  it("retries admitted work when the current websocket session disappears", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-read-retry",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      registerDropThenReplaceSocket({
        hostId: host.id,
        hub: harness.hub,
        requests,
        sessionId: session.id,
        successResult: { models: [], selectedOnlyModels: [] },
      });

      await expect(
        callHostRetryableOnlineRpcForWork(harness.deps, {
          hostId: host.id,
          timeoutMs: 1_000,
          command: {
            type: "provider.list_models",
            env: {},
            providerId: "codex",
            bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
          },
        }),
      ).resolves.toEqual({ models: [], selectedOnlyModels: [] });
      expect(requests.map((request) => request.command.type)).toEqual([
        "provider.list_models",
        "provider.list_models",
      ]);
    });
  });

  it("retries a timed-out read and still takes the first send's late reply (#2915)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-timeout-retry",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send(data) {
          requests.push(parseHostRpcRequest(data));
        },
      });

      vi.useFakeTimers();
      try {
        const result = expect(
          listModels(harness, host.id, 10),
        ).resolves.toEqual(EMPTY_MODELS);
        await vi.advanceTimersByTimeAsync(6);
        expect(requests).toHaveLength(2);
        // The busy host answers the first send only now, after the retry.
        expect(replyOk(harness, session.id, requests[0]!)).toEqual({
          handled: true,
        });
        await result;
      } finally {
        vi.useRealTimers();
      }
      expect(requests[0]?.requestId).not.toBe(requests[1]?.requestId);
    });
  });

  it.each([{ firstFails: true }, { firstFails: false }])(
    "only a successful late first reply can win, and its listener ends with the call (first fails: $firstFails, #2915)",
    async ({ firstFails }) => {
      await withTestHarness(async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-online-rpc-late-first-reply",
        });
        const requests: HostDaemonOnlineRpcRequestMessage[] = [];
        harness.hub.registerDaemon(session.id, host.id, {
          close() {},
          send(data) {
            requests.push(parseHostRpcRequest(data));
          },
        });

        vi.useFakeTimers();
        try {
          const result = expect(
            listModels(harness, host.id, 10),
          ).resolves.toEqual(EMPTY_MODELS);
          await vi.advanceTimersByTimeAsync(6);
          const [first, retry] = requests;
          const replyFirstError = () =>
            harness.hub.recordHostOnlineRpcResponse({
              sessionId: session.id,
              message: {
                type: "host-rpc.response",
                requestId: first!.requestId,
                commandType: first!.command.type,
                ok: false,
                errorCode: "test_late_error",
                errorMessage: "late failure",
              },
            });
          if (firstFails) {
            expect(replyFirstError()).toEqual({ handled: true });
            await vi.advanceTimersByTimeAsync(0);
          }
          replyOk(harness, session.id, retry!);
          await result;
          if (!firstFails) {
            expect(replyFirstError()).toEqual({
              handled: false,
              reason: "stale",
            });
          }
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );

  it("stays cancelled when the first send's reply arrives after an abort (#2915)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-abort-queued-retry",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send(data) {
          requests.push(parseHostRpcRequest(data));
        },
      });
      const setLease = (offsetMs: number) =>
        harness.db
          .update(hostDaemonSessions)
          .set({ leaseExpiresAt: Date.now() + offsetMs })
          .where(eq(hostDaemonSessions.id, session.id))
          .run();
      const abort = new AbortController();

      vi.useFakeTimers();
      try {
        const result = expect(
          callHostRetryableOnlineRpc(harness.deps, {
            hostId: host.id,
            timeoutMs: 1_000,
            signal: abort.signal,
            command: {
              type: "provider.list_models",
              env: {},
              providerId: "codex",
              bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
            },
          }),
        ).rejects.toBeInstanceOf(HostOnlineRpcCancelledError);
        await vi.advanceTimersByTimeAsync(0);
        setLease(-1);
        // The retry waits in the queue for the silent daemon.
        await vi.advanceTimersByTimeAsync(600);
        abort.abort();
        setLease(30_000);
        expect(replyOk(harness, session.id, requests[0]!)).toEqual({
          handled: false,
          reason: "stale",
        });
        await result;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([{ replies: true }, { replies: false }])(
    "while the retry waits for a silent daemon, takes the first send's reply or fails as before (replies: $replies, #2915)",
    async ({ replies }) => {
      await withTestHarness(async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-online-rpc-queued-retry",
        });
        const requests: HostDaemonOnlineRpcRequestMessage[] = [];
        harness.hub.registerDaemon(session.id, host.id, {
          close() {},
          send(data) {
            requests.push(parseHostRpcRequest(data));
          },
        });
        const setLease = (offsetMs: number) =>
          harness.db
            .update(hostDaemonSessions)
            .set({ leaseExpiresAt: Date.now() + offsetMs })
            .where(eq(hostDaemonSessions.id, session.id))
            .run();

        vi.useFakeTimers();
        try {
          const result = listModels(harness, host.id, 1_000);
          const outcome = replies
            ? expect(result).resolves.toEqual(EMPTY_MODELS)
            : expect(result).rejects.toMatchObject({
                status: 502,
                body: { code: "host_unavailable" },
              });
          await vi.advanceTimersByTimeAsync(0);
          setLease(-1);
          // Past half the budget the retry waits in the queue for the daemon.
          await vi.advanceTimersByTimeAsync(600);
          expect(requests).toHaveLength(1);
          if (replies) {
            setLease(30_000);
            expect(replyOk(harness, session.id, requests[0]!)).toEqual({
              handled: true,
            });
          } else {
            await vi.advanceTimersByTimeAsync(1_000);
          }
          await outcome;
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );

  it("sends a queued retry to a daemon that reconnected, as before (#2915)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-retry-reconnect",
      });
      harness.hub.registerDaemon(session.id, host.id, {
        close() {},
        send() {
          // The daemon goes silent after the first send.
          harness.db
            .update(hostDaemonSessions)
            .set({ leaseExpiresAt: Date.now() - 1 })
            .where(eq(hostDaemonSessions.id, session.id))
            .run();
        },
      });

      const result = expect(
        listModels(harness, host.id, 1_000),
      ).resolves.toEqual(EMPTY_MODELS);
      await new Promise((resolve) => setTimeout(resolve, 600));
      harness.hub.unregisterDaemon(session.id);
      const replacement = seedSession(harness.deps, host.id);
      const retried: HostDaemonOnlineRpcRequestMessage[] = [];
      harness.hub.registerDaemon(replacement.id, host.id, {
        close() {},
        send(data) {
          const request = parseHostRpcRequest(data);
          retried.push(request);
          replyOk(harness, replacement.id, request);
        },
      });

      await result;
      expect(retried).toHaveLength(1);
    });
  });

  it.each([{ replies: true }, { replies: false }])(
    "keeps waiting for the first send when the retry's write throws (replies: $replies, #2915)",
    async ({ replies }) => {
      await withTestHarness(async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-online-rpc-retry-write-throws",
        });
        const requests: HostDaemonOnlineRpcRequestMessage[] = [];
        harness.hub.registerDaemon(session.id, host.id, {
          close() {},
          send(data) {
            requests.push(parseHostRpcRequest(data));
            if (requests.length === 2) throw new Error("socket write failed");
          },
        });

        vi.useFakeTimers();
        try {
          const result = listModels(harness, host.id, 10);
          const outcome = replies
            ? expect(result).resolves.toEqual(EMPTY_MODELS)
            : expect(result).rejects.toThrow("socket write failed");
          await vi.advanceTimersByTimeAsync(6);
          expect(requests).toHaveLength(2);
          if (replies) replyOk(harness, session.id, requests[0]!);
          else await vi.advanceTimersByTimeAsync(10);
          await outcome;
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );

  it("does not retry ordinary online RPCs when the response times out", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-timeout-no-retry",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      const socket: TestHostRpcSocket = {
        close() {},
        send(data) {
          requests.push(parseHostRpcRequest(data));
        },
      };
      harness.hub.registerDaemon(session.id, host.id, socket);

      vi.useFakeTimers();
      try {
        const result = expect(
          callHostOnlineRpc(harness.deps, {
            hostId: host.id,
            timeoutMs: 10,
            command: {
              type: "provider.list_models",
              env: {},
              providerId: "codex",
              bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
            },
          }),
        ).rejects.toMatchObject({
          status: 504,
          body: { code: "command_timeout" },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10);
        await result;
      } finally {
        vi.useRealTimers();
      }

      expect(requests).toHaveLength(1);
    });
  });

  it("spends one timeout budget across both response attempts", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-timeout-budget",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      const socket: TestHostRpcSocket = {
        close() {},
        send(data) {
          requests.push(parseHostRpcRequest(data));
        },
      };
      harness.hub.registerDaemon(session.id, host.id, socket);

      vi.useFakeTimers();
      try {
        let outcome:
          "pending" | "resolved" | "command_timeout" | "other_error" =
          "pending";
        void callHostRetryableOnlineRpc(harness.deps, {
          hostId: host.id,
          timeoutMs: 10,
          command: {
            type: "provider.list_models",
            env: {},
            providerId: "codex",
            bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
          },
        }).then(
          () => {
            outcome = "resolved";
          },
          (error) => {
            outcome =
              error instanceof ApiError &&
              error.status === 504 &&
              error.body.code === "command_timeout"
                ? "command_timeout"
                : "other_error";
          },
        );

        await vi.advanceTimersByTimeAsync(0);
        expect(requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(4);
        expect(requests).toHaveLength(1);
        expect(outcome).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(requests).toHaveLength(2);
        expect(outcome).toBe("pending");
        await vi.advanceTimersByTimeAsync(4);
        expect(outcome).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toBe("command_timeout");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does not retry non-retry host RPC calls after websocket unavailability", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-no-retry",
      });
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      registerDropThenReplaceSocket({
        hostId: host.id,
        hub: harness.hub,
        requests,
        sessionId: session.id,
        successResult: { models: [], selectedOnlyModels: [] },
      });

      try {
        await callHostOnlineRpc(harness.deps, {
          hostId: host.id,
          timeoutMs: 1_000,
          command: {
            type: "provider.list_models",
            env: {},
            providerId: "codex",
            bridgeLaunch: TRANSPORT_TEST_BRIDGE_LAUNCH,
          },
        });
        throw new Error("Expected host RPC to fail");
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        expect(error.status).toBe(502);
        expect(error.body.code).toBe("host_unavailable");
      }
      expect(requests.map((request) => request.command.type)).toEqual([
        "provider.list_models",
      ]);
    });
  });

  it("rejects malformed host RPC responses at the daemon websocket boundary without resolving the waiter", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-boundary-rejects-malformed-response",
      });
      const filePath = "/tmp/report.html";
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      const closes: DaemonSocketCloseRecord[] = [];
      const socket: TestHostRpcSocket = {
        close(code, reason) {
          closes.push({ code, reason });
        },
        send(data) {
          const request = parseHostRpcRequest(data);
          requests.push(request);
          feedRawDaemonWebSocketMessage({
            harness,
            hostId: host.id,
            sessionId: session.id,
            socket,
            rawMessage: {
              type: "host-rpc.response",
              requestId: request.requestId,
              commandType: "host.file_metadata",
              ok: true,
              result: {
                path: filePath,
                content: "<!doctype html>",
                contentEncoding: "utf8",
                mimeType: "text/html",
                sizeBytes: 15,
                sha256: "0".repeat(64),
              },
            },
          });
        },
      };
      harness.hub.unregisterDaemon(session.id);
      harness.hub.registerDaemon(session.id, host.id, socket);

      try {
        await callHostOnlineRpc(harness.deps, {
          hostId: host.id,
          timeoutMs: 25,
          command: {
            type: "host.file_metadata",
            path: filePath,
          },
        });
        throw new Error("Expected malformed daemon response to time out");
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        expect(error.status).toBe(504);
        expect(error.body.code).toBe("command_timeout");
      }

      expect(requests.map((request) => request.command)).toEqual([
        {
          type: "host.file_metadata",
          path: filePath,
        },
      ]);
      expect(closes).toEqual([{ code: 1008, reason: "invalid-message" }]);
    });
  });

  it("rejects schema-valid host RPC responses whose commandType does not match the pending request", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-online-rpc-rejects-pending-command-type-mismatch",
      });
      const filePath = "/tmp/report.html";
      const requests: HostDaemonOnlineRpcRequestMessage[] = [];
      const closes: DaemonSocketCloseRecord[] = [];
      const socket: TestHostRpcSocket = {
        close(code, reason) {
          closes.push({ code, reason });
        },
        send(data) {
          const request = parseHostRpcRequest(data);
          requests.push(request);
          feedRawDaemonWebSocketMessage({
            harness,
            hostId: host.id,
            sessionId: session.id,
            socket,
            rawMessage: {
              type: "host-rpc.response",
              requestId: request.requestId,
              commandType: "host.read_file",
              ok: true,
              result: {
                path: filePath,
                content: "<!doctype html>",
                contentEncoding: "utf8",
                mimeType: "text/html",
                modifiedAtMs: 1234,
                sizeBytes: 15,
                sha256: "0".repeat(64),
              },
            },
          });
        },
      };
      harness.hub.unregisterDaemon(session.id);
      harness.hub.registerDaemon(session.id, host.id, socket);

      try {
        await callHostOnlineRpc(harness.deps, {
          hostId: host.id,
          timeoutMs: 1_000,
          command: {
            type: "host.file_metadata",
            path: filePath,
          },
        });
        throw new Error("Expected mismatched host RPC response to fail");
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        expect(error.status).toBe(500);
        expect(error.body.code).toBe("command_result_type_mismatch");
        expect(error.body.message).toContain(
          "completed with unexpected type host.read_file",
        );
      }

      expect(requests.map((request) => request.command)).toEqual([
        {
          type: "host.file_metadata",
          path: filePath,
        },
      ]);
      expect(closes).toEqual([]);
    });
  });
});
