// Prompt inputs outside the composer: history, and the side chat's panel id.
import {
  arePromptDraftStatesEqual,
  isPromptDraftEmpty,
  promptInputToDraft,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  PROMPT_HISTORY_ENTRY_LIMIT,
  takeVisiblePromptHistoryEntries,
  type PromptHistoryEntry,
} from "@cloudroom/domain";

export const SIDE_CHAT_PLUGIN_PANEL_ACTION_ID = "side-chat";

export function promptHistoryEntriesToDrafts(
  entries: readonly PromptHistoryEntry[],
): PromptDraftState[] {
  const drafts: PromptDraftState[] = [];
  for (const { input } of entries) {
    const draft = promptInputToDraft(input);
    const previous = drafts.at(-1);
    if (isPromptDraftEmpty(draft)) continue;
    if (!previous || !arePromptDraftStatesEqual(previous, draft))
      drafts.push(draft);
  }
  return drafts;
}

export const prependPromptHistoryEntry = (
  entries: readonly PromptHistoryEntry[] = [],
  entry: PromptHistoryEntry,
): PromptHistoryEntry[] =>
  takeVisiblePromptHistoryEntries({
    entries: [entry, ...entries],
    limit: PROMPT_HISTORY_ENTRY_LIMIT,
  });
