import {
  THREAD_DELTA_NOTIFICATION_METHOD,
  type ThreadDelta,
} from "@cloudroom/provider-bridge-protocol";
import {
  PROVIDER_TOOL_CALL_CANCELLED_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  experimental_defineProviderBridge,
  type BridgeJsonRpcResponse,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { fileURLToPath } from "node:url";
import type { AcpSkillRoot } from "../session-params.js";
import type { BridgeIoPort } from "./bridge-types.js";
import {
  cancelPendingPermissions,
  type ClientRequestDeps,
} from "./client-requests.js";
import { createModelDiscovery } from "./model-discovery.js";
import { setBridgeTempDir } from "./provider-maintenance.js";
import { createAcpBridgeRouter } from "./request-router.js";
import type { SessionLifecycleDeps } from "./session-lifecycle.js";
import {
  createSessionRegistry,
  type SessionRegistry,
} from "./session-registry.js";
import {
  createDynamicToolSocket,
  type DynamicToolSocket,
} from "./tool-socket.js";
import { runAcpDynamicToolMcpServer } from "./tool-proxy-mcp.js";
import {
  dropQueuedTurnInputs,
  sendEndedBackgroundCommands,
  settleInterruptedPrompt,
  type TurnRunnerDeps,
} from "./turn-runner.js";

interface BridgeNotificationMessage {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

interface BridgeRuntimeRequestMessage {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Record<string, unknown>;
}

// Must remain in bridge.ts so `import.meta.url` launches this entrypoint with `--mcp-stdio`.
function resolveBridgeProcessArgsForMcpServer(): string[] {
  return [...process.execArgv, fileURLToPath(import.meta.url), "--mcp-stdio"];
}

function createAcpBridgeRuntime() {
  const transport = createBridgeIo<
    BridgeNotificationMessage | BridgeRuntimeRequestMessage
  >();
  const pendingRuntimeRequests = new Map<
    number,
    (response: BridgeJsonRpcResponse) => void
  >();
  let nextRuntimeRequestId = 0;
  let configuredSkillRoots: AcpSkillRoot[] | null = null;
  let readableSkillRootPaths: string[] = [];

  const io: BridgeIoPort = {
    sendNotification(method, params) {
      transport.send({ jsonrpc: "2.0", method, params });
    },
    sendResult: transport.sendResult,
    sendError: transport.sendError,
    sendRuntimeRequest(method, params, signal) {
      signal?.throwIfAborted();
      nextRuntimeRequestId += 1;
      const requestId = nextRuntimeRequestId;
      let onAbort: () => void;
      const promise = new Promise<unknown>((resolve, reject) => {
        onAbort = () => {
          pendingRuntimeRequests.delete(requestId);
          io.sendNotification(PROVIDER_TOOL_CALL_CANCELLED_METHOD, {
            requestId,
          });
          reject(new Error("ACP dynamic tool call cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pendingRuntimeRequests.set(requestId, (response) => {
          if ("error" in response) {
            reject(
              new Error(response.error.message ?? "Runtime request failed"),
            );
            return;
          }
          resolve(response.result);
        });
      });
      transport.send({ jsonrpc: "2.0", id: requestId, method, params });
      return promise.finally(() =>
        signal?.removeEventListener("abort", onAbort),
      );
    },
    sendThreadDeltas(threadId, deltas: readonly ThreadDelta[]) {
      if (deltas.length === 0) return;
      io.sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
        threadId,
        deltas: [...deltas],
      });
    },
  };

  const discovery = createModelDiscovery();
  let registry!: SessionRegistry;
  let toolSocket!: DynamicToolSocket;

  const turnRunnerDeps: TurnRunnerDeps = {
    io,
    get registry() {
      return registry;
    },
  };

  registry = createSessionRegistry({
    cancelPendingPermissions,
    dropQueuedTurnInputs: (session, reason) =>
      dropQueuedTurnInputs(io, session, reason),
    settleInterruptedPrompt: (session) =>
      settleInterruptedPrompt(turnRunnerDeps, session),
    sendEndedBackgroundCommands: (session) =>
      sendEndedBackgroundCommands(io, session),
  });

  toolSocket = createDynamicToolSocket({
    io,
    resolveMcpProcessArgs: resolveBridgeProcessArgsForMcpServer,
    issueToolToken: (threadId, generation) =>
      registry.issueToolToken(threadId, generation),
    validateToolToken: (threadId, token) =>
      registry.validateToolToken(threadId, token),
    getLiveSessionForGeneration: (threadId, generation) =>
      registry.getLiveSessionForGeneration(threadId, generation),
  });

  const clientRequestDeps: ClientRequestDeps = {
    io,
    registry,
    getReadableSkillRootPaths: () => readableSkillRootPaths,
  };

  const lifecycleDeps: SessionLifecycleDeps = {
    io,
    registry,
    discovery,
    toolSocket,
    clientRequestDeps,
    turnRunnerDeps,
  };

  const router = createAcpBridgeRouter({
    io,
    registry,
    discovery,
    lifecycleDeps,
    turnRunnerDeps,
    dispatchRuntimeResponse(response) {
      if (typeof response.id !== "number") return false;
      const pending = pendingRuntimeRequests.get(response.id);
      if (!pending) return false;
      pendingRuntimeRequests.delete(response.id);
      pending(response);
      return true;
    },
    getConfiguredSkillRoots: () => configuredSkillRoots,
    configureSkills(roots) {
      readableSkillRootPaths = [
        ...new Set([...readableSkillRootPaths, ...roots.map((r) => r.path)]),
      ];
      configuredSkillRoots = roots.map((root) => ({
        id: root.id,
        skillDirectoryRootPath: root.path,
        skills: root.skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
        })),
      }));
    },
  });

  return {
    handleLine: createBridgeLineHandler({
      handleParsedMessage: router.handleParsedMessage,
    }),
    shutdownOnClose: () => {
      const work = [
        registry.stopAll().then(() => toolSocket.close()),
        discovery.endDiscoveries(),
      ];
      void Promise.allSettled(work).finally(() => {
        process.exit(0);
      });
    },
    // Runtime stops the bridge with SIGTERM; exiting cleanly preserves temp-dir cleanup.
    shutdownOnSigterm: () => {
      void discovery.endDiscoveries().finally(() => {
        process.exit(0);
      });
    },
  };
}

const defaultBridge = createAcpBridgeRuntime();

export const handleLine = defaultBridge.handleLine;

if (process.argv.includes("--mcp-stdio")) {
  runAcpDynamicToolMcpServer();
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start: (context) => setBridgeTempDir(context.tempDir),
  onClose: defaultBridge.shutdownOnClose,
  onSigterm: defaultBridge.shutdownOnSigterm,
});
