import { setTimeout as sleep } from "node:timers/promises";
import {
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonEventBatchResponseSchema,
  hostDaemonInteractiveInterruptResponseSchema,
  hostDaemonInteractiveRequestResponseSchema,
  hostDaemonSessionOpenResponseSchema,
  hostDaemonSkillTreeSchema,
  hostDaemonToolCallResponseSchema,
  type HostDaemonInteractiveInterruptResponse,
  type HostDaemonInteractiveRequestResponse,
  type HostDaemonActiveThread,
  type HostDaemonEventBatchRequest,
  type HostDaemonEventEnvelope,
  groupHostDaemonEvents,
  type HostDaemonInteractiveInterruptRequest,
  type HostDaemonThreadMemoryLimitRequest,
  type HostDaemonInteractiveRequest,
  type HostDaemonLoadedEnvironment,
  type HostDaemonProjectAttachmentContentQuery,
  type HostDaemonSessionOpenRequest,
  type HostDaemonSessionOpenResponse,
  type HostDaemonToolCallRequest,
  type HostDaemonToolCallResponse,
  type HostDaemonSkillTree,
} from "@cloudroom/host-daemon-contract";
import {
  CALLER_PROOF_REQUIRED_CODE,
  CALLER_PROOF_TIMED_OUT_MESSAGE,
} from "@cloudroom/config/caller-proof";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract/protocol";
import type { PendingInteractionCreate, ToolCallRequest } from "@cloudroom/domain";
import type { HostDaemonLogger } from "./logger.js";
import type { EventPostResult } from "./event-sink.js";
import { runtimeErrorLogFields } from "./error-utils.js";
import { untilAborted } from "./provider-installation-gate.js";
import { resolveHostPlatform } from "./host-platform.js";
import type {
  FetchedProjectAttachment,
  FetchProjectAttachmentArgs,
} from "./project-attachments.js";

interface JsonRecord {
  readonly [key: string]: unknown;
}

interface ApiErrorResponseBody {
  code: string;
  message: string;
  protocolUpdateRetryRequested: boolean;
  retryable?: boolean;
}

interface ServerResponseErrorArgs {
  action: string;
  bodyMessage: string | null;
  code: string | null;
  protocolUpdateRetryRequested?: boolean;
  retryable: boolean;
  status: number;
  statusText: string;
}

export class ServerResponseError extends Error {
  readonly action: string;
  readonly bodyMessage: string | null;
  readonly code: string | null;
  readonly protocolUpdateRetryRequested: boolean;
  readonly retryable: boolean;
  readonly status: number;
  readonly statusText: string;

  constructor(args: ServerResponseErrorArgs) {
    const detail = args.bodyMessage ? ` - ${args.bodyMessage}` : "";
    super(
      `Failed to ${args.action}: ${args.status} ${args.statusText}${detail}`,
    );
    this.name = "ServerResponseError";
    this.action = args.action;
    this.bodyMessage = args.bodyMessage;
    this.code = args.code;
    this.protocolUpdateRetryRequested =
      args.protocolUpdateRetryRequested ?? false;
    this.retryable = args.retryable;
    this.status = args.status;
    this.statusText = args.statusText;
  }
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toJsonRecord(value: unknown): JsonRecord | null {
  return isJsonRecord(value) ? value : null;
}

function parseApiErrorResponseBody(text: string): ApiErrorResponseBody | null {
  if (text.trim() === "") {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const record = toJsonRecord(parsed);
  if (
    !record ||
    typeof record.code !== "string" ||
    typeof record.message !== "string"
  ) {
    return null;
  }

  const details = toJsonRecord(record.details);
  const protocolUpdateRetryRequested = details?.retryUpdate === true;

  if (typeof record.retryable === "boolean") {
    return {
      code: record.code,
      message: record.message,
      protocolUpdateRetryRequested,
      retryable: record.retryable,
    };
  }

  return {
    code: record.code,
    message: record.message,
    protocolUpdateRetryRequested,
  };
}

async function readApiErrorResponseBody(
  response: Response,
): Promise<ApiErrorResponseBody | null> {
  try {
    return parseApiErrorResponseBody(await response.text());
  } catch {
    return null;
  }
}

function defaultRetryableForStatus(status: number): boolean {
  return status < 400 || status >= 500;
}

export type FetchFn = (
  ...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

interface CreateServerClientOptions {
  serverUrl: string;
  hostKey: string;
  logger: HostDaemonLogger;
  serverHeaders?: Record<string, string>;
  getSessionId: () => string;
  beforeInteractiveRequestRegistrationAttempt?: () => Promise<void>;
  fetchFn?: FetchFn;
}

interface OpenSessionArgs {
  hostId: string;
  hostName: string;
  dataDir: string;
  instanceId: string;
  localApiPort: number | null;
  activeThreads: HostDaemonActiveThread[] | Promise<HostDaemonActiveThread[]>;
  loadedEnvironments:
    | HostDaemonLoadedEnvironment[]
    | Promise<HostDaemonLoadedEnvironment[]>;
}

export interface ServerClient {
  openSession(args: OpenSessionArgs): Promise<HostDaemonSessionOpenResponse>;
  fetchProjectAttachment(
    args: FetchProjectAttachmentArgs,
  ): Promise<FetchedProjectAttachment>;
  fetchSkillTree(treeHash: string): Promise<HostDaemonSkillTree>;
  fetchPluginHostArtifact(args: {
    pluginId: string;
    digest: string;
    expectedByteLength: number;
  }): Promise<Uint8Array>;
  postEvents(events: HostDaemonEventEnvelope[]): Promise<EventPostResult>;
  callTool(
    request: ToolCallRequest,
    signal?: AbortSignal,
  ): Promise<HostDaemonToolCallResponse>;
  registerInteractiveRequest(
    request: PendingInteractionCreate,
  ): Promise<HostDaemonInteractiveRequestResponse>;
  interruptInteractiveRequests(args: {
    providerId: string;
    providerRequestId?: string;
    reason: string;
    threadIds: readonly string[];
  }): Promise<HostDaemonInteractiveInterruptResponse>;
  reportThreadMemoryLimit(args: {
    threadId: string;
    usedBytes: number;
    totalBytes: number;
  }): Promise<void>;
}

const TRANSIENT_REQUEST_RETRIES = 5;

// Node's fetch reports a dropped connection as TypeError "fetch failed", or
// "terminated" mid-body. Any other TypeError is a bug a retry won't fix.
function isDroppedConnectionError(error: unknown): error is Error {
  if (error instanceof ServerResponseError) return error.retryable;
  return (
    error instanceof TypeError &&
    (error.message === "fetch failed" || error.message === "terminated")
  );
}

function isRetryableRegistrationError(error: unknown): error is Error {
  if (error instanceof ServerResponseError || error instanceof TypeError) {
    return isDroppedConnectionError(error);
  }
  return error instanceof Error;
}

// Waits 100 ms doubling to a 2 s cap, each wait stretched by a random 1-2x.
// When every attempt fails, throws the most common error (latest on a tie).
async function retryTransientRequest<T>(
  attempt: () => Promise<T>,
  logger: HostDaemonLogger,
  action = "interactive request registration",
  isRetryable = isRetryableRegistrationError,
  signal?: AbortSignal,
): Promise<T> {
  const messageCounts = new Map<string, number>();
  let mainError: Error | undefined;
  let mainErrorCount = 0;
  for (let attemptNumber = 1; ; attemptNumber += 1) {
    try {
      return await attempt();
    } catch (error) {
      signal?.throwIfAborted();
      if (!isRetryable(error)) throw error;
      const retriesLeft = TRANSIENT_REQUEST_RETRIES - attemptNumber + 1;
      logger.warn(
        {
          attempt: attemptNumber,
          retriesLeft,
          ...runtimeErrorLogFields(error),
        },
        `${action} failed, retrying`,
      );
      const count = (messageCounts.get(error.message) ?? 0) + 1;
      messageCounts.set(error.message, count);
      if (count >= mainErrorCount) {
        mainError = error;
        mainErrorCount = count;
      }
      if (retriesLeft === 0) throw mainError ?? error;
      const delayMs = Math.min(
        Math.round((1 + Math.random()) * 100 * 2 ** (attemptNumber - 1)),
        2_000,
      );
      await sleep(delayMs, undefined, { signal }).catch(() =>
        signal?.throwIfAborted(),
      );
    }
  }
}

export function usesSecureInternalFetchTransport(serverUrl: string): boolean {
  return isSecureOrLoopbackUrl(serverUrl);
}

/** Refuses a remote plain-HTTP server URL unless ROOM_ALLOW_INSECURE_SERVER_URL=1 opts in: the host key and session traffic would cross the network unencrypted (#2194). */
export function assertSecureServerUrl(
  serverUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (
    usesSecureInternalFetchTransport(serverUrl) ||
    env.ROOM_ALLOW_INSECURE_SERVER_URL === "1"
  ) {
    return;
  }
  throw new Error(
    `Refusing to connect to ${serverUrl} over plain HTTP: this machine's key would travel unencrypted. Use an https:// server address (Cloudroom Connect or your own HTTPS domain), or, on a network you trust, set ROOM_ALLOW_INSECURE_SERVER_URL=1 in this machine's env.json.`,
  );
}

function parseContentLength(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function validateProjectAttachmentPartialByteLength(
  args: FetchProjectAttachmentArgs,
  byteLength: number,
): void {
  if (
    args.expectedSizeBytes !== undefined &&
    byteLength > args.expectedSizeBytes
  ) {
    throw new Error(
      `Project attachment size mismatch: expected ${args.expectedSizeBytes} bytes, received more than ${args.expectedSizeBytes}`,
    );
  }
  if (byteLength > args.maxBytes) {
    throw new Error(
      `Project attachment exceeds ${args.maxBytes} byte limit: received ${byteLength}`,
    );
  }
}

function validateProjectAttachmentFinalByteLength(
  args: FetchProjectAttachmentArgs,
  byteLength: number,
): void {
  if (
    args.expectedSizeBytes !== undefined &&
    byteLength !== args.expectedSizeBytes
  ) {
    throw new Error(
      `Project attachment size mismatch: expected ${args.expectedSizeBytes} bytes, received ${byteLength}`,
    );
  }
  validateProjectAttachmentPartialByteLength(args, byteLength);
}

async function readProjectAttachmentBytes(
  response: Response,
  args: FetchProjectAttachmentArgs,
): Promise<Uint8Array> {
  if (!response.body) {
    validateProjectAttachmentFinalByteLength(args, 0);
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    totalBytes += result.value.byteLength;
    validateProjectAttachmentPartialByteLength(args, totalBytes);
    chunks.push(result.value);
  }

  validateProjectAttachmentFinalByteLength(args, totalBytes);
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function validateHostArtifactPartialByteLength(
  expectedByteLength: number,
  byteLength: number,
  maxBytes: number,
): void {
  if (byteLength > maxBytes) {
    throw new Error(`Host artifact exceeds the ${maxBytes} byte limit`);
  }
  if (byteLength > expectedByteLength) {
    throw new Error(
      `Host artifact length mismatch: expected ${expectedByteLength}, received more than ${expectedByteLength}`,
    );
  }
}

function assertHostArtifactContentLength(
  response: Response,
  expectedByteLength: number,
): void {
  const contentLength = parseContentLength(
    response.headers.get("content-length"),
  );
  if (contentLength === null) {
    return;
  }
  if (contentLength > HOST_ARTIFACT_MAX_BYTES) {
    throw new Error(
      `Host artifact exceeds the ${HOST_ARTIFACT_MAX_BYTES} byte limit`,
    );
  }
  if (contentLength !== expectedByteLength) {
    throw new Error(
      `Host artifact length mismatch: expected ${expectedByteLength}, received ${contentLength}`,
    );
  }
}

export async function readHostArtifactBytes(
  response: Response,
  expectedByteLength: number,
  maxBytes = HOST_ARTIFACT_MAX_BYTES,
): Promise<Uint8Array> {
  if (!response.body) {
    throw new Error(
      `Host artifact length mismatch: expected ${expectedByteLength}, received 0`,
    );
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      totalBytes += result.value.byteLength;
      validateHostArtifactPartialByteLength(
        expectedByteLength,
        totalBytes,
        maxBytes,
      );
      chunks.push(result.value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }

  if (totalBytes !== expectedByteLength) {
    throw new Error(
      `Host artifact length mismatch: expected ${expectedByteLength}, received ${totalBytes}`,
    );
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createServerClient(
  options: CreateServerClientOptions,
): ServerClient {
  const fetchFn = options.fetchFn ?? fetch;

  function requireSessionId(): string {
    const sessionId = options.getSessionId();
    if (!sessionId) {
      throw new Error("Server session is not open");
    }
    return sessionId;
  }

  function headers(): HeadersInit {
    return {
      authorization: `Bearer ${options.hostKey}`,
      "content-type": "application/json",
      ...options.serverHeaders,
    };
  }

  function buildInternalUrl(
    pathname: string,
    query?: Record<string, string | undefined>,
  ): string {
    const url = new URL(`/internal${pathname}`, options.serverUrl);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, value);
        }
      }
    }
    return url.toString();
  }

  async function createResponseError(
    action: string,
    response: Response,
  ): Promise<ServerResponseError> {
    const body = await readApiErrorResponseBody(response);
    const isTransientCallerProofTimeout =
      body?.code === CALLER_PROOF_REQUIRED_CODE &&
      body.message === CALLER_PROOF_TIMED_OUT_MESSAGE;
    return new ServerResponseError({
      action,
      bodyMessage: body?.message ?? null,
      code: body?.code ?? null,
      protocolUpdateRetryRequested: body?.protocolUpdateRetryRequested ?? false,
      retryable:
        body?.retryable ??
        (isTransientCallerProofTimeout || defaultRetryableForStatus(response.status)),
      status: response.status,
      statusText: response.statusText,
    });
  }

  async function fetchProjectAttachmentOnce(
    args: FetchProjectAttachmentArgs,
    sessionId: string,
  ): Promise<FetchedProjectAttachment> {
    const query: HostDaemonProjectAttachmentContentQuery = {
      sessionId,
      threadId: args.threadId,
      projectId: args.projectId,
      path: args.path,
    };
    // The host's fetch can wait for caller proof before sending; a session
    // close ends that wait at once. After proof, fetch sees the same signal
    // and refuses to send the GET if it is already aborted.
    const response = await untilAborted(
      fetchFn(buildInternalUrl("/session/project-attachment-content", query), {
        method: "GET",
        headers: headers(),
        ...(args.signal ? { signal: args.signal } : {}),
      }),
      args.signal,
    );

    if (!response.ok) {
      throw await createResponseError("fetch project attachment", response);
    }

    const contentLength = parseContentLength(
      response.headers.get("content-length"),
    );
    if (contentLength !== null) {
      validateProjectAttachmentFinalByteLength(args, contentLength);
    }

    const bytes = await readProjectAttachmentBytes(response, args);
    return {
      bytes,
    };
  }

  return {
    async openSession(
      args: OpenSessionArgs,
    ): Promise<HostDaemonSessionOpenResponse> {
      const payload: HostDaemonSessionOpenRequest = {
        hostId: args.hostId,
        instanceId: args.instanceId,
        hostName: args.hostName,
        hasMachineCredential: Boolean(
          (
            options.serverHeaders?.["x-room-connect-machine"] ??
            options.serverHeaders?.["x-bb-connect-machine"]
          )?.trim(),
        ),
        platform: resolveHostPlatform(),
        dataDir: args.dataDir,
        localApiPort: args.localApiPort,
        protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
        activeThreads: await args.activeThreads,
        loadedEnvironments: await args.loadedEnvironments,
      };
      const response = await fetchFn(buildInternalUrl("/session/open"), {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
      });

      if (response.status !== 201) {
        throw await createResponseError("open session", response);
      }

      return hostDaemonSessionOpenResponseSchema.parse(await response.json());
    },

    async fetchProjectAttachment(
      args: FetchProjectAttachmentArgs,
    ): Promise<FetchedProjectAttachment> {
      if (!usesSecureInternalFetchTransport(options.serverUrl)) {
        throw new Error(
          `Refusing to fetch project attachment over insecure server URL: ${options.serverUrl}`,
        );
      }

      // A reconnect can leave a dead pooled socket; refetch (#2858). Only on
      // the first session: a new one means the server failed this command.
      const sessionId = requireSessionId();
      return retryTransientRequest(
        async () => {
          args.signal?.throwIfAborted();
          if (requireSessionId() !== sessionId) {
            throw new Error("Server session closed");
          }
          return fetchProjectAttachmentOnce(args, sessionId);
        },
        options.logger,
        "fetch project attachment",
        isDroppedConnectionError,
        args.signal,
      );
    },

    async fetchSkillTree(treeHash: string): Promise<HostDaemonSkillTree> {
      const response = await fetchFn(
        buildInternalUrl(`/skills/tree/${encodeURIComponent(treeHash)}`),
        { method: "GET", headers: headers() },
      );
      if (!response.ok) {
        throw await createResponseError("fetch skill tree", response);
      }
      return hostDaemonSkillTreeSchema.parse(await response.json());
    },

    async fetchPluginHostArtifact(args): Promise<Uint8Array> {
      if (args.expectedByteLength > HOST_ARTIFACT_MAX_BYTES) {
        throw new Error(
          `Host artifact exceeds the ${HOST_ARTIFACT_MAX_BYTES} byte limit`,
        );
      }
      const response = await fetchFn(
        buildInternalUrl(
          `/plugins/${encodeURIComponent(args.pluginId)}/host/${encodeURIComponent(args.digest)}`,
        ),
        { method: "GET", headers: headers() },
      );
      if (!response.ok) {
        throw await createResponseError("fetch plugin host artifact", response);
      }
      assertHostArtifactContentLength(response, args.expectedByteLength);
      return readHostArtifactBytes(response, args.expectedByteLength);
    },

    async postEvents(
      events: HostDaemonEventEnvelope[],
    ): Promise<EventPostResult> {
      const payload: HostDaemonEventBatchRequest = {
        sessionId: requireSessionId(),
        eventGroups: groupHostDaemonEvents(events),
      };
      const response = await fetchFn(buildInternalUrl("/session/events"), {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw await createResponseError("post events", response);
      }

      const json = await response.json();
      const parsed = hostDaemonEventBatchResponseSchema.parse(json);
      return {
        acceptedEvents: parsed.acceptedEvents,
        rejectedEvents: parsed.rejectedEvents,
      };
    },

    async callTool(
      request: ToolCallRequest,
      signal?: AbortSignal,
    ): Promise<HostDaemonToolCallResponse> {
      const payload: HostDaemonToolCallRequest = {
        threadId: request.threadId,
        providerThreadId: request.providerThreadId,
        turnId: request.turnId,
        callId: request.callId,
        tool: request.tool,
        ...(request.arguments !== undefined
          ? { arguments: request.arguments }
          : {}),
        sessionId: requireSessionId(),
      };
      const response = await fetchFn(buildInternalUrl("/session/tool-call"), {
        signal,
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw await createResponseError("call tool", response);
      }

      return hostDaemonToolCallResponseSchema.parse(await response.json());
    },

    async registerInteractiveRequest(
      request: PendingInteractionCreate,
    ): Promise<HostDaemonInteractiveRequestResponse> {
      return retryTransientRequest(async () => {
        await options.beforeInteractiveRequestRegistrationAttempt?.();
        const payload: HostDaemonInteractiveRequest = {
          sessionId: requireSessionId(),
          interaction: request,
        };
        const response = await fetchFn(
          buildInternalUrl("/session/interactive-request"),
          {
            method: "POST",
            headers: headers(),
            body: JSON.stringify(payload),
          },
        );

        if (!response.ok) {
          throw await createResponseError(
            "register interactive request",
            response,
          );
        }

        return hostDaemonInteractiveRequestResponseSchema.parse(
          await response.json(),
        );
      }, options.logger);
    },

    async interruptInteractiveRequests(
      args,
    ): Promise<HostDaemonInteractiveInterruptResponse> {
      const payload: HostDaemonInteractiveInterruptRequest = {
        sessionId: requireSessionId(),
        providerId: args.providerId,
        providerRequestId: args.providerRequestId,
        threadIds: [...args.threadIds],
        reason: args.reason,
      };
      const response = await fetchFn(
        buildInternalUrl("/session/interactive-request/interrupt"),
        {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(payload),
        },
      );

      if (!response.ok) {
        throw await createResponseError(
          "interrupt interactive requests",
          response,
        );
      }

      return hostDaemonInteractiveInterruptResponseSchema.parse(
        await response.json(),
      );
    },

    async reportThreadMemoryLimit(args): Promise<void> {
      const payload: HostDaemonThreadMemoryLimitRequest = {
        sessionId: requireSessionId(),
        ...args,
      };
      const response = await fetchFn(
        buildInternalUrl("/session/thread-memory-limit"),
        {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(payload),
        },
      );
      if (!response.ok) {
        throw await createResponseError("report thread memory limit", response);
      }
    },
  };
}
