import type { ThreadEvent } from "@cloudroom/domain";
import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_NOTIFICATION_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_NOTIFICATION_METHOD,
  errorNotificationSchema,
  initializeResultSchema,
  interactionRequestParamsSchema,
  negotiateGrammarVersion,
  sessionReplacedNotificationSchema,
  threadDeltaNotificationParamsSchema,
  threadIdentityNotificationSchema,
  type BridgeCapabilities,
} from "@cloudroom/provider-bridge-protocol";
import {
  ASSEMBLER_GRAMMAR_VERSIONS,
  type DeltaAssembler,
} from "@cloudroom/provider-bridge-protocol/assembler";
import {
  decodeNormalizedProviderToolCallRequest,
  type DecodedInteractiveRequest,
  type DecodedToolCallRequest,
  type ProviderInboundRequest,
  type ProviderRuntimeEvent,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import type { ProviderExecutionContext } from "./provider-adapter.js";

const nativeIdFlagSchema = z
  .object({ providerNativeIds: z.boolean().optional() })
  .passthrough();

export function encodeWireExecutionOptions(
  ctx: ProviderExecutionContext,
  staticProviderOptions?: Record<string, unknown>,
): Record<string, unknown> {
  const mergedProviderOptions: Record<string, unknown> = {
    ...staticProviderOptions,
    ...ctx.providerOptions,
  };
  // Each thread's sandbox writes only its own storage folder, never another thread's.
  const threadStorageDir = ctx.envVars?.ROOM_THREAD_STORAGE;
  if (threadStorageDir) {
    const existingRoots = mergedProviderOptions.additionalWorkspaceWriteRoots;
    mergedProviderOptions.additionalWorkspaceWriteRoots = Array.isArray(
      existingRoots,
    )
      ? [...existingRoots, threadStorageDir]
      : [threadStorageDir];
  }

  const wire: Record<string, unknown> = {
    permissionMode: ctx.permissionMode,
    permissionScope: ctx.permissionScope,
    approvalReviewer: ctx.approvalReviewer,
    permissionEscalation: ctx.permissionEscalation,
  };
  if (ctx.model !== undefined) wire.model = ctx.model;
  if (ctx.serviceTier !== undefined) wire.serviceTier = ctx.serviceTier;
  if (ctx.reasoningLevel !== undefined)
    wire.reasoningLevel = ctx.reasoningLevel;
  if (ctx.promptMode !== undefined) wire.promptMode = ctx.promptMode;
  if (ctx.instructions !== undefined) wire.instructions = ctx.instructions;
  if (ctx.envVars !== undefined) wire.envVars = ctx.envVars;
  if (Object.keys(mergedProviderOptions).length > 0) {
    wire.providerOptions = mergedProviderOptions;
  }
  return wire;
}

export function validateInitializeHandshake(
  providerId: string,
  rawResult: unknown,
): BridgeCapabilities {
  const parsed = initializeResultSchema.safeParse(rawResult);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `Provider bridge "${providerId}" answered initialize with a malformed result (${issueSummary}). The bridge and this runtime cannot negotiate a handshake; update or fix the "${providerId}" provider plugin.`,
    );
  }
  if (parsed.data.protocolVersion !== PROVIDER_BRIDGE_PROTOCOL_VERSION) {
    throw new Error(
      `Provider bridge "${providerId}" speaks Provider Bridge Protocol version ${parsed.data.protocolVersion}, but this runtime requires version ${PROVIDER_BRIDGE_PROTOCOL_VERSION}. Update the "${providerId}" provider plugin to a build published for protocol version ${PROVIDER_BRIDGE_PROTOCOL_VERSION}.`,
    );
  }
  const commonGrammar = negotiateGrammarVersion(
    ASSEMBLER_GRAMMAR_VERSIONS,
    parsed.data.capabilities.grammarVersions,
  );
  if (commonGrammar === null) {
    const [bridgeLo, bridgeHi] = parsed.data.capabilities.grammarVersions;
    const [runtimeLo, runtimeHi] = ASSEMBLER_GRAMMAR_VERSIONS;
    throw new Error(
      `Provider bridge "${providerId}" speaks thread/delta grammar versions ${bridgeLo}-${bridgeHi}, but this runtime assembles versions ${runtimeLo}-${runtimeHi}. Update the "${providerId}" provider plugin or Cloudroom so the two ranges overlap.`,
    );
  }
  return parsed.data.capabilities;
}

function translateSessionReplacedNotification(params: unknown): ThreadEvent[] {
  const parsed = sessionReplacedNotificationSchema.safeParse(params);
  if (!parsed.success || parsed.data.providerThreadId === null) {
    return [];
  }
  const { contextLost, providerThreadId, reason, showRuntimeNote, threadId } =
    parsed.data;
  if (!contextLost && !showRuntimeNote) {
    return [];
  }
  if (contextLost) {
    return [
      {
        type: "provider/warning",
        category: "general",
        details: reason,
        providerThreadId,
        scope: { kind: "thread" },
        summary:
          "Provider session was replaced; provider-side context was lost.",
        threadId,
      },
    ];
  }
  return [
    {
      type: "provider/warning",
      category: "general",
      providerThreadId,
      scope: { kind: "thread" },
      summary: reason,
      threadId,
    },
  ];
}

function translateBridgeErrorNotification(params: unknown): ThreadEvent[] {
  const parsed = errorNotificationSchema.safeParse(params);
  if (
    !parsed.success ||
    parsed.data.threadId === undefined ||
    parsed.data.providerThreadId === undefined
  ) {
    return [];
  }
  return [
    {
      type: "provider/warning",
      category: "general",
      providerThreadId: parsed.data.providerThreadId,
      scope: { kind: "thread" },
      summary: parsed.data.message,
      threadId: parsed.data.threadId,
    },
  ];
}

export function translateBridgeNotification(
  assembler: DeltaAssembler,
  event: ProviderRuntimeEvent,
): ThreadEvent[] {
  switch (event.method) {
    case THREAD_DELTA_NOTIFICATION_METHOD: {
      const parsed = threadDeltaNotificationParamsSchema.safeParse(
        event.params,
      );
      return parsed.success
        ? assembler.assemble({
            deltas: parsed.data.deltas,
            threadId: parsed.data.threadId,
          })
        : [];
    }
    case BRIDGE_NOTIFICATION_METHODS.threadIdentity: {
      const parsed = threadIdentityNotificationSchema.safeParse(event.params);
      if (!parsed.success) return [];
      return [
        {
          type: "thread/identity",
          providerThreadId: parsed.data.providerThreadId,
          scope: { kind: "thread" },
          threadId: parsed.data.threadId,
        },
      ];
    }
    case BRIDGE_NOTIFICATION_METHODS.sessionReplaced:
      return translateSessionReplacedNotification(event.params);
    case BRIDGE_NOTIFICATION_METHODS.error:
      return translateBridgeErrorNotification(event.params);
    default:
      return [];
  }
}

function isValidRpcId(id: unknown): id is string | number {
  return typeof id === "string" || typeof id === "number";
}

function remapTurnId(
  assembler: DeltaAssembler,
  threadId: string,
  turnId: string | null,
): string | null {
  if (turnId === null) return null;
  return assembler.getBbTurnId(threadId, turnId) ?? turnId;
}

export function decodeInboundToolCall(
  assembler: DeltaAssembler,
  request: ProviderInboundRequest,
): DecodedToolCallRequest | null {
  if (!isValidRpcId(request.id)) {
    return null;
  }
  const decoded = decodeNormalizedProviderToolCallRequest(
    request.id,
    request.method,
    request.params,
  );
  if (!decoded || decoded.threadId === undefined) {
    return decoded;
  }
  const flag = nativeIdFlagSchema.safeParse(request.params);
  if (!flag.success || flag.data.providerNativeIds !== true) {
    return decoded;
  }
  return {
    ...decoded,
    callId:
      assembler.getBbItemId(decoded.threadId, decoded.callId) ?? decoded.callId,
    turnId: remapTurnId(assembler, decoded.threadId, decoded.turnId),
  };
}

export function decodeInboundInteraction(
  assembler: DeltaAssembler,
  request: ProviderInboundRequest,
): DecodedInteractiveRequest | null {
  if (
    request.method !== BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest ||
    !isValidRpcId(request.id)
  ) {
    return null;
  }
  const parsed = interactionRequestParamsSchema.safeParse(request.params);
  if (!parsed.success) {
    return null;
  }
  const { providerNativeIds, providerThreadId, threadId } = parsed.data;
  let { payload, turnId } = parsed.data;

  if (providerNativeIds === true && threadId !== undefined) {
    turnId = remapTurnId(assembler, threadId, turnId);
    if (payload.kind === "approval") {
      const mappedItemId =
        assembler.getBbItemId(threadId, payload.subject.itemId) ??
        payload.subject.itemId;
      payload = {
        ...payload,
        subject: { ...payload.subject, itemId: mappedItemId },
      };
    }
  }

  return {
    method: request.method,
    payload,
    providerThreadId,
    requestId: request.id,
    turnId,
    ...(threadId ? { threadId } : {}),
  };
}
