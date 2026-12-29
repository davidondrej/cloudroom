import {
  orderMentionCandidates,
  type MentionCandidate,
  type OrderedMentionSuggestions,
  type PromptMentionSuggestion,
} from "@cloudroom/client-core";

type ThreadMentionSuggestion = Extract<
  PromptMentionSuggestion,
  { kind: "thread" }
>;
type ProjectMentionSuggestion = Extract<
  PromptMentionSuggestion,
  { kind: "project" }
>;
type SectionMentionSuggestion = Extract<
  PromptMentionSuggestion,
  { kind: "section" }
>;
type PathMentionSuggestion = Extract<PromptMentionSuggestion, { kind: "path" }>;
type PluginMentionSuggestion = Extract<
  PromptMentionSuggestion,
  { kind: "plugin" }
>;

interface BuildPromptMentionResultsArgs {
  query: string;
  paths: readonly PathMentionSuggestion[];
  threads: readonly ThreadMentionSuggestion[];
  projects: readonly ProjectMentionSuggestion[];
  sections: readonly SectionMentionSuggestion[];
  plugins: readonly PluginMentionSuggestion[];
}

interface OrderPromptMentionSuggestionsArgs {
  query: string;
  suggestions: readonly PromptMentionSuggestion[];
}

const THREADS_GROUP_KEY = "threads";

function threadMentionCandidate(
  suggestion: ThreadMentionSuggestion,
): MentionCandidate {
  return {
    suggestion,
    visibleTitle: suggestion.title?.trim() || suggestion.threadId,
    identityTerms: [suggestion.threadId],
    supportingTerms:
      suggestion.projectName === undefined ? [] : [suggestion.projectName],
    groupKey: THREADS_GROUP_KEY,
    groupLabel: "Threads",
  };
}

function projectMentionCandidate(
  suggestion: ProjectMentionSuggestion,
): MentionCandidate {
  return {
    suggestion,
    visibleTitle: suggestion.name,
    identityTerms: [suggestion.projectId],
    supportingTerms: [],
    groupKey: "projects",
    groupLabel: "Projects",
  };
}

function sectionMentionCandidate(
  suggestion: SectionMentionSuggestion,
): MentionCandidate {
  return {
    suggestion,
    visibleTitle: suggestion.name,
    identityTerms: [suggestion.sectionId],
    supportingTerms: [],
    groupKey: "sections",
    groupLabel: "Sections",
  };
}

function pathMentionCandidate(
  suggestion: PathMentionSuggestion,
): MentionCandidate {
  const isThreadStorage = suggestion.source === "thread-storage";
  return {
    suggestion,
    visibleTitle: suggestion.name,
    identityTerms: [suggestion.path, suggestion.replacement],
    supportingTerms: [],
    groupKey: `path:${suggestion.source}`,
    groupLabel: isThreadStorage ? "Thread storage" : "Workspace",
  };
}

function pluginMentionCandidate(
  suggestion: PluginMentionSuggestion,
): MentionCandidate {
  return {
    suggestion,
    visibleTitle: suggestion.title,
    identityTerms: [],
    supportingTerms: suggestion.subtitle === null ? [] : [suggestion.subtitle],
    groupKey: `plugin:${suggestion.pluginId}:${suggestion.providerId}`,
    groupLabel: suggestion.providerLabel,
  };
}

function promptMentionCandidate(
  suggestion: PromptMentionSuggestion,
): MentionCandidate {
  if (suggestion.kind === "thread") {
    return threadMentionCandidate(suggestion);
  }
  if (suggestion.kind === "project") {
    return projectMentionCandidate(suggestion);
  }
  if (suggestion.kind === "section") {
    return sectionMentionCandidate(suggestion);
  }
  if (suggestion.kind === "plugin") {
    return pluginMentionCandidate(suggestion);
  }
  return pathMentionCandidate(suggestion);
}

export function orderPromptMentionSuggestions(
  args: OrderPromptMentionSuggestionsArgs,
): OrderedMentionSuggestions {
  const query = args.query.trim().toLowerCase();
  // A plugin's row typed by its full name, like a teammate's, comes first.
  const named = args.suggestions.find(
    (item): item is PluginMentionSuggestion =>
      item.kind === "plugin" && item.title.trim().toLowerCase() === query,
  );
  // Then threads that match the typed text stay on top, so a file or folder
  // that matches better, or loads a moment later, can't steal Enter. A "/" in
  // the query means a path search, so threads get no priority then.
  return orderMentionCandidates(
    args.suggestions.map(promptMentionCandidate),
    args.query,
    named
      ? pluginMentionCandidate(named).groupKey
      : query.includes("/")
        ? undefined
        : THREADS_GROUP_KEY,
  );
}

export function buildPromptMentionResults(
  args: BuildPromptMentionResultsArgs,
): OrderedMentionSuggestions {
  const sourceOrdered: readonly PromptMentionSuggestion[] = args.query
    .trim()
    .includes("/")
    ? [
        ...args.paths,
        ...args.threads,
        ...args.projects,
        ...args.sections,
        ...args.plugins,
      ]
    : [
        ...args.threads,
        ...args.projects,
        ...args.sections,
        ...args.paths,
        ...args.plugins,
      ];

  return orderPromptMentionSuggestions({
    query: args.query,
    suggestions: sourceOrdered,
  });
}
