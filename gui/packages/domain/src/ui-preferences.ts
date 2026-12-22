import { z } from "zod";

const UI_PREFERENCE_STRING_MAX_LENGTH = 1_024;
const UI_PREFERENCE_LIST_MAX_LENGTH = 10_000;
const THREAD_NAMING_RULES_MAX_LENGTH = 4_000;
export const DEFAULT_THREAD_NAMING_RULES = `Name the thread after the main thing the user wants to do. All lowercase, just 3-6 clear, unique, descriptive words. in plain english.

but keep terms like "PR" or "AGI" as they are... no need to rewrite that as "pull request" and definitely dont make these lower caps

the name should contain unique things about that thread, like a specific name of a user, or feature name, or clear description of the bug -- so it's obvious how that thread is unique at a first glance`;

export const DEFAULT_PROMPT_SUGGESTION_PROMPT = `Predict the next message this user will type to their coding agent: what they would type, not what they should do. The test: would they think "I was just about to type that"?

Return:
- suggestion: 2 to 12 words in this user's style, or an empty string.

Examples:
- Bug fixed, tests not run yet: "run the tests"
- Code was written: "try it out"
- The agent offered options: the one this user would pick
- The agent asks whether to continue: "yes" or "go ahead"
- Task done, next step obvious: "commit and push"

Never repeat the user's latest message. Never suggest praise, the agent's voice ("Let me...", "I'll..."), new ideas, or more than one sentence.
Return an empty string when the next step isn't obvious.
Copy the user's length, tone, capitalization, and wording.`;

export const THREAD_PURPOSE_CLAUDE_MODEL = "claude-code/claude-haiku-5-5";
export const THREAD_PURPOSE_CODEX_MODEL = "codex/gpt-6-luna";
export const PROMPT_SUGGESTION_CLAUDE_ULTRA_MODEL =
  "claude-code/claude-sonnet-5-6";
export const PROMPT_SUGGESTION_ANTIGRAVITY_MODEL =
  "acp-antigravity/gemini-helium-low";

const sidebarOrganizationModeSchema = z.enum([
  "project",
  "chronological",
  "machine",
  "harness",
]);
export type SidebarOrganizationMode = z.infer<
  typeof sidebarOrganizationModeSchema
>;

const sidebarChronologicalSortSchema = z.enum([
  "updated",
  "created",
  "alpha",
  "none",
]);
export type SidebarChronologicalSort = z.infer<
  typeof sidebarChronologicalSortSchema
>;

const sidebarSectionSortSchema = z.object({
  sort: z.enum(["manual", "updated", "created", "alpha"]),
  direction: z.enum(["ascending", "descending"]),
});
export type SidebarSectionSort = z.infer<typeof sidebarSectionSortSchema>;

const collapsibleSidebarSectionIdSchema = z.enum(["pinned", "threads"]);

const uiPreferenceStringSchema = z
  .string()
  .min(1)
  .max(UI_PREFERENCE_STRING_MAX_LENGTH);
const uiPreferenceStringListSchema = z
  .array(uiPreferenceStringSchema)
  .max(UI_PREFERENCE_LIST_MAX_LENGTH);

export const UI_PREFERENCE_KEYS = [
  "sidebar.organizationMode",
  "sidebar.chronologicalSort",
  "sidebar.sortDirection",
  "sidebar.sectionSorts",
  "sidebar.sectionOrder",
  "sidebar.autoLiftActiveProjects",
  "sidebar.manualSectionOrder",
  "sidebar.machineSectionOrder",
  "sidebar.harnessSectionOrder",
  "sidebar.collapsedSections",
  "sidebar.collapsedProjects",
  "sidebar.collapsedThreads",
  "sidebar.collapseChildThreads",
  "sidebar.expandedThreads",
  "sidebar.collapsedEnvironments",
  "sidebar.collapsedThreadSections",
  "sidebar.collapsedMachines",
  "sidebar.collapsedHarnesses",
  "sidebar.footerOrder",
  "sidebar.hiddenFooterItems",
  "sidebar.pluginPanelOrder",
  "sidebar.visiblePluginPanels",
  "sidebar.navigationProvider",
  "sidebar.threadListProvider",
  "threadNaming.model",
  "threadNaming.rules",
  "threadNaming.renameSensitivity",
  "threadPurpose.enabled",
  "threadPurpose.showInSidebar",
  "threadPurpose.model",
  "threadPurpose.reasoningEffort",
  "promptSuggestions.enabled",
  "promptSuggestions.model",
  "promptSuggestions.prompt",
  "skillSuggestions.enabled",
  "projectNudge.enabled",
  "projectNudge.confidence",
  "deepSeekOffer.shownAt",
  "search.smart",
  "appearance.theme",
  "appearance.showSubagentBar",
  "defaults.startingMachine",
  "defaults.showUltraEfforts",
] as const;
export type UiPreferenceKey = (typeof UI_PREFERENCE_KEYS)[number];
const uiPreferenceKeySchema = z.enum(UI_PREFERENCE_KEYS);

export function isUiPreferenceKey(value: string): value is UiPreferenceKey {
  return uiPreferenceKeySchema.safeParse(value).success;
}

interface UiPreferenceDefinition<Schema extends z.ZodTypeAny = z.ZodTypeAny> {
  schema: Schema;
  defaultValue: z.infer<Schema>;
  description: string;
}

function defineUiPreference<Schema extends z.ZodTypeAny>(
  schema: Schema,
  defaultValue: z.infer<Schema>,
  description: string,
): UiPreferenceDefinition<Schema> {
  return { schema, defaultValue, description };
}

export const uiPreferenceDefinitions = {
  "sidebar.organizationMode": defineUiPreference(
    sidebarOrganizationModeSchema,
    "project",
    "How the sidebar groups threads: by project, Custom (chronological), by machine, or by harness. Defaults to By project when unset.",
  ),
  "sidebar.chronologicalSort": defineUiPreference(
    sidebarChronologicalSortSchema,
    "updated",
    "Sort order for the chronological sidebar organization.",
  ),
  "sidebar.sortDirection": defineUiPreference(
    z.enum(["default", "ascending", "descending"]),
    "default",
    "Sidebar thread sort direction; default preserves the selected field's original direction.",
  ),
  "sidebar.sectionSorts": defineUiPreference(
    z.record(uiPreferenceStringSchema, sidebarSectionSortSchema),
    {},
    "Sort per sidebar section id. Sections without an entry use sidebar.chronologicalSort. Pinned also allows manual drag order.",
  ),
  "sidebar.sectionOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    ["pinned", "projects", "threads"],
    "Top-level section order when the sidebar is organized by project.",
  ),
  "sidebar.autoLiftActiveProjects": defineUiPreference(
    z.boolean(),
    false,
    "In By project view, move a project to the top when you start a thread or send a message in it.",
  ),
  "sidebar.manualSectionOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    ["pinned", "sections", "threads"],
    "Top-level section order when the sidebar is organized chronologically.",
  ),
  "sidebar.machineSectionOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    ["pinned", "machines", "threads"],
    "Top-level section order when the sidebar is organized by machine.",
  ),
  "sidebar.harnessSectionOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    ["pinned", "harnesses", "threads"],
    "Top-level section order when the sidebar is organized by harness.",
  ),
  "sidebar.collapsedSections": defineUiPreference(
    z
      .array(collapsibleSidebarSectionIdSchema)
      .max(UI_PREFERENCE_LIST_MAX_LENGTH),
    [],
    "Built-in sidebar sections that are collapsed.",
  ),
  "sidebar.collapsedProjects": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Project ids whose sidebar rows are collapsed.",
  ),
  "sidebar.collapsedThreads": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Thread ids whose child threads are collapsed in the sidebar.",
  ),
  "sidebar.collapseChildThreads": defineUiPreference(
    z.boolean(),
    false,
    "Show threads with child threads (subagents) collapsed in the sidebar until you expand them. Off uses sidebar.collapsedThreads; on uses sidebar.expandedThreads.",
  ),
  "sidebar.expandedThreads": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Thread ids whose child threads are expanded in the sidebar while sidebar.collapseChildThreads is on.",
  ),
  "sidebar.collapsedEnvironments": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Environment ids whose sidebar rows are collapsed.",
  ),
  "sidebar.collapsedThreadSections": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Thread section ids that are collapsed in the sidebar.",
  ),
  "sidebar.collapsedMachines": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Machine ids whose sidebar rows are collapsed.",
  ),
  "sidebar.collapsedHarnesses": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Harness provider ids whose sidebar rows are collapsed.",
  ),
  "sidebar.footerOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Order of built-in and plugin sidebar footer actions.",
  ),
  "sidebar.hiddenFooterItems": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Sidebar footer actions moved into the More menu.",
  ),
  "sidebar.pluginPanelOrder": defineUiPreference(
    uiPreferenceStringListSchema,
    [],
    "Order of navigation entries in the sidebar navigation strip.",
  ),
  "sidebar.visiblePluginPanels": defineUiPreference(
    uiPreferenceStringListSchema.nullable(),
    null,
    "Navigation entries shown in the sidebar navigation strip; null shows every entry.",
  ),
  "sidebar.navigationProvider": defineUiPreference(
    uiPreferenceStringSchema,
    "__automatic__",
    "Plugin that renders the sidebar navigation, or __automatic__ / __builtin__.",
  ),
  "sidebar.threadListProvider": defineUiPreference(
    uiPreferenceStringSchema,
    "__automatic__",
    "Plugin that renders the sidebar thread list, or __automatic__ / __builtin__.",
  ),
  "threadNaming.model": defineUiPreference(
    uiPreferenceStringSchema.nullable(),
    null,
    "Model that names new threads after the first message, as provider/model; null is Automatic (the app's inference model). Naming falls back to the other harness.",
  ),
  "threadNaming.rules": defineUiPreference(
    z.string().trim().min(1).max(THREAD_NAMING_RULES_MAX_LENGTH),
    DEFAULT_THREAD_NAMING_RULES,
    "Rules and formatting the model follows when naming new threads.",
  ),
  "threadNaming.renameSensitivity": defineUiPreference(
    z.number().int().min(1).max(5),
    3,
    "Whether a vague generated title is renamed once after the first reply: 1 is off; Settings saves 3 (about 20% of threads) when on. Up to 5 renames about 45%.",
  ),
  "threadPurpose.enabled": defineUiPreference(
    z.boolean(),
    true,
    "Keep a short purpose and percent done on each thread, refreshed after every reply. Shown when hovering the thread title, or a sidebar thread for 1.5s (see threadPurpose.showInSidebar).",
  ),
  "promptSuggestions.enabled": defineUiPreference(
    z.boolean(),
    true,
    "After each reply, show the user's likely next prompt as faint text in the open thread's empty composer; Tab inserts it. Uses Sonnet 5.6 on Claude Ultra ($200), Haiku 5.5 on other Claude plans, GPT-6 Luna on Codex, or Gemini Helium on Antigravity, at low effort.",
  ),
  "promptSuggestions.model": defineUiPreference(
    uiPreferenceStringSchema.nullable(),
    null,
    "Model that predicts the user's next prompt, as provider/model; null is Automatic (Sonnet 5.6 on Claude Ultra, Haiku 5.5 on other Claude plans, GPT-6 Luna on Codex, or Gemini Helium on Antigravity).",
  ),
  "promptSuggestions.prompt": defineUiPreference(
    z.string().trim().min(1).max(THREAD_NAMING_RULES_MAX_LENGTH),
    DEFAULT_PROMPT_SUGGESTION_PROMPT,
    "The instructions the small model follows when predicting the user's next prompt.",
  ),
  "skillSuggestions.enabled": defineUiPreference(
    z.boolean(),
    true,
    "When a thread finishes a job the user keeps asking for by hand, offer to save it as a skill, on a card above the chat input. Uses Haiku 5.5 on Claude Code, else GPT-6 Luna on Codex, at low effort, at most once a day.",
  ),
  "threadPurpose.showInSidebar": defineUiPreference(
    z.boolean(),
    true,
    "Show the purpose card after hovering a sidebar thread for 1.5s. Off hides only the sidebar card; the thread title card stays.",
  ),
  "threadPurpose.model": defineUiPreference(
    uiPreferenceStringSchema.nullable(),
    null,
    "Model that writes thread purposes, as provider/model; null uses Haiku 5.5 on Claude Code, then GPT-6 Luna on Codex, and skips purposes when neither is signed in.",
  ),
  "threadPurpose.reasoningEffort": defineUiPreference(
    z.enum(["none", "low", "medium", "high"]),
    "medium",
    "Reasoning effort for the thread purpose model.",
  ),
  "projectNudge.enabled": defineUiPreference(
    z.boolean().nullable(),
    null,
    "While you type a new thread's prompt, suggest the right project when it looks like it belongs in another one. null is on for paid plans and off for Free.",
  ),
  "projectNudge.confidence": defineUiPreference(
    z.number().int().min(1).max(99),
    70,
    "How sure Jev must be, in percent (1–99), before the hint suggests another project. Lower shows it more often.",
  ),
  "deepSeekOffer.shownAt": defineUiPreference(
    z.number().int().min(0),
    0,
    "When the new-thread box last offered DeepSeek because a plan was mostly used, in Unix milliseconds. It waits 48 hours before the next offer. 0 is never.",
  ),
  "search.smart": defineUiPreference(
    z.boolean().nullable(),
    null,
    "Cmd+K search asks Jev to rank results, sending a short card for each open thread to the website. null is on for paid plans and off for Free.",
  ),
  "appearance.theme": defineUiPreference(
    z.enum(["light", "dark", "system"]),
    "system",
    "Light, dark, or system color mode for every Cloudroom window.",
  ),
  "appearance.showSubagentBar": defineUiPreference(
    z.boolean(),
    true,
    "Show the bar of subagents (child threads) under a thread's title.",
  ),
  "defaults.startingMachine": defineUiPreference(
    z.enum(["cloud", "local", "last"]),
    "last",
    "Where new threads start: last for Cloud, except a project where Local was picked in the last 24 hours, cloud for always Cloud, or local for always Local.",
  ),
  "defaults.showUltraEfforts": defineUiPreference(
    z.boolean(),
    false,
    "Show Claude Ultracode and Codex Ultra in the effort menu. A thread already on one keeps it visible.",
  ),
} as const satisfies Record<UiPreferenceKey, UiPreferenceDefinition>;

export type UiPreferenceValue<Key extends UiPreferenceKey> = z.infer<
  (typeof uiPreferenceDefinitions)[Key]["schema"]
>;
export type UiPreferenceValues = {
  [Key in UiPreferenceKey]: UiPreferenceValue<Key>;
};

export function getUiPreferenceDefault<Key extends UiPreferenceKey>(
  key: Key,
): UiPreferenceValue<Key> {
  return uiPreferenceDefinitions[key].defaultValue as UiPreferenceValue<Key>;
}

export const defaultUiPreferences: UiPreferenceValues = Object.fromEntries(
  UI_PREFERENCE_KEYS.map((key) => [key, getUiPreferenceDefault(key)]),
) as UiPreferenceValues;

export type UiPreferenceParseResult<Key extends UiPreferenceKey> =
  | { success: true; value: UiPreferenceValue<Key> }
  | { success: false; message: string };

export function parseUiPreferenceValue<Key extends UiPreferenceKey>(
  key: Key,
  value: unknown,
): UiPreferenceParseResult<Key> {
  const schema: z.ZodTypeAny = uiPreferenceDefinitions[key].schema;
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return { success: true, value: parsed.data as UiPreferenceValue<Key> };
  }
  return {
    success: false,
    message: parsed.error.issues.map((issue) => issue.message).join("; "),
  };
}

export function describeUiPreference(key: UiPreferenceKey): string {
  return uiPreferenceDefinitions[key].description;
}

export interface UiPreferenceEntry<
  Key extends UiPreferenceKey = UiPreferenceKey,
> {
  revision: number;
  value: UiPreferenceValue<Key>;
}

export type UiPreferenceEntries = {
  [Key in UiPreferenceKey]: UiPreferenceEntry<Key>;
};
