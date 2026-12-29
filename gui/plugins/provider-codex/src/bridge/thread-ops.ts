import {
  BRIDGE_JSON_RPC_ERRORS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  type InitializeResult,
  type skillsConfigureParamsSchema,
  type threadStartParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { z } from "zod";
import { parseModelsResponse } from "../models.js";
import type { CodexAppServerConnection } from "./app-server-connection.js";
import type { CodexBridgeRequest } from "./bridge-protocol.js";
import {
  ALREADY_ARCHIVED_RE,
  buildCodexErrorData,
  CHILD_REQUEST_TIMEOUT_MS,
  classifyCodexLaunchError,
  EMPTY_ROLLOUT_RENAME_RE,
  ignoredResultSchema,
  NOT_ARCHIVED_RE,
  RENAME_RETRY_DELAYS_MS,
  retryOnCodexError,
  signInCloudroomAccount,
} from "./error-classification.js";
import {
  getCodexProviderHealth,
  getCodexProviderInstallationRun,
  getCodexProviderInstallationStatus,
  getCodexProviderUsage,
} from "./provider-maintenance.js";
import {
  constructThreadSession,
  releaseSession,
  withChildForThread,
  withMaintenanceChild,
  type SessionConstructionRequest,
} from "./session-bootstrap.js";
import { resetStopSignal, type CodexBridgeState } from "./session-state.js";
import {
  handleThreadGoal,
  handleThreadStop,
  handleTurnStart,
  handleTurnSteer,
  rejectWithCodexError,
} from "./turn-lifecycle.js";

type ThreadStartParams = z.infer<typeof threadStartParamsSchema>;
type SkillsConfigureParams = z.infer<typeof skillsConfigureParamsSchema>;

function handleInitialize(state: CodexBridgeState, id: string | number): void {
  const result: InitializeResult = {
    protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
    capabilities: {
      sessionRestore: true,
      threadArchive: true,
      threadRename: true,
      threadGoalClear: true,
      threadGoalSet: true,
      fork: "checkpoint",
      approvalEnforcedBy: "runtime",
      // Protocol contract: 2-tuple [minVersion, maxVersion].
      grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
      steerMode: "inject",
      stopsUnopenedTurns: false,
      skills: { configure: true },
    },
  };
  state.io.sendResult(id, result);
}

async function handleModelList(
  state: CodexBridgeState,
  id: string | number,
  env: Record<string, string> | undefined,
): Promise<void> {
  try {
    const raw = await withMaintenanceChild(state, async (connection) => {
      await signInCloudroomAccount(connection, env);
      return connection.request({
        method: "model/list",
        params: {},
        resultSchema: ignoredResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      });
    });
    state.io.sendResult(id, {
      models: parseModelsResponse(raw),
      selectedOnlyModels: [],
    });
  } catch (err) {
    const classified = classifyCodexLaunchError(err);
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      classified.message,
      buildCodexErrorData(classified),
    );
  }
}

async function handleThreadConstruction(
  state: CodexBridgeState,
  id: string | number,
  params: ThreadStartParams,
  request: SessionConstructionRequest,
): Promise<void> {
  try {
    const constructed = await constructThreadSession(state, {
      threadId: params.threadId,
      cwd: params.cwd,
      options: params.options,
      instructionMode: params.instructionMode,
      ...(params.dynamicTools !== undefined
        ? { dynamicTools: params.dynamicTools }
        : {}),
      request,
    });
    state.io.sendResult(id, {
      providerThreadId: constructed.codexThreadId,
      sessionRestorable: true,
    });
  } catch (err) {
    const classified = classifyCodexLaunchError(err);
    const recovery = state.recordArchivedRefusal(classified.message);
    state.io.sendError(
      id,
      request.kind === "resume" && recovery !== null
        ? BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE
        : BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      classified.message,
      buildCodexErrorData(classified, recovery),
    );
  }
}

async function runMaintenanceRpc(
  state: CodexBridgeState,
  connection: CodexAppServerConnection,
  request: { method: string; params: Record<string, unknown> },
): Promise<void> {
  const sendOnce = (method = request.method): Promise<unknown> =>
    connection.request({
      method,
      params: request.params,
      resultSchema: ignoredResultSchema,
      timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
    });

  if (request.method === "thread/unarchive") {
    const threadId = String(request.params.threadId);
    try {
      await sendOnce();
    } catch (err) {
      // Repair archived DB flag vs active rollout mismatch by archiving first (#1808).
      if (
        !state.archivedRefusals.has(threadId) ||
        !(err instanceof Error) ||
        !NOT_ARCHIVED_RE.test(err.message)
      ) {
        throw err;
      }
      await sendOnce("thread/archive");
      await sendOnce();
    }
    state.archivedRefusals.delete(threadId);
    return;
  }

  if (request.method !== "thread/name/set") {
    await sendOnce();
    return;
  }

  await retryOnCodexError(
    sendOnce,
    EMPTY_ROLLOUT_RENAME_RE,
    RENAME_RETRY_DELAYS_MS,
    (waitMs) => `codex rollout is not ready; retrying rename in ${waitMs}ms.`,
  );
}

async function handleThreadMaintenance(
  state: CodexBridgeState,
  id: string | number,
  params: { threadId: string; providerThreadId: string },
  request: { method: string; params: Record<string, unknown> },
  options?: { releaseAfter?: boolean; alreadyInState?: RegExp },
): Promise<void> {
  const finish = async (): Promise<void> => {
    if (options?.releaseAfter) {
      const session = state.sessions.get(params.threadId);
      if (session) await releaseSession(state, session);
    }
    state.io.sendResult(id, { ok: true });
  };

  try {
    await withChildForThread(state, params.threadId, (connection) =>
      runMaintenanceRpc(state, connection, request),
    );
    await finish();
  } catch (err) {
    if (
      err instanceof Error &&
      options?.alreadyInState?.test(err.message) === true
    ) {
      await finish();
      return;
    }
    if (options?.releaseAfter) {
      // Goal 2: Archive/Discard failed without releasing, so restore the session's stop signal.
      resetStopSignal(state.sessions.get(params.threadId));
    }
    rejectWithCodexError(state, id, err);
  }
}

/** Update every live session concurrently even when one fails (Goal 2). */
async function handleSkillsConfigure(
  state: CodexBridgeState,
  id: string | number,
  params: SkillsConfigureParams,
): Promise<void> {
  const extraRoots = params.roots.map((root) => root.path);
  state.configuredSkillExtraRoots = extraRoots;

  const updates: Array<Promise<unknown>> = [];
  for (const session of state.sessions.values()) {
    if (
      session.closing ||
      session.connection === null ||
      session.connection.exited
    ) {
      continue;
    }
    if (session.connection.pooled) {
      session.rebuildBeforeNextTurnReason =
        "Skill roots changed; the Codex session will reconnect cleanly.";
      continue;
    }
    updates.push(
      session.connection.request({
        method: "skills/extraRoots/set",
        params: { extraRoots },
        resultSchema: ignoredResultSchema,
        timeoutMs: CHILD_REQUEST_TIMEOUT_MS,
      }),
    );
  }

  const results = await Promise.allSettled(updates);
  const firstRejected = results.find(
    (outcome): outcome is PromiseRejectedResult =>
      outcome.status === "rejected",
  );
  if (firstRejected !== undefined) {
    const err: unknown = firstRejected.reason;
    state.io.sendError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  state.io.sendResult(id, { ok: true });
}

export async function dispatchBridgeCommand(
  state: CodexBridgeState,
  request: CodexBridgeRequest,
): Promise<void> {
  switch (request.method) {
    case "initialize":
      handleInitialize(state, request.id);
      return;
    case "model/list":
      await handleModelList(state, request.id, request.params.env);
      return;
    case "provider/health":
      state.io.sendResult(request.id, await getCodexProviderHealth());
      return;
    case "provider/usage":
      state.io.sendResult(request.id, await getCodexProviderUsage());
      return;
    case "provider/installation/status":
      state.io.sendResult(
        request.id,
        await getCodexProviderInstallationStatus(request.params.requirement),
      );
      return;
    case "provider/installation/run":
      state.io.sendResult(
        request.id,
        await getCodexProviderInstallationRun(request.params.action),
      );
      return;
    case "thread/start":
      await handleThreadConstruction(state, request.id, request.params, {
        kind: "start",
        ...(request.params.replacesProviderThreadId !== undefined
          ? {
              replacesProviderThreadId: request.params.replacesProviderThreadId,
            }
          : {}),
      });
      return;
    case "thread/resume":
      await handleThreadConstruction(state, request.id, request.params, {
        kind: "resume",
        providerThreadId: request.params.providerThreadId,
      });
      return;
    case "thread/fork":
      await handleThreadConstruction(state, request.id, request.params, {
        kind: "fork",
        sourceProviderThreadId: request.params.sourceProviderThreadId,
        ...(request.params.sourceProviderCheckpointId !== undefined
          ? {
              sourceProviderCheckpointId:
                request.params.sourceProviderCheckpointId,
            }
          : {}),
        ...(request.params.replacesProviderThreadId !== undefined
          ? {
              replacesProviderThreadId: request.params.replacesProviderThreadId,
            }
          : {}),
      });
      return;
    case "turn/start":
      await handleTurnStart(state, request.id, request.params);
      return;
    case "turn/steer":
      await handleTurnSteer(state, request.id, request.params);
      return;
    case "thread/stop":
      await handleThreadStop(state, request.id, request.params);
      return;
    case "thread/discard":
      await handleThreadMaintenance(
        state,
        request.id,
        request.params,
        {
          method: "thread/archive",
          params: { threadId: request.params.providerThreadId },
        },
        { releaseAfter: true },
      );
      return;
    case "thread/name/set":
      await handleThreadMaintenance(state, request.id, request.params, {
        method: "thread/name/set",
        params: {
          threadId: request.params.providerThreadId,
          name: request.params.title,
        },
      });
      return;
    case "thread/archive":
      await handleThreadMaintenance(
        state,
        request.id,
        request.params,
        {
          method: "thread/archive",
          params: { threadId: request.params.providerThreadId },
        },
        { releaseAfter: true, alreadyInState: ALREADY_ARCHIVED_RE },
      );
      return;
    case "thread/unarchive":
      await handleThreadMaintenance(
        state,
        request.id,
        request.params,
        {
          method: "thread/unarchive",
          params: { threadId: request.params.providerThreadId },
        },
        { alreadyInState: NOT_ARCHIVED_RE },
      );
      return;
    case "thread/goal/clear":
    case "thread/goal/set":
      await handleThreadGoal(state, request);
      return;
    case "skills/configure":
      await handleSkillsConfigure(state, request.id, request.params);
      return;
  }
}
