// Prompt inputs outside the composer: attachment counts, history, and the side chat's panel id.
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
  type PromptInput,
} from "@cloudroom/domain";

export const SIDE_CHAT_PLUGIN_PANEL_ACTION_ID = "side-chat";

/** Undefined when nothing is attached. */
export function collectPromptAttachments(input: PromptInput[]) {
  const counts: {
    webImages: number;
    localImages: number;
    localFiles: number;
    imageUrls?: string[];
    localImagePaths?: string[];
    localFilePaths?: string[];
  } = { webImages: 0, localImages: 0, localFiles: 0 };
  for (const part of input) {
    if (part.type === "image") {
      counts.webImages = (counts.imageUrls ??= []).push(part.url);
    } else if (part.type === "localImage") {
      counts.localImages = (counts.localImagePaths ??= []).push(part.path);
    } else if (part.type === "localFile") {
      counts.localFiles = (counts.localFilePaths ??= []).push(part.path);
    }
  }
  return counts.webImages + counts.localImages + counts.localFiles > 0
    ? counts
    : undefined;
}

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
