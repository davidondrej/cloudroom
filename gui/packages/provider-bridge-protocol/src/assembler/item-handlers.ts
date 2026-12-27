import type { ThreadEvent } from "@cloudroom/domain";
import type {
  DeltaItemShape,
  DeltaNoTurnFallback,
  DeltaTextChannel,
  ThreadDelta,
} from "../thread-delta.js";
import {
  buildThreadEvent,
  buildTurnEvent,
  buildUnhandledEvent,
  resolveTurnId,
} from "./event-envelope.js";
import { itemKeyString } from "./id-registry.js";
import {
  type CloseFields,
  completeStartedItem,
  isThreadAttachedShape,
  materializeItemFromShape,
  materializeTextChannelItem,
  presentationOf,
  settleTextItem,
  shapeMatchesItem,
  withPresentation,
} from "./item-shapes.js";
import type { EventSink, ThreadAssemblyState } from "./state.js";
import {
  emitOrThrottleProgress,
  rememberProgressEmit,
  type ThrottleConfig,
} from "./throttling.js";
import type { HandlerEnv } from "./turn-handlers.js";

export interface ItemHandlerEnv extends HandlerEnv {
  readonly throttle: ThrottleConfig;
  readonly diffCumulative: (
    previousText: string | undefined,
    nextText: string,
  ) => { delta: string; nextText: string; reset: boolean } | null;
}

const TEXT_DELTA_EVENT_TYPE: Record<
  DeltaTextChannel,
  | "item/agentMessage/delta"
  | "item/reasoning/summaryTextDelta"
  | "item/reasoning/textDelta"
  | "item/plan/delta"
> = {
  agentMessage: "item/agentMessage/delta",
  reasoningSummary: "item/reasoning/summaryTextDelta",
  reasoningText: "item/reasoning/textDelta",
  plan: "item/plan/delta",
};

function pushNoTurnFallback(
  state: ThreadAssemblyState,
  fallback: DeltaNoTurnFallback | undefined,
  parentRef: string | undefined,
  events: EventSink,
  env: HandlerEnv,
): void {
  if (fallback === undefined) return;
  const parentToolCallId = env.ids.mapParentRef(state, parentRef);
  events.push(
    buildUnhandledEvent({
      providerId: env.providerId,
      rawType: fallback.rawType,
      rawEvent: fallback.raw,
      turnId: undefined,
      parentToolCallId,
    }),
  );
}

function detachAssistantStreams(
  state: ThreadAssemblyState,
  parentRef: string | undefined,
): void {
  for (const [keyStr, open] of [...state.openItemsByKey]) {
    if (
      open.key.providerItemId === undefined &&
      open.item.type === "agentMessage" &&
      open.key.parentRef === parentRef
    ) {
      state.openItemsByKey.delete(keyStr);
    }
  }
}

export function handleItemOpen(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.open" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const turnId = resolveTurnId(
    state,
    env.ids,
    delta.providerTurnId,
    delta.attach === "currentOrLast" ? "currentOrLast" : "open",
  );
  if (turnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const keyStr = itemKeyString(delta.key);
  state.settledItemKeys.delete(keyStr);
  if (delta.item.type !== "compaction") {
    detachAssistantStreams(state, delta.key.parentRef);
  }

  const roomItemId =
    env.ids.lookupItemId(state, delta.key.providerItemId) ??
    env.ids.mintItemId();
  if (delta.key.providerItemId !== undefined) {
    env.ids.registerItemId(state, delta.key.providerItemId, roomItemId);
  }
  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  const item = materializeItemFromShape({
    roomItemId,
    shape: delta.item,
    status: "pending",
    parentToolCallId,
    presentation: delta.presentation,
  });

  state.openItemsByKey.set(keyStr, {
    bbItemId: roomItemId,
    key: delta.key,
    item,
    threadAttached: isThreadAttachedShape(delta.item),
    text: "",
    summaryText: "",
  });
  rememberProgressEmit(state, keyStr, env.throttle.now);
  events.push(buildTurnEvent(turnId, { type: "item/started", item }));
}

export function handleItemClose(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.close" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const threadScoped = isThreadAttachedShape(delta.item);
  const turnId = threadScoped
    ? undefined
    : resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (!threadScoped && turnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const keyStr = itemKeyString(delta.key);
  if (
    delta.key.providerItemId !== undefined &&
    state.settledItemKeys.has(keyStr)
  ) {
    return;
  }

  const open = state.openItemsByKey.get(keyStr);
  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  const openDelegationSummary =
    open?.item.type === "delegation" ? open.item.summary : undefined;
  const closeFields: CloseFields = {
    status: delta.status,
    ...(delta.resultText === undefined ? {} : { resultText: delta.resultText }),
    ...(delta.exitCode === undefined ? {} : { exitCode: delta.exitCode }),
    ...(delta.aggregatedOutput === undefined
      ? {}
      : { aggregatedOutput: delta.aggregatedOutput }),
    ...(delta.approvalStatus === undefined
      ? {}
      : { approvalStatus: delta.approvalStatus }),
    ...(openDelegationSummary === undefined
      ? {}
      : { delegationSummary: openDelegationSummary }),
  };

  if (
    open !== undefined &&
    turnId !== undefined &&
    !shapeMatchesItem(delta.item, open.item)
  ) {
    const settledPrevious = withPresentation(
      completeStartedItem(open.item, closeFields, parentToolCallId),
      presentationOf(open.item),
    );
    events.push(
      buildTurnEvent(turnId, { type: "item/completed", item: settledPrevious }),
    );
  }

  const roomItemId =
    open?.bbItemId ??
    env.ids.lookupItemId(state, delta.key.providerItemId) ??
    env.ids.mintItemId();
  if (delta.key.providerItemId !== undefined) {
    env.ids.registerItemId(state, delta.key.providerItemId, roomItemId);
  }

  const item = materializeItemFromShape({
    roomItemId,
    shape: delta.item,
    status: closeFields.status,
    close: closeFields,
    parentToolCallId: parentToolCallId ?? open?.item.parentToolCallId,
    presentation: delta.presentation ?? presentationOf(open?.item),
  });

  state.openItemsByKey.delete(keyStr);
  state.commandSnapshotsByKey.delete(keyStr);
  state.pendingProgressByKey.delete(keyStr);
  state.progressLastEmitByKey.delete(keyStr);
  if (delta.key.providerItemId !== undefined) {
    env.ids.rememberSettledKey(state, keyStr);
  }

  if (item.type === "backgroundTask") {
    events.push(
      buildThreadEvent({ type: "item/backgroundTask/completed", item }),
    );
    return;
  }
  if (item.type === "delegation" && item.background) {
    events.push(buildThreadEvent({ type: "item/delegation/completed", item }));
    return;
  }
  if (turnId !== undefined) {
    events.push(buildTurnEvent(turnId, { type: "item/completed", item }));
  }
}

export function handleItemProgress(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.progress" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const keyStr = itemKeyString(delta.key);
  const open = state.openItemsByKey.get(keyStr);
  const roomItemId =
    open?.bbItemId ??
    env.ids.lookupItemId(state, delta.key.providerItemId) ??
    delta.key.providerItemId ??
    env.ids.mintItemId();
  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);

  let event: ThreadEvent;
  if (delta.snapshot?.type === "delegation") {
    const item = materializeItemFromShape({
      roomItemId,
      shape: delta.snapshot,
      status: "pending",
      close: {
        status: "pending",
        delegationSummary:
          open?.item.type === "delegation" ? open.item.summary : undefined,
      },
      parentToolCallId: parentToolCallId ?? open?.item.parentToolCallId,
      presentation: presentationOf(open?.item),
    });
    event = buildThreadEvent({
      type: "item/delegation/progress",
      item: item as Extract<typeof item, { type: "delegation" }>,
    });
  } else if (delta.snapshot !== undefined) {
    const item = materializeItemFromShape({
      roomItemId,
      shape: delta.snapshot,
      status: delta.snapshot.status,
      parentToolCallId,
      presentation: undefined,
    });
    event = buildThreadEvent({
      type: "item/backgroundTask/progress",
      item: item as Extract<typeof item, { type: "backgroundTask" }>,
    });
  } else {
    const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
    if (turnId === undefined) {
      pushNoTurnFallback(
        state,
        delta.noTurnFallback,
        delta.key.parentRef,
        events,
        env,
      );
      return;
    }
    event = buildTurnEvent(turnId, {
      type: "item/toolCall/progress",
      itemId: roomItemId,
      ...(delta.message === undefined ? {} : { message: delta.message }),
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    });
  }

  emitOrThrottleProgress({
    state,
    keyStr,
    event,
    turnScoped: delta.snapshot === undefined,
    flush: delta.flush === true,
    events,
    config: env.throttle,
  });
}

function emptyShapeForChannel(channel: DeltaTextChannel): DeltaItemShape {
  if (channel === "agentMessage") return { type: "agentMessage", text: "" };
  if (channel === "plan") return { type: "plan", text: "" };
  return { type: "reasoning", summary: [], content: [] };
}

export function handleItemTextDelta(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.textDelta" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (turnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const keyStr = itemKeyString(delta.key);
  const open = state.openItemsByKey.get(keyStr);
  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  let roomItemId =
    open?.bbItemId ?? env.ids.lookupItemId(state, delta.key.providerItemId);

  if (roomItemId === undefined) {
    roomItemId = env.ids.mintItemId();
    if (delta.key.providerItemId !== undefined) {
      env.ids.registerItemId(state, delta.key.providerItemId, roomItemId);
    }
    const item = materializeItemFromShape({
      roomItemId,
      shape: emptyShapeForChannel(delta.channel),
      status: "pending",
      parentToolCallId,
      presentation: undefined,
    });
    state.openItemsByKey.set(keyStr, {
      bbItemId: roomItemId,
      key: delta.key,
      item,
      threadAttached: false,
      text: "",
      summaryText: "",
    });
    events.push(buildTurnEvent(turnId, { type: "item/started", item }));
  }

  const active = state.openItemsByKey.get(keyStr);
  if (active !== undefined) {
    if (delta.channel === "reasoningSummary") {
      active.summaryText += delta.text;
    } else {
      active.text += delta.text;
    }
  }

  events.push(
    buildTurnEvent(turnId, {
      type: TEXT_DELTA_EVENT_TYPE[delta.channel],
      itemId: roomItemId,
      delta: delta.text,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    }),
  );
}

export function handleItemTextClose(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.textClose" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (turnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const keyStr = itemKeyString(delta.key);
  if (
    delta.key.providerItemId !== undefined &&
    state.settledItemKeys.has(keyStr)
  ) {
    return;
  }

  const open = state.openItemsByKey.get(keyStr);
  state.openItemsByKey.delete(keyStr);
  const accumulated =
    open === undefined
      ? undefined
      : delta.channel === "reasoningSummary"
        ? open.summaryText
        : open.text;
  const finalText = delta.text ?? accumulated;
  if (
    !finalText ||
    (delta.text === undefined && finalText.trim().length === 0)
  ) {
    return;
  }

  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  let item =
    open === undefined
      ? undefined
      : settleTextItem(open, delta.text, delta.channel);
  let roomItemId = open?.bbItemId;

  if (item === undefined) {
    roomItemId =
      roomItemId ??
      env.ids.lookupItemId(state, delta.key.providerItemId) ??
      env.ids.mintItemId();
    item = materializeTextChannelItem({
      roomItemId,
      channel: delta.channel,
      text: finalText,
      parentToolCallId: parentToolCallId ?? open?.item.parentToolCallId,
    });
  }

  if (
    item.type === "agentMessage" &&
    delta.providerCheckpointId &&
    !parentToolCallId
  ) {
    item = { ...item, providerCheckpointId: delta.providerCheckpointId };
  }

  if (delta.key.providerItemId !== undefined && roomItemId !== undefined) {
    env.ids.registerItemId(state, delta.key.providerItemId, roomItemId);
    env.ids.rememberSettledKey(state, keyStr);
  }

  events.push(buildTurnEvent(turnId, { type: "item/completed", item }));
}

export function handleItemOutputDelta(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "item.outputDelta" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  const turnId = resolveTurnId(state, env.ids, delta.providerTurnId, "open");
  if (turnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const open = state.openItemsByKey.get(itemKeyString(delta.key));
  let roomItemId =
    open?.bbItemId ?? env.ids.lookupItemId(state, delta.key.providerItemId);
  if (roomItemId === undefined) {
    roomItemId = env.ids.mintItemId();
    if (delta.key.providerItemId !== undefined) {
      env.ids.registerItemId(state, delta.key.providerItemId, roomItemId);
    }
  }

  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  events.push(
    buildTurnEvent(turnId, {
      type:
        delta.channel === "command"
          ? "item/commandExecution/outputDelta"
          : "item/fileChange/outputDelta",
      itemId: roomItemId,
      delta: delta.text,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    }),
  );
}

export function handleCommandOutputSnapshot(
  state: ThreadAssemblyState,
  delta: Extract<ThreadDelta, { kind: "command.outputSnapshot" }>,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  if (state.currentTurnId === undefined) {
    pushNoTurnFallback(
      state,
      delta.noTurnFallback,
      delta.key.parentRef,
      events,
      env,
    );
    return;
  }

  const keyStr = itemKeyString(delta.key);
  const open = state.openItemsByKey.get(keyStr);
  if (open === undefined) return;

  const diffed = env.diffCumulative(
    state.commandSnapshotsByKey.get(keyStr),
    delta.text,
  );
  if (diffed === null) return;

  state.commandSnapshotsByKey.set(keyStr, diffed.nextText);
  const parentToolCallId = env.ids.mapParentRef(state, delta.key.parentRef);
  events.push(
    buildTurnEvent(state.currentTurnId, {
      type: "item/commandExecution/outputDelta",
      itemId: open.bbItemId,
      delta: diffed.delta,
      ...(diffed.reset ? { reset: true } : {}),
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    }),
  );
}
