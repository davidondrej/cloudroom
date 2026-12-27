// The `@` menu: which trigger is being typed, and in what order its rows show.
import type {
  ActiveTrigger,
  OrderedMentionSuggestions,
  PluginMentionTrigger,
  PromptMentionSuggestion,
  TypeaheadTrigger,
} from "./commands.js";

export type { OrderedMentionSuggestions, PluginMentionTrigger };

export const PLUGIN_MENTION_TRIGGER_VALUES = [
  "@",
  "#",
  "$",
  "!",
  "~",
] as const satisfies readonly PluginMentionTrigger[];
export const DEFAULT_PLUGIN_MENTION_TRIGGER: PluginMentionTrigger = "@";

/** The triggers a plugin asked for, or null when its list is invalid. */
export function normalizePluginMentionTriggers(
  value: unknown,
): readonly PluginMentionTrigger[] | null {
  if (value === undefined) return [DEFAULT_PLUGIN_MENTION_TRIGGER];
  if (!Array.isArray(value) || value.length === 0) return null;
  const triggers = value.flatMap(
    (char) =>
      PLUGIN_MENTION_TRIGGER_VALUES.find((known) => known === char) ?? [],
  );
  return new Set(triggers).size === value.length ? triggers : null;
}

export interface MentionCandidate {
  suggestion: PromptMentionSuggestion;
  groupKey: string;
  groupLabel: string;
  visibleTitle: string;
  identityTerms: readonly string[];
  supportingTerms: readonly string[];
}

export const EMPTY_ORDERED_MENTION_SUGGESTIONS: OrderedMentionSuggestions = {
  groups: [],
  suggestions: [],
};

const SUBSTRING_RANK = 2;

function mentionRank(candidate: MentionCandidate, query: string): number {
  const normalize = (term: string) => term.trim().toLowerCase();
  const names = [candidate.visibleTitle, ...candidate.identityTerms].map(
    normalize,
  );
  if (!query || names.includes(query)) return 0;
  if (names.some((name) => name.startsWith(query))) return 1;
  if (names.some((name) => name.includes(query))) return SUBSTRING_RANK;
  return candidate.supportingTerms.some((term) =>
    normalize(term).includes(query),
  )
    ? 3
    : 4;
}

/** Best match first, by group. A pinned group stays on top, so one that loads later can't push it down. */
export function orderMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  pinnedGroupKey?: string,
): OrderedMentionSuggestions {
  const normalizedQuery = query.trim().toLowerCase();
  const groups = new Map<
    string,
    {
      label: string;
      rows: { suggestion: PromptMentionSuggestion; rank: number }[];
    }
  >();
  for (const candidate of candidates) {
    const group = groups.get(candidate.groupKey) ?? {
      label: candidate.groupLabel,
      rows: [],
    };
    group.rows.push({
      suggestion: candidate.suggestion,
      rank: mentionRank(candidate, normalizedQuery),
    });
    groups.set(candidate.groupKey, group);
  }
  const ordered = [...groups]
    .map(([key, { label, rows }]) => {
      const sorted = rows.sort((left, right) => left.rank - right.rank);
      const best = sorted[0]?.rank ?? 0;
      const isPinned =
        normalizedQuery && key === pinnedGroupKey && best <= SUBSTRING_RANK;
      return {
        key,
        label,
        rank: isPinned ? -1 : best,
        rows: sorted.map((row) => row.suggestion),
      };
    })
    .sort((left, right) => left.rank - right.rank);
  const suggestions: PromptMentionSuggestion[] = [];
  return {
    groups: ordered.map(({ key, label, rows }) => {
      const startIndex = suggestions.length;
      suggestions.push(...rows);
      return { key, label, startIndex, suggestions: rows };
    }),
    suggestions,
  };
}

/** The part of a TipTap editor the scan reads. */
interface TriggerEditor {
  state: {
    selection: { empty: boolean; from: number };
    doc: {
      textBetween(
        from: number,
        to: number,
        blockSeparator?: string,
        leafText?: string,
      ): string;
    };
  };
}

const SCAN_WINDOW = 256;
const triggerPatterns = new Map<string, RegExp>();

/** Compiled once per trigger: this runs on every keystroke. */
function triggerPattern(
  { kind, char }: TypeaheadTrigger,
  isCut: boolean,
): RegExp {
  const key = `${kind}${char}${isCut}`;
  let pattern = triggerPatterns.get(key);
  if (!pattern) {
    // The first character of a cut window is not the start of the text.
    const before = isCut ? "[\\s([{]" : "(?:^|[\\s([{])";
    const query = kind === "mention" ? `(?:[^\\s\\${char}]| )*` : "\\S*";
    pattern = new RegExp(`${before}\\${char}(${query})$`);
    triggerPatterns.set(key, pattern);
  }
  return pattern;
}

export function findActiveTrigger(
  editor: TriggerEditor,
  triggers: readonly TypeaheadTrigger[],
): ActiveTrigger | null {
  const { doc, selection } = editor.state;
  if (!selection.empty) return null;
  const to = selection.from;
  const scanFrom = Math.max(0, to - SCAN_WINDOW);
  const text = doc.textBetween(scanFrom, to, "\n", "\n");
  for (const trigger of triggers) {
    const query = triggerPattern(trigger, scanFrom > 0).exec(text)?.[1];
    if (query === undefined) continue;
    const from = to - query.length - 1;
    if (from >= 0) return { ...trigger, query, from, to };
  }
  return null;
}
