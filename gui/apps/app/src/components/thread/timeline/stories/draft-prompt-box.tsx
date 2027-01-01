import { useCallback, useMemo, useState } from "react";
import { appendQuoteToDraftText } from "@cloudroom/client-core";
import type { PromptTextMention } from "@cloudroom/domain";
import {
  PromptBoxInternal,
  type HistoryConfig,
} from "@/components/promptbox/PromptBoxInternal";
import {
  makeAttachmentsConfig,
  makeTypeaheadConfig,
} from "../../../../../.ladle/story-fixtures";

const NOOP = () => {};

export interface StoryPromptDraftController {
  text: string;
  mentionRanges: PromptTextMention[];
  focusEndKey: number;
  addQuote: (text: string) => void;
  onChange: (text: string, mentionRanges: PromptTextMention[]) => void;
}

export function useStoryPromptDraft(): StoryPromptDraftController {
  const [state, setState] = useState<{
    text: string;
    mentionRanges: PromptTextMention[];
  }>({ text: "", mentionRanges: [] });
  const [focusEndKey, setFocusEndKey] = useState(0);

  const addQuote = useCallback((quote: string) => {
    setState((prev) => {
      const merged = appendQuoteToDraftText(
        { text: prev.text, mentions: prev.mentionRanges, attachments: [] },
        quote,
      );
      return { text: merged.text, mentionRanges: merged.mentions };
    });
    setFocusEndKey((n) => n + 1);
  }, []);

  const onChange = useCallback(
    (text: string, mentionRanges: PromptTextMention[]) =>
      setState({ text, mentionRanges }),
    [],
  );

  return { ...state, focusEndKey, addQuote, onChange };
}

export function StoryDraftPromptBox({
  draft,
}: {
  draft: StoryPromptDraftController;
}) {
  const typeahead = useMemo(() => makeTypeaheadConfig(), []);
  const attachments = useMemo(() => makeAttachmentsConfig(), []);
  const history = useMemo<HistoryConfig>(
    () => ({
      currentDraft: {
        text: draft.text,
        mentions: draft.mentionRanges,
        attachments: [],
      },
      entries: [],
      onSelectEntry: NOOP,
    }),
    [draft.mentionRanges, draft.text],
  );

  return (
    <PromptBoxInternal
      value={draft.text}
      mentionRanges={draft.mentionRanges}
      onChange={draft.onChange}
      onSubmit={NOOP}
      placeholder="Include context inserts a quote here"
      typeahead={typeahead}
      mentionMenuPlacement="bottom"
      attachments={attachments}
      history={history}
      focusEndKey={draft.focusEndKey}
    />
  );
}
