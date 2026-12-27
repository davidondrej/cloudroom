import type { ThreadEvent } from "@cloudroom/domain";
import { THREAD_DELTA_KEY_SEPARATOR } from "../thread-delta.js";
import {
  asTextDeltaEvent,
  type EventSink,
  MAX_ID_MAP_ENTRIES,
  type TextDeltaThreadEvent,
  type ThreadAssemblyState,
  trimMapToCap,
} from "./state.js";

export interface ThrottleConfig {
  readonly progressThrottleMs: number;
  readonly textDeltaFlushMs: number;
  readonly now: () => number;
}

export function rememberProgressEmit(
  state: ThreadAssemblyState,
  keyStr: string,
  now: () => number,
): void {
  state.progressLastEmitByKey.set(keyStr, now());
  trimMapToCap(state.progressLastEmitByKey, MAX_ID_MAP_ENTRIES);
}

export function emitOrThrottleProgress(args: {
  state: ThreadAssemblyState;
  keyStr: string;
  event: ThreadEvent;
  turnScoped: boolean;
  flush: boolean;
  events: EventSink;
  config: ThrottleConfig;
}): void {
  const { state, keyStr, event, turnScoped, flush, events, config } = args;
  const lastEmit = state.progressLastEmitByKey.get(keyStr);
  if (
    !flush &&
    lastEmit !== undefined &&
    config.now() - lastEmit < config.progressThrottleMs
  ) {
    state.pendingProgressByKey.set(keyStr, { event, turnScoped });
    return;
  }
  state.pendingProgressByKey.delete(keyStr);
  rememberProgressEmit(state, keyStr, config.now);
  events.push(event);
}

export function flushElapsedPendingProgress(args: {
  state: ThreadAssemblyState;
  events: EventSink;
  skipKeys: ReadonlySet<string>;
  config: ThrottleConfig;
}): void {
  const { state, events, skipKeys, config } = args;
  if (state.pendingProgressByKey.size === 0) return;

  const nowMs = config.now();
  for (const [keyStr, pending] of [...state.pendingProgressByKey]) {
    if (skipKeys.has(keyStr)) continue;
    const last = state.progressLastEmitByKey.get(keyStr);
    if (last !== undefined && nowMs - last < config.progressThrottleMs) {
      continue;
    }
    state.pendingProgressByKey.delete(keyStr);
    state.progressLastEmitByKey.set(keyStr, nowMs);
    events.push(pending.event);
  }
}

export function flushPendingText(
  state: ThreadAssemblyState,
  out: ThreadEvent[],
  now: () => number,
): void {
  if (state.pendingTextByStream.size === 0) return;
  const nowMs = now();
  for (const [streamKey, pending] of state.pendingTextByStream) {
    out.push({ ...pending.event, delta: pending.text });
    state.textLastEmitByStream.set(streamKey, nowMs);
  }
  state.pendingTextByStream.clear();
  trimMapToCap(state.textLastEmitByStream, MAX_ID_MAP_ENTRIES);
}

export function flushElapsedPendingText(
  state: ThreadAssemblyState,
  out: ThreadEvent[],
  config: ThrottleConfig,
): void {
  const nowMs = config.now();
  for (const streamKey of state.pendingTextByStream.keys()) {
    const last = state.textLastEmitByStream.get(streamKey);
    if (last === undefined || nowMs - last >= config.textDeltaFlushMs) {
      flushPendingText(state, out, config.now);
      return;
    }
  }
}

export function bufferTextDelta(
  state: ThreadAssemblyState,
  event: TextDeltaThreadEvent,
  out: ThreadEvent[],
  config: ThrottleConfig,
): void {
  const streamKey = `${event.type}${THREAD_DELTA_KEY_SEPARATOR}${event.itemId}`;
  const isReset =
    event.type === "item/commandExecution/outputDelta" && event.reset === true;
  const lastEmit = state.textLastEmitByStream.get(streamKey);

  if (isReset || lastEmit === undefined) {
    flushPendingText(state, out, config.now);
    out.push(event);
    state.textLastEmitByStream.set(streamKey, config.now());
    trimMapToCap(state.textLastEmitByStream, MAX_ID_MAP_ENTRIES);
    return;
  }

  const existing = state.pendingTextByStream.get(streamKey);
  if (existing === undefined) {
    state.pendingTextByStream.set(streamKey, { event, text: event.delta });
  } else {
    existing.text += event.delta;
  }

  if (config.now() - lastEmit >= config.textDeltaFlushMs) {
    flushPendingText(state, out, config.now);
  }
}

export function createBufferedEventSink(args: {
  threadId: string;
  states: ReadonlyMap<string, ThreadAssemblyState>;
  out: ThreadEvent[];
  config: ThrottleConfig;
}): EventSink {
  const { threadId, states, out, config } = args;
  return {
    push(...newEvents) {
      for (const event of newEvents) {
        const textDelta =
          config.textDeltaFlushMs > 0 ? asTextDeltaEvent(event) : undefined;
        const state = states.get(threadId);
        if (textDelta !== undefined && state !== undefined) {
          bufferTextDelta(state, textDelta, out, config);
          continue;
        }
        if (state !== undefined) {
          flushPendingText(state, out, config.now);
        }
        out.push(event);
      }
    },
  };
}
