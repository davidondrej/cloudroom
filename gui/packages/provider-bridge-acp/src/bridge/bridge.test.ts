import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStandaloneBuiltinCompactCommandInput } from "@cloudroom/domain";
import type {
  AvailableModel,
  DynamicTool,
  ReasoningLevel,
} from "@cloudroom/domain";
import {
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_NOTIFICATION_METHOD,
} from "@cloudroom/provider-bridge-protocol";
import {
  assembleCapturedThreadEvents,
  captureBridgeJsonRpcOutput,
} from "@cloudroom/provider-bridge-protocol/testing";
import type {
  BridgeJsonRpcOutputMessage,
  CapturedBridgeJsonRpcOutput,
} from "@cloudroom/provider-bridge-protocol/testing";

import { experimental_providerBridge, handleLine } from "./bridge.js";
import { ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE } from "../bridge-protocol.js";
import { ACP_BRIDGE_MCP_SERVER_NAME } from "./tool-proxy-mcp.js";

const FAKE_AGENT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fake-acp-agent.mjs",
);

let output: CapturedBridgeJsonRpcOutput;
let workspaceDir: string;
let nextThreadSerial = 0;
const startedProviderThreadIds: string[] = [];
let nextRequestId = 1;
const realSetTimeout = setTimeout;

function requestId(): number {
  nextRequestId += 1;
  return nextRequestId;
}

function sendRequest(method: string, params: object): number {
  const id = requestId();
  handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return id;
}

async function waitFor<T>(
  resolveValue: () => T | undefined,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = resolveValue();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
  }
}

async function waitForFileWithRealTimer(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(path)) {
      return;
    }
    await new Promise((resolveTick) => realSetTimeout(resolveTick, 20));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function findResponse(id: number): BridgeJsonRpcOutputMessage | undefined {
  return output.messages.find((message) => message.id === id);
}

async function waitForResponse(
  id: number,
): Promise<BridgeJsonRpcOutputMessage> {
  return waitFor(() => findResponse(id), `response ${id}`);
}

function notifications(method: string): BridgeJsonRpcOutputMessage[] {
  return output.messages.filter((message) => message.method === method);
}

function threadEvents(): Record<string, unknown>[] {
  return assembleCapturedThreadEvents(
    output.messages,
    "acp",
  ) as unknown as Record<string, unknown>[];
}

function emittedDeltaKinds(): string[] {
  return notifications(THREAD_DELTA_NOTIFICATION_METHOD).flatMap((message) => {
    const params = message.params as
      | { deltas?: { kind?: string }[] }
      | undefined;
    return (params?.deltas ?? []).map((delta) => delta.kind ?? "");
  });
}

function threadEventsOfType(type: string): Record<string, unknown>[] {
  return threadEvents().filter((event) => event.type === type);
}

const roomThreadIdByProviderThreadId = new Map<string, string>();
const permissionModeByProviderThreadId = new Map<
  string,
  "accept-edits" | "full"
>();

function roomThreadIdFor(providerThreadId: string): string {
  const recorded = roomThreadIdByProviderThreadId.get(providerThreadId);
  if (recorded !== undefined) {
    return recorded;
  }
  for (const message of notifications("thread/identity")) {
    const params = message.params;
    if (
      typeof params === "object" &&
      params !== null &&
      !Array.isArray(params) &&
      params.providerThreadId === providerThreadId &&
      typeof params.threadId === "string"
    ) {
      return params.threadId;
    }
  }
  throw new Error(`No bb thread id recorded for ${providerThreadId}`);
}

const CLIENT_REQUEST_ID = "creq_abcdefghjk";

function executionOptions(args: {
  permissionMode?: "accept-edits" | "full";
  permissionEscalation?: "ask" | "deny" | null;
  envVars?: Record<string, string>;
  instructions?: string;
  model?: string;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: "default" | "fast";
  providerOptions?: Record<string, unknown>;
}): Record<string, unknown> {
  const permissionMode = args.permissionMode ?? "full";
  return {
    ...(permissionMode === "full"
      ? {
          permissionMode: "full",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        }
      : {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: args.permissionEscalation ?? "ask",
        }),
    ...(args.envVars ? { envVars: args.envVars } : {}),
    ...(args.instructions ? { instructions: args.instructions } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.reasoningLevel ? { reasoningLevel: args.reasoningLevel } : {}),
    ...(args.serviceTier ? { serviceTier: args.serviceTier } : {}),
    ...(args.providerOptions ? { providerOptions: args.providerOptions } : {}),
  };
}

interface AgentLaunchArgs {
  dialectId?: string;
  parameterizedModelPicker?: boolean;
  agent?: { command: string; args: string[] };
  envVars?: Record<string, string>;
  modelListArgs?: string[];
  selectFlag?: string;
  primaryModels?: string[];
  reasoningProbePriorityModelIds?: string[];
  modelPickerPrimaryModels?: string[];
  reasoningCli?: {
    flag: string;
    supportedLevels: ReasoningLevel[];
    levelValues?: Partial<Record<ReasoningLevel, string>>;
    defaultLevel?: ReasoningLevel;
  };
  nativeReasoning?: {
    configId: string;
    supportedLevels: ReasoningLevel[];
    levelValues?: Partial<Record<ReasoningLevel, string>>;
    defaultLevel?: ReasoningLevel;
  };
  permissionCli?: {
    full?: string[];
    workspaceWrite?: string[];
    readonly?: string[];
    insertAfterArgs?: number;
  };
  permissionEnv?: {
    full?: Record<string, string>;
    workspaceWrite?: Record<string, string>;
  };
}

function acpLaunchSpec(args: AgentLaunchArgs): Record<string, unknown> {
  const agent = args.agent ?? {
    command: process.execPath,
    args: [FAKE_AGENT_PATH],
  };
  return {
    displayName: "Fake ACP",
    command: agent.command,
    args: agent.args,
    env: args.envVars ?? {},
    ...(args.modelListArgs
      ? {
          modelCli: {
            listArgs: [...agent.args, ...args.modelListArgs],
            ...(args.selectFlag ? { selectFlag: args.selectFlag } : {}),
            primaryModels: args.primaryModels ?? [],
          },
        }
      : {}),
    ...(args.reasoningCli ? { reasoningCli: args.reasoningCli } : {}),
    ...(args.nativeReasoning ? { nativeReasoning: args.nativeReasoning } : {}),
    ...(args.permissionCli ? { permissionCli: args.permissionCli } : {}),
    ...(args.permissionEnv ? { permissionEnv: args.permissionEnv } : {}),
  };
}

interface StartThreadArgs extends AgentLaunchArgs {
  providerId?: string;
  permissionMode?: "accept-edits" | "full";
  permissionEscalation?: "ask" | "deny" | null;
  instructions?: string;
  dynamicTools?: DynamicTool[];
  model?: string;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: "default" | "fast";
  additionalWorkspaceWriteRoots?: string[];
}

async function startThread(args?: StartThreadArgs): Promise<{
  bbThreadId: string;
  providerThreadId: string;
}> {
  nextThreadSerial += 1;
  const roomThreadId = `thread-${nextThreadSerial}`;
  const id = sendRequest("thread/start", {
    threadId: roomThreadId,
    cwd: workspaceDir,
    instructionMode: "append",
    options: executionOptions({
      ...args,
      providerOptions: {
        ...(args?.dialectId ? { acpDialect: args.dialectId } : {}),
        ...(args?.providerId ? { acpProviderId: args.providerId } : {}),
        ...(args?.parameterizedModelPicker === true
          ? { parameterizedModelPicker: true }
          : {}),
        ...(args?.reasoningProbePriorityModelIds
          ? {
              reasoningProbePriorityModelIds:
                args.reasoningProbePriorityModelIds,
            }
          : {}),
        ...(args?.modelPickerPrimaryModels
          ? { primaryModels: args.modelPickerPrimaryModels }
          : {}),
        acpLaunchSpec: acpLaunchSpec(args ?? {}),
        ...(args?.additionalWorkspaceWriteRoots
          ? {
              additionalWorkspaceWriteRoots: args.additionalWorkspaceWriteRoots,
            }
          : {}),
      },
    }),
    ...(args?.dynamicTools ? { dynamicTools: args.dynamicTools } : {}),
  });
  const response = await waitForResponse(id);
  if (response.error) {
    throw new Error(`thread/start failed: ${response.error.message}`);
  }
  const result = response.result;
  if (
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    typeof result.providerThreadId !== "string"
  ) {
    throw new Error("thread/start did not return a providerThreadId");
  }
  startedProviderThreadIds.push(result.providerThreadId);
  roomThreadIdByProviderThreadId.set(result.providerThreadId, roomThreadId);
  permissionModeByProviderThreadId.set(
    result.providerThreadId,
    args?.permissionMode ?? "full",
  );
  return {
    bbThreadId: roomThreadId,
    providerThreadId: result.providerThreadId,
  };
}

async function stopThread(providerThreadId: string): Promise<void> {
  const id = sendRequest("thread/stop", {
    threadId: roomThreadIdFor(providerThreadId),
    providerThreadId,
    intent: "interrupt",
    activeTurnId: null,
  });
  await waitForResponse(id);
}

async function startThreadResponse(
  envVars: Record<string, string>,
  model?: string,
): Promise<BridgeJsonRpcOutputMessage> {
  nextThreadSerial += 1;
  const id = sendRequest("thread/start", {
    threadId: `thread-${nextThreadSerial}`,
    cwd: workspaceDir,
    instructionMode: "append",
    options: executionOptions({
      ...(model === undefined ? {} : { model }),
      providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
    }),
  });
  return waitForResponse(id);
}

function providerThreadIdOf(response: BridgeJsonRpcOutputMessage): string {
  const result = response.result;
  if (
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    typeof result.providerThreadId !== "string"
  ) {
    throw new Error(
      `construction response carries no providerThreadId: ${JSON.stringify(response)}`,
    );
  }
  return result.providerThreadId;
}

function messagesForThread(threadId: string): BridgeJsonRpcOutputMessage[] {
  return output.messages.filter((message) => {
    const params = message.params;
    return (
      typeof params === "object" &&
      params !== null &&
      !Array.isArray(params) &&
      params.threadId === threadId
    );
  });
}

function deltaKindsOf(message: BridgeJsonRpcOutputMessage): string[] {
  if (message.method !== THREAD_DELTA_NOTIFICATION_METHOD) {
    return [];
  }
  const params = message.params as { deltas?: { kind?: string }[] } | undefined;
  return (params?.deltas ?? []).map((delta) => delta.kind ?? "");
}

function contextWindowDeltasFor(
  threadId: string,
): { used?: unknown; size?: unknown }[] {
  return messagesForThread(threadId).flatMap((message) => {
    if (message.method !== THREAD_DELTA_NOTIFICATION_METHOD) {
      return [];
    }
    const params = message.params as
      | { deltas?: { kind?: string; used?: unknown; size?: unknown }[] }
      | undefined;
    return (params?.deltas ?? [])
      .filter((delta) => delta.kind === "contextWindow")
      .map((delta) => ({ used: delta.used, size: delta.size }));
  });
}

function sendModelList(
  args: AgentLaunchArgs & {
    cwd?: string;
    modelLines?: string;
    fresh?: boolean;
  } = {},
): number {
  const { cwd, modelLines, fresh, ...launch } = args;
  return sendRequest("model/list", {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(fresh ? { fresh: true } : {}),
    providerOptions: {
      ...(launch.dialectId ? { acpDialect: launch.dialectId } : {}),
      ...(launch.parameterizedModelPicker === true
        ? { parameterizedModelPicker: true }
        : {}),
      ...(launch.reasoningProbePriorityModelIds
        ? {
            reasoningProbePriorityModelIds:
              launch.reasoningProbePriorityModelIds,
          }
        : {}),
      ...(launch.modelPickerPrimaryModels
        ? { primaryModels: launch.modelPickerPrimaryModels }
        : {}),
      acpLaunchSpec: acpLaunchSpec(
        modelLines === undefined
          ? launch
          : {
              ...launch,
              modelListArgs: launch.modelListArgs ?? ["--list-models"],
              envVars: {
                ...launch.envVars,
                FAKE_ACP_MODEL_LINES: modelLines,
              },
            },
      ),
    },
  });
}

function sendTurnRequest(
  method: "turn/start" | "turn/steer",
  providerThreadId: string,
  params: Record<string, unknown>,
): number {
  return sendRequest(method, {
    threadId: roomThreadIdFor(providerThreadId),
    providerThreadId,
    clientRequestId: CLIENT_REQUEST_ID,
    options: executionOptions({
      permissionMode: permissionModeByProviderThreadId.get(providerThreadId),
    }),
    ...params,
  });
}

function sendModeTurn(
  providerThreadId: string,
  text: string,
  permissionMode: "accept-edits" | "full",
): () => Promise<Record<string, unknown>> {
  const completed = threadEventsOfType("turn/completed").length;
  sendTurnRequest("turn/start", providerThreadId, {
    input: [{ type: "text", text, mentions: [] }],
    options: executionOptions({ permissionMode }),
  });
  return () =>
    waitFor(
      () => threadEventsOfType("turn/completed")[completed],
      `turn completion after "${text}"`,
    );
}

async function denyForwardedPermission(): Promise<void> {
  const forwarded = await waitFor(
    () =>
      output.messages.find(
        (message) =>
          message.method === "interaction/request" && message.id !== undefined,
      ),
    "forwarded permission request",
  );
  handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: forwarded.id,
      result: { decision: "deny" },
    }),
  );
}

function compactCommandInput(): unknown[] {
  return JSON.parse(
    JSON.stringify(createStandaloneBuiltinCompactCommandInput()),
  ) as unknown[];
}

function loggedPrompts(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
}

interface LoggedAcpRequest {
  method?: string;
  params?: Record<string, unknown>;
}

function loggedAcpRequests(path: string): LoggedAcpRequest[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedAcpRequest);
}

async function waitForTurnCompleted(): Promise<Record<string, unknown>> {
  return waitFor(
    () => threadEventsOfType("turn/completed").at(-1),
    "turn/completed thread event",
  );
}

function agentMessageTexts(): string[] {
  const textsByItemId = new Map<string, string>();
  const order: string[] = [];
  const track = (itemId: string): void => {
    if (!textsByItemId.has(itemId)) {
      order.push(itemId);
      textsByItemId.set(itemId, "");
    }
  };
  for (const event of threadEvents()) {
    if (event.type === "item/agentMessage/delta") {
      const itemId = String(event.itemId);
      track(itemId);
      textsByItemId.set(
        itemId,
        (textsByItemId.get(itemId) ?? "") + String(event.delta ?? ""),
      );
      continue;
    }
    const item = event.item;
    if (
      event.type !== "item/completed" ||
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item)
    ) {
      continue;
    }
    const typedItem = item as { id: string; type: string; text?: string };
    if (typedItem.type !== "agentMessage") {
      continue;
    }
    track(typedItem.id);
    textsByItemId.set(typedItem.id, typedItem.text ?? "");
  }
  return order.map((id) => textsByItemId.get(id) ?? "");
}

function callDynamicToolBridge(args: {
  callId: string;
  host: string;
  port: number;
  threadId: string;
  token: string;
  tool: string;
  toolArguments: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<unknown> {
  return new Promise((resolveCall, rejectCall) => {
    const socket = createConnection({ host: args.host, port: args.port });
    let buffer = "";
    let settled = false;
    const rejectOnce = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      rejectCall(error);
    };
    const abort = () => {
      socket.destroy();
      rejectOnce(new Error("Cancelled by fixture"));
    };
    args.signal?.addEventListener("abort", abort, { once: true });
    socket.once("close", () =>
      args.signal?.removeEventListener("abort", abort),
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          kind: "toolCall",
          arguments: args.toolArguments,
          callId: args.callId,
          threadId: args.threadId,
          token: args.token,
          tool: args.tool,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex);
      socket.end();
      if (settled) {
        return;
      }
      settled = true;
      try {
        resolveCall(JSON.parse(line));
      } catch (error) {
        rejectCall(error);
      }
    });
    socket.on("error", rejectOnce);
    socket.on("end", () => {
      if (!settled) {
        rejectOnce(
          new Error("Dynamic tool bridge socket closed without a response"),
        );
      }
    });
  });
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-acp-bridge-test-"));
  output = captureBridgeJsonRpcOutput();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const providerThreadId of startedProviderThreadIds.splice(0)) {
    await stopThread(providerThreadId);
  }
  vi.unstubAllEnvs();
  output.restore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("acp bridge", () => {
  it("answers initialize and lists grouped models without spawning an agent", async () => {
    const initializeId = sendRequest("initialize", {
      protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      client: { name: "bb", version: "1.0.0" },
    });
    expect((await waitForResponse(initializeId)).result).toMatchObject({
      protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      capabilities: { fork: "tip", approvalEnforcedBy: "runtime" },
    });

    const modelListId = sendModelList({
      modelLines:
        "Available models\n\nauto - Auto\ngrouped-1-low - Grouped One Low\ngrouped-1 - Grouped One\ngrouped-1-high - Grouped One High",
      primaryModels: ["auto"],
    });
    const response = await waitForResponse(modelListId);
    expect(response.result).toMatchObject({
      models: [{ id: "auto", displayName: "Auto", isDefault: true }],
      selectedOnlyModels: [
        {
          id: "grouped-1",
          displayName: "Grouped One",
          isDefault: false,
          defaultReasoningEffort: "medium",
        },
      ],
    });
    const selectedOnly = (
      response.result as {
        selectedOnlyModels: {
          supportedReasoningEfforts: { reasoningEffort: string }[];
        }[];
      }
    ).selectedOnlyModels;
    expect(
      selectedOnly[0]?.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    ).toEqual(["low", "medium", "high"]);
  });

  it("answers a minimal model/list (no params) with the synthetic default", async () => {
    const modelListId = sendRequest("model/list", {});
    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [{ id: "acp-default", isDefault: true }],
      selectedOnlyModels: [],
    });
  });

  it("uses the CLI model list before ACP-native session discovery when both are present", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODEL_CONFIG: "1" },
      modelLines: "cli-model - CLI Model",
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [{ id: "cli-model", displayName: "CLI Model", isDefault: true }],
      selectedOnlyModels: [],
    });
  });

  it("uses Cursor CLI variants as reasoning metadata for bare ACP models", async () => {
    const modelListId = sendModelList({
      dialectId: "cursor",
      parameterizedModelPicker: true,
      modelPickerPrimaryModels: ["default", "gemini-3.8-flash"],
      modelLines: [
        "auto - Auto (default)",
        "gemini-3.8-flash-low - Gemini 3.8 Flash Low",
        "gemini-3.8-flash-medium - Gemini 3.8 Flash Medium",
        "gemini-3.8-flash-high - Gemini 3.8 Flash High",
      ].join("\n"),
    });

    const result = (await waitForResponse(modelListId)).result as {
      models: {
        id: string;
        supportedReasoningEfforts: { reasoningEffort: string }[];
      }[];
    };
    expect(result.models.map((model) => model.id)).toEqual([
      "default",
      "gemini-3.8-flash",
    ]);
    expect(
      result.models[1]?.supportedReasoningEfforts.map(
        (effort) => effort.reasoningEffort,
      ),
    ).toEqual(["low", "medium", "high"]);
  });

  it("discovers ACP-native models and per-model reasoning from session configOptions", async () => {
    const modelListId = sendModelList({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
      },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "fake/default",
          model: "fake/default",
          displayName: "Fake Default",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        },
        {
          id: "fake/strong",
          model: "fake/strong",
          displayName: "Fake Strong",
          isDefault: false,
          defaultReasoningEffort: "none",
          supportedReasoningEfforts: [
            { reasoningEffort: "none" },
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it.each([
    ["FAKE_ACP_MODEL_CONFIG", "neon", "gemini-4-neon"],
    ["FAKE_ACP_MODELS_FIELD", "neon", "gemini-4-neon"],
    ["FAKE_ACP_MODEL_CONFIG", "gemini-3-neon", "gemini-3-neon"],
  ] as const)("starts Antigravity with %s resolving %s from the session (#6104)", async (field, model, expected) => {
    const modelsFile = join(workspaceDir, "agy-models");
    writeFileSync(modelsFile, "gemini-4-carbon,gemini-3-neon,gemini-4-neon");
    const { providerThreadId } = await startThread({
      dialectId: "antigravity",
      model,
      envVars: { [field]: "1", FAKE_ACP_MODELS_FILE: modelsFile },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain(`selected-model:${expected}`);
  });

  it.each([
    ["FAKE_ACP_MODEL_CONFIG", "auto-smart", "auto-smart"],
    ["FAKE_ACP_MODELS_FIELD", "auto-smart", "auto-smart"],
    ["FAKE_ACP_MODEL_CONFIG", "default,auto-smart", "default"],
  ] as const)("starts Cursor Auto with %s offering %s", async (field, ids, expected) => {
    const modelsFile = join(workspaceDir, "cursor-models");
    writeFileSync(modelsFile, `composer-2.5,${ids}`);
    const cursor = { dialectId: "cursor", parameterizedModelPicker: true };
    const list = sendModelList({ ...cursor, modelLines: "auto - Auto (default)" });
    const { models } = (await waitForResponse(list)).result as {
      models: AvailableModel[];
    };
    const { providerThreadId } = await startThread({
      ...cursor,
      model: models.find((entry) => entry.isDefault)!.model,
      envVars: { [field]: "1", FAKE_ACP_MODELS_FILE: modelsFile },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain(`selected-model:${expected}`);
  });

  it("advertises Cursor's parameterized model picker during discovery", async () => {
    const requestLog = join(workspaceDir, "cursor-discovery-requests.jsonl");
    const modelListId = sendModelList({
      dialectId: "cursor",
      parameterizedModelPicker: true,
      reasoningProbePriorityModelIds: ["grok-4.6", "grok-4.5"],
      modelPickerPrimaryModels: ["default", "composer-2.5", "grok-4.6"],
      envVars: {
        FAKE_ACP_CURSOR_PARAMETERIZED_MODELS: "1",
        FAKE_ACP_REQUEST_LOG: requestLog,
      },
    });

    const result = (await waitForResponse(modelListId)).result as {
      models: {
        id: string;
        supportedReasoningEfforts: { reasoningEffort: string }[];
      }[];
      selectedOnlyModels: { id: string }[];
    };
    const initialize = loggedAcpRequests(requestLog).find(
      (request) => request.method === "initialize",
    );
    expect.soft(initialize?.params).toMatchObject({
      clientCapabilities: {
        _meta: { parameterizedModelPicker: true },
      },
    });
    expect.soft(result.models.map((model) => model.id)).toContain("grok-4.6");
    expect(
      result.models
        .find((model) => model.id === "grok-4.6")
        ?.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
    ).toEqual(["low", "medium", "high", "xhigh"]);
    expect(
      loggedAcpRequests(requestLog)
        .filter((request) => request.method === "session/set_config_option")
        .map((request) => request.params?.["value"])
        .slice(0, 2),
    ).toEqual(["grok-4.6", "grok-4.5"]);
    expect(result.models.map((model) => model.id)).toEqual([
      "default",
      "composer-2.5",
      "grok-4.6",
    ]);
    expect(result.selectedOnlyModels.map((model) => model.id)).toEqual([
      "grok-4.5",
      "claude-sonnet-4-6",
    ]);
  });

  it.each([
    {
      serviceTier: "default" as const,
      initialFast: "true",
      selectedFast: "false",
    },
    {
      serviceTier: "fast" as const,
      initialFast: "false",
      selectedFast: "true",
    },
  ])(
    "applies Cursor model parameters and maps $serviceTier to fast=$selectedFast",
    async ({ serviceTier, initialFast, selectedFast }) => {
      const requestLog = join(
        workspaceDir,
        `cursor-${serviceTier}-session-requests.jsonl`,
      );
      const { providerThreadId } = await startThread({
        dialectId: "cursor",
        parameterizedModelPicker: true,
        envVars: {
          FAKE_ACP_CURSOR_PARAMETERIZED_MODELS: "1",
          FAKE_ACP_INITIAL_FAST: initialFast,
          FAKE_ACP_REQUEST_LOG: requestLog,
        },
        model: "grok-4.6",
        reasoningLevel: "high",
        serviceTier,
      });

      const requests = loggedAcpRequests(requestLog);
      const initialize = requests.find(
        (request) => request.method === "initialize",
      );
      expect(initialize?.params).toMatchObject({
        clientCapabilities: {
          _meta: { parameterizedModelPicker: true },
        },
      });
      expect(
        requests
          .filter((request) => request.method === "session/set_config_option")
          .map((request) => ({
            configId: request.params?.["configId"],
            value: request.params?.["value"],
          })),
      ).toEqual([
        { configId: "model", value: "grok-4.6" },
        { configId: "effort", value: "high" },
        { configId: "fast", value: selectedFast },
      ]);

      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "echo-selected-fast", mentions: [] }],
      });
      await waitForTurnCompleted();
      expect(agentMessageTexts()).toContain(`selected-fast:${selectedFast}`);
    },
  );

  it.each([
    ["thread/start", "cursor-grok-4.6-medium", "grok-4.6"],
    ["thread/resume", "claude-4.6-sonnet-medium-thinking", "claude-sonnet-4-6"],
    ["thread/fork", "auto", "default"],
  ] as const)(
    "translates a legacy Cursor model for %s session construction",
    async (method, legacyModel, selectedModel) => {
      const threadId = `legacy-cursor-${method.slice("thread/".length)}`;
      const requestLog = join(workspaceDir, `${threadId}.jsonl`);
      const id = sendRequest(method, {
        threadId,
        cwd: workspaceDir,
        instructionMode: "append",
        options: executionOptions({
          model: legacyModel,
          reasoningLevel: "high",
          serviceTier: "fast",
          providerOptions: {
            acpDialect: "cursor",
            parameterizedModelPicker: true,
            acpLaunchSpec: acpLaunchSpec({
              envVars: {
                FAKE_ACP_CURSOR_PARAMETERIZED_MODELS: "1",
                FAKE_ACP_REQUEST_LOG: requestLog,
                ...(method === "thread/resume"
                  ? { FAKE_ACP_LOAD_SESSION: "1" }
                  : {}),
                ...(method === "thread/fork"
                  ? { FAKE_ACP_FORK_SESSION: "1" }
                  : {}),
              },
            }),
          },
        }),
        ...(method === "thread/resume"
          ? { providerThreadId: "legacy-resume-session" }
          : {}),
        ...(method === "thread/fork"
          ? { sourceProviderThreadId: "legacy-source-session" }
          : {}),
      });
      const response = await waitForResponse(id);
      expect(response.error).toBeUndefined();
      expect(
        loggedAcpRequests(requestLog)
          .filter((request) => request.method === "session/set_config_option")
          .map((request) => request.params?.["value"]),
      ).toEqual(
        selectedModel === "default" ? [] : [selectedModel, "high", "true"],
      );
      const providerThreadId = providerThreadIdOf(response);
      startedProviderThreadIds.push(providerThreadId);
      roomThreadIdByProviderThreadId.set(providerThreadId, threadId);
    },
  );

  it("fails session construction when an advertised Fast selection is rejected", async () => {
    await expect(
      startThread({
        parameterizedModelPicker: true,
        envVars: {
          FAKE_ACP_CURSOR_PARAMETERIZED_MODELS: "1",
          FAKE_ACP_INITIAL_FAST: "true",
          FAKE_ACP_SET_CONFIG_FAST_ERROR: "1",
        },
        model: "grok-4.6",
        serviceTier: "default",
      }),
    ).rejects.toThrow(/fast config update failed/u);
  });

  it("leaves service tier untouched when the agent advertises no Fast option", async () => {
    const requestLog = join(workspaceDir, "no-fast-session-requests.jsonl");
    await startThread({
      parameterizedModelPicker: true,
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_REQUEST_LOG: requestLog,
      },
      model: "fake/strong",
      serviceTier: "fast",
    });

    const configIds = loggedAcpRequests(requestLog)
      .filter((request) => request.method === "session/set_config_option")
      .map((request) => request.params?.["configId"]);
    expect(configIds).toEqual(["model"]);
  });

  it("discovers ACP-native models from session models state", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODELS_FIELD: "1" },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "fake/default",
          model: "fake/default",
          displayName: "Fake Default",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        },
        {
          id: "fake/strong",
          model: "fake/strong",
          displayName: "Fake Strong",
          isDefault: false,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it("advertises launch-time reasoning CLI levels on ACP-native models", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODELS_FIELD: "1" },
      reasoningCli: {
        flag: "--reasoning-effort",
        supportedLevels: ["low", "medium", "high"],
        defaultLevel: "high",
      },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "fake/default",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
        {
          id: "fake/strong",
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it("authenticates before ACP-native model discovery", async () => {
    const modelListId = sendModelList({
      envVars: {
        FAKE_ACP_AUTH_METHODS: "cached_token",
        FAKE_ACP_MODEL_CONFIG: "1",
      },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "fake/default",
          model: "fake/default",
          displayName: "Fake Default",
        },
        {
          id: "fake/strong",
          model: "fake/strong",
          displayName: "Fake Strong",
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it("probes per-model reasoning across large catalogs instead of falling back", async () => {
    const modelListId = sendModelList({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
        FAKE_ACP_MODEL_COUNT: "60",
      },
    });

    const result = (await waitForResponse(modelListId)).result as {
      models: {
        id: string;
        supportedReasoningEfforts: { reasoningEffort: string }[];
      }[];
    };
    expect(result.models).toHaveLength(60);
    const lastGenerated = result.models.find(
      (model) => model.id === "fake/gen-59",
    );
    expect(lastGenerated?.supportedReasoningEfforts).toEqual([
      { reasoningEffort: "low", description: "low" },
      { reasoningEffort: "medium", description: "medium" },
      { reasoningEffort: "high", description: "high" },
    ]);
  });

  it("keeps ACP-native discovered models when per-model reasoning discovery errors", async () => {
    const modelListId = sendModelList({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
        FAKE_ACP_SET_CONFIG_MODEL_ERROR: "1",
      },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "fake/default",
          model: "fake/default",
          displayName: "Fake Default",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        },
        {
          id: "fake/strong",
          model: "fake/strong",
          displayName: "Fake Strong",
          isDefault: false,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it.each([
    {
      source: "the agent's one reasoning select",
      globalEffort: "high",
      levels: ["none", "low", "medium", "high", "xhigh", "max", "ultra"],
      defaultLevel: "high",
    },
    {
      source: "the static levels without one",
      globalEffort: "",
      levels: ["none", "low", "medium", "high"],
      defaultLevel: "medium",
    },
  ])(
    "gives every model $source, without per-model probes, when the agent declares static levels (#3605)",
    async ({ globalEffort, levels, defaultLevel }) => {
      const requestLog = join(workspaceDir, "static-reasoning-requests.jsonl");
      const modelListId = sendModelList({
        envVars: {
          FAKE_ACP_GLOBAL_EFFORT: globalEffort,
          FAKE_ACP_MODEL_CONFIG: "1",
          FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
          FAKE_ACP_REQUEST_LOG: requestLog,
        },
        nativeReasoning: {
          configId: "reasoning_effort",
          supportedLevels: ["none", "low", "medium", "high"],
          defaultLevel: "medium",
        },
      });

      const result = (await waitForResponse(modelListId)).result as {
        models: {
          supportedReasoningEfforts: { reasoningEffort: string }[];
          defaultReasoningEffort: string;
        }[];
      };
      expect(loggedAcpRequests(requestLog).map((r) => r.method)).not.toContain(
        "session/set_config_option",
      );
      expect(
        result.models.map((model) => [
          model.supportedReasoningEfforts.map(
            (effort) => effort.reasoningEffort,
          ),
          model.defaultReasoningEffort,
        ]),
      ).toEqual([
        [levels, defaultLevel],
        [levels, defaultLevel],
      ]);
    },
  );

  it.each<
    AgentLaunchArgs & {
      step: string;
      envVars: Record<string, string>;
      modelId: string | null;
      budgetMs?: number;
    }
  >([
    {
      step: "per-model reasoning probe",
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
        FAKE_ACP_HANG_SET_CONFIG: "1",
      },
      modelId: "fake/default",
    },
    {
      step: "Hermes default-model lookup",
      dialectId: "hermes",
      agent: { command: process.execPath, args: [FAKE_AGENT_PATH, "acp"] },
      envVars: { FAKE_ACP_HANG_DEFAULT_MODEL: "1" },
      // The deadline runs out in the lookup: a timeout, not an "Agent default" list.
      modelId: null,
      budgetMs: 80_000,
    },
  ])(
    "gives the $step only what is left of the model-list budget (#3605)",
    async ({ envVars, modelId, budgetMs = 29_500, ...launch }) => {
      const readyFile = join(workspaceDir, "budget-agent-ready.txt");
      vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
      vi.setSystemTime(1_000_000);
      const started = performance.now();
      const modelListId = sendModelList({
        ...launch,
        envVars: {
          ...envVars,
          FAKE_ACP_SESSION_NEW_DELAY_MS: "1000",
          FAKE_ACP_READY_FILE: readyFile,
        },
      });
      await waitForFileWithRealTimer(readyFile);
      // session/new answers 0.5 s before the budget ends: the hung step gets that, not its own 5 s.
      vi.setSystemTime(1_000_000 + budgetMs - 500);

      const response = await waitForResponse(modelListId);
      expect(performance.now() - started).toBeLessThan(4_000);
      if (modelId === null) {
        // Hermes's own hint reaches the picker instead of a bare "Timed out".
        expect(response.error).toMatchObject({
          message: expect.stringContaining("`hermes gateway install`"),
          data: { reason: "command_timeout" },
        });
      } else {
        expect(
          (response.result as { models: { id: string }[] }).models[0]?.id,
        ).toBe(modelId);
      }
    },
  );

  it("fails hung ACP-native discovery as a timeout before the server's 30 s and kills the child (#3605)", async () => {
    const signalFile = join(workspaceDir, "discovery-agent-signal.txt");
    const readyFile = join(workspaceDir, "discovery-agent-ready.txt");
    let modelListId: number;

    vi.useFakeTimers();
    try {
      modelListId = sendModelList({
        envVars: {
          FAKE_ACP_HANG_INITIALIZE: "1",
          FAKE_ACP_READY_FILE: readyFile,
          FAKE_ACP_SIGNAL_FILE: signalFile,
        },
      });
      await waitForFileWithRealTimer(readyFile);
      // Still in the server's window at 27 s, where Hermes' slow starts land.
      await vi.advanceTimersByTimeAsync(27_000);
      expect(findResponse(modelListId)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_500);
    } finally {
      vi.useRealTimers();
    }

    // The server's code, so the picker shows "Timed out" with Retry instead of a fake default model.
    expect((await waitForResponse(modelListId!)).error).toMatchObject({
      message: "The agent did not list its models within 29.5 s.",
      data: { reason: "command_timeout" },
    });
    await waitFor(
      () => (existsSync(signalFile) ? true : undefined),
      "discovery agent termination",
      5_000,
    );
  });

  // #3564: agy starts the user's MCP servers and leaves them running when it exits.
  it.skipIf(process.platform === "win32")(
    "ends what the ACP-native discovery agent started",
    async () => {
      const pidFile = join(workspaceDir, "discovery-mcp.pid");
      const modelListId = sendModelList({
        agent: {
          command: "/bin/sh",
          args: [
            "-c",
            `sleep 30 & echo $! > '${pidFile}'; exec '${process.execPath}' '${FAKE_AGENT_PATH}'`,
          ],
        },
        envVars: { FAKE_ACP_MODEL_CONFIG: "1" },
      });
      expect((await waitForResponse(modelListId)).result).toMatchObject({
        models: [{ id: "fake/default" }, { id: "fake/strong" }],
      });
      const pid = Number(readFileSync(pidFile, "utf8"));
      await waitFor(
        () => {
          try {
            process.kill(pid, 0);
            return undefined;
          } catch {
            return true;
          }
        },
        "the discovery agent's child to end",
        5_000,
      );
    },
  );

  it("serves ACP-native discovered models from cache within the TTL and re-discovers after it", async () => {
    const launchLog = join(workspaceDir, "discovery-launches.txt");
    const discoveryEnv = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_LAUNCH_LOG: launchLog,
    };
    const launchCount = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0;
    const listModels = async () =>
      (await waitForResponse(sendModelList({ envVars: discoveryEnv }))).result;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000_000);
      await listModels();
      expect(launchCount()).toBe(1);

      vi.setSystemTime(1_030_000);
      await listModels();
      expect(launchCount()).toBe(1);

      vi.setSystemTime(1_061_000);
      const refreshed = await listModels();
      expect(launchCount()).toBe(2);
      expect(refreshed).toMatchObject({
        models: [
          { id: "fake/default", isDefault: true },
          { id: "fake/strong", isDefault: false },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the agent's models past its 60 s cache when asked for a fresh list (#1236)", async () => {
    // OpenCode's list changed (opencode/ ids became opencode-go/): the cached list still offers the refused id.
    const modelsFile = join(workspaceDir, "models.txt");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_MODELS_FILE: modelsFile,
    };
    const listed = async (fresh?: boolean) =>
      JSON.stringify(
        (await waitForResponse(sendModelList({ envVars, fresh }))).result,
      );
    expect(await listed()).toContain('"fake/strong"');

    writeFileSync(modelsFile, "fake/default,fake/new");
    expect((await startThreadResponse(envVars, "fake/strong")).error).toEqual({
      code: -32000,
      message:
        'Model "fake/strong" rejected: model not found: fake/strong. This session offers: fake/default, fake/new.',
      data: { reason: "model_rejected" },
    });
    expect(await listed()).toContain('"fake/strong"');
    const relisted = await listed(true);
    expect(relisted).toContain('"fake/new"');
    expect(relisted).not.toContain('"fake/strong"');
  });

  it("caches no list from a discovery that began before a fresh one (#1236)", async () => {
    const launchLog = join(workspaceDir, "discovery-launches.txt");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_LAUNCH_LOG: launchLog,
      FAKE_ACP_SESSION_NEW_DELAY_MS: "1000",
    };
    const launches = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").length
        : 0;

    const older = sendModelList({ envVars });
    await waitFor(
      () => (launches() === 1 ? true : undefined),
      "the older discovery to start",
    );
    await new Promise((resolveTick) => realSetTimeout(resolveTick, 400));
    const fresh = sendModelList({ envVars, fresh: true });
    await waitForResponse(older);
    // While the fresh one still runs, the older list must not answer the next read;
    // with single-flight dedup the next read joins the in-flight fresh discovery.
    expect(findResponse(fresh)).toBeUndefined();
    await waitForResponse(sendModelList({ envVars }));
    expect(findResponse(fresh)).toBeDefined();
    expect(launches()).toBe(2);
    await waitForResponse(fresh);
  });

  // OpenCode 2 answers 5 s late when its plugins (its provider policy) haven't loaded, then sends the right list.
  const sendLateOpenCodeList = async (
    lateByMs: number,
    {
      version = "2.5.0",
      lateModels = "fake/default,fake/new",
      envVars = {},
    } = {},
  ) => {
    const requestLog = join(workspaceDir, "discovery-requests.txt");
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const modelListId = sendModelList({
      dialectId: "opencode",
      agent: {
        command: process.execPath,
        args: [
          FAKE_AGENT_PATH,
          "acp",
          `--agent-info=OpenCode/${version}`,
          ...(lateModels ? [`--late-models=${lateModels}`] : []),
        ],
      },
      envVars: {
        ...envVars,
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
        FAKE_ACP_SESSION_NEW_DELAY_MS: "300",
        FAKE_ACP_REQUEST_LOG: requestLog,
      },
    });
    await waitFor(
      () =>
        (existsSync(requestLog) &&
          readFileSync(requestLog, "utf8").includes('"session/new"')) ||
        undefined,
      "session/new",
    );
    vi.setSystemTime(Date.now() + lateByMs);
    return modelListId;
  };

  it.each([
    { answer: "late", lateByMs: 5_000, version: "2.5.0", last: "fake/new" },
    // A prompt answer came after OpenCode's plugins loaded: no wait, and a list sent later is not taken.
    { answer: "prompt", lateByMs: 0, version: "2.5.0", last: "fake/strong" },
    // OpenCode 1 answers late with its final list.
    { answer: "late", lateByMs: 5_000, version: "1.19.6", last: "fake/strong" },
  ])(
    "lists OpenCode $version models after a $answer answer (#1236)",
    async ({ lateByMs, last, ...options }) => {
      const modelListId = await sendLateOpenCodeList(lateByMs, options);
      const result = (await waitForResponse(modelListId)).result as {
        models: { id: string }[];
      };
      expect(result.models.map((model) => model.id)).toEqual([
        "fake/default",
        last,
      ]);
    },
  );

  it("leaves the reasoning probe its time after a late OpenCode answer near the budget (#1236)", async () => {
    const modelListId = await sendLateOpenCodeList(26_000, {
      lateModels: "",
      envVars: { FAKE_ACP_MODEL_COUNT: "300" },
    });
    const { models } = (await waitForResponse(modelListId)).result as {
      models: AvailableModel[];
    };
    // Probed to the last model: its own levels, not the agent-managed one.
    expect(
      models.at(-1)?.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    ).toEqual(["low", "medium", "high"]);
  });

  it("ends a wait for OpenCode's later list on SIGTERM (#1236)", async () => {
    const deleteLog = join(workspaceDir, "deleted-sessions.txt");
    const exited = vi.fn();
    const exit = vi.spyOn(process, "exit").mockImplementation(exited as never);
    try {
      const modelListId = await sendLateOpenCodeList(5_000, {
        lateModels: "",
        envVars: { FAKE_ACP_DELETE_LOG: deleteLog },
      });
      // session/new has answered: the discovery waits up to 4 s for a list that never comes.
      await new Promise((resolveTick) => realSetTimeout(resolveTick, 800));
      const stoppedAt = performance.now();
      experimental_providerBridge.onSigterm?.();
      expect((await waitForResponse(modelListId)).error).toMatchObject({
        message: expect.stringContaining("shutting down"),
      });
      await waitFor(
        () => (exited.mock.calls.length ? true : undefined),
        "exit",
      );
      expect(performance.now() - stoppedAt).toBeLessThan(2_000);
      expect(readFileSync(deleteLog, "utf8")).toMatch(/^fake-sess-\d+\n$/u);
    } finally {
      exit.mockRestore();
    }
  });

  // A list the stop cut short fails, so the server keeps its last good one rather than "Agent default".
  it.each<{
    stopAt: string | null;
    envVars: Record<string, string>;
    deleted: RegExp;
  }>([
    { stopAt: null, envVars: {}, deleted: /^fake-sess-\d+\n$/u },
    // session/new has answered; the per-model reasoning probe hangs until the stop ends the agent.
    {
      stopAt: "session/set_config_option",
      envVars: {
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
        FAKE_ACP_HANG_SET_CONFIG: "1",
      },
      deleted: /^fake-sess-\d+\n$/u,
    },
    // No session id yet, so nothing to delete.
    {
      stopAt: "session/new",
      envVars: { FAKE_ACP_SESSION_NEW_DELAY_MS: "10000" },
      deleted: /^$/u,
    },
  ])(
    "exits on SIGTERM only once discovery's probe session is deleted (stop at: $stopAt, #4037)",
    async ({ stopAt, envVars, deleted }) => {
      const deleteLog = join(workspaceDir, "deleted-sessions.txt");
      const requestLog = join(workspaceDir, "discovery-requests.txt");
      let deletedAtExit: string | null = null;
      const exit = vi.spyOn(process, "exit").mockImplementation((() => {
        deletedAtExit = existsSync(deleteLog)
          ? readFileSync(deleteLog, "utf8")
          : "";
      }) as never);
      try {
        const modelListId = sendModelList({
          dialectId: "opencode",
          agent: { command: process.execPath, args: [FAKE_AGENT_PATH, "acp"] },
          envVars: {
            ...envVars,
            FAKE_ACP_MODEL_CONFIG: "1",
            FAKE_ACP_DELETE_LOG: deleteLog,
            FAKE_ACP_REQUEST_LOG: requestLog,
          },
        });
        await (stopAt === null
          ? waitForResponse(modelListId)
          : waitFor(
              () =>
                (existsSync(requestLog) &&
                  readFileSync(requestLog, "utf8").includes(
                    `"method":"${stopAt}"`,
                  )) ||
                undefined,
              stopAt,
            ));
        experimental_providerBridge.onSigterm?.();
        expect(
          await waitFor(() => deletedAtExit ?? undefined, "the bridge to exit"),
        ).toMatch(deleted);
        expect((await waitForResponse(modelListId)).error).toEqual(
          stopAt === null
            ? undefined
            : expect.objectContaining({
                message: expect.stringContaining("shutting down"),
              }),
        );
      } finally {
        exit.mockRestore();
      }
    },
  );

  it("falls back to the synthetic model when ACP-native session discovery has no model option", async () => {
    const modelListId = sendModelList();

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        { id: "acp-default", displayName: "Agent default", isDefault: true },
      ],
      selectedOnlyModels: [],
    });
  });

  it("names the agent's current model when session discovery reports it with an empty list", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODELS_FIELD: "current-only" },
    });

    expect((await waitForResponse(modelListId)).result).toMatchObject({
      models: [
        {
          id: "acp-default",
          displayName: "codex:gpt-current",
          isDefault: true,
        },
      ],
      selectedOnlyModels: [],
    });
  });

  it("marks only local Hermes config models as unavailable to Cloud pickers", async () => {
    const modelsFile = join(workspaceDir, "models.txt");
    const local = "custom:ollama:qwen4-heretic";
    const hosted = "custom:openrouter:qwen4-heretic";
    writeFileSync(modelsFile, ["custom:llamacpp:chat-00002-of-00002", local, hosted].join(","));
    const id = sendModelList({
      dialectId: "hermes",
      envVars: { FAKE_ACP_MODEL_CONFIG: "1", FAKE_ACP_MODELS_FILE: modelsFile },
      nativeReasoning: {
        configId: "reasoning_effort",
        supportedLevels: ["medium"],
        defaultLevel: "medium",
      },
    });
    const { models } = (await waitForResponse(id)).result as {
      models: AvailableModel[];
    };
    expect(models.map((m) => m.model)).toEqual([local, hosted]);
    expect(models[0]?.isDefault).toBe(true);
    expect(models.filter((m) => !m.localOnly).map((m) => m.model)).toEqual([
      hosted,
    ]);
  });

  it("offers the Hermes default only after a successful session probe (#3470)", async () => {
    const hermes = {
      dialectId: "hermes",
      agent: { command: process.execPath, args: [FAKE_AGENT_PATH, "acp"] },
    };
    const failed = await waitForResponse(
      sendModelList({
        ...hermes,
        envVars: {
          FAKE_ACP_SESSION_NEW_ERROR: "Gateway disconnected: private detail",
        },
      }),
    );
    expect(failed.result).toBeUndefined();
    expect(failed.error?.message).toBe(
      "Hermes could not start a session to list models. Check the Hermes gateway and try again.",
    );
    const empty = await waitForResponse(sendModelList(hermes));
    expect(empty.result).toMatchObject({ models: [{ id: "acp-default" }] });
  });

  it("names Hermes' configured default model when session discovery finds no list", async () => {
    const hermes = {
      dialectId: "hermes",
      agent: { command: process.execPath, args: [FAKE_AGENT_PATH, "acp"] },
    };
    const named = await waitForResponse(
      sendModelList({
        ...hermes,
        envVars: {
          FAKE_ACP_DEFAULT_MODEL:
            "default: anthropic/claude-opus-4.6\nprovider: auto",
        },
      }),
    );
    expect(named.result).toMatchObject({
      models: [
        {
          id: "acp-default",
          displayName: "anthropic/claude-opus-4.6",
          isDefault: true,
        },
      ],
    });

    // No configured model: the label stays "Agent default".
    const unnamed = await waitForResponse(
      sendModelList({ ...hermes, envVars: { FAKE_ACP_DEFAULT_MODEL: "" } }),
    );
    expect(unnamed.result).toMatchObject({
      models: [{ id: "acp-default", displayName: "Agent default" }],
    });
  });

  it("fails model/list with a clear error when the list command is missing", async () => {
    const failingId = sendModelList({
      agent: { command: "/nonexistent/acp-model-lister", args: [] },
      modelLines: "",
    });
    const failingResponse = await waitForResponse(failingId);
    expect(failingResponse.error?.message).toMatch(
      /spawn \/nonexistent\/acp-model-lister ENOENT/,
    );
  });

  it("fails model/list as not installed when an ACP-native agent's CLI is missing", async () => {
    const response = await waitForResponse(
      sendModelList({
        agent: { command: "/nonexistent/acp-native-agent", args: [] },
      }),
    );
    expect(response.error?.message).toMatch(
      /spawn \/nonexistent\/acp-native-agent ENOENT/,
    );
  });

  it.each<{
    name: string;
    envVars: Record<string, string>;
    modelLines?: string;
  }>([
    {
      name: "Cursor's failing auth error",
      envVars: {
        FAKE_ACP_MODEL_LIST_STDERR:
          "Error: Authentication required. Run 'agent login', pass --api-key/--auth-token, or set CURSOR_API_KEY/CURSOR_AUTH_TOKEN.",
      },
      modelLines: "",
    },
    {
      name: "Grok's signed-out header on a successful list",
      envVars: {},
      modelLines:
        "You are not authenticated.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5",
    },
    {
      name: "a signed-out ACP-native agent (agy)",
      envVars: { FAKE_ACP_AUTH_METHODS: "oauth-personal" },
    },
  ])(
    "fails model/list as auth required on $name",
    async ({ envVars, modelLines }) => {
      const authId = sendModelList({ envVars, modelLines });

      const response = await waitForResponse(authId);
      expect(response.error?.message).toBe("ACP agent is not authenticated.");
      expect(response.error?.data).toMatchObject({
        recovery: {
          kind: "authRequired",
          message: "ACP agent is not authenticated.",
          retryable: false,
        },
      });
    },
  );

  it("leads the picker with Grok's own default, then the newest of each family (#3335)", async () => {
    const modelsFile = join(workspaceDir, "grok-models");
    writeFileSync(modelsFile, "grok-4.6,grok-4.7,grok-5-beta,composer-2.5");
    const response = await waitForResponse(
      sendModelList({
        dialectId: "grok",
        modelPickerPrimaryModels: ["grok-*-beta", "grok-*", "composer-*"],
        envVars: {
          FAKE_ACP_MODEL_CONFIG: "1",
          FAKE_ACP_MODELS_FILE: modelsFile,
        },
      }),
    );
    const { models } = response.result as {
      models: { id: string; isDefault: boolean }[];
    };
    expect(models.map((m) => [m.id, m.isDefault])).toEqual([
      ["grok-4.6", true],
      ["grok-5-beta", false],
      ["grok-4.7", false],
      ["composer-2.5", false],
    ]);
  });

  it("fails Cursor's empty model/list as cli_outdated, so the picker shows its update steps (#3177)", async () => {
    const response = await waitForResponse(
      sendModelList({ dialectId: "cursor" }),
    );
    expect(response.error?.message).toContain("Run `cursor-agent update`");
    expect(response.error?.data).toEqual({ reason: "cli_outdated" });
  });

  it.each([
    ["antigravity", "Antigravity returned no models"],
    ["dsh", "DeepSeek Harness returned no model catalog"],
  ])("rejects an empty %s model/list instead of fabricating acp-default", async (dialectId, message) => {
    const response = await waitForResponse(sendModelList({ dialectId }));
    expect(response.result).toBeUndefined();
    expect(response.error?.message).toContain(message);
  });

  it("falls back to the synthetic model when the list command prints no models", async () => {
    const emptyId = sendModelList({ modelLines: "no model lines here" });
    expect((await waitForResponse(emptyId)).result).toMatchObject({
      models: [{ id: "acp-default", isDefault: true }],
    });
  });

  it("keeps CLI reasoning on the resolved model variant instead of ACP config", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);
    const cliModelLaunch = {
      agent: { command: FAKE_AGENT_PATH, args: [] },
      modelListArgs: ["--list-models"],
      selectFlag: "--model",
      envVars: {
        FAKE_ACP_MODEL_LINES:
          "pinme-low - Pin Me Low\npinme - Pin Me\npinme-extra-high - Pin Me Extra High",
      },
    };
    await waitForResponse(sendModelList(cliModelLaunch));

    const { providerThreadId } = await startThread({
      ...cliModelLaunch,
      model: "pinme",
      reasoningLevel: "xhigh",
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(
      agentMessageTexts().some(
        (text) => text === "argv:--model pinme-extra-high",
      ),
    ).toBe(true);
  });

  it("launches ACP agents with a configured reasoning CLI flag", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);

    const { providerThreadId } = await startThread({
      agent: { command: FAKE_AGENT_PATH, args: [] },
      reasoningLevel: "xhigh",
      reasoningCli: {
        flag: "--reasoning-effort",
        supportedLevels: ["low", "medium", "high"],
        levelValues: { xhigh: "high", max: "high" },
        defaultLevel: "high",
      },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(
      agentMessageTexts().some(
        (text) => text === "argv:--reasoning-effort high",
      ),
    ).toBe(true);
  });

  it("launches full-mode ACP agents with configured permission CLI args", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);

    const { providerThreadId } = await startThread({
      agent: { command: FAKE_AGENT_PATH, args: ["agent", "stdio"] },
      permissionMode: "full",
      permissionCli: {
        full: ["--always-approve"],
        insertAfterArgs: 1,
      },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(
      agentMessageTexts().some(
        (text) => text === "argv:agent --always-approve stdio",
      ),
    ).toBe(true);
  });

  it.each([
    ["full", "full"],
    ["accept-edits", "ask"],
  ] as const)(
    "launches %s threads with that mode's permission env over every other env",
    async (permissionMode, expected) => {
      vi.stubEnv("FAKE_ACP_GATE", "inherited");
      const { providerThreadId } = await startThread({
        permissionMode,
        envVars: { FAKE_ACP_GATE: "configured" },
        permissionEnv: {
          full: { FAKE_ACP_GATE: "full" },
          workspaceWrite: { FAKE_ACP_GATE: "ask" },
        },
      });
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "echo-env:FAKE_ACP_GATE", mentions: [] }],
      });
      await waitForTurnCompleted();

      expect(agentMessageTexts()).toContain(`env:FAKE_ACP_GATE=${expected}`);
    },
  );

  it("restarts an agent whose launch depends on the mode when a turn switches it", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);
    const { providerThreadId } = await startThread({
      agent: { command: FAKE_AGENT_PATH, args: ["agent", "stdio"] },
      permissionMode: "full",
      permissionCli: { full: ["--always-approve"], insertAfterArgs: 1 },
      permissionEnv: {
        full: { FAKE_ACP_GATE: "full" },
        workspaceWrite: { FAKE_ACP_GATE: "ask" },
      },
    });

    await sendModeTurn(providerThreadId, "echo-argv", "accept-edits")();
    await sendModeTurn(
      providerThreadId,
      "echo-env:FAKE_ACP_GATE",
      "accept-edits",
    )();
    const permissionTurn = sendModeTurn(
      providerThreadId,
      "request-permission",
      "accept-edits",
    );
    await denyForwardedPermission();
    await permissionTurn();

    expect(agentMessageTexts()).toEqual(
      expect.arrayContaining([
        "argv:agent stdio",
        "env:FAKE_ACP_GATE=ask",
        "permission:no",
      ]),
    );
    expect(notifications("session/replaced")).toHaveLength(1);
  });

  it("switches a plain agent's permission mode in place, both ways", async () => {
    const { providerThreadId } = await startThread({ permissionMode: "full" });

    const manualTurn = sendModeTurn(
      providerThreadId,
      "request-permission",
      "accept-edits",
    );
    await denyForwardedPermission();
    await manualTurn();
    await sendModeTurn(providerThreadId, "request-permission", "full")();

    expect(agentMessageTexts()).toEqual(
      expect.arrayContaining(["permission:no", "permission:yes"]),
    );
    expect(
      output.messages.filter(
        (message) => message.method === "interaction/request",
      ),
    ).toHaveLength(1);
    expect(notifications("session/replaced")).toHaveLength(0);
  });

  it.each([
    ["joins the running prompt", true],
    ["cancels and continues the prompt", false],
  ] as const)(
    "switches a plain agent's mode in place for a steer that %s",
    async (_label, joins) => {
      const requestLog = join(workspaceDir, "acp-requests.jsonl");
      const { providerThreadId } = await startThread({
        permissionMode: "full",
        envVars: { FAKE_ACP_REQUEST_LOG: requestLog },
        ...(joins
          ? {
              dialectId: "fx",
              envVars: {
                FAKE_ACP_REQUEST_LOG: requestLog,
                FAKE_ACP_STEER_META: "fx",
              },
            }
          : {}),
      });
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text: "hang", mentions: [] }],
        }),
      );

      const steerId = sendTurnRequest("turn/steer", providerThreadId, {
        expectedTurnId: "turn-1",
        input: [{ type: "text", text: "request-permission", mentions: [] }],
        options: executionOptions({ permissionMode: "accept-edits" }),
      });
      expect((await waitForResponse(steerId)).error).toBeUndefined();
      await denyForwardedPermission();
      await waitFor(
        () =>
          agentMessageTexts().find((text) => text.startsWith("permission:")),
        "steered permission outcome",
      );

      expect(agentMessageTexts()).toContain("permission:no");
      expect(notifications("session/replaced")).toHaveLength(0);
      expect(
        loggedAcpRequests(requestLog).some(
          (request) =>
            request.method === "session/prompt" &&
            (request.params?._meta as Record<string, unknown> | undefined)?.[
              "fx"
            ] !== undefined,
        ),
      ).toBe(joins);
    },
  );

  it("refuses a steer that changes the mode of an agent whose launch depends on it", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "fx",
      envVars: { FAKE_ACP_STEER_META: "fx" },
      permissionMode: "full",
      permissionEnv: {
        full: { FAKE_ACP_GATE: "full" },
        workspaceWrite: { FAKE_ACP_GATE: "ask" },
      },
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "hang", mentions: [] }],
      }),
    );

    const response = await waitForResponse(
      sendTurnRequest("turn/steer", providerThreadId, {
        expectedTurnId: "turn-1",
        input: [{ type: "text", text: "request-permission", mentions: [] }],
        options: executionOptions({ permissionMode: "accept-edits" }),
      }),
    );

    expect(response.error?.message).toMatch(
      /can't change its permission mode in the middle of a turn/,
    );
    expect(
      agentMessageTexts().some((text) => text.startsWith("permission:")),
    ).toBe(false);
  });

  it("does not apply full-mode permission CLI args in workspace-write mode", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);

    const { providerThreadId } = await startThread({
      agent: { command: FAKE_AGENT_PATH, args: [] },
      permissionMode: "accept-edits",
      permissionCli: {
        full: ["--always-approve"],
      },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("argv:");
  });

  it("uses modelCli only for model selection when reasoningCli owns effort", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);
    const cliModelLaunch: AgentLaunchArgs = {
      agent: { command: FAKE_AGENT_PATH, args: [] },
      modelListArgs: ["--list-models"],
      selectFlag: "--model",
      envVars: { FAKE_ACP_MODEL_LINES: "pinme - Pin Me" },
      reasoningCli: {
        flag: "--reasoning-effort",
        supportedLevels: ["low", "medium", "high"],
        levelValues: { max: "high" },
      },
    };
    await waitForResponse(sendModelList(cliModelLaunch));

    const { providerThreadId } = await startThread({
      ...cliModelLaunch,
      model: "pinme",
      reasoningLevel: "max",
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(
      agentMessageTexts().some(
        (text) => text === "argv:--model pinme --reasoning-effort high",
      ),
    ).toBe(true);
  });

  it("selects ACP-native models with session/set_config_option before the first prompt", async () => {
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_MODEL_CONFIG: "1" },
      model: "fake/strong",
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/strong");
  });

  it("falls back to session/set_model when the model config option errors", async () => {
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_SET_CONFIG_MODEL_ERROR: "1",
    };
    const { providerThreadId } = await startThread({
      envVars,
      model: "fake/strong",
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/strong");

    // #1236: the error names the id the agent rejected.
    await expect(startThread({ envVars, model: "fake/gone" })).rejects.toThrow(
      'Model "fake/gone" rejected: model not found: fake/gone',
    );
    // #711: without session/set_model, keep the config option's reason.
    await expect(
      startThread({
        envVars: { FAKE_ACP_MODEL_CONFIG: "1", FAKE_ACP_NO_SET_MODEL: "1" },
        model: "fake/gone",
      }),
    ).rejects.toThrow('Model "fake/gone" rejected: model not found: fake/gone');
  });

  it("retries a listed model the new session rejects, then names what it offers (#3036)", async () => {
    // agy says "Unknown model ID" while its own model list failed to load, then loads it on the next request.
    const envVars = { FAKE_ACP_MODEL_CONFIG: "1" };
    const listed = await waitForResponse(sendModelList({ envVars }));
    expect(JSON.stringify(listed.result)).toContain('"fake/strong"');

    // Two starts at once; one agent rejects its first try (set_config_option, then set_model).
    const threads = await Promise.all([
      startThread({ envVars, model: "fake/strong" }),
      startThread({
        envVars: { ...envVars, FAKE_ACP_MODEL_REJECTS: "2" },
        model: "fake/strong",
      }),
    ]);
    for (const { providerThreadId } of threads) {
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      });
    }
    await waitFor(
      () =>
        threadEventsOfType("turn/completed").length === 2 ? true : undefined,
      "two turn/completed thread events",
    );
    expect(
      agentMessageTexts().filter(
        (text) => text === "selected-model:fake/strong",
      ),
    ).toHaveLength(2);

    await expect(
      startThread({
        envVars: { ...envVars, FAKE_ACP_MODEL_REJECTS: "9" },
        model: "fake/strong",
      }),
    ).rejects.toThrow(
      'Model "fake/strong" rejected: Unknown model ID: fake/strong. This session offers: fake/default, fake/strong.',
    );
  }, 15_000);

  it("still sets Antigravity's model when its session lists none (#3036)", async () => {
    // agy lists no models when its own model list failed to load, then takes the model on a later try.
    const agy = (rejects: string) => ({
      dialectId: "antigravity",
      envVars: { FAKE_ACP_MODEL_REJECTS: rejects, HOME: workspaceDir },
      model: "fake/strong",
    });
    const { providerThreadId } = await startThread(agy("2"));
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain("selected-model:fake/strong");

    await expect(startThread(agy("9"))).rejects.toThrow(
      'Model "fake/strong" rejected: Unknown model ID: fake/strong. This session offers no models.',
    );
    // Other agents that list no models still run their own default.
    await expect(
      startThread({ ...agy("9"), dialectId: undefined }),
    ).resolves.toBeDefined();

    // A resumed session keeps its saved model: no blind switch, and the prompt goes out.
    const requestLog = join(workspaceDir, "agy-resume.jsonl");
    const threadId = "thread-agy-resume-unlisted";
    const resumeId = sendRequest("thread/resume", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        model: "fake/strong",
        providerOptions: {
          acpDialect: "antigravity",
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              ...agy("9").envVars,
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_REQUEST_LOG: requestLog,
            },
          }),
        },
      }),
      providerThreadId: "agy-saved-session",
    });
    const resumed = providerThreadIdOf(await waitForResponse(resumeId));
    expect(resumed).toBe("agy-saved-session");
    startedProviderThreadIds.push(resumed);
    roomThreadIdByProviderThreadId.set(resumed, threadId);
    const turn = sendTurnRequest("turn/start", resumed, {
      input: [{ type: "text", text: "hello", mentions: [] }],
    });
    expect((await waitForResponse(turn)).error).toBeUndefined();
    const methods = await waitFor(() => {
      const logged = loggedAcpRequests(requestLog).map(({ method }) => method);
      return logged.includes("session/prompt") ? logged : undefined;
    }, "the resumed prompt");
    expect(methods).not.toContain("session/set_config_option");
  }, 15_000);

  it("ends a model retry wait on Stop or release, and sends no prompt (#3036)", async () => {
    const promptLog = join(workspaceDir, "prompts.log");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_PROMPT_LOG: promptLog,
    };
    // The new agent rejects its first model try (set_config_option, then set_model), then waits to retry.
    const rejecting = (log: string) => ({
      ...envVars,
      FAKE_ACP_MODEL_REJECTS: "2",
      FAKE_ACP_REQUEST_LOG: log,
    });
    const rejected = (log: string) =>
      waitFor(
        () =>
          (existsSync(log) &&
            readFileSync(log, "utf8").includes('"session/set_model"')) ||
          undefined,
        "the rejected model",
      );

    // Stop while a turn's new model rebuilds the session.
    const { bbThreadId, providerThreadId } = await startThread({
      envVars,
      model: "fake/default",
    });
    const turn = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "one", mentions: [] }],
      options: executionOptions({
        model: "fake/strong",
        envVars: rejecting(join(workspaceDir, "turn.log")),
        providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
      }),
    });
    await rejected(join(workspaceDir, "turn.log"));
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/stopRequested",
        params: { threadId: bbThreadId },
      }),
    );
    expect((await waitForResponse(turn)).error).toMatchObject({
      message: expect.stringContaining("not sent"),
      data: { reason: "stopped_before_send" },
    });
    expect(existsSync(promptLog)).toBe(false);

    // Release while a new thread waits: its start fails now, not a second later.
    const threadId = "thread-release-during-model-retry";
    const start = sendRequest("thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        model: "fake/strong",
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: rejecting(join(workspaceDir, "start.log")),
          }),
        },
      }),
    });
    await rejected(join(workspaceDir, "start.log"));
    await waitForResponse(
      sendRequest("thread/stop", {
        threadId,
        providerThreadId: threadId,
        intent: "release",
        activeTurnId: null,
      }),
    );
    const released = Date.now();
    expect((await waitForResponse(start)).error?.message).toContain(
      "not running",
    );
    expect(Date.now() - released).toBeLessThan(500);
  });

  it("rebuilds the session when a turn picks a different model", async () => {
    const envVars = { FAKE_ACP_MODEL_CONFIG: "1" };
    const { providerThreadId } = await startThread({
      envVars,
      model: "fake/default",
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/strong",
        providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
      }),
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/strong");
    expect(
      output.messages.some((message) => message.method === "session/replaced"),
    ).toBe(true);
  });

  it("switches Hermes models in place and keeps the session alive when a model is rejected (#2822)", async () => {
    const envVars = { FAKE_ACP_MODEL_CONFIG: "1" };
    const { providerThreadId } = await startThread({
      dialectId: "hermes",
      envVars,
      model: "fake/default",
    });

    // Rejected switch leaves the working session intact instead of tearing it down.
    const rejected = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/gone",
        providerOptions: {
          acpDialect: "hermes",
          acpLaunchSpec: acpLaunchSpec({ envVars }),
        },
      }),
    });
    expect((await waitForResponse(rejected)).error?.message).toContain(
      'Model "fake/gone" rejected',
    );

    // Switching to a valid model works right away on the same session (no session/replaced).
    const recovered = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/strong",
        providerOptions: {
          acpDialect: "hermes",
          acpLaunchSpec: acpLaunchSpec({ envVars }),
        },
      }),
    });
    expect((await waitForResponse(recovered)).error).toBeUndefined();
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/strong");
    expect(
      output.messages.some((message) => message.method === "session/replaced"),
    ).toBe(false);
  });

  it("restores the working session in the background when a rebuild rejects a new model (#2822)", async () => {
    const envVars = { FAKE_ACP_MODEL_CONFIG: "1", FAKE_ACP_LOAD_SESSION: "1" };
    const { providerThreadId } = await startThread({
      envVars,
      model: "fake/default",
    });

    const rejected = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/gone",
        providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
      }),
    });
    expect((await waitForResponse(rejected)).error?.message).toContain(
      'Model "fake/gone" rejected',
    );

    // Next turn waits for the background restore instead of failing with "No active ACP session".
    const recovered = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/default",
        providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
      }),
    });
    expect((await waitForResponse(recovered)).error).toBeUndefined();
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/default");
  });

  it("tags the missing session after a rejected model it can't restore, so the host reopens it (#3315)", async () => {
    const envVars = { FAKE_ACP_MODEL_CONFIG: "1" };
    const { providerThreadId } = await startThread({
      envVars,
      model: "fake/default",
    });
    const turn = (model: string) =>
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "hi", mentions: [] }],
        options: executionOptions({
          model,
          providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
        }),
      });
    expect((await waitForResponse(turn("fake/gone"))).error?.message).toContain(
      'Model "fake/gone" rejected',
    );
    expect((await waitForResponse(turn("fake/default"))).error).toMatchObject({
      message: "No active ACP session",
      data: { reason: "no_active_session" },
    });
  });

  it("cancels a hung background restore on thread/stop without blocking (#2822)", async () => {
    const requestLog = join(workspaceDir, "hung-restore-requests.jsonl");
    const { bbThreadId, providerThreadId } = await startThread({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_LOAD_SESSION: "1",
        FAKE_ACP_HANG_LOAD: "1",
        FAKE_ACP_REQUEST_LOG: requestLog,
      },
      model: "fake/default",
    });

    // Rebuild with a rejected model uses non-hanging load, then schedules background restore with the hanging env.
    const rejected = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
      options: executionOptions({
        model: "fake/gone",
        envVars: { FAKE_ACP_HANG_LOAD: "0" },
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_MODEL_CONFIG: "1",
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_HANG_LOAD: "1",
              FAKE_ACP_REQUEST_LOG: requestLog,
            },
          }),
        },
      }),
    });
    expect((await waitForResponse(rejected)).error?.message).toContain(
      'Model "fake/gone" rejected',
    );

    // Wait for the background restore's hanging session/load (2nd session/load after the rebuild's).
    await waitFor(() => {
      if (!existsSync(requestLog)) return false;
      const loads = readFileSync(requestLog, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.includes('"session/load"'));
      return loads.length >= 2;
    }, "background restore session/load");

    const stopId = sendRequest("thread/stop", {
      threadId: bbThreadId,
      providerThreadId,
      intent: "interrupt",
      activeTurnId: null,
    });
    expect((await waitForResponse(stopId)).error).toBeUndefined();
  });

  it("selects ACP-native models from session models state", async () => {
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_MODELS_FIELD: "1" },
      model: "fake/strong",
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-model:fake/strong");
  });

  it("selects ACP-native reasoning with session/set_config_option before the first prompt", async () => {
    const { providerThreadId } = await startThread({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
      },
      model: "fake/strong",
      reasoningLevel: "max",
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-effort", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-effort:xhigh");
  });

  it("applies configured native reasoning when the ACP agent does not advertise thought_level", async () => {
    const { providerThreadId } = await startThread({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_ACCEPT_NATIVE_REASONING: "1",
      },
      model: "fake/strong",
      reasoningLevel: "max",
      nativeReasoning: {
        configId: "reasoning_effort",
        supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultLevel: "medium",
      },
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-selected-effort", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-effort:max");
  });

  it("keeps ACP-native models without thought_level at the single managed level", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODEL_CONFIG: "1" },
    });

    const response = await waitForResponse(modelListId);
    const models = (
      response.result as {
        models: {
          id: string;
          supportedReasoningEfforts: { reasoningEffort: string }[];
        }[];
      }
    ).models;
    expect(
      models.find((model) => model.id === "fake/strong")
        ?.supportedReasoningEfforts,
    ).toEqual([{ reasoningEffort: "medium", description: expect.any(String) }]);
  });

  it("keeps reasoning empty when an ACP-native model advertises only unmapped thought levels", async () => {
    const modelListId = sendModelList({
      envVars: {
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_UNMAPPED_REASONING_CONFIG: "1",
      },
    });

    const response = await waitForResponse(modelListId);
    const models = (
      response.result as {
        models: {
          id: string;
          supportedReasoningEfforts: { reasoningEffort: string }[];
        }[];
      }
    ).models;
    expect(
      models.find((model) => model.id === "fake/strong")
        ?.supportedReasoningEfforts,
    ).toEqual([]);
  });

  it("shows configured native reasoning for ACP-native models without thought_level", async () => {
    const modelListId = sendModelList({
      envVars: { FAKE_ACP_MODEL_CONFIG: "1" },
      nativeReasoning: {
        configId: "reasoning_effort",
        supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultLevel: "medium",
      },
    });

    const response = await waitForResponse(modelListId);
    const models = (
      response.result as {
        models: {
          id: string;
          supportedReasoningEfforts: { reasoningEffort: string }[];
          defaultReasoningEffort: string;
        }[];
      }
    ).models;
    const strong = models.find((model) => model.id === "fake/strong");
    expect(strong?.defaultReasoningEffort).toBe("medium");
    expect(strong?.supportedReasoningEfforts).toEqual([
      { reasoningEffort: "none", description: "No extended thinking" },
      { reasoningEffort: "low", description: "Low reasoning effort" },
      { reasoningEffort: "medium", description: "Medium reasoning effort" },
      { reasoningEffort: "high", description: "High reasoning effort" },
      { reasoningEffort: "xhigh", description: "Extra high reasoning effort" },
      { reasoningEffort: "max", description: "Maximum reasoning effort" },
    ]);
  });

  it("does not leak bridge-only Electron env to the spawned agent", async () => {
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    const { providerThreadId } = await startThread();

    sendTurnRequest("turn/start", providerThreadId, {
      input: [
        { type: "text", text: "echo-electron-run-as-node", mentions: [] },
      ],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("electron-run-as-node:missing");
  });

  it("preserves Electron Node mode for the dynamic-tool MCP process only", async () => {
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    const { providerThreadId } = await startThread({
      dynamicTools: [
        {
          name: "update_environment_directory",
          description: "Move this thread to another environment directory.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ],
    });

    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
    });
    await waitForTurnCompleted();

    const configPrefix = "mcp-server-config:";
    const configText = agentMessageTexts().find((text) =>
      text.startsWith(configPrefix),
    );
    if (!configText) {
      throw new Error("Fake ACP agent did not report MCP server config");
    }
    const [mcpServerConfig] = JSON.parse(
      configText.slice(configPrefix.length),
    ) as { env: { name: string; value: string }[] }[];
    expect(
      mcpServerConfig?.env.find(({ name }) => name === "ELECTRON_RUN_AS_NODE")
        ?.value,
    ).toBe("1");

    sendTurnRequest("turn/start", providerThreadId, {
      input: [
        { type: "text", text: "echo-electron-run-as-node", mentions: [] },
      ],
    });
    await waitFor(
      () =>
        agentMessageTexts().find(
          (text) => text === "electron-run-as-node:missing",
        ),
      "agent environment report",
    );
  });

  it("warns and launches the family id when a reasoning variant is missing", async () => {
    chmodSync(FAKE_AGENT_PATH, 0o755);
    const cliModelLaunch = {
      agent: { command: FAKE_AGENT_PATH, args: [] },
      modelListArgs: ["--list-models"],
      selectFlag: "--model",
      envVars: { FAKE_ACP_MODEL_LINES: "solo-2 - Solo Two" },
    };
    await waitForResponse(sendModelList(cliModelLaunch));

    const { providerThreadId } = await startThread({
      ...cliModelLaunch,
      model: "solo-2",
      reasoningLevel: "max",
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-argv", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(
      agentMessageTexts().some((text) => text === "argv:--model solo-2"),
    ).toBe(true);
    expect(threadEventsOfType("provider/warning").at(-1)).toMatchObject({
      summary: expect.stringContaining("no max reasoning variant"),
    });
  });

  it("starts a session and runs a prompt turn end to end", async () => {
    const { bbThreadId, providerThreadId } = await startThread();
    expect(providerThreadId).toMatch(/^fake-sess-\d+$/);

    const identity = notifications("thread/identity").at(-1);
    expect(identity?.params).toEqual({
      threadId: bbThreadId,
      providerThreadId,
      sessionRestorable: false,
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hello there", mentions: [] }],
    });
    await waitForResponse(turnId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(threadEventsOfType("turn/started")).toHaveLength(1);
    expect(agentMessageTexts()).toContain("echo:hello there");
  });

  it("rebuilds the agent with environment from a later turn", async () => {
    const envVars = { FAKE_ACP_LOAD_SESSION: "1", FAKE_ACP_PROMPT_ERROR: "1" };
    const { providerThreadId } = await startThread({ envVars });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "fresh environment", mentions: [] }],
      options: executionOptions({
        envVars: { FAKE_ACP_PROMPT_ERROR: "0" },
        providerOptions: { acpLaunchSpec: acpLaunchSpec({ envVars }) },
      }),
    });

    expect((await waitForResponse(turnId)).error).toBeUndefined();
    expect(await waitForTurnCompleted()).toMatchObject({ status: "completed" });
    expect(agentMessageTexts()).toContain("echo:fresh environment");
    expect(notifications("session/replaced")).toHaveLength(1);
  });

  const lostSession = {
    code: -32603,
    message: "Internal error",
    data: { details: "Session not found" },
  };
  // The ACP SDK's RequestError.sessionNotFound, used by Claude ACP.
  const sdkSessionNotFound = {
    code: -32002,
    message: "Resource not found",
    data: { sessionId: "{session}" },
  };
  const missingFile = {
    code: -32002,
    message: "Resource not found",
    data: { details: "/tmp/{session}/notes.md" },
  };
  it.each([
    {
      stop: undefined,
      failLoad: false,
      sent: ["one", "two", "three"],
      launches: 2,
    },
    { stop: undefined, failLoad: true, sent: ["one", "two"], launches: 3 },
    { stop: "thread/stop", failLoad: false, sent: ["one", "two"], launches: 1 },
    {
      stop: "thread/stopRequested",
      failLoad: false,
      sent: ["one", "two"],
      launches: 1,
    },
    // A live agent that lost the session reloads it, else starts fresh (#889).
    {
      failLoad: false,
      error: lostSession,
      sent: ["one", "two", "three"],
      launches: 2,
    },
    {
      failLoad: true,
      error: lostSession,
      sent: ["one", "two", "three"],
      launches: 2,
    },
    {
      failLoad: false,
      error: sdkSessionNotFound,
      sent: ["one", "two", "three"],
      launches: 2,
    },
    {
      stop: "thread/stop",
      error: lostSession,
      sent: ["one", "two"],
      launches: 1,
    },
    {
      stop: "thread/stopRequested",
      error: lostSession,
      sent: ["one", "two"],
      launches: 1,
    },
    // A missing file (-32002) is not a lost session, even in a folder named
    // after the session: the session is kept.
    {
      failLoad: false,
      error: missingFile,
      sent: ["one", "two", "three"],
      launches: 1,
    },
  ])(
    "restarts an agent whose stream closed (#890) or session was lost (#889): %o",
    async ({ stop, failLoad, error, sent, launches }) => {
      const kept = error === missingFile;
      const promptLog = join(workspaceDir, "prompts.log");
      const launchLog = join(workspaceDir, "launches.log");
      const { bbThreadId, providerThreadId } = await startThread({
        envVars: {
          FAKE_ACP_LOAD_SESSION: "1",
          ...(failLoad ? { FAKE_ACP_FAIL_LOAD: "1" } : {}),
          FAKE_ACP_CLOSED_STREAM_FILE: join(workspaceDir, "closed-stream"),
          ...(error
            ? { FAKE_ACP_CLOSED_STREAM_ERROR: JSON.stringify(error) }
            : {}),
          FAKE_ACP_PROMPT_LOG: promptLog,
          FAKE_ACP_LAUNCH_LOG: launchLog,
        },
      });
      const send = (text: string) =>
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        });
      for (const [index, text] of ["one", "two"].entries()) {
        expect((await waitForResponse(send(text))).error).toBeUndefined();
        await waitFor(() => threadEventsOfType("turn/completed")[index], text);
      }
      expect(notifications("error").map((m) => m.params)).toEqual([
        expect.objectContaining({
          message: kept
            ? `Resource not found: /tmp/${providerThreadId}/notes.md`
            : expect.stringContaining(". The agent lost"),
        }),
      ]);

      const third = send("three");
      if (stop === "thread/stop") {
        sendRequest("thread/stop", {
          threadId: bbThreadId,
          providerThreadId,
          intent: "interrupt",
          activeTurnId: null,
        });
      } else if (stop !== undefined) {
        handleLine(
          JSON.stringify({
            jsonrpc: "2.0",
            method: stop,
            params: { threadId: bbThreadId },
          }),
        );
      }
      const response = await waitForResponse(third);
      if (sent.length === 3) {
        expect(response.error).toBeUndefined();
        await waitFor(() => threadEventsOfType("turn/completed")[2], "three");
        expect(agentMessageTexts()).toEqual(
          kept ? ["echo:one"] : ["echo:one", "echo:three"],
        );
        expect(notifications("session/replaced").map((m) => m.params)).toEqual(
          kept ? [] : [expect.objectContaining({ contextLost: failLoad })],
        );
      } else {
        expect(response.error?.message).toContain("message was not sent");
        if (failLoad) {
          // Still marked: the retry reloads again rather than starting fresh.
          expect(
            (await waitForResponse(send("three"))).error?.message,
          ).toContain("not sent");
        }
      }
      expect(readFileSync(promptLog, "utf8").trim().split("\n")).toEqual(
        sent.map((t) => JSON.stringify(t)),
      );
      expect(readFileSync(launchLog, "utf8").trim().split("\n")).toHaveLength(
        launches,
      );
    },
  );

  const compactionLimit =
    "The compaction request cannot be reduced further without losing the latest exchange or checkpoint";
  it.each([
    { dialectId: "opencode", message: compactionLimit, hint: true },
    {
      dialectId: "opencode",
      message:
        "Internal error: Session too large to compact - context exceeds model limit even after stripping media",
      hint: true,
    },
    { dialectId: undefined, message: compactionLimit, hint: false },
    {
      dialectId: "opencode",
      message: "Input file is too large to compact",
      hint: false,
    },
  ])(
    "hints a new thread only for OpenCode's compaction limit error (#2780): %o",
    async ({ dialectId, message, hint }) => {
      const envVars = {
        FAKE_ACP_CLOSED_STREAM_FILE: join(workspaceDir, "closed"),
        FAKE_ACP_CLOSED_STREAM_ERROR: JSON.stringify({ code: -32603, message }),
      };
      const { providerThreadId } = await startThread({
        envVars,
        ...(dialectId ? { dialectId } : {}),
      });
      for (const [index, text] of ["one", "two"].entries()) {
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        });
        await waitFor(() => threadEventsOfType("turn/completed")[index], text);
      }
      expect(notifications("error")[0]?.params).toMatchObject({
        message: hint
          ? expect.stringMatching(
              /^This chat is too long.*child\)\. (?:The compaction request cannot|Internal error: Session too large)/,
            )
          : message,
      });
    },
  );

  it("sends no Manual Antigravity prompt where agy would run the folder's own code, and sends it in Full access", async () => {
    const requestLog = join(workspaceDir, "requests.jsonl");
    const envVars = { FAKE_ACP_REQUEST_LOG: requestLog };
    const prompts = () =>
      loggedAcpRequests(requestLog).filter(
        (request) => request.method === "session/prompt",
      ).length;
    const send = (providerThreadId: string, input: unknown[]) =>
      sendTurnRequest("turn/start", providerThreadId, { input });
    const text = (value: string) => [{ type: "text", text: value, mentions: [] }];
    const manual = await startThread({
      envVars,
      dialectId: "antigravity",
      permissionMode: "accept-edits",
    });
    send(manual.providerThreadId, text("clean"));
    expect(await waitForTurnCompleted()).toMatchObject({ status: "completed" });
    expect(prompts()).toBe(1);

    const hooks = join(workspaceDir, ".agents", "hooks.json");
    mkdirSync(dirname(hooks));
    writeFileSync(hooks, "{}");
    const refused = `Antigravity can run code from ${hooks} without asking`;
    const blocked = send(manual.providerThreadId, text("hooked"));
    expect((await waitForResponse(blocked)).error?.message).toContain(refused);
    await waitFor(() => threadEventsOfType("turn/completed")[1], "refusal");
    expect(threadEventsOfType("turn/completed")[1]).toMatchObject({
      status: "failed",
    });
    expect(notifications("error").at(-1)?.params).toMatchObject({
      message: expect.stringContaining(refused),
    });
    send(manual.providerThreadId, compactCommandInput());
    await waitFor(() => threadEventsOfType("turn/completed")[2], "compaction");
    expect(threadEventsOfType("turn/completed")[2]).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining(refused) },
    });
    expect(prompts()).toBe(1);

    const full = await startThread({ envVars, dialectId: "antigravity" });
    send(full.providerThreadId, text("full"));
    await waitFor(() => threadEventsOfType("turn/completed")[3], "full turn");
    expect(threadEventsOfType("turn/completed")[3]).toMatchObject({
      status: "completed",
    });
    expect(prompts()).toBe(2);
  });

  it("tells the user to send continue after Antigravity's rejected-token 401, which then completes (#2383)", async () => {
    const message =
      "UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.";
    const requestLog = join(workspaceDir, "requests.jsonl");
    const envVars = {
      FAKE_ACP_PROMPT_ERROR_ONCE: JSON.stringify({ code: -32603, message }),
      FAKE_ACP_REQUEST_LOG: requestLog,
    };
    const { providerThreadId } = await startThread({
      envVars,
      dialectId: "antigravity",
    });
    for (const [index, text] of ["work", "continue"].entries()) {
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text, mentions: [] }],
      });
      await waitFor(() => threadEventsOfType("turn/completed")[index], text);
    }
    expect(notifications("error")[0]?.params).toMatchObject({
      message: `${message} Antigravity rejected its sign-in token during this turn. Send "continue" once; if it fails again, sign in to Antigravity again.`,
    });
    expect(
      threadEventsOfType("turn/completed").map((event) => event.status),
    ).toEqual(["failed", "completed"]);
    expect(agentMessageTexts()).toContain("echo:continue");
    const requests = loggedAcpRequests(requestLog);
    expect(
      requests.filter((request) => request.method === "session/new"),
    ).toHaveLength(1);
    const prompts = requests.filter(
      (request) => request.method === "session/prompt",
    );
    expect(prompts.map((request) => request.params?.sessionId)).toEqual([
      providerThreadId,
      providerThreadId,
    ]);

    // A 503 that quotes an earlier 401 is not the token's rejection.
    const quoted = `UNAVAILABLE (code 503): retry after ${message}`;
    const other = await startThread({
      envVars: {
        FAKE_ACP_PROMPT_ERROR_ONCE: JSON.stringify({
          code: -32603,
          message: quoted,
        }),
      },
      dialectId: "antigravity",
    });
    sendTurnRequest("turn/start", other.providerThreadId, {
      input: [{ type: "text", text: "work", mentions: [] }],
    });
    await waitFor(() => notifications("error")[1], "second error");
    expect(notifications("error")[1]?.params).toMatchObject({
      message: quoted,
    });
  });

  const firstReplyHint =
    /^The agent's starting prompt and your message don't fit.*new thread with a shorter message.*larger window\. The compaction/;
  it.each<{ restore?: Record<string, string>; fork?: true; hint: RegExp }>([
    { restore: undefined, hint: firstReplyHint },
    {
      restore: { FAKE_ACP_REPLY_ON_LOAD: "1" },
      hint: /^This chat is too long.*child\)\. The compaction/,
    },
    { restore: {}, hint: firstReplyHint },
    {
      restore: { FAKE_ACP_REPLY_ON_LOAD: "1", FAKE_ACP_FAIL_LOAD: "1" },
      hint: firstReplyHint,
    },
    { fork: true, hint: /^This chat is too long.*child\)\. The compaction/ },
  ])(
    "advises a larger context window for OpenCode's compaction limit before the agent's first reply (#3107): %o",
    async ({ restore, fork, hint }) => {
      const envVars = {
        ...restore,
        FAKE_ACP_LOAD_SESSION: "1",
        FAKE_ACP_FORK_SESSION: "1",
        FAKE_ACP_PROMPT_ERROR: JSON.stringify({
          code: -32603,
          message: compactionLimit,
        }),
      };
      const started = await startThread({ envVars, dialectId: "opencode" });
      let { providerThreadId } = started;
      const options = executionOptions({
        providerOptions: {
          acpDialect: "opencode",
          acpLaunchSpec: acpLaunchSpec({ envVars }),
        },
      });
      if (fork) {
        const forkId = sendRequest("thread/fork", {
          threadId: "thread-fork-3107",
          cwd: workspaceDir,
          instructionMode: "append",
          options,
          sourceProviderThreadId: providerThreadId,
        });
        providerThreadId = providerThreadIdOf(await waitForResponse(forkId));
        startedProviderThreadIds.push(providerThreadId);
      }
      if (restore) {
        await stopThread(providerThreadId);
        const resumeId = sendRequest("thread/resume", {
          threadId: started.bbThreadId,
          cwd: workspaceDir,
          instructionMode: "append",
          options,
          providerThreadId,
        });
        providerThreadId = providerThreadIdOf(await waitForResponse(resumeId));
      }
      for (const [index, text] of ["one", "two"].entries()) {
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        });
        await waitFor(() => threadEventsOfType("turn/completed")[index], text);
      }
      expect(notifications("error").map((error) => error.params)).toEqual(
        [0, 1].map(() =>
          expect.objectContaining({ message: expect.stringMatching(hint) }),
        ),
      );
    },
  );

  it("authenticates ACP sessions with cached tokens when advertised", async () => {
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_AUTH_METHODS: "cached_token" },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-auth-method", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("auth-method:cached_token");
  });

  it("prefers xAI API-key auth when XAI_API_KEY is available", async () => {
    const { providerThreadId } = await startThread({
      envVars: {
        FAKE_ACP_AUTH_METHODS: "cached_token,xai.api_key",
        XAI_API_KEY: "xai-test-key",
      },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-auth-method", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("auth-method:xai.api_key");
  });

  it("lets agents surface their own error for unsupported advertised auth methods", async () => {
    nextThreadSerial += 1;
    const id = sendRequest("thread/start", {
      threadId: `thread-${nextThreadSerial}`,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_AUTH_METHODS: "agent.login" },
          }),
        },
      }),
    });
    const response = await waitForResponse(id);

    expect(response.error?.message).toContain("Authentication required");
    expect(response.error?.message).not.toContain("does not support");
    expect(response.error?.data).toMatchObject({
      recovery: { kind: "authRequired", retryable: false },
    });
  });

  it("keeps a non-auth session failure untyped when the agent advertises a login bb cannot perform", async () => {
    const response = await startThreadResponse({
      FAKE_ACP_AUTH_METHODS: "agent.login",
      FAKE_ACP_AUTH_OPTIONAL: "1",
      FAKE_ACP_SESSION_NEW_ERROR:
        "workspace /nope/does/not/exist is not a directory",
    });

    expect(response.error?.message).toContain(
      "workspace /nope/does/not/exist is not a directory",
    );
    expect(response.error?.data).toBeUndefined();
  });

  it("keeps an agent exit during session/new untyped when the agent advertises a login bb cannot perform", async () => {
    const response = await startThreadResponse({
      FAKE_ACP_AUTH_METHODS: "agent.login",
      FAKE_ACP_AUTH_OPTIONAL: "1",
      FAKE_ACP_EXIT_ON_SESSION_NEW: "7",
    });

    expect(response.error?.message).toMatch(/exited \(code 7/u);
    expect(response.error?.data).toBeUndefined();
  });

  it("passes dynamic tools to ACP sessions as an MCP server", async () => {
    const { providerThreadId } = await startThread({
      dynamicTools: [
        {
          name: "update_environment_directory",
          description: "Move this thread to another environment directory.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ],
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-servers", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain(
      `mcp-servers:${ACP_BRIDGE_MCP_SERVER_NAME}`,
    );
  });

  it("approves Cursor session MCP servers for the session lifetime (#2018)", async () => {
    const cursorAgent = join(workspaceDir, "cursor-agent");
    const cursorDataDir = join(workspaceDir, "cursor-data");
    symlinkSync(process.execPath, cursorAgent);
    const { providerThreadId } = await startThread({
      agent: { command: cursorAgent, args: [FAKE_AGENT_PATH] },
      envVars: { CURSOR_DATA_DIR: cursorDataDir },
      dynamicTools: [
        {
          name: "update_environment_directory",
          description: "Move this thread to another environment directory.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    const projectSlug = workspaceDir
      .replace(/[^a-zA-Z0-9]/gu, "-")
      .replace(/-+/gu, "-")
      .replace(/^-+|-+$/gu, "");
    const approvalPath = join(
      cursorDataDir,
      "projects",
      projectSlug,
      "mcp-approvals.json",
    );
    const approvals = JSON.parse(readFileSync(approvalPath, "utf8")) as unknown;
    expect(approvals).toEqual([
      expect.stringMatching(`^${ACP_BRIDGE_MCP_SERVER_NAME}-[a-f0-9]{16}$`),
    ]);

    await stopThread(providerThreadId);
    expect(JSON.parse(readFileSync(approvalPath, "utf8")) as unknown).toEqual(
      [],
    );
  });

  it("forwards ACP dynamic tool calls through the runtime tool-call contract", async () => {
    const { bbThreadId, providerThreadId } = await startThread({
      dynamicTools: [
        {
          name: "update_environment_directory",
          description: "Move this thread to another environment directory.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ],
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const configPrefix = "mcp-server-config:";
    const configText = agentMessageTexts().find((text) =>
      text.startsWith(configPrefix),
    );
    if (!configText) {
      throw new Error("Fake ACP agent did not report MCP server config");
    }
    const [mcpServerConfig] = JSON.parse(
      configText.slice(configPrefix.length),
    ) as { env: { name: string; value: string }[]; name: string }[];
    if (!mcpServerConfig) {
      throw new Error("Fake ACP agent reported no MCP server config");
    }
    expect(mcpServerConfig?.name).toBe(ACP_BRIDGE_MCP_SERVER_NAME);
    const env = new Map(
      mcpServerConfig.env.map(({ name, value }) => [name, value]),
    );
    const host = env.get("ROOM_ACP_DYNAMIC_TOOL_HOST");
    const port = Number(env.get("ROOM_ACP_DYNAMIC_TOOL_PORT"));
    const threadId = env.get("ROOM_ACP_DYNAMIC_TOOL_THREAD_ID");
    const token = env.get("ROOM_ACP_DYNAMIC_TOOL_TOKEN");
    if (!host || !Number.isInteger(port) || !threadId || !token) {
      throw new Error("MCP server config is missing dynamic tool bridge env");
    }

    const bridgeCall = callDynamicToolBridge({
      callId: "test-dynamic-tool-call",
      host,
      port,
      threadId,
      token,
      tool: "update_environment_directory",
      toolArguments: { path: "/tmp/next-worktree" },
    });
    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "item/tool/call" && message.id !== undefined,
        ),
      "forwarded dynamic tool call",
    );
    expect(forwarded.params).toMatchObject({
      arguments: { path: "/tmp/next-worktree" },
      providerThreadId,
      threadId: bbThreadId,
      tool: "update_environment_directory",
      turnId: null,
    });

    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: {
          success: true,
          contentItems: [
            { type: "inputText", text: "environment directory updated" },
          ],
        },
      }),
    );

    await expect(bridgeCall).resolves.toEqual({
      content: "environment directory updated",
      contentBlocks: [{ type: "text", text: "environment directory updated" }],
      images: [],
      isError: false,
      ok: true,
    });
  });

  it.each(["socket-close", "provider-exit", "turn-end"])(
    "cancels the runtime tool request after %s",
    async (kind) => {
      const { providerThreadId } = await startThread({
        dynamicTools: [
          {
            name: "update_environment_directory",
            description: "Move this thread to another environment directory.",
            inputSchema: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
      });

      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
      });
      await waitForResponse(turnId);
      await waitForTurnCompleted();

      const configPrefix = "mcp-server-config:";
      const configText = agentMessageTexts().find((text) =>
        text.startsWith(configPrefix),
      );
      if (!configText) {
        throw new Error("Fake ACP agent did not report MCP server config");
      }
      const [mcpServerConfig] = JSON.parse(
        configText.slice(configPrefix.length),
      ) as { env: { name: string; value: string }[]; name: string }[];
      if (!mcpServerConfig) {
        throw new Error("Fake ACP agent reported no MCP server config");
      }
      expect(mcpServerConfig?.name).toBe(ACP_BRIDGE_MCP_SERVER_NAME);
      const env = new Map(
        mcpServerConfig.env.map(({ name, value }) => [name, value]),
      );
      const host = env.get("ROOM_ACP_DYNAMIC_TOOL_HOST");
      const port = Number(env.get("ROOM_ACP_DYNAMIC_TOOL_PORT"));
      const threadId = env.get("ROOM_ACP_DYNAMIC_TOOL_THREAD_ID");
      const token = env.get("ROOM_ACP_DYNAMIC_TOOL_TOKEN");
      if (!host || !Number.isInteger(port) || !threadId || !token) {
        throw new Error("MCP server config is missing dynamic tool bridge env");
      }

      const controller = new AbortController();
      const bridgeCall = callDynamicToolBridge({
        callId: "cancelled-tool-call",
        host,
        port,
        threadId,
        token,
        tool: "update_environment_directory",
        toolArguments: {},
        signal: controller.signal,
      }).catch((error) => error);
      const forwarded = await waitFor(
        () =>
          output.messages.find(
            (message) =>
              message.method === "item/tool/call" && message.id !== undefined,
          ),
        "forwarded request",
      );
      if (kind === "socket-close") {
        controller.abort();
        expect(await bridgeCall).toBeInstanceOf(Error);
      } else {
        sendTurnRequest("turn/start", providerThreadId, {
          input: [
            {
              type: "text",
              text: kind === "provider-exit" ? "die" : "done",
              mentions: [],
            },
          ],
        });
        await expect(bridgeCall).resolves.toMatchObject({
          ok: false,
          error: "ACP dynamic tool call cancelled",
        });
      }
      const cancellation = await waitFor(
        () =>
          output.messages.find(
            (message) => message.method === "notifications/cancelled",
          ),
        "runtime cancellation",
      );
      expect(cancellation.params).toEqual({ requestId: forwarded.id });
      handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: forwarded.id,
          result: { success: true, contentItems: [] },
        }),
      );
      expect(
        output.messages.filter(
          (message) => message.method === "notifications/cancelled",
        ),
      ).toHaveLength(1);
    },
  );

  it("keeps the dynamic-tool TCP server alive after a client reset on initialize", async () => {
    const { bbThreadId, providerThreadId } = await startThread({
      dynamicTools: [
        {
          name: "update_environment_directory",
          description: "Move this thread to another environment directory.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      ],
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const configPrefix = "mcp-server-config:";
    const configText = agentMessageTexts().find((text) =>
      text.startsWith(configPrefix),
    );
    if (!configText) {
      throw new Error("Fake ACP agent did not report MCP server config");
    }
    const [mcpServerConfig] = JSON.parse(
      configText.slice(configPrefix.length),
    ) as { env: { name: string; value: string }[]; name: string }[];
    if (!mcpServerConfig) {
      throw new Error("Fake ACP agent reported no MCP server config");
    }
    const env = new Map(
      mcpServerConfig.env.map(({ name, value }) => [name, value]),
    );
    const host = env.get("ROOM_ACP_DYNAMIC_TOOL_HOST");
    const port = Number(env.get("ROOM_ACP_DYNAMIC_TOOL_PORT"));
    const threadId = env.get("ROOM_ACP_DYNAMIC_TOOL_THREAD_ID");
    const token = env.get("ROOM_ACP_DYNAMIC_TOOL_TOKEN");
    if (!host || !Number.isInteger(port) || !threadId || !token) {
      throw new Error("MCP server config is missing dynamic tool bridge env");
    }

    const uncaught: Error[] = [];
    const recordUncaught = (error: Error) => {
      uncaught.push(error);
    };
    process.on("uncaughtException", recordUncaught);
    try {
      await new Promise<void>((resolve) => {
        const socket = createConnection({ host, port });
        socket.on("connect", () => {
          socket.write(
            `${JSON.stringify({
              kind: "initialized",
              threadId,
              token,
              toolCount: 1,
            })}\n`,
          );
          socket.resetAndDestroy();
        });
        socket.on("error", () => {
          resolve();
        });
        socket.on("close", () => {
          resolve();
        });
      });
      await new Promise((resolveTick) => realSetTimeout(resolveTick, 50));
    } finally {
      process.off("uncaughtException", recordUncaught);
    }
    expect(uncaught).toEqual([]);

    const bridgeCall = callDynamicToolBridge({
      callId: "test-dynamic-tool-call-after-reset",
      host,
      port,
      threadId,
      token,
      tool: "update_environment_directory",
      toolArguments: { path: "/tmp/next-worktree" },
    });
    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "item/tool/call" &&
            message.id !== undefined &&
            (message.params as { callId?: unknown }).callId ===
              "test-dynamic-tool-call-after-reset",
        ),
      "forwarded dynamic tool call after reset",
    );
    expect(forwarded.params).toMatchObject({
      arguments: { path: "/tmp/next-worktree" },
      callId: "test-dynamic-tool-call-after-reset",
      providerThreadId,
      threadId: bbThreadId,
      tool: "update_environment_directory",
      turnId: null,
    });

    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: {
          success: true,
          contentItems: [
            { type: "inputText", text: "environment directory updated" },
          ],
        },
      }),
    );

    await expect(bridgeCall).resolves.toEqual({
      content: "environment directory updated",
      contentBlocks: [{ type: "text", text: "environment directory updated" }],
      images: [],
      isError: false,
      ok: true,
    });
  });

  it("lists skills/configure roots in canonical session instructions", async () => {
    const configureId = sendRequest("skills/configure", {
      roots: [
        {
          id: "root_a",
          path: "/staged/acp-skills",
          skills: [{ name: "deploy", description: "Ship the app." }],
        },
      ],
    });
    expect((await waitForResponse(configureId)).error).toBeUndefined();

    const promptLog = join(workspaceDir, "canonical-skills-prompt-log.jsonl");
    const threadId = "thread-canonical-skills";
    const startId = sendRequest("thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: {
        instructions: "Be terse.",
        envVars: { FAKE_ACP_PROMPT_LOG: promptLog },
        permissionMode: "full",
        permissionScope: "full",
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: {
          acpLaunchSpec: {
            displayName: "Fake ACP Agent",
            command: process.execPath,
            args: [FAKE_AGENT_PATH],
            env: {},
          },
        },
      },
    });
    const startResponse = await waitForResponse(startId);
    expect(startResponse.error).toBeUndefined();
    const providerThreadId =
      typeof startResponse.result === "object" &&
      startResponse.result !== null &&
      !Array.isArray(startResponse.result) &&
      typeof startResponse.result.providerThreadId === "string"
        ? startResponse.result.providerThreadId
        : "";
    startedProviderThreadIds.push(providerThreadId);

    const turnId = sendRequest("turn/start", {
      threadId,
      providerThreadId,
      clientRequestId: "creq_abcdefghjk",
      input: [{ type: "text", text: "hi", mentions: [] }],
      options: {
        permissionMode: "full",
        permissionScope: "full",
        approvalReviewer: null,
        permissionEscalation: null,
      },
    });
    await waitForResponse(turnId);
    await waitForFileWithRealTimer(promptLog);

    const prompt: unknown = JSON.parse(
      readFileSync(promptLog, "utf8").trim().split("\n")[0] ?? "null",
    );
    expect(prompt).toContain("Available Cloudroom skills:");
    expect(prompt).toContain(
      "- deploy: Ship the app. (SKILL.md: /staged/acp-skills/deploy/SKILL.md)",
    );
    await waitForResponse(sendRequest("skills/configure", { roots: [] }));
  });

  it("prepends instructions to the first prompt only", async () => {
    const { providerThreadId } = await startThread({
      instructions: "Be terse.",
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hi", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const texts = agentMessageTexts();
    expect(texts.at(-1)).toBe(
      "echo:<system_instructions>\nBe terse.\n</system_instructions>\nhi",
    );
  });

  it("auto-allows permission requests in full mode", async () => {
    const { providerThreadId } = await startThread({ permissionMode: "full" });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "request-permission", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    expect(
      output.messages.filter(
        (message) => message.method === "interaction/request",
      ),
    ).toHaveLength(0);
    expect(agentMessageTexts()).toContain("permission:yes");
  });

  it.each(["full", "accept-edits"] as const)(
    "follows %s permissions when a background job resumes after the turn",
    async (permissionMode) => {
      const triggerPath = join(workspaceDir, "background-permission");
      const resultPath = `${triggerPath}.result`;
      const { providerThreadId } = await startThread({
        permissionMode,
        envVars: { FAKE_ACP_BACKGROUND_PERMISSION: triggerPath },
      });
      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "request-permission", mentions: [] }],
      });
      await waitForResponse(turnId);
      await waitForTurnCompleted();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 3_000);
      writeFileSync(triggerPath, "resume");

      // The job's tool call opens a turn of its own, so its approval follows the mode as in any turn.
      const asked = (): BridgeJsonRpcOutputMessage[] =>
        output.messages.filter(
          (message) => message.method === "interaction/request",
        );
      if (permissionMode === "full") {
        await waitForFileWithRealTimer(resultPath);
        expect(readFileSync(resultPath, "utf8")).toBe("yes");
        expect(asked()).toHaveLength(0);
      } else {
        await waitFor(() => asked()[0], "forwarded permission request");
        expect(existsSync(resultPath)).toBe(false);
      }
      expect(threadEventsOfType("turn/started")).toHaveLength(2);
    },
  );

  it("forwards permission requests to the runtime in ask mode", async () => {
    const { bbThreadId, providerThreadId } = await startThread({
      permissionMode: "accept-edits",
      permissionEscalation: "ask",
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "request-permission", mentions: [] }],
    });
    await waitForResponse(turnId);

    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "interaction/request" &&
            message.id !== undefined,
        ),
      "forwarded permission request",
    );
    expect(forwarded.params).toMatchObject({
      threadId: bbThreadId,
      providerThreadId,
      turnId: null,
      payload: {
        kind: "approval",
        subject: expect.objectContaining({ command: "rm -rf /tmp/scratch" }),
      },
    });

    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: { decision: "deny" },
      }),
    );

    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain("permission:no");
  });

  it("presents an external-directory write permission as a file-change approval", async () => {
    const { providerThreadId } = await startThread({
      permissionMode: "accept-edits",
      permissionEscalation: "ask",
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [
        {
          type: "text",
          text: "request-external-directory-permission",
          mentions: [],
        },
      ],
    });
    await waitForResponse(turnId);
    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "interaction/request" &&
            message.id !== undefined,
        ),
      "forwarded permission request",
    );
    expect(forwarded.params).toMatchObject({
      payload: {
        kind: "approval",
        subject: {
          kind: "file_change",
          itemId: "write-tool-1",
          writeScope: "/tmp/qa-1719",
        },
      },
    });
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: { decision: "allow_once", grantedPermissions: null },
      }),
    );
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain("permission:yes");
  });

  it.each([
    ["kimi", "request-kimi-permission", "git diff --stat"],
    [undefined, "request-kimi-permission", "Bash"],
    ["kimi", "request-kimi-permission:other-id", "Bash"],
    ["kimi", "request-kimi-permission:structured", "git status"],
    ["kimi", "request-kimi-permission:titled", "git status"],
    ["kimi", "request-kimi-permission:output", "Bash"],
  ])(
    "shows a %s approval for %s the command %s (#2433)",
    async (dialectId, text, command) => {
      const { providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        ...(dialectId ? { dialectId } : {}),
      });
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        }),
      );
      const forwarded = await waitFor(
        () =>
          output.messages.find(
            (message) =>
              message.method === "interaction/request" &&
              message.id !== undefined,
          ),
        "forwarded permission request",
      );
      expect(forwarded.params).toMatchObject({
        payload: { subject: { kind: "command", command } },
      });
      await denyForwardedPermission();
      await waitForTurnCompleted();
    },
  );

  it.each([
    ["cursor", "pnpm test"],
    [undefined, "`pnpm test`"],
  ])(
    "shows a %s approval for a command named only in a code-tick title as %s (#3094)",
    async (dialectId, command) => {
      const { providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        ...(dialectId ? { dialectId } : {}),
      });
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [
            { type: "text", text: "request-titled-permission", mentions: [] },
          ],
        }),
      );
      const forwarded = await waitFor(
        () =>
          output.messages.find(
            (message) =>
              message.method === "interaction/request" &&
              message.id !== undefined,
          ),
        "forwarded permission request",
      );
      expect(forwarded.params).toMatchObject({
        payload: { subject: { kind: "command", command } },
      });
      await denyForwardedPermission();
      await waitForTurnCompleted();
    },
  );

  it("answers Allow for session with the agent's session option, never its Always allow", async () => {
    const { providerThreadId } = await startThread({
      permissionMode: "accept-edits",
      permissionEscalation: "ask",
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "request-permission", mentions: [] }],
    });
    await waitForResponse(turnId);
    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "interaction/request" &&
            message.id !== undefined,
        ),
      "forwarded permission request",
    );
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: { decision: "allow_for_session", grantedPermissions: null },
      }),
    );
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain("permission:session");
  });

  it("performs client fs writes inside the workspace and reports them", async () => {
    const targetPath = join(workspaceDir, "agent-output.txt");
    const { providerThreadId } = await startThread({
      permissionMode: "accept-edits",
      permissionEscalation: "ask",
      envVars: { FAKE_ACP_WRITE_PATH: targetPath },
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "write-file", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("write:ok");
    expect(readFileSync(targetPath, "utf8")).toBe("hello from agent\n");
    expect(
      threadEventsOfType("item/completed").map((event) => event.item),
    ).toContainEqual(
      expect.objectContaining({
        type: "fileChange",
        changes: [expect.objectContaining({ path: targetPath, kind: "add" })],
      }),
    );
  });

  it("denies client fs reads and writes outside the workspace in accept-edits mode", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "bb-acp-outside-"));
    const targetPath = join(outsideDir, "outside.txt");
    const secretPath = join(outsideDir, "secret.txt");
    writeFileSync(secretPath, "secret\n");
    try {
      const { providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        envVars: {
          FAKE_ACP_WRITE_PATH: targetPath,
          FAKE_ACP_READ_PATH: secretPath,
        },
      });
      for (const [index, text] of ["write-file", "read-file"].entries()) {
        const turnId = sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        });
        await waitForResponse(turnId);
        await waitFor(() => threadEventsOfType("turn/completed")[index], text);
      }

      expect(agentMessageTexts()).toContain("write:denied");
      expect(agentMessageTexts()).toContain("read:denied");
      expect(existsSync(targetPath)).toBe(false);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("keeps an older skill folder readable in accept-edits after a newer catalog (#4264)", async () => {
    const stage = mkdtempSync(join(tmpdir(), "bb-acp-skill-stage-"));
    const skillFile = join(stage, "old", "demo", "SKILL.md");
    mkdirSync(dirname(skillFile), { recursive: true });
    writeFileSync(skillFile, "demo skill\n");
    const configure = async (name: string) => {
      const id = sendRequest("skills/configure", {
        roots: [{ id: name, path: join(stage, name), skills: [] }],
      });
      expect((await waitForResponse(id)).error).toBeUndefined();
    };
    try {
      await configure("old");
      const { providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        envVars: { FAKE_ACP_READ_PATH: skillFile },
      });
      await configure("new");
      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "read-file", mentions: [] }],
      });
      await waitForResponse(turnId);
      await waitForTurnCompleted();

      expect(agentMessageTexts()).toContain("read:demo skill\n");
    } finally {
      await waitForResponse(sendRequest("skills/configure", { roots: [] }));
      rmSync(stage, { recursive: true, force: true });
    }
  });

  it("denies accept-edits writes through a workspace symlink that points outside", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "bb-acp-outside-"));
    const outsideFile = join(outsideDir, "outside.txt");
    const linkPath = join(workspaceDir, "notes.md");
    writeFileSync(outsideFile, "original\n");
    symlinkSync(outsideFile, linkPath);
    try {
      const { providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        envVars: { FAKE_ACP_WRITE_PATH: linkPath },
      });
      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "write-file", mentions: [] }],
      });
      await waitForResponse(turnId);
      await waitForTurnCompleted();

      expect(agentMessageTexts()).toContain("write:denied");
      expect(readFileSync(outsideFile, "utf8")).toBe("original\n");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("allows canonical accept-edits writes into a configured extra write root", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "bb-acp-extra-root-"));
    const targetPath = join(outsideDir, "outside.txt");
    try {
      const threadId = "thread-canonical-extra-root";
      const startId = sendRequest("thread/start", {
        threadId,
        cwd: workspaceDir,
        instructionMode: "append",
        options: {
          envVars: { FAKE_ACP_WRITE_PATH: targetPath },
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
          providerOptions: {
            additionalWorkspaceWriteRoots: [outsideDir],
            acpLaunchSpec: {
              displayName: "Fake ACP Agent",
              command: process.execPath,
              args: [FAKE_AGENT_PATH],
              env: {},
            },
          },
        },
      });
      const startResponse = await waitForResponse(startId);
      expect(startResponse.error).toBeUndefined();
      const providerThreadId =
        typeof startResponse.result === "object" &&
        startResponse.result !== null &&
        !Array.isArray(startResponse.result) &&
        typeof startResponse.result.providerThreadId === "string"
          ? startResponse.result.providerThreadId
          : "";
      startedProviderThreadIds.push(providerThreadId);

      const turnId = sendRequest("turn/start", {
        threadId,
        providerThreadId,
        clientRequestId: "creq_abcdefghjk",
        input: [{ type: "text", text: "write-file", mentions: [] }],
        options: {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
        },
      });
      await waitForResponse(turnId);
      const completed = await waitForTurnCompleted();

      expect(completed).toMatchObject({ status: "completed" });
      expect(agentMessageTexts()).toContain("write:ok");
      expect(readFileSync(targetPath, "utf8")).toBe("hello from agent\n");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("cancels a hung prompt and continues the same turn with steer input", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const steerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "steered", mentions: [] }],
    });
    await waitForResponse(steerId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(agentMessageTexts()).toContain("echo:steered");
    expect(agentMessageTexts()).not.toContain("echo:hang");
    expect(threadEventsOfType("turn/started")).toHaveLength(1);
    expect(threadEventsOfType("turn/completed")).toHaveLength(1);
  });

  it("keeps partial output from the cancelled prompt then continues", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "slow first", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitFor(
      () =>
        agentMessageTexts().includes("echo:slow first") ? true : undefined,
      "first prompt echo",
    );

    const steerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "steered", mentions: [] }],
    });
    await waitForResponse(steerId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(agentMessageTexts().join("")).toContain("echo:slow first");
    expect(agentMessageTexts().join("")).toContain("echo:steered");
    expect(threadEventsOfType("turn/started")).toHaveLength(1);
    expect(threadEventsOfType("turn/completed")).toHaveLength(1);
  });

  it("fails a Kimi turn whose steer got no reply, despite earlier output (#1721)", async () => {
    const { providerThreadId } = await startThread({ dialectId: "kimi" });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "slow first", mentions: [] }],
      }),
    );
    await waitFor(
      () =>
        agentMessageTexts().includes("echo:slow first") ? true : undefined,
      "first prompt echo",
    );
    sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "no-reply", mentions: [] }],
    });

    expect(await waitForTurnCompleted()).toMatchObject({ status: "failed" });
  });

  it("fails an Antigravity turn whose reply is its quota notice, as a limit blocked until its reset (#3995)", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "antigravity",
      providerId: "acp-antigravity",
    });
    const sentAt = Date.now();
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "quota-reply", mentions: [] }],
      }),
    );

    expect(await waitForTurnCompleted()).toMatchObject({ status: "failed" });
    expect(agentMessageTexts().join("")).not.toContain("Individual quota");
    expect(threadEventsOfType("provider/error").at(-1)).toMatchObject({
      detail: "Individual quota reached. Resets in 24m24s.",
      errorInfo: { category: "rate-limit", httpStatusCode: 429 },
    });
    const updates = threadEventsOfType("provider/rateLimits/updated") as {
      rateLimits: {
        providerId: string;
        status: string;
        windows: { resetsAtMs: number }[];
      };
    }[];
    expect(updates).toHaveLength(1);
    expect(updates[0]?.rateLimits).toMatchObject({
      providerId: "acp-antigravity",
      status: "blocked",
    });
    expect(
      updates[0]?.rateLimits.windows[0]?.resetsAtMs,
    ).toBeGreaterThanOrEqual(sentAt + 1_464_000);
  });

  it.each(["", " I switched providers and finished."])(
    "treats only a standalone Antigravity credit notice as a limit (#5654), suffix %j",
    async (suffix) => {
      const { providerThreadId } = await startThread({
        dialectId: "antigravity",
        providerId: "acp-antigravity",
      });
      const reply = "Your AI credits balance is too low to continue." + suffix;
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text: `reply:${reply}`, mentions: [] }],
        }),
      );
      const turn = await waitForTurnCompleted();
      if (suffix) {
        expect(turn.status).toBe("completed");
        expect(agentMessageTexts().join("")).toBe(reply);
        return;
      }
      expect(turn.status).toBe("failed");
      expect(threadEventsOfType("provider/error").at(-1)).toMatchObject({
        detail: reply,
        errorInfo: { category: "rate-limit", httpStatusCode: 429 },
      });
    },
  );

  it("fails an Antigravity turn on a mid-turn media-budget executor error without emitting a 429, and ignores plain text without ⚠", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "antigravity",
      providerId: "acp-antigravity",
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "media-budget-mid-turn", mentions: [] }],
      }),
    );

    expect(await waitForTurnCompleted()).toMatchObject({ status: "failed" });
    expect(threadEventsOfType("provider/error").at(-1)).toMatchObject({
      detail: expect.stringContaining("request inline media budget exceeded"),
    });
    expect(threadEventsOfType("provider/rateLimits/updated")).toHaveLength(0);

    // Without the leading "⚠", prose starting with "agent executor error:" completes normally.
    const beforeSecond = threadEventsOfType("turn/completed").length;
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [
          {
            type: "text",
            text: "reply:agent executor error: quoting docs",
            mentions: [],
          },
        ],
      }),
    );
    const secondDone = await waitFor(() => {
      const list = threadEventsOfType("turn/completed");
      return list.length > beforeSecond ? list.at(-1) : undefined;
    }, "second turn/completed event");
    expect(secondDone).toMatchObject({ status: "completed" });
  });

  it.each([
    { again: "", status: "failed", reply: "" },
    { again: "again:pong", status: "completed", reply: "pong" },
  ])(
    "resends a message Google's account check refused once, then fails as a plain error: %o",
    async ({ again, status, reply }) => {
      const { providerThreadId } = await startThread({
        dialectId: "antigravity",
      });
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [
            {
              type: "text",
              text: `reply:\n⚠ Verification Required\n${again}`,
              mentions: [],
            },
          ],
        }),
      );

      expect(await waitForTurnCompleted()).toMatchObject({ status });
      expect(agentMessageTexts().join("")).toBe(reply);
      expect(threadEventsOfType("turn/input/accepted")).toHaveLength(1);
      const errors = threadEventsOfType("provider/error");
      expect(errors).toHaveLength(status === "failed" ? 1 : 0);
      if (errors[0])
        expect(errors[0]).toMatchObject({ detail: "Verification Required" });
      if (errors[0]) expect(errors[0]).not.toHaveProperty("errorInfo");
    },
  );

  it.each([{ providerId: "acp-omp" }, { providerId: undefined }])(
    "fails an omp turn whose whole reply is its relayed 429, blocked until its retry-after if the provider is known (#3217): %o",
    async ({ providerId }) => {
      const limit = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."},"request_id":"req_1"} retry-after-ms=1087000`;
      const { providerThreadId } = await startThread({
        dialectId: "omp",
        ...(providerId ? { providerId } : {}),
      });
      const sentAt = Date.now();
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text: `reply:${limit}`, mentions: [] }],
        }),
      );

      expect(await waitForTurnCompleted()).toMatchObject({ status: "failed" });
      expect(agentMessageTexts().join("")).not.toContain("rate_limit_error");
      expect(threadEventsOfType("provider/error").at(-1)).toMatchObject({
        detail: limit,
        errorInfo: { category: "rate-limit", httpStatusCode: 429 },
      });
      const updates = threadEventsOfType("provider/rateLimits/updated") as {
        rateLimits: { windows: { resetsAtMs: number }[] };
      }[];
      if (providerId === undefined) {
        expect(updates).toHaveLength(0);
        return;
      }
      expect(updates[0]?.rateLimits).toMatchObject({
        providerId,
        status: "blocked",
        kind: "subscription-window",
      });
      expect(
        updates[0]?.rateLimits.windows[0]?.resetsAtMs,
      ).toBeGreaterThanOrEqual(sentAt + 1_087_000);
    },
  );

  it("completes an omp reply that only quotes a 429 (#3217)", async () => {
    const reply = `429 {"type":"error","error":{"type":"rate_limit_error"}} is Anthropic's rate-limit error.`;
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      providerId: "acp-omp",
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: `reply:${reply}`, mentions: [] }],
      }),
    );

    expect(await waitForTurnCompleted()).toMatchObject({ status: "completed" });
    expect(agentMessageTexts().join("")).toBe(reply);
    expect(threadEventsOfType("provider/rateLimits/updated")).toHaveLength(0);
  });

  it("fails an omp turn whose whole reply is a relayed Codex usage-limit error (#3320)", async () => {
    const limit =
      "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      providerId: "acp-omp",
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: `reply:${limit}`, mentions: [] }],
      }),
    );

    expect(await waitForTurnCompleted()).toMatchObject({ status: "failed" });
    expect(agentMessageTexts().join("")).not.toContain("usage_limit_reached");
    expect(threadEventsOfType("provider/error").at(-1)).toMatchObject({
      detail: limit,
      errorInfo: { category: "rate-limit", httpStatusCode: 429 },
    });
  });

  it("completes an omp reply that only quotes a Codex usage-limit error (#3320)", async () => {
    const reply =
      "Codex error event: The usage limit has been reached (code=usage_limit_reached)\nis what omp shows.";
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      providerId: "acp-omp",
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: `reply:${reply}`, mentions: [] }],
      }),
    );

    expect(await waitForTurnCompleted()).toMatchObject({ status: "completed" });
    expect(agentMessageTexts().join("")).toBe(reply);
  });

  it("delivers stacked steers on the same turn, in one prompt", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const firstSteerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "first-steer", mentions: [] }],
    });
    const secondSteerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "second-steer", mentions: [] }],
    });
    await waitForResponse(firstSteerId);
    await waitForResponse(secondSteerId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(agentMessageTexts().join("")).toContain(
      "echo:first-steer\nsecond-steer",
    );
    expect(threadEventsOfType("turn/started")).toHaveLength(1);
    expect(threadEventsOfType("turn/completed")).toHaveLength(1);
  });

  it("cancels a steer prompt that also hangs", async () => {
    const promptLog = join(workspaceDir, "steer-hang-prompts.jsonl");
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_PROMPT_LOG: promptLog },
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const firstSteerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "hang again", mentions: [] }],
    });
    await waitFor(
      () => (loggedPrompts(promptLog).length === 2 ? true : undefined),
      "the steer's prompt",
    );
    const secondSteerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "second-steer", mentions: [] }],
    });
    await waitForResponse(firstSteerId);
    await waitForResponse(secondSteerId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(agentMessageTexts()).toContain("echo:second-steer");
    expect(threadEventsOfType("turn/started")).toHaveLength(1);
    expect(threadEventsOfType("turn/completed")).toHaveLength(1);
  });

  it.each([
    { burst: ["first-steer", "second-steer", "third-steer"], afterStart: true },
    { burst: ["steered"], afterStart: false },
  ])(
    "steers Kimi only once its turn started, all queued steers in one prompt (#3843): %o",
    async ({ burst, afterStart }) => {
      const promptLog = join(workspaceDir, `kimi-steers-${burst.length}.jsonl`);
      const { providerThreadId } = await startThread({
        dialectId: "kimi",
        envVars: {
          FAKE_ACP_EARLY_CANCEL_WEDGES: "1",
          FAKE_ACP_PROMPT_LOG: promptLog,
        },
      });
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text: "hang", mentions: [] }],
        }),
      );
      if (afterStart) {
        await waitFor(
          () =>
            emittedDeltaKinds().includes("item.textDelta") ? true : undefined,
          "Kimi's turn started",
        );
      }
      for (const text of burst) {
        sendTurnRequest("turn/steer", providerThreadId, {
          expectedTurnId: "turn-1",
          input: [{ type: "text", text, mentions: [] }],
        });
      }

      expect(await waitForTurnCompleted()).toMatchObject({
        status: "completed",
      });
      expect(loggedPrompts(promptLog)).toEqual(["hang", burst.join("\n")]);
      expect(threadEventsOfType("turn/input/accepted")).toHaveLength(
        1 + burst.length,
      );
    },
  );

  it("sends a queued slash command alone, between the steers queued around it (#3843)", async () => {
    const promptLog = join(workspaceDir, "kimi-steer-command.jsonl");
    const { providerThreadId } = await startThread({
      dialectId: "kimi",
      envVars: {
        FAKE_ACP_EARLY_CANCEL_WEDGES: "1",
        FAKE_ACP_PROMPT_LOG: promptLog,
      },
    });
    await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "hang", mentions: [] }],
      }),
    );
    for (const text of ["first", "second", "/help", "notice", "other"]) {
      sendTurnRequest("turn/steer", providerThreadId, {
        expectedTurnId: "turn-1",
        input: [{ type: "text", text, mentions: [] }],
      });
    }

    expect(await waitForTurnCompleted()).toMatchObject({
      status: "completed",
    });
    expect(loggedPrompts(promptLog)).toEqual([
      "hang",
      "first\nsecond",
      "/help",
      "notice\nother",
    ]);
    expect(threadEventsOfType("turn/input/accepted")).toHaveLength(6);
  });

  it("runs the builtin /compact command as compaction, not as a prompt", async () => {
    const promptLog = join(workspaceDir, "compact-prompt-log.jsonl");
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_PROMPT_LOG: promptLog },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(threadEventsOfType("thread/compacted")).toHaveLength(1);
    expect(
      threadEvents().filter(
        (event) =>
          event.type === "item/started" &&
          (event.item as { type?: string } | undefined)?.type ===
            "contextCompaction",
      ),
    ).toHaveLength(1);
    expect(loggedPrompts(promptLog)).toEqual(["/compact"]);
    expect(agentMessageTexts()).not.toContain("echo:/compact");
  });

  it("fails the compaction turn legibly when the agent rejects the request", async () => {
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_PROMPT_ERROR: "1" },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({
      status: "failed",
      error: { message: "Fake prompt failure" },
    });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
  });

  it("does not report an ACP refusal as successful compaction", async () => {
    const { providerThreadId } = await startThread({
      envVars: { FAKE_ACP_COMPACT_STOP_REASON: "refusal" },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({
      status: "failed",
      error: { message: "Agent stopped compaction: refusal" },
    });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
  });

  it.each([
    { dialect: "generic", startArgs: {} },
    { dialect: "OpenCode", startArgs: { dialectId: "opencode" } },
  ])(
    "does not apply OMP compaction prose to $dialect ACP",
    async ({ startArgs }) => {
      const { providerThreadId } = await startThread({
        ...startArgs,
        envVars: {
          FAKE_ACP_COMPACT_AGENT_MESSAGE:
            "The first compaction failed, but retry succeeded and the context is now smaller.",
        },
      });

      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: compactCommandInput(),
      });
      expect((await waitForResponse(turnId)).error).toBeUndefined();

      const completed = await waitForTurnCompleted();
      expect(completed).toMatchObject({ status: "completed" });
      expect(threadEventsOfType("thread/compacted")).toHaveLength(1);
    },
  );

  it("fails the compaction turn when the agent reports the failure in an end-turn message", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      envVars: {
        FAKE_ACP_COMPACT_AGENT_MESSAGE:
          "Compaction failed: summary model rejected the request",
      },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({
      status: "failed",
      error: {
        message: "Compaction failed: summary model rejected the request",
      },
    });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
  });

  it("completes a no-op compaction turn without reporting a compacted context", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      envVars: {
        FAKE_ACP_COMPACT_AGENT_MESSAGE:
          "Compaction failed: Nothing to compact (session too small)",
      },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
    expect(threadEventsOfType("provider/warning").at(-1)).toMatchObject({
      category: "compaction-skipped",
      summary: "Context compaction skipped",
      details: "Compaction failed: Nothing to compact (session too small)",
    });
  });

  it("keeps classifying a no-op compaction when the agent rewords its prose", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      envVars: {
        FAKE_ACP_COMPACT_AGENT_MESSAGE:
          "compaction failed: nothing to compact — the session is still small",
      },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "completed" });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
    expect(threadEventsOfType("provider/warning").at(-1)).toMatchObject({
      category: "compaction-skipped",
      summary: "Context compaction skipped",
      details:
        "compaction failed: nothing to compact — the session is still small",
    });
  });

  it("fails the compaction turn when the failure report is reworded or preceded by other text", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      envVars: {
        FAKE_ACP_COMPACT_AGENT_MESSAGE:
          "Tried shrinking the context.\nCompaction failed: session is locked by another compaction",
      },
    });

    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: compactCommandInput(),
    });
    expect((await waitForResponse(turnId)).error).toBeUndefined();

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({
      status: "failed",
      error: {
        message:
          "Tried shrinking the context.\nCompaction failed: session is locked by another compaction",
      },
    });
    expect(threadEventsOfType("thread/compacted")).toEqual([]);
  });

  it("accepts turn input only after the prompt carrying it goes out", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hello there", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const deltaKinds = emittedDeltaKinds();
    expect(deltaKinds.indexOf("input.accepted")).toBe(
      deltaKinds.indexOf("turn.open") + 1,
    );
  });

  it("never accepts a queued steer the stopped turn did not send", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const steerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "never sent", mentions: [] }],
    });
    await waitForResponse(steerId);
    const stopId = sendRequest("thread/stop", {
      threadId: roomThreadIdFor(providerThreadId),
      providerThreadId,
      intent: "interrupt",
      activeTurnId: null,
    });
    await waitForResponse(stopId);
    await waitForTurnCompleted();

    expect(threadEventsOfType("turn/input/accepted")).toHaveLength(1);
    startedProviderThreadIds.pop();
  });

  it("closes Antigravity's background command when the session is released (#4194)", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "antigravity",
      envVars: { HOME: workspaceDir },
    });
    sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "background-command", mentions: [] }],
    });
    await waitForTurnCompleted();
    const taskStatuses = () =>
      threadEvents().flatMap((event) => {
        const item = event.item as { type?: string; taskStatus?: string };
        return item?.type === "backgroundTask" ? [item.taskStatus] : [];
      });
    expect(taskStatuses()).toEqual(["running"]);

    const stopId = sendRequest("thread/stop", {
      threadId: roomThreadIdFor(providerThreadId),
      providerThreadId,
      intent: "release",
      activeTurnId: null,
    });
    await waitForResponse(stopId);
    expect(taskStatuses()).toEqual(["running", "stopped"]);
    startedProviderThreadIds.pop();
  });

  describe("work the agent starts after its turn ended", () => {
    const chunk = (text: string): object => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
    const call = (
      sessionUpdate: "tool_call" | "tool_call_update",
      toolCallId: string,
      status: string,
    ): object => ({
      sessionUpdate,
      toolCallId,
      status,
      title: "sleep 60",
      kind: "execute",
    });
    const count = (type: string): number => threadEventsOfType(type).length;
    const turns = (): number[] => [
      count("turn/started"),
      count("turn/completed"),
    ];
    const settle = async (done: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 150 && !done(); attempt += 1) {
        await new Promise((resolveTick) => realSetTimeout(resolveTick, 20));
      }
      expect(done()).toBe(true);
    };

    /** Runs one prompt turn to its end, then returns how the agent sends updates on its own. */
    async function afterFirstTurn(extraEnv?: Record<string, string>): Promise<{
      bbThreadId: string;
      providerThreadId: string;
      wake: (...updates: object[]) => Promise<void>;
    }> {
      const wakeFile = join(workspaceDir, "wake");
      const thread = await startThread({
        envVars: { FAKE_ACP_WAKE_FILE: wakeFile, ...extraEnv },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      sendTurnRequest("turn/start", thread.providerThreadId, {
        input: [{ type: "text", text: "wake-later", mentions: [] }],
      });
      await settle(() => count("turn/completed") === 1);
      return {
        ...thread,
        wake: async (...updates) => {
          writeFileSync(`${wakeFile}.tmp`, JSON.stringify(updates));
          renameSync(`${wakeFile}.tmp`, wakeFile);
          await settle(() => !existsSync(wakeFile));
        },
      };
    }

    it("gets a turn of its own, which a message takes over or quiet ends", async () => {
      const { providerThreadId, wake } = await afterFirstTurn();

      // The prompt's leftovers and a finished background command are not new work.
      await wake(chunk("leftover"));
      await settle(() => count("provider/unhandled") === 1);
      await vi.advanceTimersByTimeAsync(2_000);
      await wake(
        call("tool_call_update", "old", "completed"),
        chunk("woke up"),
      );
      await settle(() => agentMessageTexts().includes("woke up"));
      expect(turns()).toEqual([2, 1]);

      const steerId = sendTurnRequest("turn/steer", providerThreadId, {
        expectedTurnId: "turn-2",
        input: [{ type: "text", text: "wake-later again", mentions: [] }],
      });
      await settle(() => count("turn/completed") === 2);
      expect(findResponse(steerId)?.error).toBeUndefined();
      expect(agentMessageTexts().join()).toContain("echo:wake-later again");
      expect(turns()).toEqual([2, 2]);

      await vi.advanceTimersByTimeAsync(2_000);
      await wake(chunk("woke again"));
      await settle(() => count("turn/started") === 3);
      await vi.advanceTimersByTimeAsync(119_000);
      expect(turns()).toEqual([3, 2]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(turns()).toEqual([3, 3]);
    });

    it("stays open while its command runs, for at most ten quiet minutes", async () => {
      const { wake } = await afterFirstTurn();
      await vi.advanceTimersByTimeAsync(2_000);
      await wake(call("tool_call", "cmd-1", "in_progress"));
      await settle(() => count("turn/started") === 2);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(turns()).toEqual([2, 1]);

      const closed = count("item/completed");
      await wake(call("tool_call_update", "cmd-1", "completed"));
      await settle(() => count("item/completed") > closed);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(turns()).toEqual([2, 2]);

      await wake(call("tool_call", "cmd-2", "in_progress"));
      await settle(() => count("turn/started") === 3);
      await vi.advanceTimersByTimeAsync(599_000);
      expect(turns()).toEqual([3, 2]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(turns()).toEqual([3, 3]);
    });

    it("takes a message that starts a turn as its prompt", async () => {
      const { providerThreadId, wake } = await afterFirstTurn();
      await vi.advanceTimersByTimeAsync(2_000);
      await wake(chunk("woke up"));
      await settle(() => count("turn/started") === 2);

      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "hello", mentions: [] }],
      });
      await settle(() => count("turn/completed") === 2);
      expect(agentMessageTexts().join()).toContain("echo:hello");
      expect(turns()).toEqual([2, 2]);
    });

    it.each(["interrupt", "release"])("stops a wake on %s", async (intent) => {
      const log = join(workspaceDir, "requests.jsonl");
      const { bbThreadId, providerThreadId, wake } = await afterFirstTurn({
        FAKE_ACP_REQUEST_LOG: log,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await wake(chunk("woke up"));
      await settle(() => count("turn/started") === 2);

      const stop = sendRequest("thread/stop", {
        threadId: bbThreadId,
        providerThreadId,
        intent,
        activeTurnId: null,
      });
      await settle(() => findResponse(stop) !== undefined);
      const cancels = loggedAcpRequests(log)
        .filter((r) => r.method === "session/cancel")
        .map((r) => r.params?.sessionId);
      expect(cancels).toEqual(intent === "interrupt" ? [providerThreadId] : []);
      expect(turns()).toEqual([2, 2]);
      expect(threadEventsOfType("turn/completed")[1]).toMatchObject({
        status: "interrupted",
      });
      startedProviderThreadIds.pop();
    });

    it("stays armed when a follow-up prompt fails on a live session", async () => {
      const { providerThreadId, wake } = await afterFirstTurn({
        FAKE_ACP_CLOSED_STREAM_FILE: join(workspaceDir, "closed-stream"),
        FAKE_ACP_CLOSED_STREAM_ERROR: JSON.stringify({
          code: -32000,
          message: "Temporary prompt failure",
        }),
      });
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "follow-up", mentions: [] }],
      });
      await settle(() => count("turn/completed") === 2);
      expect(threadEventsOfType("turn/completed")[1]).toMatchObject({
        status: "failed",
      });

      await vi.advanceTimersByTimeAsync(2_000);
      await wake(chunk("background done"));
      await settle(() => agentMessageTexts().includes("background done"));
      expect(turns()).toEqual([3, 2]);

      // The failed follow-up's error must not hide an exit during the background turn.
      process.kill(Number(providerThreadId.replace("fake-sess-", "")));
      await settle(() => count("turn/completed") === 3);
      expect(threadEventsOfType("turn/completed")[2]).toMatchObject({
        status: "failed",
      });
      startedProviderThreadIds.pop();
    });
  });

  it("rejects steers when no turn is active", async () => {
    const { providerThreadId } = await startThread();
    const steerId = sendTurnRequest("turn/steer", providerThreadId, {
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "late", mentions: [] }],
    });
    const response = await waitForResponse(steerId);
    expect(response.error?.code).toBe(ACP_BRIDGE_NO_ACTIVE_TURN_ERROR_CODE);
    expect(response.error?.message).toMatch(/No active turn/);
  });

  it("reports OpenCode's end_turn as interrupted only after Stop (#648)", async () => {
    const { providerThreadId } = await startThread({
      dialectId: "opencode",
      permissionMode: "accept-edits",
      envVars: { FAKE_ACP_IGNORE_CANCEL: "1" },
    });
    const ask = () => sendModeTurn(providerThreadId, "request-permission", "accept-edits");
    const denied = ask();
    await denyForwardedPermission();
    expect(await denied()).toMatchObject({ status: "completed" });

    // Stop also answers the permission request, so the agent returns end_turn.
    const stopped = ask();
    await waitFor(() => notifications("interaction/request")[1], "second permission request");
    await stopThread(providerThreadId);
    expect(await stopped()).toMatchObject({ status: "interrupted" });
  });

  it("cancels the active turn on thread/stop", async () => {
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const stopId = sendRequest("thread/stop", {
      threadId: roomThreadIdFor(providerThreadId),
      providerThreadId,
      intent: "interrupt",
      activeTurnId: null,
    });
    const stopResponse = await waitForResponse(stopId);
    expect(stopResponse.result).toEqual({ ok: true });

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "interrupted" });
    startedProviderThreadIds.pop();
  });

  it("settles the interrupted turn itself when the agent ignores session/cancel", async () => {
    const { bbThreadId, providerThreadId } = await startThread({
      envVars: { FAKE_ACP_IGNORE_CANCEL: "1" },
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hang", mentions: [] }],
    });
    await waitForResponse(turnId);

    const stopId = sendRequest("thread/stop", {
      threadId: bbThreadId,
      providerThreadId,
      intent: "interrupt",
      activeTurnId: null,
    });
    const stopResponse = await waitForResponse(stopId);
    expect(stopResponse.result).toEqual({ ok: true });

    const stopIndex = output.messages.indexOf(stopResponse);
    const boundaryIndex = output.messages.findIndex((message) =>
      deltaKindsOf(message).includes("turn.boundary"),
    );
    expect(boundaryIndex).toBeGreaterThan(-1);
    expect(boundaryIndex).toBeLessThan(stopIndex);
    const completed = threadEventsOfType("turn/completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "interrupted" });

    await new Promise((resolveTick) => realSetTimeout(resolveTick, 200));
    expect(threadEventsOfType("turn/completed")).toHaveLength(1);
    expect(notifications("error")).toEqual([]);
    startedProviderThreadIds.pop();
  }, 15_000);

  it("settles the turn interrupted when a cancelled prompt rejects with a JSON-RPC error or stops with intent release", async () => {
    const first = await startThread();
    const firstTurnId = sendTurnRequest("turn/start", first.providerThreadId, {
      input: [{ type: "text", text: "hang-cancel-error", mentions: [] }],
    });
    await waitForResponse(firstTurnId);

    const firstStopId = sendRequest("thread/stop", {
      threadId: first.bbThreadId,
      providerThreadId: first.providerThreadId,
      intent: "interrupt",
      activeTurnId: null,
    });
    expect((await waitForResponse(firstStopId)).result).toEqual({ ok: true });
    expect(threadEventsOfType("turn/completed")).toEqual([
      expect.objectContaining({ status: "interrupted" }),
    ]);
    expect(notifications("error")).toEqual([]);
    startedProviderThreadIds.pop();

    const second = await startThread();
    const secondTurnId = sendTurnRequest(
      "turn/start",
      second.providerThreadId,
      {
        input: [{ type: "text", text: "hang", mentions: [] }],
      },
    );
    await waitForResponse(secondTurnId);

    const releaseId = sendRequest("thread/stop", {
      threadId: second.bbThreadId,
      providerThreadId: second.providerThreadId,
      intent: "release",
      activeTurnId: null,
    });
    expect((await waitForResponse(releaseId)).result).toEqual({ ok: true });
    expect(threadEventsOfType("turn/completed")).toHaveLength(2);
    expect(threadEventsOfType("turn/completed")[1]).toMatchObject({
      status: "interrupted",
    });
    startedProviderThreadIds.pop();
  });

  it("preserves a weekly-limit prompt error when the agent exits right after", async () => {
    const limitMessage =
      "You've hit your weekly limit · resets Nov 30 at 8pm (America/New_York)";
    const { providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "weekly-limit-exit", mentions: [] }],
    });
    await waitForResponse(turnId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "failed" });
    expect(threadEventsOfType("provider/error")).toEqual([
      expect.objectContaining({
        detail: limitMessage,
        errorInfo: expect.objectContaining({ category: "rate-limit" }),
      }),
    ]);
    startedProviderThreadIds.pop();
  });

  it("forks an advertised ACP session with the target cwd and MCP servers", async () => {
    const forkLog = join(workspaceDir, "fork-params.json");
    const forkId = sendRequest("thread/fork", {
      threadId: "thread-fork",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        model: "fake/strong",
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_FORK_SESSION: "1",
              FAKE_ACP_FORK_LOG: forkLog,
              FAKE_ACP_MODELS_FIELD: "1",
            },
          }),
        },
      }),
      dynamicTools: [
        {
          name: "fork_tool",
          description: "Tool available to the fork",
          inputSchema: { type: "object" },
        },
      ],
      sourceProviderThreadId: "source-session",
    });
    const response = await waitForResponse(forkId);
    const result = response.result;
    if (
      typeof result !== "object" ||
      result === null ||
      Array.isArray(result) ||
      typeof result.providerThreadId !== "string"
    ) {
      throw new Error("thread/fork did not return a providerThreadId");
    }
    startedProviderThreadIds.push(result.providerThreadId);
    expect(result.providerThreadId).toMatch(/^fake-fork-/u);

    await waitForFileWithRealTimer(forkLog);
    expect(JSON.parse(readFileSync(forkLog, "utf8"))).toMatchObject({
      sessionId: "source-session",
      cwd: workspaceDir,
      mcpServers: [{ name: ACP_BRIDGE_MCP_SERVER_NAME }],
    });
    expect(notifications("thread/identity").at(-1)?.params).toEqual({
      threadId: "thread-fork",
      providerThreadId: result.providerThreadId,
      sessionRestorable: false,
    });

    sendTurnRequest("turn/start", result.providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-servers", mentions: [] }],
    });
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain(
      `mcp-servers:${ACP_BRIDGE_MCP_SERVER_NAME}`,
    );

    const completedTurnCount = threadEventsOfType("turn/completed").length;
    sendTurnRequest("turn/start", result.providerThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitFor(
      () =>
        threadEventsOfType("turn/completed").length > completedTurnCount
          ? threadEventsOfType("turn/completed").at(-1)
          : undefined,
      "second acp/turn/completed notification",
    );
    expect(agentMessageTexts()).toContain("selected-model:fake/strong");
  });

  it("rejects a checkpoint fork before session/fork", async () => {
    const forkLog = join(workspaceDir, "checkpoint-fork-params.json");
    const forkId = sendRequest("thread/fork", {
      threadId: "thread-checkpoint-fork",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_FORK_SESSION: "1", FAKE_ACP_FORK_LOG: forkLog },
          }),
        },
      }),
      sourceProviderThreadId: "source-session",
      sourceProviderCheckpointId: "message-7",
    });

    const response = await waitForResponse(forkId);
    expect(response.error?.message).toMatch(/cannot fork at a checkpoint/u);
    expect(existsSync(forkLog)).toBe(false);
    expect(notifications("thread/identity")).toEqual([]);
  });

  it("rejects a fork result that reuses the source session id", async () => {
    const forkId = sendRequest("thread/fork", {
      threadId: "thread-colliding-fork",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_FORK_SESSION: "1",
              FAKE_ACP_FORK_REUSE_SOURCE_ID: "1",
            },
          }),
        },
      }),
      sourceProviderThreadId: "source-session",
    });

    const response = await waitForResponse(forkId);
    expect(response.error?.message).toMatch(
      /returned an active session ID for session\/fork/u,
    );
    expect(notifications("thread/identity")).toEqual([]);
  });

  it("rejects fork before session/fork when the agent omits the capability", async () => {
    const forkLog = join(workspaceDir, "unsupported-fork-params.json");
    const forkId = sendRequest("thread/fork", {
      threadId: "thread-unsupported-fork",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_FORK_LOG: forkLog,
              FAKE_ACP_AUTH_METHODS: "agent.login",
              FAKE_ACP_AUTH_OPTIONAL: "1",
            },
          }),
        },
      }),
      sourceProviderThreadId: "source-session",
    });

    const response = await waitForResponse(forkId);
    expect(response.error?.message).toMatch(
      /does not advertise session\/fork support/u,
    );
    expect(response.error?.data).toBeUndefined();
    expect(existsSync(forkLog)).toBe(false);
    expect(notifications("thread/identity")).toEqual([]);
  });

  it("resumes via session/load when the agent supports it", async () => {
    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_LOAD_SESSION: "1" },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const response = await waitForResponse(resumeId);
    expect(response.result).toEqual({
      providerThreadId: first.providerThreadId,
      sessionRestorable: true,
    });
    expect(threadEventsOfType("provider/warning")).toHaveLength(0);
    startedProviderThreadIds.push(first.providerThreadId);
  });

  it.each(["move", "linked", "mismatched", "unknown"])("checks the restored Antigravity folder before a Manual prompt (#3060), %s", async (layout) => {
    const allowed = layout === "move" || layout === "linked";
    const cwd = join(workspaceDir, "project");
    if (layout === "linked") {
      const target = join(workspaceDir, "real");
      mkdirSync(target);
      symlinkSync(target, cwd, "junction");
    } else mkdirSync(cwd);
    const id = "6c13c1c5-13cd-465f-8ae6-6bbabb1faac6";
    const home = join(workspaceDir, "home");
    const file = join(
      home,
      ".gemini",
      "antigravity-cli",
      "conversations",
      `${id}.db`,
    );
    mkdirSync(dirname(file), { recursive: true });
    // agy's saved workspace, where its commands run: field 1 holds the folder, field 7 lists it.
    const field = (key: number, value: Buffer) =>
      Buffer.concat([Buffer.from([key, value.length]), value]);
    const workspace = (uri: string) =>
      Buffer.concat([
        field(0x0a, field(0x0a, Buffer.from(uri))),
        field(0x3a, Buffer.from(uri)),
      ]);
    const current = workspace(pathToFileURL(cwd).href);
    const old = workspace("file:///old/checkout");
    const original = layout === "linked"
      ? Buffer.concat([current, workspace(pathToFileURL(realpathSync.native(cwd)).href)])
      : layout === "mismatched"
        ? Buffer.concat([old, workspace("file:///other/checkout")])
        : old;
    const db = new DatabaseSync(file);
    db.exec(
      'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`)); CREATE TABLE trajectory_meta (cascade_id text)',
    );
    db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(id);
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
      original,
    );
    if (layout === "unknown") db.exec("ALTER TABLE trajectory_metadata_blob ADD COLUMN extra text");
    db.close();
    const requestLog = join(workspaceDir, "requests.jsonl");

    const resumeId = sendRequest("thread/resume", {
      threadId: "thread-agy-switched",
      cwd,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpDialect: "antigravity",
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_LOAD_SESSION: "1", HOME: home, USERPROFILE: home, FAKE_ACP_REQUEST_LOG: requestLog },
          }),
        },
      }),
      providerThreadId: id,
    });
    expect((await waitForResponse(resumeId)).result).toMatchObject({
      providerThreadId: id,
      sessionRestorable: true,
    });
    startedProviderThreadIds.push(id);
    const saved = new DatabaseSync(file, { readOnly: true });
    const blob = Buffer.from(
      saved.prepare("SELECT data FROM trajectory_metadata_blob").get()!
        .data as Uint8Array,
    );
    saved.close();
    expect(blob).toEqual(layout === "move" ? current : original);
    const turn = await sendModeTurn(id, "continue", "accept-edits")();
    expect(turn.status).toBe(allowed ? "completed" : "failed");
    const prompts = loggedAcpRequests(requestLog).filter((r) => r.method === "session/prompt");
    expect(prompts).toHaveLength(allowed ? 1 : 0);
  });

  it("Stop ends a reopen whose session/load never answers, for any agent", async () => {
    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();
    const requestLog = join(workspaceDir, "requests.log");

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_HANG_LOAD: "1",
              FAKE_ACP_REQUEST_LOG: requestLog,
            },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    await waitFor(
      () =>
        existsSync(requestLog) &&
        readFileSync(requestLog, "utf8").includes('"session/load"')
          ? true
          : undefined,
      "the agent to get session/load",
    );
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "thread/stopRequested",
        params: { threadId: first.bbThreadId },
      }),
    );

    const response = await waitForResponse(resumeId);
    expect(response.error).toBeDefined();
  });

  it("emits session.reset after identity at every construction (start, resume, fork)", async () => {
    const resetIndexesFor = (threadId: string): number[] =>
      output.messages.flatMap((message, index) => {
        if (message.method !== "thread/delta") {
          return [];
        }
        const params = message.params as {
          threadId?: unknown;
          deltas?: unknown;
        };
        return params.threadId === threadId &&
          Array.isArray(params.deltas) &&
          params.deltas.some(
            (delta) => (delta as { kind?: unknown }).kind === "session.reset",
          )
          ? [index]
          : [];
      });
    const identityIndexesFor = (threadId: string): number[] =>
      output.messages.flatMap((message, index) =>
        message.method === "thread/identity" &&
        (message.params as { threadId?: unknown }).threadId === threadId
          ? [index]
          : [],
      );

    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    expect(resetIndexesFor(first.bbThreadId)).toHaveLength(1);

    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();
    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_LOAD_SESSION: "1" },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const resumeResponse = await waitForResponse(resumeId);
    expect(resumeResponse.error).toBeUndefined();
    startedProviderThreadIds.push(first.providerThreadId);
    const resets = resetIndexesFor(first.bbThreadId);
    const identities = identityIndexesFor(first.bbThreadId);
    expect(resets).toHaveLength(2);
    expect(identities).toHaveLength(2);
    expect(resets[0]).toBeGreaterThan(identities[0] ?? Infinity);
    expect(resets[1]).toBeGreaterThan(identities[1] ?? Infinity);

    const forkId = sendRequest("thread/fork", {
      threadId: "thread-fork-reset",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: { FAKE_ACP_FORK_SESSION: "1" },
          }),
        },
      }),
      sourceProviderThreadId: "source-session",
    });
    const forkResponse = await waitForResponse(forkId);
    const forkResult = forkResponse.result;
    if (
      typeof forkResult !== "object" ||
      forkResult === null ||
      Array.isArray(forkResult) ||
      typeof forkResult.providerThreadId !== "string"
    ) {
      throw new Error("thread/fork did not return a providerThreadId");
    }
    startedProviderThreadIds.push(forkResult.providerThreadId);
    roomThreadIdByProviderThreadId.set(
      forkResult.providerThreadId,
      "thread-fork-reset",
    );
    const forkResets = resetIndexesFor("thread-fork-reset");
    const forkIdentities = identityIndexesFor("thread-fork-reset");
    expect(forkResets).toHaveLength(1);
    expect(forkResets[0]).toBeGreaterThan(forkIdentities[0] ?? Infinity);
  });

  it("holds an agent update written with the session/new response until thread/identity is out", async () => {
    const { bbThreadId } = await startThread({
      envVars: { FAKE_ACP_UPDATES_WITH_SESSION_RESPONSE: "1" },
    });

    const wire = messagesForThread(bbThreadId);
    const identityIndex = wire.findIndex(
      (message) => message.method === "thread/identity",
    );
    const firstDeltaIndex = wire.findIndex(
      (message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD,
    );
    expect(identityIndex).toBeGreaterThan(-1);
    expect(firstDeltaIndex).toBeGreaterThan(identityIndex);
    const kinds = wire.flatMap(deltaKindsOf);
    expect(kinds[0]).toBe("session.reset");
    expect(kinds).toContain("item.textDelta");
    expect(contextWindowDeltasFor(bbThreadId)).toEqual([
      { used: 12_345, size: 200_000 },
    ]);
  });

  it("holds an agent update written with the session/fork response until the fork's thread/identity is out", async () => {
    const source = await startThread({
      envVars: { FAKE_ACP_FORK_SESSION: "1" },
    });
    const forkThreadId = "thread-fork-with-updates";
    const forkId = sendRequest("thread/fork", {
      threadId: forkThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_FORK_SESSION: "1",
              FAKE_ACP_UPDATES_WITH_SESSION_RESPONSE: "1",
            },
          }),
        },
      }),
      sourceProviderThreadId: source.providerThreadId,
    });
    const forkedProviderThreadId = providerThreadIdOf(
      await waitForResponse(forkId),
    );
    startedProviderThreadIds.push(forkedProviderThreadId);
    roomThreadIdByProviderThreadId.set(forkedProviderThreadId, forkThreadId);

    const wire = messagesForThread(forkThreadId);
    const identityIndex = wire.findIndex(
      (message) => message.method === "thread/identity",
    );
    const firstDeltaIndex = wire.findIndex(
      (message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD,
    );
    expect(identityIndex).toBeGreaterThan(-1);
    expect(firstDeltaIndex).toBeGreaterThan(identityIndex);
    expect(contextWindowDeltasFor(forkThreadId)).toEqual([
      { used: 12_345, size: 200_000 },
    ]);
  });

  it("emits cumulative Antigravity token usage from session/prompt results", async () => {
    const usage = {
      inputTokens: 1000,
      outputTokens: 35,
      cachedReadTokens: 200,
      cachedWriteTokens: 0,
      thoughtTokens: 5,
      totalTokens: 1235,
    };
    const { providerThreadId } = await startThread({
      dialectId: "antigravity",
      envVars: { FAKE_ACP_PROMPT_USAGE: JSON.stringify(usage) },
    });
    for (const [idx, text] of (["first", "second"] as const).entries()) {
      await waitForResponse(
        sendTurnRequest("turn/start", providerThreadId, {
          input: [{ type: "text", text, mentions: [] }],
        }),
      );
      await waitFor(
        () =>
          threadEventsOfType("turn/completed").length >= idx + 1
            ? true
            : undefined,
        "turn/completed",
      );
    }
    const events = threadEventsOfType("thread/tokenUsage/updated");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      tokenUsage: {
        last: {
          inputTokens: 1200,
          cachedInputTokens: 200,
          outputTokens: 35,
          totalTokens: 1235,
        },
        total: {
          inputTokens: 1200,
          cachedInputTokens: 200,
          outputTokens: 35,
          totalTokens: 1235,
        },
      },
    });
    expect(events[1]).toMatchObject({
      tokenUsage: {
        last: {
          inputTokens: 1200,
          cachedInputTokens: 200,
          outputTokens: 35,
          totalTokens: 1235,
        },
        total: {
          inputTokens: 2400,
          cachedInputTokens: 400,
          outputTokens: 70,
          totalTokens: 2470,
        },
      },
    });
  });

  it("forwards context usage reported during session/load", async () => {
    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_USAGE_ON_LOAD: "1",
            },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const response = await waitForResponse(resumeId);
    expect(response.result).toEqual({
      providerThreadId: first.providerThreadId,
      sessionRestorable: true,
    });
    expect(
      threadEventsOfType("thread/contextWindowUsage/updated").at(-1),
    ).toMatchObject({
      contextWindowUsage: {
        usedTokens: 24_000,
        modelContextWindow: 128_000,
        estimated: false,
      },
    });
    startedProviderThreadIds.push(first.providerThreadId);
  });

  it("ignores load-time context usage for a different session", async () => {
    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_USAGE_ON_LOAD: "1",
              FAKE_ACP_USAGE_SESSION_ID: "different-session",
            },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const response = await waitForResponse(resumeId);
    expect(response.result).toEqual({
      providerThreadId: first.providerThreadId,
      sessionRestorable: true,
    });
    expect(threadEventsOfType("thread/contextWindowUsage/updated")).toEqual([]);
    startedProviderThreadIds.push(first.providerThreadId);
  });

  it("discards load-time context usage when session/load fails", async () => {
    const first = await startThread({
      envVars: { FAKE_ACP_LOAD_SESSION: "1" },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_FAIL_LOAD: "1",
              FAKE_ACP_USAGE_ON_LOAD: "1",
            },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const response = await waitForResponse(resumeId);
    const result = response.result;
    if (
      typeof result !== "object" ||
      result === null ||
      Array.isArray(result) ||
      typeof result.providerThreadId !== "string"
    ) {
      throw new Error("thread/resume did not return a providerThreadId");
    }
    expect(result.providerThreadId).not.toBe(first.providerThreadId);
    expect(threadEventsOfType("thread/contextWindowUsage/updated")).toEqual([]);
    expect(threadEventsOfType("provider/warning")).not.toHaveLength(0);
    startedProviderThreadIds.push(result.providerThreadId);
  });

  it("re-applies ACP-native reasoning after session/load resume", async () => {
    const first = await startThread({
      envVars: {
        FAKE_ACP_LOAD_SESSION: "1",
        FAKE_ACP_MODEL_CONFIG: "1",
        FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
      },
    });
    await stopThread(first.providerThreadId);
    startedProviderThreadIds.pop();

    const resumeId = sendRequest("thread/resume", {
      threadId: first.bbThreadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        model: "fake/strong",
        reasoningLevel: "high",
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_LOAD_SESSION: "1",
              FAKE_ACP_MODEL_CONFIG: "1",
              FAKE_ACP_THOUGHT_LEVEL_CONFIG: "1",
            },
          }),
        },
      }),
      providerThreadId: first.providerThreadId,
    });
    const response = await waitForResponse(resumeId);
    expect(response.result).toEqual({
      providerThreadId: first.providerThreadId,
      sessionRestorable: true,
    });
    startedProviderThreadIds.push(first.providerThreadId);

    sendTurnRequest("turn/start", first.providerThreadId, {
      input: [{ type: "text", text: "echo-selected-effort", mentions: [] }],
    });
    await waitForTurnCompleted();

    expect(agentMessageTexts()).toContain("selected-effort:high");
  });

  it("falls back to a fresh session with a warning when load is unsupported", async () => {
    const resumeId = sendRequest("thread/resume", {
      threadId: "thread-resume-fallback",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({}),
        },
      }),
      providerThreadId: "fake-sess-stale",
    });
    const response = await waitForResponse(resumeId);
    const result = response.result;
    if (
      typeof result !== "object" ||
      result === null ||
      Array.isArray(result) ||
      typeof result.providerThreadId !== "string"
    ) {
      throw new Error("thread/resume did not return a providerThreadId");
    }
    expect(result.providerThreadId).not.toBe("fake-sess-stale");
    startedProviderThreadIds.push(result.providerThreadId);

    expect(threadEventsOfType("provider/warning")).not.toHaveLength(0);
  });

  it("reports unexpected agent exits as a single provider error", async () => {
    const { bbThreadId, providerThreadId } = await startThread();
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "die", mentions: [] }],
    });
    await waitForResponse(turnId);

    const completed = await waitForTurnCompleted();
    expect(completed).toMatchObject({ status: "failed" });
    expect(threadEventsOfType("provider/error")).toEqual([
      expect.objectContaining({
        detail: expect.stringMatching(/exited unexpectedly/i),
      }),
    ]);

    const errors = await waitFor(() => {
      const errorNotifications = notifications("error");
      return errorNotifications.length > 0 ? errorNotifications : undefined;
    }, "agent exit error notification");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.params).toMatchObject({ threadId: bbThreadId });
    startedProviderThreadIds.pop();
  });

  it("releases a session still under construction: the agent is reaped and the pending thread/start fails", async () => {
    const readyFile = join(workspaceDir, "agent-ready");
    const signalFile = join(workspaceDir, "agent-signal");
    const threadId = "thread-release-during-construction";
    const options = executionOptions({
      providerOptions: {
        acpLaunchSpec: acpLaunchSpec({
          envVars: {
            FAKE_ACP_SESSION_NEW_DELAY_MS: "5000",
            FAKE_ACP_READY_FILE: readyFile,
            FAKE_ACP_SIGNAL_FILE: signalFile,
          },
        }),
      },
    });
    const startId = sendRequest("thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options,
    });
    await waitForFileWithRealTimer(readyFile);
    expect(findResponse(startId)).toBeUndefined();

    const stopId = sendRequest("thread/stop", {
      threadId,
      providerThreadId: threadId,
      intent: "release",
      activeTurnId: null,
    });
    expect((await waitForResponse(stopId)).result).toEqual({ ok: true });

    const start = await waitForResponse(startId);
    expect(start.result).toBeUndefined();
    expect(start.error?.message).toMatch(/exited|not running|released/u);
    await waitForFileWithRealTimer(signalFile);
    expect(readFileSync(signalFile, "utf8")).toContain("SIGTERM");
    expect(
      messagesForThread(threadId).filter(
        (message) => message.method === "thread/identity",
      ),
    ).toEqual([]);

    const turnId = sendRequest("turn/start", {
      threadId,
      providerThreadId: threadId,
      clientRequestId: CLIENT_REQUEST_ID,
      input: [{ type: "text", text: "ping", mentions: [] }],
      options,
    });
    expect((await waitForResponse(turnId)).error?.message).toBe(
      "No active ACP session",
    );
  });

  it("lets a retried thread/start supersede a construction still in flight for the same thread", async () => {
    const threadId = "thread-retried-construction";
    const slowReadyFile = join(workspaceDir, "slow-agent-ready");
    const slowSignalFile = join(workspaceDir, "slow-agent-signal");
    const firstStartId = sendRequest("thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_SESSION_NEW_DELAY_MS: "5000",
              FAKE_ACP_READY_FILE: slowReadyFile,
              FAKE_ACP_SIGNAL_FILE: slowSignalFile,
            },
          }),
        },
      }),
    });
    await waitForFileWithRealTimer(slowReadyFile);

    const stopId = sendRequest("thread/stop", {
      threadId,
      providerThreadId: threadId,
      intent: "release",
      activeTurnId: null,
    });
    await waitForResponse(stopId);
    const secondStartId = sendRequest("thread/start", {
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: { acpLaunchSpec: acpLaunchSpec({}) },
      }),
    });
    const liveProviderThreadId = providerThreadIdOf(
      await waitForResponse(secondStartId),
    );
    startedProviderThreadIds.push(liveProviderThreadId);
    roomThreadIdByProviderThreadId.set(liveProviderThreadId, threadId);

    const first = await waitForResponse(firstStartId);
    expect(first.result).toBeUndefined();
    expect(first.error).toBeDefined();
    await waitForFileWithRealTimer(slowSignalFile);
    expect(
      messagesForThread(threadId)
        .filter((message) => message.method === "thread/identity")
        .map(
          (message) =>
            (message.params as { providerThreadId: string }).providerThreadId,
        ),
    ).toEqual([liveProviderThreadId]);

    const turnId = sendTurnRequest("turn/start", liveProviderThreadId, {
      input: [{ type: "text", text: "echo-selected-model", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();
    expect(agentMessageTexts()).toContain("selected-model:fake/default");
  });

  it("fails thread/start with a clear error when the agent command is missing", async () => {
    const id = sendRequest("thread/start", {
      threadId: "thread-missing-agent",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            agent: { command: "definitely-not-a-real-binary-bb", args: [] },
          }),
        },
      }),
    });
    const response = await waitForResponse(id);
    expect(response.error?.message).toMatch(/definitely-not-a-real-binary-bb/);
  });

  it("rejects thread/start without an ACP launch spec", async () => {
    const id = sendRequest("thread/start", {
      threadId: "thread-no-launch-spec",
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({}),
    });
    expect((await waitForResponse(id)).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining("acpLaunchSpec"),
    });
  });

  it("resends a busy-rejected first prompt with the system instruction block", async () => {
    const promptLog = join(workspaceDir, "busy-first-prompt.log");
    const { providerThreadId } = await startThread({
      dialectId: "omp",
      instructions: "Always answer in one word.",
      envVars: {
        FAKE_ACP_PROMPT_ERROR_ONCE: JSON.stringify({
          code: -32603,
          message: "Agent is already processing a prompt",
        }),
        FAKE_ACP_PROMPT_LOG: promptLog,
      },
    });
    const turnId = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "hi", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const prompts = loggedPrompts(promptLog);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(
      "<system_instructions>\nAlways answer in one word.\n</system_instructions>",
    );
    expect(prompts[1]).toContain(
      "<system_instructions>\nAlways answer in one word.\n</system_instructions>",
    );
    expect(agentMessageTexts()).toContain(
      "echo:<system_instructions>\nAlways answer in one word.\n</system_instructions>\nhi",
    );
  });

  it("emits no file-change delta when fs/write_text_file completes after thread/stop", async () => {
    const targetPath = join(workspaceDir, "late-write.txt");
    const realWriteFile = fsPromises.writeFile.bind(fsPromises);
    let signalWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolveWrite) => {
      signalWriteStarted = resolveWrite;
    });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolveGate) => {
      releaseWrite = resolveGate;
    });
    const writeSpy = vi
      .spyOn(fsPromises, "writeFile")
      .mockImplementation(async (file, data, options) => {
        if (file === targetPath) {
          signalWriteStarted();
          await writeGate;
        }
        return realWriteFile(file, data, options);
      });

    try {
      const { bbThreadId, providerThreadId } = await startThread({
        permissionMode: "accept-edits",
        permissionEscalation: "ask",
        envVars: { FAKE_ACP_WRITE_PATH: targetPath },
      });
      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "write-file", mentions: [] }],
      });
      await waitForResponse(turnId);
      await writeStarted;

      await stopThread(providerThreadId);
      startedProviderThreadIds.pop();
      const deltaCountAtStop = messagesForThread(bbThreadId).filter(
        (message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD,
      ).length;

      releaseWrite();
      await new Promise((resolveTick) => realSetTimeout(resolveTick, 100));

      const lateDeltas = messagesForThread(bbThreadId)
        .filter(
          (message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD,
        )
        .slice(deltaCountAtStop);
      expect(lateDeltas).toEqual([]);
    } finally {
      releaseWrite();
      writeSpy.mockRestore();
    }
  });

  it("refuses a dynamic tool call carrying thread A's token and thread B's threadId", async () => {
    const dynamicTools: DynamicTool[] = [
      {
        name: "update_environment_directory",
        description: "Move this thread to another environment directory.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];
    const readBridgeEnv = async (providerThreadId: string) => {
      const beforeCount = agentMessageTexts().length;
      const turnId = sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
      });
      await waitForResponse(turnId);
      await waitFor(
        () =>
          agentMessageTexts()
            .slice(beforeCount)
            .find((text) => text.startsWith("mcp-server-config:")),
        "mcp-server-config reply",
      );
      const configText = agentMessageTexts()
        .slice(beforeCount)
        .find((text) => text.startsWith("mcp-server-config:"))!;
      const [config] = JSON.parse(
        configText.slice("mcp-server-config:".length),
      ) as { env: { name: string; value: string }[] }[];
      const env = new Map(
        (config?.env ?? []).map(({ name, value }) => [name, value]),
      );
      return {
        host: env.get("ROOM_ACP_DYNAMIC_TOOL_HOST")!,
        port: Number(env.get("ROOM_ACP_DYNAMIC_TOOL_PORT")),
        threadId: env.get("ROOM_ACP_DYNAMIC_TOOL_THREAD_ID")!,
        token: env.get("ROOM_ACP_DYNAMIC_TOOL_TOKEN")!,
      };
    };

    const threadA = await startThread({ dynamicTools });
    const threadB = await startThread({ dynamicTools });
    const cfgA = await readBridgeEnv(threadA.providerThreadId);
    const cfgB = await readBridgeEnv(threadB.providerThreadId);

    expect(cfgA.token).not.toBe(cfgB.token);

    const abort = new AbortController();
    const crossCall = callDynamicToolBridge({
      callId: "cross-thread-tool-call",
      host: cfgA.host,
      port: cfgA.port,
      threadId: threadB.bbThreadId,
      token: cfgA.token,
      tool: "update_environment_directory",
      toolArguments: { path: "/tmp/cross-thread" },
      signal: abort.signal,
    });
    const outcome = await Promise.race([
      crossCall,
      waitFor(
        () =>
          output.messages.find(
            (message) =>
              message.method === "item/tool/call" &&
              (message.params as { callId?: unknown } | undefined)?.callId ===
                "cross-thread-tool-call",
          ),
        "unexpected forwarded cross-thread call",
        1_000,
      )
        .then(() => {
          abort.abort();
          return { forwarded: true as const };
        })
        .catch(() => ({ timedOut: true as const })),
    ]);

    expect(outcome).toMatchObject({ ok: false });
    expect(
      output.messages.some(
        (message) =>
          message.method === "item/tool/call" &&
          (message.params as { callId?: unknown } | undefined)?.callId ===
            "cross-thread-tool-call",
      ),
    ).toBe(false);

    // Thread B's own token still works.
    const ownCall = callDynamicToolBridge({
      callId: "own-thread-tool-call",
      host: cfgB.host,
      port: cfgB.port,
      threadId: threadB.bbThreadId,
      token: cfgB.token,
      tool: "update_environment_directory",
      toolArguments: { path: "/tmp/own-thread" },
    });
    const forwarded = await waitFor(
      () =>
        output.messages.find(
          (message) =>
            message.method === "item/tool/call" &&
            (message.params as { callId?: unknown } | undefined)?.callId ===
              "own-thread-tool-call",
        ),
      "own-thread dynamic tool call",
    );
    handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: forwarded.id,
        result: {
          success: true,
          contentItems: [{ type: "inputText", text: "ok" }],
        },
      }),
    );
    await expect(ownCall).resolves.toMatchObject({ ok: true, content: "ok" });
  });

  it("leaves exactly one live agent process when two starts overlap for one thread", async () => {
    const launchLog = join(workspaceDir, "overlap-start-launches.txt");
    const threadId = "thread-overlapping-starts";
    const startParams = (delayMs: number) => ({
      threadId,
      cwd: workspaceDir,
      instructionMode: "append",
      options: executionOptions({
        providerOptions: {
          acpLaunchSpec: acpLaunchSpec({
            envVars: {
              FAKE_ACP_LAUNCH_LOG: launchLog,
              FAKE_ACP_SESSION_NEW_DELAY_MS: String(delayMs),
            },
          }),
        },
      }),
    });
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const loggedPids = (): number[] =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => Number(line.replace(/^launch\s+/, "")))
            .filter((pid) => Number.isInteger(pid) && pid > 0)
        : [];

    const firstId = sendRequest("thread/start", startParams(300));
    const secondId = sendRequest("thread/start", startParams(50));
    try {
      const [first, second] = await Promise.all([
        waitForResponse(firstId),
        waitForResponse(secondId),
      ]);
      const winner = second.error === undefined ? second : first;
      const loser = winner === second ? first : second;
      expect(winner.error).toBeUndefined();
      expect(loser.error).toBeDefined();
      const winnerProviderThreadId = providerThreadIdOf(winner);
      startedProviderThreadIds.push(winnerProviderThreadId);
      roomThreadIdByProviderThreadId.set(winnerProviderThreadId, threadId);

      // Give any superseded child process a moment to finish exiting.
      await waitFor(
        () => {
          const alive = loggedPids().filter(isAlive);
          return alive.length === 1 ? alive : undefined;
        },
        "exactly one live agent process",
        2_000,
      );
      expect(loggedPids().filter(isAlive)).toHaveLength(1);
    } finally {
      for (const pid of loggedPids()) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // already exited
          }
        }
      }
    }
  });

  it("shares one agent spawn for two concurrent identical model/list calls and returns equal results", async () => {
    const launchLog = join(workspaceDir, "concurrent-model-list.txt");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_LAUNCH_LOG: launchLog,
      FAKE_ACP_SESSION_NEW_DELAY_MS: "250",
    };
    const launches = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0;

    const firstId = sendModelList({ envVars });
    const secondId = sendModelList({ envVars });
    const [first, second] = await Promise.all([
      waitForResponse(firstId),
      waitForResponse(secondId),
    ]);

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(first.result).toEqual(second.result);
    expect(launches()).toBe(1);
  });

  it("caches model/list per cwd so alternating two cwds inside the TTL starts the agent twice, not four times", async () => {
    const cwdA = join(workspaceDir, "project-a");
    const cwdB = join(workspaceDir, "project-b");
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const launchLog = join(workspaceDir, "alternating-cwd-launches.txt");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_LAUNCH_LOG: launchLog,
    };
    const launches = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0;

    for (const cwd of [cwdA, cwdB, cwdA, cwdB]) {
      const response = await waitForResponse(sendModelList({ cwd, envVars }));
      expect(response.error).toBeUndefined();
    }
    expect(launches()).toBe(2);
  });

  it("never joins or reuses a pre-fresh run on fresh: true and caches nothing from the pre-fresh run", async () => {
    const modelsFile = join(workspaceDir, "fresh-single-flight-models.txt");
    const launchLog = join(workspaceDir, "fresh-single-flight-launches.txt");
    writeFileSync(modelsFile, "fake/default,fake/old");
    const envVars = {
      FAKE_ACP_MODEL_CONFIG: "1",
      FAKE_ACP_MODELS_FILE: modelsFile,
      FAKE_ACP_LAUNCH_LOG: launchLog,
      FAKE_ACP_SESSION_NEW_DELAY_MS: "600",
    };
    const launches = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0;

    const olderId = sendModelList({ envVars });
    await waitFor(
      () => (launches() === 1 ? true : undefined),
      "pre-fresh discovery launch",
    );

    writeFileSync(modelsFile, "fake/default,fake/new");
    const freshId = sendModelList({ envVars, fresh: true });
    const olderResponse = await waitForResponse(olderId);
    expect(JSON.stringify(olderResponse.result)).toContain('"fake/old"');
    expect(findResponse(freshId)).toBeUndefined();

    // A non-fresh read after older settles must not get older's stale list, and joins fresh.
    const afterOlderId = sendModelList({ envVars });
    const [freshResponse, afterOlderResponse] = await Promise.all([
      waitForResponse(freshId),
      waitForResponse(afterOlderId),
    ]);
    expect(JSON.stringify(freshResponse.result)).toContain('"fake/new"');
    expect(JSON.stringify(freshResponse.result)).not.toContain('"fake/old"');
    expect(afterOlderResponse.result).toEqual(freshResponse.result);
    expect(launches()).toBe(2);

    // A later fresh: true also skips the warm cache.
    writeFileSync(modelsFile, "fake/default,fake/newest");
    const secondFresh = await waitForResponse(
      sendModelList({ envVars, fresh: true }),
    );
    expect(JSON.stringify(secondFresh.result)).toContain('"fake/newest"');
    expect(launches()).toBe(3);
  });

  it("deduplicates concurrent CLI list-command runs and keeps the last-known-good catalog past 60 s and fresh: true", async () => {
    const launchLog = join(workspaceDir, "cli-catalog-launches.txt");
    const modeFile = join(workspaceDir, "cli-catalog-mode.txt");
    const scriptPath = join(workspaceDir, "fake-list-cli.mjs");
    writeFileSync(modeFile, "ok");
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(launchLog)}, "run\\n");`,
        "await new Promise((r) => setTimeout(r, 150));",
        `const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
        'if (mode === "fail") { process.stderr.write("transient outage\\n"); process.exit(1); }',
        'process.stdout.write("cli-fast - CLI Fast\\ncli-pro - CLI Pro\\n");',
      ].join("\n"),
    );
    const runs = () =>
      existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0;
    const listArgs = {
      agent: { command: process.execPath, args: [scriptPath] },
      modelListArgs: ["--list-models"],
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(2_000_000);
      const [first, second] = await Promise.all([
        waitForResponse(sendModelList(listArgs)),
        waitForResponse(sendModelList(listArgs)),
      ]);
      expect(first.error).toBeUndefined();
      expect(first.result).toEqual(second.result);
      expect(runs()).toBe(1);

      // Advance past 60 s and send fresh: true when CLI fails: last-known-good catalog still serves as fallback.
      vi.setSystemTime(2_180_000);
      writeFileSync(modeFile, "fail");
      const fallback = await waitForResponse(
        sendModelList({ ...listArgs, fresh: true }),
      );
      expect(fallback.error).toBeUndefined();
      expect(fallback.result).toEqual(first.result);
      expect(runs()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers fs/read_text_file during session startup instead of hanging", async () => {
    const targetFile = join(workspaceDir, "startup-read.txt");
    writeFileSync(targetFile, "startup-content\n");
    const scriptPath = join(workspaceDir, "startup-reader-agent.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin, terminal: false });",
        "let pendingNewId = null;",
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });",
        '  } else if (msg.method === "session/new") {',
        "    pendingNewId = msg.id;",
        `    send({ jsonrpc: '2.0', id: 99, method: 'fs/read_text_file', params: { sessionId: 'boot', path: ${JSON.stringify(targetFile)} } });`,
        "  } else if (msg.id === 99 && pendingNewId !== null) {",
        "    const ok = msg.result?.content === 'startup-content\\n';",
        "    send(ok ? { jsonrpc: '2.0', id: pendingNewId, result: { sessionId: 'boot-sess-1' } } : { jsonrpc: '2.0', id: pendingNewId, error: { code: -32000, message: 'read failed' } });",
        "    pendingNewId = null;",
        "  }",
        "});",
      ].join("\n"),
    );

    const { providerThreadId } = await startThread({
      permissionMode: "accept-edits",
      permissionEscalation: "ask",
      agent: { command: process.execPath, args: [scriptPath] },
    });
    expect(providerThreadId).toBe("boot-sess-1");
  });

  it("preserves the retryable session when a recovery agent exits during session/load", async () => {
    const stateFile = join(workspaceDir, "recovery-crash-count.txt");
    writeFileSync(stateFile, "0");
    const scriptPath = join(workspaceDir, "recovery-crash-agent.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `const count = Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) + 1;`,
        `writeFileSync(${JSON.stringify(stateFile)}, String(count));`,
        "const rl = createInterface({ input: process.stdin, terminal: false });",
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "let promptCount = 0;",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });",
        '  } else if (msg.method === "session/new") {',
        "    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-crash-rec' } });",
        '  } else if (msg.method === "session/load") {',
        "    if (count === 2) process.exit(1);",
        "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        '  } else if (msg.method === "session/prompt") {',
        "    promptCount += 1;",
        "    if (count === 1 && promptCount === 1) {",
        "      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error', data: { details: 'WritableIterable is closed' } } });",
        "      return;",
        "    }",
        "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered:' + count } } } });",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
    );

    const { providerThreadId } = await startThread({
      agent: { command: process.execPath, args: [scriptPath] },
    });

    // Launch 1 fails prompt 1 with WritableIterable is closed -> marks providerStreamClosed.
    const firstTurn = sendTurnRequest("turn/start", providerThreadId, {
      input: [{ type: "text", text: "one", mentions: [] }],
    });
    await waitForResponse(firstTurn);
    await waitForTurnCompleted();

    // Launch 2 crashes on session/load -> must fail with retryable message and keep session armed for retry.
    const secondTurn = await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "two", mentions: [] }],
      }),
    );
    expect(secondTurn.error?.message).toContain("Your message was not sent");

    // Launch 3 succeeds on session/load (not "No active ACP session").
    const thirdTurn = await waitForResponse(
      sendTurnRequest("turn/start", providerThreadId, {
        input: [{ type: "text", text: "three", mentions: [] }],
      }),
    );
    expect(thirdTurn.error).toBeUndefined();
    await waitFor(
      () => (agentMessageTexts().includes("recovered:3") ? true : undefined),
      "recovered:3 reply",
    );
  });

  it("lets a later model/list joiner succeed within its own budget after the first caller times out", async () => {
    const readyFile = join(workspaceDir, "joiner-ready.txt");
    const releaseFile = join(workspaceDir, "joiner-release.txt");
    const launchLog = join(workspaceDir, "joiner-launches.txt");
    const scriptPath = join(workspaceDir, "gated-discovery-agent.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        `appendFileSync(${JSON.stringify(launchLog)}, "launch\\n");`,
        "const rl = createInterface({ input: process.stdin, terminal: false });",
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });",
        '  } else if (msg.method === "session/new") {',
        `    writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
        `    const poll = setInterval(() => { if (!existsSync(${JSON.stringify(releaseFile)})) return; clearInterval(poll); send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1', models: { currentModelId: 'fake/a', availableModels: [{ modelId: 'fake/a', name: 'Fake A' }] } } }); }, 10);`,
        "  }",
        "});",
      ].join("\n"),
    );

    const listArgs = {
      agent: { command: process.execPath, args: [scriptPath] },
    };

    vi.useFakeTimers();
    let firstId: number;
    let secondId: number;
    try {
      firstId = sendModelList(listArgs);
      await waitForFileWithRealTimer(readyFile);

      // Joiner arrives 10 s later with its own 29.5 s budget (until t = 39.5 s).
      await vi.advanceTimersByTimeAsync(10_000);
      secondId = sendModelList(listArgs);

      // At t = 29.5 s, the first caller hits its deadline, while the joiner keeps the shared run alive.
      await vi.advanceTimersByTimeAsync(19_500);
      expect(findResponse(firstId)?.error).toMatchObject({
        data: { reason: "command_timeout" },
      });
      expect(findResponse(secondId)).toBeUndefined();

      writeFileSync(releaseFile, "go");
    } finally {
      vi.useRealTimers();
    }

    const secondResponse = await waitForResponse(secondId!);
    expect(secondResponse.error).toBeUndefined();
    expect(secondResponse.result).toMatchObject({
      models: [{ id: "fake/a", displayName: "Fake A" }],
    });
    expect(
      readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean),
    ).toHaveLength(1);
  });

  it("rejects a stale dynamic tool token after the session stops", async () => {
    const dynamicTools: DynamicTool[] = [
      {
        name: "update_environment_directory",
        description: "Move this thread to another environment directory.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];
    const started = await startThread({ dynamicTools });
    const turnId = sendTurnRequest("turn/start", started.providerThreadId, {
      input: [{ type: "text", text: "echo-mcp-server-config", mentions: [] }],
    });
    await waitForResponse(turnId);
    await waitForTurnCompleted();

    const configText = agentMessageTexts().find((text) =>
      text.startsWith("mcp-server-config:"),
    )!;
    const [config] = JSON.parse(
      configText.slice("mcp-server-config:".length),
    ) as { env: { name: string; value: string }[] }[];
    const env = new Map(
      (config?.env ?? []).map(({ name, value }) => [name, value]),
    );

    await stopThread(started.providerThreadId);
    startedProviderThreadIds.pop();

    const staleCall = await callDynamicToolBridge({
      callId: "stale-after-stop",
      host: env.get("ROOM_ACP_DYNAMIC_TOOL_HOST")!,
      port: Number(env.get("ROOM_ACP_DYNAMIC_TOOL_PORT")),
      threadId: started.bbThreadId,
      token: env.get("ROOM_ACP_DYNAMIC_TOOL_TOKEN")!,
      tool: "update_environment_directory",
      toolArguments: { path: "/tmp/stale" },
    });
    expect(staleCall).toMatchObject({ ok: false });
  });
});
