export type ClaudeCodeReasoningLevel =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "ultracode"
  | "max";

export interface ClaudeCodeReasoningEffortData {
  reasoningEffort: ClaudeCodeReasoningLevel;
  description: string;
}

export interface ClaudeCodeCatalogEntryData {
  model: string;
  description: string;
  defaultReasoningEffort: ClaudeCodeReasoningLevel;
  /** Local turns on older CLIs fail cleanly with an upgrade hint (#2235). */
  minimumCliVersion?: string;
}

const CLAUDE_MODEL_ID_PATTERN =
  /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/u;

export function claudeModelLabel(id: string, tag?: string): string | null {
  const match = CLAUDE_MODEL_ID_PATTERN.exec(id);
  if (!match) return null;
  const [, family, major, minor, millionTag] = match;
  if (!family || !major) return null;
  const capitalized = family[0]!.toUpperCase() + family.slice(1);
  const version = minor ? `${major}.${minor}` : major;
  const qualifiers = [millionTag ? "1M" : "", tag ?? ""].filter(Boolean);
  return qualifiers.length > 0
    ? `${capitalized} ${version} (${qualifiers.join(", ")})`
    : `${capitalized} ${version}`;
}

/** `claude-opus-5-6` is ["opus", 5.06]: a family and a version that sorts. Other IDs are null. */
function claudeModelVersion(id: string): readonly [string, number] | null {
  const match = CLAUDE_MODEL_ID_PATTERN.exec(id);
  return match
    ? [match[1]!, Number(match[2]) + Number(match[3] ?? 0) / 100]
    : null;
}

/** Where a Claude version goes in a newest-first list: above the first older one of its family. -1 if none. */
export function aboveOlderClaude(
  models: readonly { model: string }[],
  id: string,
): number {
  const found = claudeModelVersion(id);
  return models.findIndex(({ model }) => {
    const row = claudeModelVersion(model);
    return found !== null && row?.[0] === found[0] && row[1] < found[1];
  });
}

export const DEFAULT_CLAUDE_CODE_MODEL = "claude-opus-5[1m]";

export const CLAUDE_XHIGH_CAPABLE_REASONING_EFFORT_DATA: readonly ClaudeCodeReasoningEffortData[] =
  (
    [
      ["low", "Low reasoning effort"],
      ["medium", "Medium reasoning effort"],
      ["high", "High reasoning effort"],
      ["xhigh", "Extra high reasoning effort"],
      [
        "ultracode",
        "Extra high reasoning effort plus multi-agent workflow orchestration",
      ],
      ["max", "Maximum reasoning effort"],
    ] as const
  ).map(([reasoningEffort, description]) => ({ description, reasoningEffort }));

type ActiveModelSpec = readonly [
  model: string,
  defaultReasoningEffort: ClaudeCodeReasoningLevel,
  description: string,
  minimumCliVersion?: string,
];

// Newest version of each family first (ADR 20261227-223000). Claude Code names 5.6 without [1m]: it has 1M context.
const ACTIVE_MODEL_SPECS: readonly ActiveModelSpec[] = [
  [
    "claude-opus-5-6",
    "high",
    "Opus 5.6 with 1M context for complex long coding sessions",
  ],
  [
    "claude-opus-5-5[1m]",
    "high",
    "Opus 5.5 with 1M context for complex long coding sessions",
  ],
  [
    "claude-fable-5-2",
    "high",
    "Fable 5.2 for demanding reasoning; requires Claude Code v2.1.321+",
    "2.1.321",
  ],
  [
    "claude-fable-5-1",
    "high",
    "Fable 5.1 for demanding reasoning; requires Claude Code v2.1.257+",
    "2.1.257",
  ],
  [
    DEFAULT_CLAUDE_CODE_MODEL,
    "high",
    "Opus 5 with 1M context for complex long coding sessions",
  ],
  [
    "claude-opus-4-8[1m]",
    "high",
    "Opus 4.8 with 1M context for complex long coding sessions",
  ],
  [
    "claude-opus-4-7[1m]",
    "medium",
    "Opus 4.7 with 1M context for complex long coding sessions",
  ],
  [
    "claude-sonnet-5-6",
    "high",
    "Sonnet 5.6 with 1M context for everyday coding tasks",
  ],
  [
    "claude-sonnet-5",
    "medium",
    "Sonnet 5 for everyday coding tasks with deeper reasoning",
  ],
];

export const CLAUDE_CODE_ACTIVE_CATALOG_DATA: readonly ClaudeCodeCatalogEntryData[] =
  ACTIVE_MODEL_SPECS.map(
    ([model, defaultReasoningEffort, description, minimumCliVersion]) => ({
      defaultReasoningEffort,
      description,
      model,
      ...(minimumCliVersion !== undefined ? { minimumCliVersion } : {}),
    }),
  );
