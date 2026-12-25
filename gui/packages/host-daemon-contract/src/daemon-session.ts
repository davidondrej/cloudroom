import {
  discoveredWorkspacePropertiesSchema,
  hostPlatformSchema,
  jsonValueSchema,
  pendingInteractionCreateSchema,
  pendingInteractionStatusSchema,
  terminalColsSchema,
  terminalDataBase64Schema,
  terminalRowsSchema,
  terminalSessionCloseReasonSchema,
  threadEventSchema,
  toolCallRequestSchema,
  toolCallResponseSchema,
} from "@cloudroom/domain";
import {
  count,
  flag,
  nonEmpty,
  num,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import type { Hono } from "hono";
import { hc } from "hono/client";
import { z } from "zod";
import {
  hostDaemonCommandResultSchemaByType,
  hostDaemonConnectTunnelIdentitySchema,
  hostDaemonContributedEnvEntrySchema,
  hostDaemonOnlineRpcResultSchemaByType,
  hostDaemonRpcCommandSchema,
  hostDaemonRpcCommandTypeSchema,
  workspaceContextSchema,
} from "./commands.js";
import { desktopBrowserChangedSchema } from "./desktop-tabs.js";
import type { Endpoint } from "./routes.js";

const port = num.int().min(1).max(65_535);
const environment = { environmentId: nonEmpty };
const thread = { threadId: nonEmpty };
const session = { sessionId: nonEmpty };

const machineEnvironment = z.strictObject({
  revision: count,
  entries: z.array(hostDaemonContributedEnvEntrySchema),
});

const watchSet = z.strictObject({
  generation: count,
  workspaceTargets: z.array(
    z.strictObject({
      ...environment,
      workspaceContext: workspaceContextSchema,
    }),
  ),
  threadStorageTargets: z.array(z.strictObject({ ...environment, ...thread })),
});
export type HostDaemonWatchSet = z.infer<typeof watchSet>;
export type HostDaemonWatchSetWorkspaceTarget =
  HostDaemonWatchSet["workspaceTargets"][number];
export type HostDaemonWatchSetThreadStorageTarget =
  HostDaemonWatchSet["threadStorageTargets"][number];

const connectShares = z.strictObject({
  generation: count,
  ports: z.array(port),
});
export type HostDaemonConnectShares = z.infer<typeof connectShares>;

export const hostDaemonSessionOpenRequestSchema = z.strictObject({
  hostId: nonEmpty,
  instanceId: nonEmpty,
  hostName: nonEmpty,
  hasMachineCredential: flag,
  platform: hostPlatformSchema,
  dataDir: nonEmpty,
  localApiPort: port.nullable().default(null),
  protocolVersion: positive,
  activeThreads: z.array(
    z.object({
      ...thread,
      /** Its turn already ended on the host; only that end is still on its way (#2636). */
      turnEnded: z.literal(true).optional(),
    }),
  ),
  loadedEnvironments: z.array(z.object(environment)).default([]),
});
export type HostDaemonSessionOpenRequest = z.infer<
  typeof hostDaemonSessionOpenRequestSchema
>;
export type HostDaemonActiveThread =
  HostDaemonSessionOpenRequest["activeThreads"][number];
export type HostDaemonLoadedEnvironment =
  HostDaemonSessionOpenRequest["loadedEnvironments"][number];

export const hostDaemonSessionOpenResponseSchema = z.strictObject({
  ...session,
  machineEnvironment,
  heartbeatIntervalMs: positive,
  leaseTimeoutMs: positive,
  watchSet: watchSet.default({
    generation: 0,
    workspaceTargets: [],
    threadStorageTargets: [],
  }),
  connectShares: connectShares.default({ generation: 0, ports: [] }),
  pluginHostGenerations: z
    .array(z.strictObject({ pluginId: nonEmpty, generation: nonEmpty }))
    .default([]),
  retiredEnvironmentIds: z.array(nonEmpty).default([]),
});
export type HostDaemonSessionOpenResponse = z.infer<
  typeof hostDaemonSessionOpenResponseSchema
>;

export const hostDaemonEnrollRequestSchema = z.strictObject({
  hostId: nonEmpty,
  hostName: nonEmpty,
});
export const hostDaemonEnrollResponseSchema = z.strictObject({
  hostId: nonEmpty,
  hostKey: nonEmpty,
});
export const hostDaemonEnrollKeyRequestSchema = z.strictObject({
  hostId: nonEmpty.optional(),
});
export const hostDaemonEnrollKeyResponseSchema = z.strictObject({
  enrollKey: nonEmpty,
  expiresAt: positive,
  hostId: nonEmpty,
});
export type HostDaemonEnrollKeyResponse = z.infer<
  typeof hostDaemonEnrollKeyResponseSchema
>;

export const hostDaemonProjectAttachmentContentQuerySchema = z.object({
  ...session,
  ...thread,
  projectId: nonEmpty,
  path: nonEmpty,
});
export type HostDaemonProjectAttachmentContentQuery = z.infer<
  typeof hostDaemonProjectAttachmentContentQuerySchema
>;

const daemonEvent = z
  .unknown()
  .refine(
    (event) =>
      typeof event !== "object" || event === null || !("sequence" in event),
    {
      path: ["sequence"],
      message: "Daemon events must not provide a server-owned sequence",
    },
  )
  .pipe(threadEventSchema);
export const hostDaemonEventBatchRequestSchema = z.strictObject({
  ...session,
  eventGroups: z.array(
    z.strictObject({ ...thread, events: z.array(daemonEvent).min(1) }),
  ),
});
export type HostDaemonEventBatchRequest = z.infer<
  typeof hostDaemonEventBatchRequestSchema
>;
type HostDaemonEventGroup = HostDaemonEventBatchRequest["eventGroups"][number];
export type HostDaemonEventEnvelope = {
  threadId: string;
  event: HostDaemonEventGroup["events"][number];
};

export const groupHostDaemonEvents = (
  envelopes: readonly HostDaemonEventEnvelope[],
) => {
  const groups: HostDaemonEventGroup[] = [];
  for (const { threadId, event } of envelopes) {
    const current = groups.at(-1);
    if (current?.threadId === threadId) current.events.push(event);
    else groups.push({ threadId, events: [event] });
  }
  return groups;
};
export const ungroupHostDaemonEvents = (
  groups: readonly HostDaemonEventGroup[],
): HostDaemonEventEnvelope[] =>
  groups.flatMap(({ threadId, events }) =>
    events.map((event) => ({ threadId, event })),
  );

export const hostDaemonEventBatchResponseSchema = z.strictObject({
  acceptedEvents: z.array(
    z.strictObject({ eventIndex: count, ...thread, sequence: count }),
  ),
  rejectedEvents: z.array(
    z.strictObject({
      eventIndex: count,
      ...thread,
      reason: z.enum(["thread_not_owned_by_host"]),
    }),
  ),
});
export type HostDaemonEventBatchResponse = z.infer<
  typeof hostDaemonEventBatchResponseSchema
>;
export type HostDaemonRejectedEvent =
  HostDaemonEventBatchResponse["rejectedEvents"][number];

const message = <T extends string, F extends z.ZodRawShape>(
  type: T,
  fields: F,
) => z.strictObject({ type: z.literal(type), ...fields });
const request = { requestId: nonEmpty };
const terminal = { terminalId: nonEmpty };
const terminalSize = { cols: terminalColsSchema, rows: terminalRowsSchema };
const pluginHost = { pluginId: nonEmpty, generation: nonEmpty };

const rpcSuccess = <T extends string, R extends z.ZodType>([
  commandType,
  result,
]: [T, R]) =>
  message("host-rpc.response", {
    ...request,
    ok: z.literal(true),
    commandType: z.literal(commandType),
    result,
  });
type SettledResults = typeof hostDaemonCommandResultSchemaByType;
type RpcResults = typeof hostDaemonOnlineRpcResultSchemaByType;
type Success<T extends string, R> = ReturnType<
  typeof rpcSuccess<T, Extract<R, z.ZodType>>
>;
/** For a settled command the type allows any settled result. Parsing is exact. */
type RpcSuccess =
  | {
      [T in keyof SettledResults]: Success<
        T,
        SettledResults[keyof SettledResults]
      >;
    }[keyof SettledResults]
  | { [T in keyof RpcResults]: Success<T, RpcResults[T]> }[keyof RpcResults];

export const hostDaemonOnlineRpcResponseMessageSchema = z.union([
  z.discriminatedUnion(
    "commandType",
    Object.entries({
      ...hostDaemonOnlineRpcResultSchemaByType,
      ...hostDaemonCommandResultSchemaByType,
    }).map(rpcSuccess) as unknown as [RpcSuccess, ...RpcSuccess[]],
  ),
  message("host-rpc.response", {
    ...request,
    commandType: hostDaemonRpcCommandTypeSchema,
    ok: z.literal(false),
    errorCode: nonEmpty,
    errorMessage: nonEmpty,
  }),
]);
export type HostDaemonOnlineRpcResponseMessage = z.infer<
  typeof hostDaemonOnlineRpcResponseMessageSchema
>;

export const hostDaemonTerminalOutputChunkSchema = z.strictObject({
  seq: count,
  dataBase64: terminalDataBase64Schema,
});

export const hostDaemonServerWsMessageSchema = z.discriminatedUnion("type", [
  message("machine-environment.replace", { environment: machineEnvironment }),
  message("machine.shutdown", {}),
  message("session-close", {
    reason: z.enum(["replaced", "expired", "daemon-disconnect"]),
  }),
  message("heartbeat-ack", { liteMode: flag.optional() }),
  message("host-rpc.request", {
    ...request,
    command: hostDaemonRpcCommandSchema,
  }),
  watchSet.extend({ type: z.literal("watch-set.replace") }),
  connectShares.extend({ type: z.literal("connect-shares.replace") }),
  message("terminal.open", {
    contributedEnv: z.array(hostDaemonContributedEnvEntrySchema).default([]),
    ...request,
    ...terminal,
    threadId: nonEmpty.optional(),
    projectId: nonEmpty.optional(),
    threadStoragePath: nonEmpty.optional(),
    target: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("workspace"),
        ...environment,
        workspaceContext: workspaceContextSchema,
      }),
      z.strictObject({
        kind: z.literal("host_path"),
        cwd: nonEmpty.nullable(),
      }),
      z.strictObject({
        kind: z.literal("cloud"),
        url: z.url(),
        token: nonEmpty,
        gateToken: nonEmpty.optional(),
        session: nonEmpty.nullable(),
      }),
    ]),
    ...terminalSize,
    start: z
      .discriminatedUnion("mode", [
        z.strictObject({ mode: z.literal("shell") }),
        z.strictObject({ mode: z.literal("command"), command: nonEmpty }),
        z.strictObject({
          mode: z.literal("argv"),
          argv: z.array(text.max(10_000)).min(1).max(256),
        }),
      ])
      .default({ mode: "shell" }),
  }),
  message("terminal.attach", {
    ...request,
    ...terminal,
    sinceSeq: count,
    tailBytes: positive.max(4 * 1024 * 1024),
  }),
  message("terminal.input", {
    ...terminal,
    dataBase64: terminalDataBase64Schema,
  }),
  message("terminal.resize", { ...terminal, ...terminalSize }),
  message("terminal.close", {
    ...terminal,
    reason: terminalSessionCloseReasonSchema,
  }),
]);
export type HostDaemonServerWsMessage = z.infer<
  typeof hostDaemonServerWsMessageSchema
>;
type ServerMessage<T extends HostDaemonServerWsMessage["type"]> = Extract<
  HostDaemonServerWsMessage,
  { type: T }
>;
export type HostDaemonSessionCloseReason =
  ServerMessage<"session-close">["reason"];
export type HostDaemonOnlineRpcRequestMessage =
  ServerMessage<"host-rpc.request">;
export type HostDaemonWatchSetReplaceMessage =
  ServerMessage<"watch-set.replace">;
export type HostDaemonConnectSharesReplaceMessage =
  ServerMessage<"connect-shares.replace">;

const environmentChange = z.object({
  ...environment,
  change: z.enum([
    "work-status-changed",
    "git-refs-changed",
    "thread-storage-changed",
  ]),
});
export type HostDaemonEnvironmentChangePayload = z.infer<
  typeof environmentChange
>;
export type HostDaemonEnvironmentChange =
  HostDaemonEnvironmentChangePayload["change"];

const metadataChange = z.strictObject({
  ...environment,
  workspace: discoveredWorkspacePropertiesSchema,
});
export type HostDaemonEnvironmentMetadataChangePayload = z.infer<
  typeof metadataChange
>;

const hookProgress = message("environment.hook.progress", {
  operationId: nonEmpty,
  entry: z.strictObject({
    type: z.enum(["step", "output"]),
    text,
    status: z.enum(["started", "completed", "failed"]).nullable(),
  }),
});
export type EnvironmentHookProgressMessage = z.infer<typeof hookProgress>;

export const hostDaemonDaemonWsMessageSchema = z.union([
  desktopBrowserChangedSchema,
  message("machine.shutdown-ack", {}),
  message("heartbeat", {}),
  z.strictObject({
    ...environmentChange.shape,
    type: z.literal("environment-change"),
  }),
  metadataChange.extend({ type: z.literal("environment-metadata-change") }),
  message("connect-tunnel.identity", {
    identity: hostDaemonConnectTunnelIdentitySchema,
  }),
  message("plugin-host.worker-exited", pluginHost),
  message("plugin-host.signal", {
    ...pluginHost,
    signal: nonEmpty,
    payload: jsonValueSchema,
  }),
  hookProgress,
  message("terminal.opened", {
    ...request,
    ...terminal,
    shell: nonEmpty,
    title: nonEmpty,
    initialCwd: nonEmpty,
    ...terminalSize,
  }),
  message("terminal.output", {
    ...terminal,
    chunk: hostDaemonTerminalOutputChunkSchema,
  }),
  message("terminal.replay", {
    ...request,
    ...terminal,
    chunks: z.array(hostDaemonTerminalOutputChunkSchema),
    replayStartSeq: count,
    nextSeq: count,
  }),
  message("terminal.exited", {
    ...terminal,
    exitCode: num.int().nullable(),
    closeReason: terminalSessionCloseReasonSchema,
  }),
  message("terminal.error", {
    ...request,
    ...terminal,
    code: nonEmpty,
    message: nonEmpty,
  }),
  hostDaemonOnlineRpcResponseMessageSchema,
]);
export type HostDaemonDaemonWsMessage = z.infer<
  typeof hostDaemonDaemonWsMessageSchema
>;

export const hostDaemonToolCallRequestSchema = toolCallRequestSchema
  .omit({ requestId: true })
  .extend(session);
export type HostDaemonToolCallRequest = z.infer<
  typeof hostDaemonToolCallRequestSchema
>;
export const hostDaemonToolCallResponseSchema = toolCallResponseSchema;
export type HostDaemonToolCallResponse = z.infer<
  typeof hostDaemonToolCallResponseSchema
>;

export const hostDaemonInteractiveRequestSchema = z.object({
  ...session,
  interaction: pendingInteractionCreateSchema,
});
export type HostDaemonInteractiveRequest = z.infer<
  typeof hostDaemonInteractiveRequestSchema
>;

const interaction = {
  interactionId: nonEmpty,
  status: pendingInteractionStatusSchema,
};
export const hostDaemonInteractiveRequestResponseSchema = z.discriminatedUnion(
  "outcome",
  [
    z.object({ outcome: z.literal("created"), ...interaction }),
    z.object({ outcome: z.literal("existing"), ...interaction }),
    z.object({ outcome: z.literal("rejected"), reason: nonEmpty }),
  ],
);
export type HostDaemonInteractiveRequestResponse = z.infer<
  typeof hostDaemonInteractiveRequestResponseSchema
>;

export const hostDaemonInteractiveInterruptRequestSchema = z.object({
  ...session,
  providerId: nonEmpty,
  providerRequestId: nonEmpty.optional(),
  threadIds: z.array(nonEmpty).min(1),
  reason: nonEmpty,
});
export type HostDaemonInteractiveInterruptRequest = z.infer<
  typeof hostDaemonInteractiveInterruptRequestSchema
>;
export const hostDaemonInteractiveInterruptResponseSchema = z.object({
  ok: z.literal(true),
  interactionIds: z.array(nonEmpty),
});
export type HostDaemonInteractiveInterruptResponse = z.infer<
  typeof hostDaemonInteractiveInterruptResponseSchema
>;

/** The daemon's memory guard stopped a thread that used too much memory. */
export const hostDaemonThreadMemoryLimitRequestSchema = z.object({
  ...session,
  ...thread,
  usedBytes: num.nonnegative(),
  totalBytes: num.positive(),
});
export type HostDaemonThreadMemoryLimitRequest = z.infer<
  typeof hostDaemonThreadMemoryLimitRequestSchema
>;

export const hostDaemonSkillTreeSchema = z.strictObject({
  treeHash: text.regex(/^[a-f0-9]{64}$/u),
  entries: z.array(
    z.strictObject({
      path: nonEmpty,
      mode: count.max(0o777),
      contentBase64: text,
    }),
  ),
});
export type HostDaemonSkillTree = z.infer<typeof hostDaemonSkillTreeSchema>;

/** The server skips a bigger skill with a warning, so it can't fail every turn (#3652). */
export const SKILL_TREE_MAX_FILES = 1000;
export const SKILL_TREE_MAX_BYTES = 10 * 1024 * 1024;
export const SKILL_TREE_MAX_DEPTH = 24;

const CACHE_DIRS = new Set([
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".next",
  ".turbo",
]);
/**
 * Version-control folders never go into a skill tree (#723). Dependency and
 * cache folders (as Cloud's config.tgz skips them, sandboxes.ts) are left out
 * only when the whole tree is rejected, so a skill's own small node_modules
 * still works (#3652).
 */
export const isSkippedSkillTreeEntry = (
  name: string,
  isFile: boolean,
  skipDependencies: boolean,
) =>
  name === ".git" ||
  (!isFile && (name === ".hg" || name === ".svn")) ||
  (skipDependencies &&
    (name === "node_modules" ||
      name === ".DS_Store" ||
      (!isFile && CACHE_DIRS.has(name))));

type Post<Json, Reply, Status = 200> = {
  $post: Endpoint<{ json: Json }, Reply, Status>;
};
type Download<Input = {}> = {
  $get: Endpoint<Input, Uint8Array, 200, "binary">;
};
export type HostDaemonInternalSchema = {
  "/skills/tree/:hash": { $get: Endpoint<{}, HostDaemonSkillTree> };
  "/plugins/:pluginId/host/:digest": Download;
  "/provider-bridges/:sha256": Download;
  "/hosts/enroll-key": Post<
    z.infer<typeof hostDaemonEnrollKeyRequestSchema>,
    HostDaemonEnrollKeyResponse,
    201
  >;
  "/hosts/enroll": Post<
    z.infer<typeof hostDaemonEnrollRequestSchema>,
    z.infer<typeof hostDaemonEnrollResponseSchema>,
    201
  >;
  "/session/open": Post<
    HostDaemonSessionOpenRequest,
    HostDaemonSessionOpenResponse,
    201
  >;
  "/session/project-attachment-content": Download<{
    query: HostDaemonProjectAttachmentContentQuery;
  }>;
  "/session/events": Post<
    HostDaemonEventBatchRequest,
    HostDaemonEventBatchResponse
  >;
  "/session/tool-call": Post<
    HostDaemonToolCallRequest,
    HostDaemonToolCallResponse
  >;
  "/session/interactive-request": Post<
    HostDaemonInteractiveRequest,
    HostDaemonInteractiveRequestResponse
  >;
  "/session/interactive-request/interrupt": Post<
    HostDaemonInteractiveInterruptRequest,
    HostDaemonInteractiveInterruptResponse
  >;
  "/session/thread-memory-limit": Post<
    HostDaemonThreadMemoryLimitRequest,
    { ok: true }
  >;
};

export const buildHostDaemonWebSocketAuthorizationHeader = (hostKey: string) =>
  `Bearer ${hostKey}`;

/** Today's name, then the one from before the rename. */
const WEBSOCKET_PROTOCOLS = ["room-host-daemon.v1", "bb-host-daemon.v1"];
export const buildHostDaemonWebSocketProtocols = () => [...WEBSOCKET_PROTOCOLS];
export const hasHostDaemonWebSocketProtocol = (
  protocolHeader: string | undefined,
) =>
  (protocolHeader ?? "")
    .split(",")
    .some((name) => WEBSOCKET_PROTOCOLS.includes(name.trim()));

export function createHostDaemonClient(
  baseUrl: string,
  hostKey: string,
  extraHeaders?: Record<string, string>,
) {
  const base = baseUrl.replace(/\/$/, "");
  const url = base.endsWith("/internal") ? base : `${base}/internal`;
  const authorization = buildHostDaemonWebSocketAuthorizationHeader(hostKey);
  return hc<Hono<{}, HostDaemonInternalSchema>>(url, {
    headers: { authorization, ...extraHeaders },
  });
}
