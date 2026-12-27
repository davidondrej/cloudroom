import type { ThreadDelta } from "@cloudroom/plugin-sdk/provider-bridge";
import { claudeStreamEventMessageSchema } from "../schemas.js";
import {
  extractStreamTextDelta,
  extractStreamThinkingDelta,
  extractStreamThinkingStart,
} from "../sdk-extraction.js";
import {
  ASSISTANT_STREAM_KEY,
  applyTurnMirror,
  isTurnStartSuppressed,
  thinkingStreamChannel,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeThreadDialectState,
} from "./state.js";

export function translateStreamEvent(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = claudeStreamEventMessageSchema.safeParse(event);
  if (!parsed.success) return unexpectedSdkEventDeltas(event, context);

  const parentRef = context?.parentToolCallId;
  if (isTurnStartSuppressed(state, parentRef === undefined)) return [];

  const msg = parsed.data;
  const parentField = parentRef ? { parentRef } : {};
  const scopePrefix = `${parentRef ?? ""}\0`;
  const pending: ThreadDelta[] = [];

  let openedChannelKey: string | undefined;
  const thinkingStart = extractStreamThinkingStart(msg);
  if (thinkingStart) {
    const channel = thinkingStreamChannel(thinkingStart.contentIndex);
    const key = `${scopePrefix}${channel}`;
    if (!state.openThinkingChannels.has(key)) {
      openedChannelKey = key;
      pending.push(
        { kind: "turn.open" },
        {
          kind: "item.open",
          key: { channel, ...parentField },
          item: { type: "reasoning", summary: [], content: [] },
        },
      );
    }
  }

  const thinkingDelta = extractStreamThinkingDelta(msg);
  if (thinkingDelta) {
    if (openedChannelKey === undefined) pending.push({ kind: "turn.open" });
    pending.push({
      kind: "item.textDelta",
      key: {
        channel: thinkingStreamChannel(thinkingDelta.contentIndex),
        ...parentField,
      },
      channel: "reasoningText",
      text: thinkingDelta.delta,
    });
  }

  const textDelta = extractStreamTextDelta(msg);
  if (textDelta) {
    pending.push(
      { kind: "turn.open" },
      {
        kind: "item.textDelta",
        key: { channel: ASSISTANT_STREAM_KEY, ...parentField },
        channel: "agentMessage",
        text: textDelta.delta,
      },
    );
  }

  const emitted = applyTurnMirror(state, pending);
  // Record open thinking channels after applyTurnMirror because turn.open clears them.
  if (openedChannelKey !== undefined) {
    state.openThinkingChannels.set(openedChannelKey, false);
  }
  if (thinkingDelta && thinkingDelta.delta.trim().length > 0) {
    const key = `${scopePrefix}${thinkingStreamChannel(thinkingDelta.contentIndex)}`;
    state.openThinkingChannels.set(key, true);
  }
  return emitted;
}
