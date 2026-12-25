import { randomUUID } from "node:crypto";
import type { ThreadEvent } from "@cloudroom/domain";
import type { BridgeGrammarVersions } from "../handshake.js";
import type { ThreadDelta } from "../thread-delta.js";
import { THREAD_DELTA_GRAMMAR_V3 } from "../version.js";
import { createIdRegistry, itemKeyString } from "./id-registry.js";
import {
  handleCommandOutputSnapshot,
  handleItemClose,
  handleItemOpen,
  handleItemOutputDelta,
  handleItemProgress,
  handleItemTextClose,
  handleItemTextDelta,
  type ItemHandlerEnv,
} from "./item-handlers.js";
import {
  createThreadAssemblyState,
  type EventSink,
  isThreadBusy,
  MAX_THREAD_STATES,
  type ThreadAssemblyState,
} from "./state.js";
import {
  createBufferedEventSink,
  flushElapsedPendingProgress,
  flushElapsedPendingText,
  flushPendingText,
  type ThrottleConfig,
} from "./throttling.js";
import {
  handleContextCleared,
  handleContextCompacted,
  handleContextWindow,
  handleInputAccepted,
  handleInputProvider,
  handleProviderError,
  handleProviderModelFallback,
  handleProviderWarning,
  handleSessionEnded,
  handleThreadMetadata,
  handleTurnBoundary,
  handleTurnDiff,
  handleTurnOpen,
  handleUnhandled,
  handleUsage,
} from "./turn-handlers.js";

export const ASSEMBLER_GRAMMAR_VERSIONS: BridgeGrammarVersions = [
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_GRAMMAR_V3,
];

export interface DiffCumulativeTextArgs {
  nextText: string;
  previousText?: string;
}

export interface DiffCumulativeTextResult {
  delta: string;
  nextText: string;
  reset: boolean;
}

export function diffCumulativeText(
  args: DiffCumulativeTextArgs,
): DiffCumulativeTextResult | null {
  const prev = args.previousText ?? "";
  if (args.nextText.length === 0 || args.nextText === prev) {
    return null;
  }
  if (prev.length === 0) {
    return { delta: args.nextText, nextText: args.nextText, reset: false };
  }
  if (args.nextText.startsWith(prev)) {
    const appended = args.nextText.slice(prev.length);
    return appended.length > 0
      ? { delta: appended, nextText: args.nextText, reset: false }
      : null;
  }
  return { delta: args.nextText, nextText: args.nextText, reset: true };
}

export interface CreateDeltaAssemblerOptions {
  providerId: string;
  entropyPrefix?: string;
  progressThrottleMs?: number;
  textDeltaFlushMs?: number;
  now?: () => number;
}

export interface AssembleDeltasArgs {
  threadId: string;
  deltas: readonly ThreadDelta[];
}

export interface DeltaAssembler {
  assemble(args: AssembleDeltasArgs): ThreadEvent[];
  getBbItemId(threadId: string, providerItemId: string): string | undefined;
  getProviderItemId(threadId: string, roomItemId: string): string | undefined;
  getBbTurnId(threadId: string, providerTurnId: string): string | undefined;
  getProviderTurnId(threadId: string, roomTurnId: string): string | undefined;
  getOpenTurnId(threadId: string): string | undefined;
}

function pruneIdleThreadStates(states: Map<string, ThreadAssemblyState>): void {
  while (states.size > MAX_THREAD_STATES) {
    let evicted = false;
    for (const [threadId, state] of states) {
      if (isThreadBusy(state)) continue;
      states.delete(threadId);
      evicted = true;
      break;
    }
    if (!evicted) return;
  }
}

function shouldFlushPendingTextBeforeDelta(delta: ThreadDelta): boolean {
  return (
    delta.kind === "item.textClose" ||
    delta.kind === "item.close" ||
    delta.kind === "session.ended" ||
    (delta.kind === "provider.error" && delta.settlesTurn === true)
  );
}

function dispatchDelta(
  state: ThreadAssemblyState,
  delta: ThreadDelta,
  events: EventSink,
  env: ItemHandlerEnv,
): void {
  switch (delta.kind) {
    case "input.accepted":
      handleInputAccepted(state, delta, events, env);
      return;
    case "input.provider":
      handleInputProvider(state, delta, events, env);
      return;
    case "turn.open":
      handleTurnOpen(state, delta, events, env);
      return;
    case "turn.boundary":
      handleTurnBoundary(state, delta, events, env);
      return;
    case "item.open":
      handleItemOpen(state, delta, events, env);
      return;
    case "item.close":
      handleItemClose(state, delta, events, env);
      return;
    case "item.progress":
      handleItemProgress(state, delta, events, env);
      return;
    case "item.textDelta":
      handleItemTextDelta(state, delta, events, env);
      return;
    case "item.textClose":
      handleItemTextClose(state, delta, events, env);
      return;
    case "item.outputDelta":
      handleItemOutputDelta(state, delta, events, env);
      return;
    case "command.outputSnapshot":
      handleCommandOutputSnapshot(state, delta, events, env);
      return;
    case "usage":
      handleUsage(state, delta, events, env);
      return;
    case "contextWindow":
      handleContextWindow(state, delta, events, env);
      return;
    case "context.compacted":
      handleContextCompacted(state, delta, events, env);
      return;
    case "context.cleared":
      handleContextCleared(state, events);
      return;
    case "turn.diff":
      handleTurnDiff(state, delta, events, env);
      return;
    case "provider.error":
      handleProviderError(state, delta, events, env);
      return;
    case "provider.modelFallback":
      handleProviderModelFallback(state, delta, events);
      return;
    case "provider.warning":
      handleProviderWarning(state, delta, events);
      return;
    case "unhandled":
      handleUnhandled(state, delta, events, env);
      return;
    case "thread.started":
    case "thread.identity":
    case "thread.name":
    case "provider.rateLimits":
    case "extension.state":
      handleThreadMetadata(delta, events);
      return;
    case "session.ended":
      handleSessionEnded(state, events, env);
      return;
    case "session.reset":
      return;
  }
}

export function createDeltaAssembler(
  options: CreateDeltaAssemblerOptions,
): DeltaAssembler {
  const entropyPrefix =
    options.entropyPrefix ?? `da${randomUUID().slice(0, 8)}`;
  const throttle: ThrottleConfig = {
    progressThrottleMs: options.progressThrottleMs ?? 500,
    textDeltaFlushMs: options.textDeltaFlushMs ?? 100,
    now: options.now ?? Date.now,
  };
  const env: ItemHandlerEnv = {
    providerId: options.providerId,
    ids: createIdRegistry(entropyPrefix),
    throttle,
    diffCumulative: (previousText, nextText) =>
      diffCumulativeText({ previousText, nextText }),
  };
  const states = new Map<string, ThreadAssemblyState>();

  function getOrCreateState(threadId: string): ThreadAssemblyState {
    const existing = states.get(threadId);
    if (existing) {
      states.delete(threadId);
      states.set(threadId, existing);
      return existing;
    }
    const created = createThreadAssemblyState();
    states.set(threadId, created);
    pruneIdleThreadStates(states);
    return created;
  }

  return {
    assemble(args: AssembleDeltasArgs): ThreadEvent[] {
      const out: ThreadEvent[] = [];
      const sink = createBufferedEventSink({
        threadId: args.threadId,
        states,
        out,
        config: throttle,
      });

      const existing =
        args.deltas[0]?.kind === "session.reset"
          ? undefined
          : states.get(args.threadId);
      if (existing !== undefined) {
        flushElapsedPendingText(existing, out, throttle);
        const progressKeysInBatch = new Set<string>();
        for (const delta of args.deltas) {
          if (delta.kind === "item.progress") {
            progressKeysInBatch.add(itemKeyString(delta.key));
          }
        }
        flushElapsedPendingProgress({
          state: existing,
          events: sink,
          skipKeys: progressKeysInBatch,
          config: throttle,
        });
      }

      for (const delta of args.deltas) {
        if (delta.kind === "session.reset") {
          const current = states.get(args.threadId);
          if (current !== undefined) {
            flushPendingText(current, out, throttle.now);
          }
          states.delete(args.threadId);
          continue;
        }
        if (shouldFlushPendingTextBeforeDelta(delta)) {
          const current = states.get(args.threadId);
          if (current !== undefined) {
            flushPendingText(current, out, throttle.now);
          }
        }
        dispatchDelta(getOrCreateState(args.threadId), delta, sink, env);
      }

      return out;
    },

    getBbItemId(threadId, providerItemId) {
      return states.get(threadId)?.bbItemIdByProviderItemId.get(providerItemId);
    },

    getProviderItemId(threadId, roomItemId) {
      return states.get(threadId)?.providerItemIdByBbItemId.get(roomItemId);
    },

    getBbTurnId(threadId, providerTurnId) {
      return states.get(threadId)?.bbTurnIdByProviderTurnId.get(providerTurnId);
    },

    getProviderTurnId(threadId, roomTurnId) {
      return states.get(threadId)?.providerTurnIdByBbTurnId.get(roomTurnId);
    },

    getOpenTurnId(threadId) {
      return states.get(threadId)?.currentTurnId;
    },
  };
}
