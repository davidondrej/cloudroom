import type { ThreadEventItem, ThreadEventItemStatus } from "@cloudroom/domain";
import type { ThreadDelta } from "../thread-delta.js";
import {
  buildOptionalTurnEvent,
  buildThreadEvent,
  buildThreadIdentityEvent,
  buildThreadStartedEvent,
  buildTurnEvent,
  buildUnhandledEvent,
  currentOrLastTurnId,
  resolveTurnId,
} from "./event-envelope.js";
import type { IdRegistry } from "./id-registry.js";
import {
  buildUserMessageItem,
  completeStartedItem,
  settleTextItem,
} from "./item-shapes.js";
import type { EventSink, ThreadAssemblyState } from "./state.js";

export interface HandlerEnv {
  readonly providerId: string;
  readonly ids: IdRegistry;
}

const SKIP_AUTO_CLOSE_TYPES = new Set<ThreadEventItem["type"]>([
  "contextCompaction",
  "webSearch",
  "webFetch",
  "imageView",
]);

export function ensureTurnOpen(
  state: ThreadAssemblyState,
  ids: IdRegistry,
  events: EventSink,
): string {
  if (state.currentTurnId !== undefined) {
    return state.currentTurnId;
  }
  const turnId = ids.mintTurnId();
  state.currentTurnId = turnId;
  events.push(buildTurnEvent(turnId, { type: "turn/started" }));
  for (const clientRequestId of state.pendingAccepted.splice(0)) {
    events.push(
      buildTurnEvent(turnId, {
        type: "turn/input/accepted",
        clientRequestId,
      }),
    );
  }
  return turnId;
}

export function closeOpenTurnItems(
  state: ThreadAssemblyState,
  turnId: string,
  status: ThreadEventItemStatus,
  events: EventSink,
  onlyType?: ThreadEventItem["type"],
): void {
  for (const open of state.openItemsByKey.values()) {
    if (open.threadAttached) continue;
    if (onlyType !== undefined && open.item.type !== onlyType) continue;
    if (
      SKIP_AUTO_CLOSE_TYPES.has(open.item.type) ||
      (status === "failed" && open.item.type === "reasoning")
    ) {
      continue;
    }
    const hasStreamed = open.text.length > 0 || open.summaryText.length > 0;
    const item =
      (hasStreamed ? settleTextItem(open, undefined, undefined) : undefined) ??
      completeStartedItem(open.item, { status }, undefined);
    events.push(buildTurnEvent(turnId, { type: "item/completed", item }));
  }
}

export function finishTurn(state: ThreadAssemblyState): void {
  state.lastTurnId = state.currentTurnId ?? state.lastTurnId;
  state.currentTurnId = undefined;
  for (const [keyStr, open] of [...state.openItemsByKey]) {
    if (!open.threadAttached) {
      state.openItemsByKey.delete(keyStr);
    }
  }
  for (const [keyStr, pending] of [...state.pendingProgressByKey]) {
    if (pending.turnScoped) {
      state.pendingProgressByKey.delete(keyStr);
    }
  }
  state.commandSnapshotsByKey.clear();
}

export function handleInputAccepted(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "input.accepted" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (turnId !== undefined) {
    events.push(
      buildTurnEvent(turnId, {
        type: "turn/input/accepted",
        clientRequestId: delta.clientRequestId,
      }),
    );
    return;
  }
  state.pendingAccepted.push(delta.clientRequestId);
}

export function handleInputProvider(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "input.provider" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  if (state.currentTurnId === undefined) return;
  const parentToolCallId = env.ids.mapParentRef(state, delta.parentRef);
  const item = buildUserMessageItem(
    env.ids.mintItemId(),
    delta.text,
    parentToolCallId,
  );
  events.push(
    buildTurnEvent(state.currentTurnId, { type: "item/completed", item }),
  );
}

export function handleTurnOpen(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "turn.open" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  if (delta.providerTurnId !== undefined) {
    const parentToolCallId = env.ids.mapParentRef(state, delta.parentRef);
    const turnId = env.ids.resolveVouchedTurnId(state, delta.providerTurnId);
    events.push(
      buildTurnEvent(turnId, {
        type: "turn/started",
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      }),
    );
    return;
  }
  ensureTurnOpen(state, env.ids, events);
}

export function handleTurnBoundary(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "turn.boundary" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const completionFields = {
    type: "turn/completed" as const,
    status: delta.status,
    ...(delta.error === undefined ? {} : { error: delta.error }),
    ...(delta.providerCheckpointId === undefined
      ? {}
      : { providerCheckpointId: delta.providerCheckpointId }),
  };

  if (delta.providerTurnId !== undefined) {
    const turnId = env.ids.resolveVouchedTurnId(state, delta.providerTurnId);
    events.push(buildTurnEvent(turnId, completionFields));
    return;
  }

  const turnId =
    state.currentTurnId ??
    (delta.claimIfIdle === true && state.pendingAccepted.length > 0
      ? ensureTurnOpen(state, env.ids, events)
      : undefined);
  if (turnId === undefined) return;

  // A delegation without its tool_result would look like background work forever and block idle reaping.
  closeOpenTurnItems(state, turnId, delta.status, events, "delegation");
  events.push(buildTurnEvent(turnId, completionFields));
  finishTurn(state);
}

export function handleSessionEnded(
  state: ThreadAssemblyState,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId =
    state.currentTurnId ??
    (state.pendingAccepted.length > 0
      ? ensureTurnOpen(state, env.ids, events)
      : undefined);
  if (turnId === undefined) return;

  closeOpenTurnItems(state, turnId, "interrupted", events);
  events.push(
    buildTurnEvent(turnId, { type: "turn/completed", status: "interrupted" }),
  );
  finishTurn(state);
}

export function handleProviderError(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "provider.error" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  let turnId: string | undefined;
  if (delta.providerTurnId !== undefined) {
    turnId = env.ids.resolveVouchedTurnId(state, delta.providerTurnId);
  } else if (delta.threadScoped !== true) {
    turnId =
      state.currentTurnId ??
      (state.pendingAccepted.length > 0
        ? ensureTurnOpen(state, env.ids, events)
        : undefined);
  }

  const closesActiveTurn =
    delta.settlesTurn === true &&
    turnId !== undefined &&
    turnId === state.currentTurnId;

  if (closesActiveTurn && turnId !== undefined) {
    closeOpenTurnItems(state, turnId, "failed", events);
  }

  events.push(
    buildOptionalTurnEvent(turnId, {
      type: "provider/error",
      message: delta.message,
      ...(delta.detail === undefined ? {} : { detail: delta.detail }),
      ...(delta.willRetry === undefined ? {} : { willRetry: delta.willRetry }),
      ...(delta.errorInfo === undefined ? {} : { errorInfo: delta.errorInfo }),
    }),
  );

  if (delta.settlesTurn === true && turnId !== undefined) {
    events.push(
      buildTurnEvent(turnId, { type: "turn/completed", status: "failed" }),
    );
    if (closesActiveTurn) {
      finishTurn(state);
    }
  }
}

export function handleUsage(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "usage" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId = resolveTurnId(
    state,
    env.ids,
    delta.providerTurnId,
    "currentOrLast",
  );
  if (turnId === undefined) return;
  events.push(
    buildTurnEvent(turnId, {
      type: "thread/tokenUsage/updated",
      tokenUsage: {
        total: { ...delta.total },
        last: { ...delta.last },
        modelContextWindow: delta.modelContextWindow,
      },
    }),
  );
}

export function handleContextWindow(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "contextWindow" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId = resolveTurnId(
    state,
    env.ids,
    delta.providerTurnId,
    delta.attach,
  );
  events.push(
    buildOptionalTurnEvent(turnId, {
      type: "thread/contextWindowUsage/updated",
      contextWindowUsage: {
        usedTokens: delta.snapshot?.usedTokens ?? delta.used,
        modelContextWindow:
          delta.snapshot?.contextWindowTokens ?? delta.size ?? null,
        estimated: delta.snapshot?.estimated ?? delta.estimated,
        ...(delta.snapshot ? { snapshot: delta.snapshot } : {}),
      },
    }),
  );
}

export function handleContextCompacted(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "context.compacted" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId = resolveTurnId(
    state,
    env.ids,
    delta.providerTurnId,
    "currentOrLast",
  );
  if (turnId === undefined) {
    if (delta.noTurnFallback !== undefined) {
      events.push(
        buildUnhandledEvent({
          providerId: env.providerId,
          rawType: delta.noTurnFallback.rawType,
          rawEvent: delta.noTurnFallback.raw,
          turnId: undefined,
          parentToolCallId: undefined,
        }),
      );
    }
    return;
  }
  events.push(buildTurnEvent(turnId, { type: "thread/compacted" }));
}

export function handleContextCleared(
  state: ThreadAssemblyState,
  events: EventSink,
): void {
  const turnId = currentOrLastTurnId(state);
  if (turnId === undefined) return;
  events.push(buildTurnEvent(turnId, { type: "thread/context/cleared" }));
}

export function handleTurnDiff(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "turn.diff" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (turnId === undefined) return;
  events.push(
    buildTurnEvent(turnId, { type: "turn/diff/updated", diff: delta.diff }),
  );
}

export function handleProviderModelFallback(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "provider.modelFallback" }>,
  events: EventSink,
): void {
  events.push(
    buildOptionalTurnEvent(currentOrLastTurnId(state), {
      type: "provider/modelFallback",
      originalModel: delta.originalModel,
      fallbackModel: delta.fallbackModel,
      reason: delta.reason,
      message: delta.message,
    }),
  );
}

export function handleProviderWarning(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "provider.warning" }>,
  events: EventSink,
): void {
  // An unknown provider turn stays thread-level: the timeline rejects rows for a turn that never started.
  const turnId =
    delta.providerTurnId !== undefined
      ? state.bbTurnIdByProviderTurnId.get(delta.providerTurnId)
      : delta.vouchedTurn === true
        ? state.currentTurnId
        : undefined;
  events.push(
    buildOptionalTurnEvent(turnId, {
      type: "provider/warning",
      category: delta.category ?? "general",
      ...(delta.summary === undefined ? {} : { summary: delta.summary }),
      ...(delta.details === undefined ? {} : { details: delta.details }),
    }),
  );
}

export function handleUnhandled(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "unhandled" }>,
  events: EventSink,
  env: HandlerEnv,
): void {
  if (delta.onlyIfNoTurn === true && state.currentTurnId !== undefined) return;
  const turnId =
    delta.providerTurnId !== undefined
      ? env.ids.resolveVouchedTurnId(state, delta.providerTurnId)
      : delta.vouchedTurn === true
        ? state.currentTurnId
        : undefined;
  const parentToolCallId = env.ids.mapParentRef(state, delta.parentRef);
  events.push(
    buildUnhandledEvent({
      providerId: env.providerId,
      rawType: delta.rawType,
      rawEvent: delta.raw,
      turnId,
      parentToolCallId,
    }),
  );
}

export function handleThreadMetadata(
  delta: Extract<
    ThreadDelta,
    {
      kind:
        | "thread.started"
        | "thread.identity"
        | "thread.name"
        | "provider.rateLimits"
        | "extension.state";
    }
  >,
  events: EventSink,
): void {
  switch (delta.kind) {
    case "thread.started":
      events.push(buildThreadStartedEvent());
      return;
    case "thread.identity":
      events.push(buildThreadIdentityEvent(delta.providerThreadId));
      return;
    case "thread.name":
      events.push(
        buildThreadEvent({
          type: "thread/name/updated",
          threadName: delta.name,
        }),
      );
      return;
    case "provider.rateLimits":
      events.push(
        buildThreadEvent({
          type: "provider/rateLimits/updated",
          rateLimits: delta.rateLimits,
        }),
      );
      return;
    case "extension.state":
      events.push(
        buildThreadEvent({
          type: "thread/extensionState/updated",
          kind: delta.extensionKind,
          payload: delta.payload,
        }),
      );
      return;
  }
}
