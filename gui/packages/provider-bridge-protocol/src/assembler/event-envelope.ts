import {
  type ProviderRawEvent,
  type ThreadEvent,
  threadScope,
  turnScope,
} from "@cloudroom/domain";
import type { IdRegistry } from "./id-registry.js";
import type { ThreadAssemblyState } from "./state.js";

declare const unstampedThreadIdBrand: unique symbol;

type UnstampedThreadId = string & {
  readonly [unstampedThreadIdBrand]: "runtime-stamped-thread-id";
};

const UNSTAMPED_THREAD_ID = "" as UnstampedThreadId;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

type ScopedEventPayload = DistributiveOmit<
  Exclude<ThreadEvent, { type: "thread/started" | "thread/identity" }>,
  "threadId" | "providerThreadId" | "scope"
>;

function stampEnvelope<T extends Record<string, unknown>>(
  type: ThreadEvent["type"],
  fields: T,
): ThreadEvent {
  return {
    type,
    threadId: UNSTAMPED_THREAD_ID,
    ...fields,
  } as unknown as ThreadEvent;
}

/** Single factory for emitting every ThreadEvent envelope with consistent threadId/providerThreadId/scope. */
export function buildEvent(
  scope: ReturnType<typeof threadScope> | ReturnType<typeof turnScope>,
  payload: ScopedEventPayload,
): ThreadEvent {
  const { type, ...rest } = payload;
  return stampEnvelope(type, {
    providerThreadId: "",
    scope,
    ...rest,
  });
}

export function buildTurnEvent(
  turnId: string,
  payload: ScopedEventPayload,
): ThreadEvent {
  return buildEvent(turnScope(turnId), payload);
}

export function buildThreadEvent(payload: ScopedEventPayload): ThreadEvent {
  return buildEvent(threadScope(), payload);
}

export function buildOptionalTurnEvent(
  turnId: string | undefined,
  payload: ScopedEventPayload,
): ThreadEvent {
  return buildEvent(
    turnId === undefined ? threadScope() : turnScope(turnId),
    payload,
  );
}

export function buildThreadStartedEvent(): ThreadEvent {
  return stampEnvelope("thread/started", { scope: threadScope() });
}

export function buildThreadIdentityEvent(
  providerThreadId: string,
): ThreadEvent {
  return stampEnvelope("thread/identity", {
    providerThreadId,
    scope: threadScope(),
  });
}

export function buildUnhandledEvent(args: {
  providerId: string;
  rawType: string;
  rawEvent: ProviderRawEvent;
  turnId: string | undefined;
  parentToolCallId: string | undefined;
}): ThreadEvent {
  return stampEnvelope("provider/unhandled", {
    providerThreadId: "",
    providerId: args.providerId,
    rawType: args.rawType,
    rawEvent: args.rawEvent,
    scope: args.turnId === undefined ? threadScope() : turnScope(args.turnId),
    ...(args.parentToolCallId === undefined
      ? {}
      : { parentToolCallId: args.parentToolCallId }),
  });
}

export type TurnLookupMode = "open" | "currentOrLast";

export function currentOrLastTurnId(
  state: ThreadAssemblyState,
): string | undefined {
  return state.currentTurnId ?? state.lastTurnId;
}

export function resolveTurnId(
  state: ThreadAssemblyState,
  ids: IdRegistry,
  providerTurnId: string | undefined,
  fallbackMode: TurnLookupMode = "open",
): string | undefined {
  if (providerTurnId !== undefined) {
    return ids.resolveVouchedTurnId(state, providerTurnId);
  }
  return fallbackMode === "currentOrLast"
    ? currentOrLastTurnId(state)
    : state.currentTurnId;
}
