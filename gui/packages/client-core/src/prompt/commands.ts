// The `/` menu: its catalog, search order and the plus-menu actions. Also the shapes of both typeahead menus.
import type {
  PromptMentionCommandOrigin,
  PromptMentionCommandTrigger,
  PromptMentionResource,
  ProviderComposerAction,
  ProviderComposerCommand,
} from "@cloudroom/domain";
import { fuzzyMatchText } from "@cloudroom/fuzzy-match";
import type { ProviderCommand } from "@cloudroom/server-contract";
import type { ThreadListIndicatorState } from "../thread/activity.js";

type PathMention = Extract<PromptMentionResource, { kind: "path" }>;

export type PromptMentionSuggestion =
  | ({ path: string; replacement: string } & (
      | {
          kind: "path";
          name: string;
          source: PathMention["source"];
          entryKind: PathMention["entryKind"];
        }
      | {
          kind: "thread";
          threadId: string;
          projectId: string;
          projectName?: string;
          title?: string;
          executionTarget?: "local" | "cloud";
          indicator?: ThreadListIndicatorState;
          lastActivityAt?: number;
        }
      | { kind: "project"; name: string; projectId: string }
      | { kind: "section"; name: string; sectionId: string }
    ))
  | {
      kind: "plugin";
      pluginId: string;
      providerId: string;
      providerLabel: string;
      itemId: string;
      title: string;
      subtitle: string | null;
      icon: string | null;
      replacement: string;
    };

export interface ProviderCommandSuggestion {
  kind: "command";
  name: string;
  source: "command" | "skill";
  origin: PromptMentionCommandOrigin;
  description: string | null;
  argumentHint: string | null;
  pluginId?: string;
  /** Recency-weighted uses in sent prompts. */
  usage?: number;
  /** The harness's own command: the provider ID that runs it. */
  harness?: string;
  insertAsText?: true;
}

export type PluginMentionTrigger = "@" | "#" | "$" | "!" | "~";
export type TypeaheadTrigger =
  | { kind: "mention"; char: PluginMentionTrigger }
  | { kind: "command"; char: PromptMentionCommandTrigger };
export type ActiveTrigger = TypeaheadTrigger & {
  query: string;
  from: number;
  to: number;
};

export interface OrderedMentionSuggestions {
  groups: readonly {
    key: string;
    label: string;
    startIndex: number;
    suggestions: readonly PromptMentionSuggestion[];
  }[];
  /** Every group's rows in one list, in the same order. */
  suggestions: readonly PromptMentionSuggestion[];
}

export type MentionMenuState =
  | { kind: "hint" | "loading" | "error" }
  | { kind: "results"; results: OrderedMentionSuggestions };
export type CommandMenuState =
  | { kind: "loading" | "error" }
  | { kind: "results"; suggestions: readonly ProviderCommandSuggestion[] };
export type TypeaheadMenuState =
  | { trigger: "mention"; state: MentionMenuState }
  | { trigger: "command"; state: CommandMenuState };

export const toProviderCommandSuggestion = (
  command: ProviderCommand,
): ProviderCommandSuggestion => ({ kind: "command", ...command });

/** Menu sections, in their default order. */
const SECTIONS = [
  "agent-command",
  "skill",
  "project-command",
  "user-command",
] as const;

/** Uses count in steps, so one stray pick never reorders the menu. */
const USAGE_STEP = 3;

/** Lowercases once per catalog: search runs on every keystroke. */
function indexCommand(suggestion: ProviderCommandSuggestion) {
  const { name, source, origin, description, argumentHint, harness, usage } =
    suggestion;
  const lowerName = name.toLowerCase();
  const section: (typeof SECTIONS)[number] =
    origin === "builtin"
      ? "agent-command"
      : source === "skill"
        ? "skill"
        : `${origin}-command`;
  return {
    suggestion,
    lowerName,
    /** `plugin:name` also answers to `name`; only skills have one. */
    bareName:
      source === "skill" && name.includes(":")
        ? lowerName.slice(lowerName.lastIndexOf(":") + 1)
        : null,
    lowerDescription: description?.toLowerCase() ?? "",
    lowerArgumentHint: argumentHint?.toLowerCase() ?? "",
    harness: harness !== undefined,
    section,
    sectionRank: SECTIONS.indexOf(section),
    usageRank: Math.floor((usage ?? 0) / USAGE_STEP),
  };
}
type IndexedCommand = ReturnType<typeof indexCommand>;

const NO_MATCH = 5;

function matchCommands(entries: readonly IndexedCommand[], rawQuery: string) {
  const query = rawQuery.trim().toLowerCase();
  const fuzzy = new Set(
    fuzzyMatchText({
      // Names that contain the query already rank higher, and fuzzy matching is the slow part.
      items: entries.filter(({ lowerName }) => !lowerName.includes(query)),
      query,
      getText: ({ lowerName }) => lowerName,
      limit: entries.length,
    }).map(({ item }) => item),
  );
  const rankOf = (entry: IndexedCommand): number => {
    const { lowerName, bareName } = entry;
    const names = bareName === null ? [lowerName] : [lowerName, bareName];
    if (lowerName === query) return 0;
    // Keeps room-cli first for "/r".
    if ("room-cli".startsWith(query) && names.includes("room-cli")) return 0.5;
    if (bareName === query) return 1;
    if (names.some((name) => name.startsWith(query))) return 2;
    if (lowerName.includes(query)) return 3;
    return fuzzy.has(entry) ? 4 : NO_MATCH;
  };
  return entries.map((entry) => {
    const rank = query ? rankOf(entry) : 0;
    // A harness's own command never changes what the menu showed before (docs/scopes/skills.md).
    const visible = entry.harness
      ? query !== "" && entry.lowerName.startsWith(query)
      : rank < NO_MATCH ||
        entry.lowerDescription.includes(query) ||
        entry.lowerArgumentHint.includes(query);
    return { entry, rank, visible };
  });
}
type CommandMatch = ReturnType<typeof matchCommands>[number];

const suggestionsOf = (matches: readonly CommandMatch[]) =>
  matches.map(({ entry }) => entry.suggestion);

/** Best row first, then grouped by section, so sections follow their best row. Harness commands go last. */
function orderMatches(
  matches: readonly CommandMatch[],
): ProviderCommandSuggestion[] {
  const sorted = [...matches].sort(
    (left, right) =>
      Number(left.entry.harness) - Number(right.entry.harness) ||
      left.rank - right.rank ||
      right.entry.usageRank - left.entry.usageRank ||
      left.entry.sectionRank - right.entry.sectionRank,
  );
  const sections = new Map<string, CommandMatch[]>();
  for (const match of sorted) {
    const { section } = match.entry;
    const rows = sections.get(section);
    // Append in place: catalogs reach thousands of skills, and this runs on every keystroke.
    if (rows) rows.push(match);
    else sections.set(section, [match]);
  }
  return suggestionsOf([...sections.values()].flat());
}

export function createCommandSearchIndex(
  suggestions: readonly ProviderCommandSuggestion[],
) {
  const entries = suggestions.map(indexCommand);
  return {
    entries,
    search: (query: string): ProviderCommandSuggestion[] =>
      orderMatches(
        matchCommands(entries, query).filter(({ visible }) => visible),
      ),
  };
}

export const filterCommandSuggestions = (
  suggestions: readonly ProviderCommandSuggestion[],
  query: string,
): ProviderCommandSuggestion[] =>
  suggestionsOf(
    matchCommands(suggestions.map(indexCommand), query).filter(
      ({ visible }) => visible,
    ),
  );

/** Ranks without searching: only harness commands can still be hidden. */
export const orderCommandSuggestions = (
  suggestions: readonly ProviderCommandSuggestion[],
  query: string,
): ProviderCommandSuggestion[] =>
  orderMatches(
    matchCommands(suggestions.map(indexCommand), query).filter(
      ({ entry, visible }) => visible || !entry.harness,
    ),
  );

export type ProviderPromptActionCommand = ProviderComposerCommand;

interface ProviderPromptActionProps {
  promptActions: readonly {
    kind: ProviderComposerAction["kind"];
    text: string;
    command?: ProviderPromptActionCommand;
  }[];
  skillsTrigger: PromptMentionCommandTrigger | null;
}

export function buildProviderPromptActionProps(
  composerActions: readonly ProviderComposerAction[],
): ProviderPromptActionProps {
  let skillsTrigger: PromptMentionCommandTrigger | null = null;
  const promptActions = composerActions.map((action) => {
    if (action.kind === "skills") {
      skillsTrigger = action.trigger;
      return { kind: action.kind, text: action.trigger };
    }
    const { kind, command } = action;
    return {
      kind,
      command,
      text: `${command.trigger}${command.name}${command.trailingText}`,
    };
  });
  return { promptActions, skillsTrigger };
}

/** A command pill takes one editor position, however long its name is. */
export const commandPillDismissedRangeEnd = ({
  triggerPosition,
  trailingText,
}: {
  triggerPosition: number;
  trailingText: string;
}): number => triggerPosition + 1 + trailingText.length;
