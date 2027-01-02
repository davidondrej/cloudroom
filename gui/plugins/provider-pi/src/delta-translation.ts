import {
  ZERO_TOKEN_USAGE,
  addTokenUsage,
  errorEnvelopeSchema,
  jsonRpcEnvelopeSchema,
  sdkMessageEnvelopeSchema,
  threadContextWindowUsageEnvelopeSchema,
  toPositiveNumber,
  type DeltaItemShape,
  type ThreadDelta,
  type ThreadEventTokenUsageBreakdown,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { classifyPiErrorDetail } from "./delta-error-classifier.js";
import {
  buildUnhandledForRaw,
  translateAgentEndEvent,
  translateAssistantMessageEndEvent,
  translateCompactionEndEvent,
  translateCompactionStartEvent,
  translateCustomBoundaryEvent,
  translateMessageUpdateEvent,
  translateToolEndEvent,
  translateToolStartEvent,
  translateToolUpdateEvent,
  type DeltaThreadStore,
  type PiDeltaTranslationContext,
} from "./delta-handlers.js";
import {
  parsePromptSettled,
  type PiModelContextWindowResolver,
} from "./delta-schemas.js";
import { describeToolFallbackShape } from "./delta-tool-shapes.js";

export {
  createPiModelContextWindowResolverFrom,
  type PiContextWindowModel,
  type PiModelContextWindowResolver,
} from "./delta-schemas.js";
export type { PiDeltaTranslationContext } from "./delta-handlers.js";

const IGNORED_SDK_TYPES = new Set<string>(["agent_settled"]);
const MAX_TOOL_SHAPES_PER_THREAD = 1_024;

interface PerThreadDeltaState {
  cumulativeUsage: ThreadEventTokenUsageBreakdown | null;
  overflowCompacting: boolean;
  toolShapes: Map<string, DeltaItemShape>;
}

class ThreadDeltaStateStore implements DeltaThreadStore {
  private readonly records = new Map<string, PerThreadDeltaState>();

  constructor(
    readonly resolveContextWindow: PiModelContextWindowResolver,
    readonly closeTextBeforeTools: boolean,
  ) {}

  resetThread(threadId: string): void {
    this.records.delete(threadId);
  }

  activeThreadCount(): number {
    return this.records.size;
  }

  private keyOf(ctx: PiDeltaTranslationContext | undefined): string {
    return ctx?.threadId ?? "";
  }

  private ensure(key: string): PerThreadDeltaState {
    let record = this.records.get(key);
    if (!record) {
      record = {
        cumulativeUsage: null,
        overflowCompacting: false,
        toolShapes: new Map(),
      };
      this.records.set(key, record);
    }
    return record;
  }

  private prune(key: string): void {
    const rec = this.records.get(key);
    if (
      rec &&
      rec.cumulativeUsage === null &&
      !rec.overflowCompacting &&
      rec.toolShapes.size === 0
    ) {
      this.records.delete(key);
    }
  }

  clearToolShapes(ctx: PiDeltaTranslationContext | undefined): void {
    const key = this.keyOf(ctx);
    const rec = this.records.get(key);
    if (!rec) return;
    rec.toolShapes.clear();
    this.prune(key);
  }

  storeToolShape(
    ctx: PiDeltaTranslationContext | undefined,
    toolCallId: string,
    shape: DeltaItemShape,
  ): void {
    const rec = this.ensure(this.keyOf(ctx));
    rec.toolShapes.set(toolCallId, shape);
    while (rec.toolShapes.size > MAX_TOOL_SHAPES_PER_THREAD) {
      const oldest = rec.toolShapes.keys().next().value;
      if (oldest === undefined) break;
      rec.toolShapes.delete(oldest);
    }
  }

  takeToolShape(
    ctx: PiDeltaTranslationContext | undefined,
    toolCallId: string,
    toolName: string,
  ): DeltaItemShape {
    const key = this.keyOf(ctx);
    const rec = this.records.get(key);
    const found = rec?.toolShapes.get(toolCallId);
    if (rec) {
      rec.toolShapes.delete(toolCallId);
      this.prune(key);
    }
    return found ?? describeToolFallbackShape(toolName);
  }

  markOverflowCompacting(ctx: PiDeltaTranslationContext | undefined): void {
    this.ensure(this.keyOf(ctx)).overflowCompacting = true;
  }

  consumeOverflowCompaction(
    ctx: PiDeltaTranslationContext | undefined,
  ): boolean {
    const key = this.keyOf(ctx);
    const rec = this.records.get(key);
    if (!rec || !rec.overflowCompacting) return false;
    rec.overflowCompacting = false;
    this.prune(key);
    return true;
  }

  accumulateUsage(
    ctx: PiDeltaTranslationContext | undefined,
    last: ThreadEventTokenUsageBreakdown,
  ): ThreadEventTokenUsageBreakdown {
    const rec = this.ensure(this.keyOf(ctx));
    const total = addTokenUsage(rec.cumulativeUsage ?? ZERO_TOKEN_USAGE, last);
    rec.cumulativeUsage = total;
    return total;
  }
}

function translateEnvelopeOrSdk(
  store: ThreadDeltaStateStore,
  event: unknown,
  context: PiDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const settled = parsePromptSettled(event);
  if (settled) {
    store.clearToolShapes(context);
    return [
      {
        kind: "turn.boundary",
        status: settled.status,
        ...(settled.error !== undefined
          ? { error: { message: settled.error } }
          : {}),
        claimIfIdle: true,
      },
    ];
  }

  const ctxUsage = threadContextWindowUsageEnvelopeSchema.safeParse(event);
  if (ctxUsage.success) {
    const { usedTokens, modelContextWindow, estimated } =
      ctxUsage.data.params.contextWindowUsage;
    return [
      {
        kind: "contextWindow",
        used:
          typeof usedTokens === "number" &&
          Number.isFinite(usedTokens) &&
          usedTokens >= 0
            ? usedTokens
            : null,
        size: toPositiveNumber(modelContextWindow) ?? null,
        estimated,
        attach: "currentOrLast",
      },
    ];
  }

  const errEnv = errorEnvelopeSchema.safeParse(event);
  if (errEnv.success) {
    store.clearToolShapes(context);
    const detail = errEnv.data.params?.message ?? "unknown error";
    return [
      {
        kind: "provider.error",
        message: "Provider error",
        detail,
        settlesTurn: true,
        ...classifyPiErrorDetail(detail),
      },
    ];
  }

  const rpcEnv = jsonRpcEnvelopeSchema.safeParse(event);
  if (rpcEnv.success) {
    return buildUnhandledForRaw(
      {
        jsonrpc: "2.0",
        method: rpcEnv.data.method,
        ...(rpcEnv.data.params ? { params: rpcEnv.data.params } : {}),
      },
      context?.parentToolCallId,
    );
  }

  if (
    typeof event !== "object" ||
    event === null ||
    typeof (event as { type?: unknown }).type !== "string"
  ) {
    return [];
  }

  switch ((event as { type: string }).type) {
    case "agent_start":
      return [{ kind: "turn.open" }];
    case "message_start":
      return translateCustomBoundaryEvent(event, context);
    case "message_end":
      return store.closeTextBeforeTools
        ? translateAssistantMessageEndEvent(event, context)
        : translateCustomBoundaryEvent(event, context);
    case "compaction_start":
      return translateCompactionStartEvent(store, event, context);
    case "compaction_end":
      return translateCompactionEndEvent(store, event, context);
    case "agent_end":
      return translateAgentEndEvent(store, event, context);
    case "message_update":
      return translateMessageUpdateEvent(event, context);
    case "tool_execution_start":
      return translateToolStartEvent(store, event, context);
    case "tool_execution_end":
      return translateToolEndEvent(store, event, context);
    case "tool_execution_update":
      return translateToolUpdateEvent(event, context);
    default:
      return [];
  }
}

export function createPiDeltaTranslator(options: {
  resolveModelContextWindow: PiModelContextWindowResolver;
  closeTextBeforeTools?: boolean;
}) {
  const store = new ThreadDeltaStateStore(
    options.resolveModelContextWindow,
    options.closeTextBeforeTools ?? false,
  );

  function translate(
    event: unknown,
    initialContext?: PiDeltaTranslationContext,
  ): ThreadDelta[] {
    const frames: Array<{
      method: "sdk/message";
      params: Record<string, unknown>;
      parentToolCallId: string | undefined;
    }> = [];
    let current = event;
    let context = initialContext;
    let ignored = false;

    for (;;) {
      const parsed = sdkMessageEnvelopeSchema.safeParse(current);
      if (!parsed.success) break;
      const inner = parsed.data.params.message;
      if (
        typeof inner === "object" &&
        inner !== null &&
        typeof (inner as { type?: unknown }).type === "string" &&
        IGNORED_SDK_TYPES.has((inner as { type: string }).type)
      ) {
        ignored = true;
        break;
      }
      const parentToolCallId =
        parsed.data.params.parent_tool_use_id ?? context?.parentToolCallId;
      frames.push({
        method: parsed.data.method,
        params: parsed.data.params,
        parentToolCallId,
      });
      context = {
        ...context,
        ...(parentToolCallId ? { parentToolCallId } : {}),
      };
      current = inner;
    }

    const deltas = ignored
      ? []
      : translateEnvelopeOrSdk(store, current, context);
    if (deltas.length > 0) return deltas;

    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const frame = frames[i]!;
      const fallback = buildUnhandledForRaw(
        { jsonrpc: "2.0", method: frame.method, params: frame.params },
        frame.parentToolCallId,
      );
      if (fallback.length > 0) return fallback;
    }
    return [];
  }

  return {
    translate,
    resetThread: (threadId: string) => store.resetThread(threadId),
    activeThreadCount: () => store.activeThreadCount(),
  };
}
