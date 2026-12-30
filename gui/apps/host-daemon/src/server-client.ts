import { setTimeout as delay } from "node:timers/promises";
import {
  CALLER_PROOF_REQUIRED_CODE,
  CALLER_PROOF_TIMED_OUT_MESSAGE,
  CALLER_TOKEN_HEADER,
  createServerProofFetch,
} from "@cloudroom/config/caller-proof";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import type {
  PendingInteractionCreate,
  ToolCallRequest,
} from "@cloudroom/domain";
import {
  groupHostDaemonEvents,
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonEventBatchResponseSchema,
  hostDaemonInteractiveInterruptResponseSchema,
  hostDaemonInteractiveRequestResponseSchema,
  hostDaemonSessionOpenResponseSchema,
  hostDaemonSkillTreeSchema,
  hostDaemonToolCallResponseSchema,
  type HostDaemonActiveThread,
  type HostDaemonEventBatchRequest,
  type HostDaemonEventEnvelope,
  type HostDaemonInteractiveInterruptRequest,
  type HostDaemonInteractiveInterruptResponse,
  type HostDaemonInteractiveRequest,
  type HostDaemonInteractiveRequestResponse,
  type HostDaemonLoadedEnvironment,
  type HostDaemonProjectAttachmentContentQuery,
  type HostDaemonSessionOpenRequest,
  type HostDaemonSessionOpenResponse,
  type HostDaemonSkillTree,
  type HostDaemonThreadMemoryLimitRequest,
  type HostDaemonToolCallRequest,
  type HostDaemonToolCallResponse,
} from "@cloudroom/host-daemon-contract";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract/protocol";
import { runtimeErrorLogFields } from "./error-utils.js";
import type { EventPostResult } from "./event-sink.js";
import { resolveHostPlatform } from "./host-platform.js";
import type { HostDaemonLogger } from "./logger.js";
import type {
  FetchedProjectAttachment,
  FetchProjectAttachmentArgs,
} from "./project-attachments.js";
import { untilAborted } from "./provider-installation-gate.js";

const RETRY_LIMITS = {
  maxRetries: 5,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
} as const;

export type FetchFn = (
  ...args: Parameters<typeof fetch>
) => ReturnType<typeof fetch>;

export class ServerResponseError extends Error {
  readonly action: string;
  readonly bodyMessage: string | null;
  readonly code: string | null;
  readonly protocolUpdateRetryRequested: boolean;
  readonly retryable: boolean;
  readonly status: number;
  readonly statusText: string;

  constructor(args: {
    action: string;
    bodyMessage: string | null;
    code: string | null;
    protocolUpdateRetryRequested?: boolean;
    retryable: boolean;
    status: number;
    statusText: string;
  }) {
    super(
      `Failed to ${args.action}: ${args.status} ${args.statusText}${args.bodyMessage ? ` - ${args.bodyMessage}` : ""}`,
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

export interface ServerClient {
  callTool(
    request: ToolCallRequest,
    signal?: AbortSignal,
  ): Promise<HostDaemonToolCallResponse>;
  fetchPluginHostArtifact(args: {
    digest: string;
    expectedByteLength: number;
    pluginId: string;
  }): Promise<Uint8Array>;
  fetchProjectAttachment(
    args: FetchProjectAttachmentArgs,
  ): Promise<FetchedProjectAttachment>;
  fetchSkillTree(treeHash: string): Promise<HostDaemonSkillTree>;
  interruptInteractiveRequests(args: {
    providerId: string;
    providerRequestId?: string;
    reason: string;
    threadIds: readonly string[];
  }): Promise<HostDaemonInteractiveInterruptResponse>;
  openSession(args: {
    activeThreads: HostDaemonActiveThread[] | Promise<HostDaemonActiveThread[]>;
    dataDir: string;
    hostId: string;
    hostName: string;
    instanceId: string;
    loadedEnvironments:
      | HostDaemonLoadedEnvironment[]
      | Promise<HostDaemonLoadedEnvironment[]>;
    localApiPort: number | null;
  }): Promise<HostDaemonSessionOpenResponse>;
  postEvents(events: HostDaemonEventEnvelope[]): Promise<EventPostResult>;
  registerInteractiveRequest(
    request: PendingInteractionCreate,
  ): Promise<HostDaemonInteractiveRequestResponse>;
  reportThreadMemoryLimit(args: {
    threadId: string;
    totalBytes: number;
    usedBytes: number;
  }): Promise<void>;
}

type CreateServerClientOptions = {
  readonly beforeInteractiveRequestRegistrationAttempt?: () => Promise<void>;
  readonly fetchFn?: FetchFn;
  readonly getSessionId: () => string;
  readonly hostKey: string;
  readonly logger: HostDaemonLogger;
  readonly serverHeaders?: Record<string, string>;
  readonly serverUrl: string;
};

export function usesSecureInternalFetchTransport(serverUrl: string): boolean {
  return isSecureOrLoopbackUrl(serverUrl);
}

/**
 * Refuses a remote plain-HTTP server URL unless ROOM_ALLOW_INSECURE_SERVER_URL=1
 * opts in: the host key and session traffic would cross the network unencrypted (#2194).
 */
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

const PROBE_DEADLINE_MS = 5_000;
const PROBE_TRIES = 3;
const PROBE_PAUSE_MS = 250;

/**
 * For a server that shares this data folder (room-runtime's own, #4456): every
 * reply from it must prove it is this user's Cloudroom (createServerProofFetch),
 * and a request that carries the host key or a caller token goes only after a
 * proven /health. Other origins pass as they are.
 */
export function createServerProofGate(
  serverUrl: string,
  dataDir: string,
  fetchImpl: FetchFn,
  deadlineMs: number | null = PROBE_DEADLINE_MS,
): FetchFn {
  const { origin } = new URL(serverUrl);
  const proven = createServerProofFetch(() => dataDir, fetchImpl);
  // Up to 3 tries of /health within one deadline (5 s by default, null: none), so a blip on first launch doesn't abort enrollment and
  // a stalled listener holds a keyed request (or shutdown) at most that long. One try may use all of it. The keyed request goes once.
  const proveServer = async (callerSignal: AbortSignal | undefined) => {
    const deadline =
      deadlineMs === null ? undefined : AbortSignal.timeout(deadlineMs);
    const signal = AbortSignal.any(
      [callerSignal, deadline].filter((each) => each !== undefined),
    );
    for (let tries = 1; ; tries += 1) {
      try {
        const health = await proven(new URL("/health", origin), { signal });
        await health.body?.cancel().catch(() => {});
        return;
      } catch (caught) {
        callerSignal?.throwIfAborted();
        // A stalled probe fails like a refused connection, so reconnects and event retries handle it the same way.
        if (deadline?.aborted) {
          throw new TypeError("fetch failed", { cause: caught });
        }
        if (tries === PROBE_TRIES) throw caught;
        await delay(PROBE_PAUSE_MS, undefined, { signal }).catch(() => {});
      }
    }
  };
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) return fetchImpl(input, init);
    // As fetch does: init's headers replace a Request's own.
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (headers.has("authorization") || headers.has(CALLER_TOKEN_HEADER)) {
      await proveServer(init?.signal ?? undefined);
    }
    return proven(input, init);
  };
}

function asRecord(input: unknown): Record<string, unknown> | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function parseContentLengthHeader(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isDroppedTransportFailure(caught: unknown): caught is Error {
  if (caught instanceof ServerResponseError) return caught.retryable;
  return (
    caught instanceof TypeError &&
    (caught.message === "fetch failed" || caught.message === "terminated")
  );
}

function joinChunks(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of chunks) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

async function readStreamWithLimits(
  response: Response,
  opts: {
    readonly cancelOnFailure: boolean;
    readonly onChunkCount: (totalSoFar: number) => void;
    readonly onCompleteCount: (finalTotal: number) => void;
  },
): Promise<Uint8Array> {
  if (!response.body) {
    opts.onCompleteCount(0);
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      opts.onChunkCount(total);
      chunks.push(value);
    }
  } catch (caught) {
    if (opts.cancelOnFailure) {
      await reader.cancel(caught).catch(() => undefined);
    }
    throw caught;
  }
  opts.onCompleteCount(total);
  return joinChunks(chunks, total);
}

export function readHostArtifactBytes(
  response: Response,
  expectedByteLength: number,
  maxBytes = HOST_ARTIFACT_MAX_BYTES,
): Promise<Uint8Array> {
  return readStreamWithLimits(response, {
    cancelOnFailure: true,
    onChunkCount: (total) => {
      if (total > maxBytes) {
        throw new Error(`Host artifact exceeds the ${maxBytes} byte limit`);
      }
      if (total > expectedByteLength) {
        throw new Error(
          `Host artifact length mismatch: expected ${expectedByteLength}, received more than ${expectedByteLength}`,
        );
      }
    },
    onCompleteCount: (total) => {
      if (total !== expectedByteLength) {
        throw new Error(
          `Host artifact length mismatch: expected ${expectedByteLength}, received ${total}`,
        );
      }
    },
  });
}

class RetryRunner {
  constructor(private readonly logger: HostDaemonLogger) {}

  async run<T>(args: {
    readonly label: string;
    readonly operation: () => Promise<T>;
    readonly shouldRetry: (caught: unknown) => caught is Error;
    readonly signal?: AbortSignal;
  }): Promise<T> {
    const frequencies = new Map<string, number>();
    let bestError: Error | undefined;
    let bestCount = 0;

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await args.operation();
      } catch (caught) {
        args.signal?.throwIfAborted();
        if (!args.shouldRetry(caught)) throw caught;

        const retriesLeft = RETRY_LIMITS.maxRetries - attempt + 1;
        this.logger.warn(
          { attempt, retriesLeft, ...runtimeErrorLogFields(caught) },
          `${args.label} failed, retrying`,
        );

        const hits = (frequencies.get(caught.message) ?? 0) + 1;
        frequencies.set(caught.message, hits);
        if (hits >= bestCount) {
          bestCount = hits;
          bestError = caught;
        }
        if (retriesLeft === 0) throw bestError ?? caught;

        const jitteredMs = Math.round(
          (1 + Math.random()) * RETRY_LIMITS.baseDelayMs * 2 ** (attempt - 1),
        );
        const sleepMs = Math.min(jitteredMs, RETRY_LIMITS.maxDelayMs);
        await delay(sleepMs, undefined, { signal: args.signal }).catch(() =>
          args.signal?.throwIfAborted(),
        );
      }
    }
  }
}

class HttpServerClient implements ServerClient {
  private readonly fetchImpl: FetchFn;
  private readonly retry: RetryRunner;

  constructor(private readonly options: CreateServerClientOptions) {
    this.fetchImpl = options.fetchFn ?? fetch;
    this.retry = new RetryRunner(options.logger);
  }

  async openSession(args: {
    activeThreads: HostDaemonActiveThread[] | Promise<HostDaemonActiveThread[]>;
    dataDir: string;
    hostId: string;
    hostName: string;
    instanceId: string;
    loadedEnvironments:
      | HostDaemonLoadedEnvironment[]
      | Promise<HostDaemonLoadedEnvironment[]>;
    localApiPort: number | null;
  }): Promise<HostDaemonSessionOpenResponse> {
    const credentialHeader =
      this.options.serverHeaders?.["x-room-connect-machine"] ??
      this.options.serverHeaders?.["x-bb-connect-machine"];
    const body: HostDaemonSessionOpenRequest = {
      activeThreads: await args.activeThreads,
      dataDir: args.dataDir,
      hasMachineCredential: Boolean(credentialHeader?.trim()),
      hostId: args.hostId,
      hostName: args.hostName,
      instanceId: args.instanceId,
      loadedEnvironments: await args.loadedEnvironments,
      localApiPort: args.localApiPort,
      platform: resolveHostPlatform(),
      protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
    };

    const response = await this.fetchImpl(this.endpoint("/session/open"), {
      body: JSON.stringify(body),
      headers: this.headers(),
      method: "POST",
    });
    if (response.status !== 201) {
      throw await this.buildResponseError("open session", response);
    }
    return hostDaemonSessionOpenResponseSchema.parse(await response.json());
  }

  async fetchProjectAttachment(
    args: FetchProjectAttachmentArgs,
  ): Promise<FetchedProjectAttachment> {
    if (!usesSecureInternalFetchTransport(this.options.serverUrl)) {
      throw new Error(
        `Refusing to fetch project attachment over insecure server URL: ${this.options.serverUrl}`,
      );
    }
    const pinnedSessionId = this.requireSessionId();
    // A reconnect can leave a dead pooled socket; refetch on dropped transport errors (#2858).
    return this.retry.run({
      label: "fetch project attachment",
      operation: async () => {
        args.signal?.throwIfAborted();
        if (this.requireSessionId() !== pinnedSessionId) {
          throw new Error("Server session closed");
        }
        const query: HostDaemonProjectAttachmentContentQuery = {
          path: args.path,
          projectId: args.projectId,
          sessionId: pinnedSessionId,
          threadId: args.threadId,
        };
        const response = await untilAborted(
          this.fetchImpl(
            this.endpoint("/session/project-attachment-content", query),
            {
              headers: this.headers(),
              method: "GET",
              ...(args.signal ? { signal: args.signal } : {}),
            },
          ),
          args.signal,
        );
        if (!response.ok) {
          throw await this.buildResponseError(
            "fetch project attachment",
            response,
          );
        }
        const headerLength = parseContentLengthHeader(
          response.headers.get("content-length"),
        );
        if (headerLength !== null) {
          this.assertAttachmentFinalSize(args, headerLength);
        }
        const bytes = await readStreamWithLimits(response, {
          cancelOnFailure: false,
          onChunkCount: (soFar) =>
            this.assertAttachmentProgressSize(args, soFar),
          onCompleteCount: (final) =>
            this.assertAttachmentFinalSize(args, final),
        });
        return { bytes };
      },
      shouldRetry: isDroppedTransportFailure,
      signal: args.signal,
    });
  }

  async fetchSkillTree(treeHash: string): Promise<HostDaemonSkillTree> {
    const response = await this.fetchImpl(
      this.endpoint(`/skills/tree/${encodeURIComponent(treeHash)}`),
      { headers: this.headers(), method: "GET" },
    );
    if (!response.ok) {
      throw await this.buildResponseError("fetch skill tree", response);
    }
    return hostDaemonSkillTreeSchema.parse(await response.json());
  }

  async fetchPluginHostArtifact(args: {
    digest: string;
    expectedByteLength: number;
    pluginId: string;
  }): Promise<Uint8Array> {
    if (args.expectedByteLength > HOST_ARTIFACT_MAX_BYTES) {
      throw new Error(
        `Host artifact exceeds the ${HOST_ARTIFACT_MAX_BYTES} byte limit`,
      );
    }
    const response = await this.fetchImpl(
      this.endpoint(
        `/plugins/${encodeURIComponent(args.pluginId)}/host/${encodeURIComponent(args.digest)}`,
      ),
      { headers: this.headers(), method: "GET" },
    );
    if (!response.ok) {
      throw await this.buildResponseError(
        "fetch plugin host artifact",
        response,
      );
    }
    const headerLength = parseContentLengthHeader(
      response.headers.get("content-length"),
    );
    if (headerLength !== null) {
      if (headerLength > HOST_ARTIFACT_MAX_BYTES) {
        throw new Error(
          `Host artifact exceeds the ${HOST_ARTIFACT_MAX_BYTES} byte limit`,
        );
      }
      if (headerLength !== args.expectedByteLength) {
        throw new Error(
          `Host artifact length mismatch: expected ${args.expectedByteLength}, received ${headerLength}`,
        );
      }
    }
    return readHostArtifactBytes(response, args.expectedByteLength);
  }

  async postEvents(
    events: HostDaemonEventEnvelope[],
  ): Promise<EventPostResult> {
    const body: HostDaemonEventBatchRequest = {
      eventGroups: groupHostDaemonEvents(events),
      sessionId: this.requireSessionId(),
    };
    const response = await this.postJson(
      "/session/events",
      "post events",
      body,
    );
    const parsed = hostDaemonEventBatchResponseSchema.parse(
      await response.json(),
    );
    return {
      acceptedEvents: parsed.acceptedEvents,
      rejectedEvents: parsed.rejectedEvents,
    };
  }

  async callTool(
    request: ToolCallRequest,
    signal?: AbortSignal,
  ): Promise<HostDaemonToolCallResponse> {
    const body: HostDaemonToolCallRequest = {
      callId: request.callId,
      providerThreadId: request.providerThreadId,
      sessionId: this.requireSessionId(),
      threadId: request.threadId,
      tool: request.tool,
      turnId: request.turnId,
      ...(request.arguments !== undefined
        ? { arguments: request.arguments }
        : {}),
    };
    const response = await this.postJson(
      "/session/tool-call",
      "call tool",
      body,
      signal,
    );
    return hostDaemonToolCallResponseSchema.parse(await response.json());
  }

  registerInteractiveRequest(
    request: PendingInteractionCreate,
  ): Promise<HostDaemonInteractiveRequestResponse> {
    return this.retry.run({
      label: "interactive request registration",
      operation: async () => {
        await this.options.beforeInteractiveRequestRegistrationAttempt?.();
        const body: HostDaemonInteractiveRequest = {
          interaction: request,
          sessionId: this.requireSessionId(),
        };
        const response = await this.postJson(
          "/session/interactive-request",
          "register interactive request",
          body,
        );
        return hostDaemonInteractiveRequestResponseSchema.parse(
          await response.json(),
        );
      },
      shouldRetry: (caught): caught is Error =>
        caught instanceof ServerResponseError || caught instanceof TypeError
          ? isDroppedTransportFailure(caught)
          : caught instanceof Error,
    });
  }

  async interruptInteractiveRequests(args: {
    providerId: string;
    providerRequestId?: string;
    reason: string;
    threadIds: readonly string[];
  }): Promise<HostDaemonInteractiveInterruptResponse> {
    const body: HostDaemonInteractiveInterruptRequest = {
      providerId: args.providerId,
      providerRequestId: args.providerRequestId,
      reason: args.reason,
      sessionId: this.requireSessionId(),
      threadIds: [...args.threadIds],
    };
    const response = await this.postJson(
      "/session/interactive-request/interrupt",
      "interrupt interactive requests",
      body,
    );
    return hostDaemonInteractiveInterruptResponseSchema.parse(
      await response.json(),
    );
  }

  async reportThreadMemoryLimit(args: {
    threadId: string;
    totalBytes: number;
    usedBytes: number;
  }): Promise<void> {
    const body: HostDaemonThreadMemoryLimitRequest = {
      ...args,
      sessionId: this.requireSessionId(),
    };
    await this.postJson(
      "/session/thread-memory-limit",
      "report thread memory limit",
      body,
    );
  }

  private requireSessionId(): string {
    const id = this.options.getSessionId();
    if (!id) throw new Error("Server session is not open");
    return id;
  }

  private headers(): HeadersInit {
    return {
      authorization: `Bearer ${this.options.hostKey}`,
      "content-type": "application/json",
      ...this.options.serverHeaders,
    };
  }

  private endpoint(
    pathSuffix: string,
    query?: Record<string, string | undefined>,
  ): string {
    const url = new URL(`/internal${pathSuffix}`, this.options.serverUrl);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }

  private async postJson(
    pathSuffix: string,
    action: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const response = await this.fetchImpl(this.endpoint(pathSuffix), {
      body: JSON.stringify(body),
      headers: this.headers(),
      method: "POST",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw await this.buildResponseError(action, response);
    return response;
  }

  private async buildResponseError(
    action: string,
    response: Response,
  ): Promise<ServerResponseError> {
    const envelope = await this.parseErrorBody(response);
    const proofTimedOut =
      envelope?.code === CALLER_PROOF_REQUIRED_CODE &&
      envelope.message === CALLER_PROOF_TIMED_OUT_MESSAGE;
    const statusRetryable = response.status < 400 || response.status >= 500;
    return new ServerResponseError({
      action,
      bodyMessage: envelope?.message ?? null,
      code: envelope?.code ?? null,
      protocolUpdateRetryRequested:
        envelope?.protocolUpdateRetryRequested ?? false,
      retryable: envelope?.retryable ?? (proofTimedOut || statusRetryable),
      status: response.status,
      statusText: response.statusText,
    });
  }

  private async parseErrorBody(response: Response): Promise<{
    readonly code: string;
    readonly message: string;
    readonly protocolUpdateRetryRequested: boolean;
    readonly retryable?: boolean;
  } | null> {
    const text = await response.text().catch(() => "");
    if (text.trim().length === 0) return null;
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      return null;
    }
    const obj = asRecord(decoded);
    if (
      !obj ||
      typeof obj.code !== "string" ||
      typeof obj.message !== "string"
    ) {
      return null;
    }
    const details = asRecord(obj.details);
    return {
      code: obj.code,
      message: obj.message,
      protocolUpdateRetryRequested: details?.retryUpdate === true,
      ...(typeof obj.retryable === "boolean"
        ? { retryable: obj.retryable }
        : {}),
    };
  }

  private assertAttachmentProgressSize(
    args: FetchProjectAttachmentArgs,
    bytesSoFar: number,
  ): void {
    if (
      args.expectedSizeBytes !== undefined &&
      bytesSoFar > args.expectedSizeBytes
    ) {
      throw new Error(
        `Project attachment size mismatch: expected ${args.expectedSizeBytes} bytes, received more than ${args.expectedSizeBytes}`,
      );
    }
    if (bytesSoFar > args.maxBytes) {
      throw new Error(
        `Project attachment exceeds ${args.maxBytes} byte limit: received ${bytesSoFar}`,
      );
    }
  }

  private assertAttachmentFinalSize(
    args: FetchProjectAttachmentArgs,
    totalBytes: number,
  ): void {
    if (
      args.expectedSizeBytes !== undefined &&
      totalBytes !== args.expectedSizeBytes
    ) {
      throw new Error(
        `Project attachment size mismatch: expected ${args.expectedSizeBytes} bytes, received ${totalBytes}`,
      );
    }
    this.assertAttachmentProgressSize(args, totalBytes);
  }
}

export function createServerClient(
  options: CreateServerClientOptions,
): ServerClient {
  return new HttpServerClient(options);
}
