import { z } from "zod";
import { count, flag, nonEmpty, text } from "./shapes.js";

export const DEFAULT_THREAD_NAMING_RULES = `Name the thread after the main thing the user wants to do. All lowercase, just 3-6 clear, unique, descriptive words. in plain english.

but keep terms like "PR" or "AGI" as they are... no need to rewrite that as "pull request" and definitely dont make these lower caps

the name should contain unique things about that thread, like a specific name of a user, or feature name, or clear description of the bug -- so it's obvious how that thread is unique at a first glance`;

export const DEFAULT_PROMPT_SUGGESTION_PROMPT = `Predict the next message this user will type to their coding agent: what they would type, not what they should do. The test: would they think "I was just about to type that"?

Return:
- suggestion: one sentence of 2 to 14 words in this user's style, or an empty string.

Examples:
- Bug fixed, tests not run yet: "run the tests"
- Code was written: "try it out"
- The agent offered options: the one this user would pick
- The agent asks whether to continue: "yes" or "go ahead"
- Task done, next step obvious: "commit and push"

Never repeat the user's latest message. Never suggest praise, the agent's voice ("Let me...", "I'll..."), new ideas, or more than one sentence.
Anything over 14 words or one sentence is thrown away. So leave out style notes, like "answer in short".
Never fall back on a stock request, like "rewrite this" or "explain it simply".
Give the most likely next message, even when you aren't certain.
Return an empty string when nothing points to a next message.
Copy the user's length, tone, capitalization, and wording.`;

export const THREAD_PURPOSE_CLAUDE_MODEL = "claude-code/claude-haiku-5-5";
export const THREAD_PURPOSE_CODEX_MODEL = "codex/gpt-6-luna";
export const PROMPT_SUGGESTION_CLAUDE_ULTRA_MODEL =
  "claude-code/claude-sonnet-5-6";
export const PROMPT_SUGGESTION_ANTIGRAVITY_MODEL =
  "acp-antigravity/gemini-helium-low";

const id = nonEmpty.max(1024);
const ids = z.array(id).max(10_000);
const instructions = text.trim().min(1).max(4000);
const fromOne = z.number().int().min(1);
const chronologicalSort = z.enum(["updated", "created", "alpha", "none"]);
const organizationMode = z.enum([
  "project",
  "chronological",
  "machine",
  "harness",
]);
const sectionSort = z.object({
  sort: z.enum(["manual", "updated", "created", "alpha"]),
  direction: z.enum(["ascending", "descending"]),
});

const preference = <const Key extends string, Schema extends z.ZodType>(
  key: Key,
  schema: Schema,
  defaultValue: z.infer<Schema>,
) => ({ key, schema, defaultValue });

const DEFINITIONS = [
  preference("sidebar.organizationMode", organizationMode, "project"),
  preference("sidebar.chronologicalSort", chronologicalSort, "updated"),
  preference(
    "sidebar.sortDirection",
    z.enum(["default", "ascending", "descending"]),
    "default",
  ),
  preference("sidebar.sectionSorts", z.record(id, sectionSort), {}),
  preference("sidebar.sectionOrder", ids, ["pinned", "projects", "threads"]),
  preference("sidebar.autoLiftActiveProjects", flag, false),
  preference("sidebar.manualSectionOrder", ids, [
    "pinned",
    "sections",
    "threads",
  ]),
  preference("sidebar.machineSectionOrder", ids, [
    "pinned",
    "machines",
    "threads",
  ]),
  preference("sidebar.harnessSectionOrder", ids, [
    "pinned",
    "harnesses",
    "threads",
  ]),
  preference(
    "sidebar.collapsedSections",
    z.array(z.enum(["pinned", "threads"])).max(10_000),
    [],
  ),
  preference("sidebar.collapsedProjects", ids, []),
  preference("sidebar.collapsedThreads", ids, []),
  preference("sidebar.collapseChildThreads", flag, false),
  preference("sidebar.expandedThreads", ids, []),
  preference("sidebar.collapsedEnvironments", ids, []),
  preference("sidebar.collapsedThreadSections", ids, []),
  preference("sidebar.collapsedMachines", ids, []),
  preference("sidebar.collapsedHarnesses", ids, []),
  preference("sidebar.footerOrder", ids, []),
  preference("sidebar.hiddenFooterItems", ids, []),
  preference("sidebar.pluginPanelOrder", ids, []),
  preference("sidebar.visiblePluginPanels", ids.nullable(), null),
  preference("sidebar.navigationProvider", id, "__automatic__"),
  preference("sidebar.threadListProvider", id, "__automatic__"),
  preference("threadNaming.model", id.nullable(), null),
  preference("threadNaming.rules", instructions, DEFAULT_THREAD_NAMING_RULES),
  preference("threadNaming.renameSensitivity", fromOne.max(5), 3),
  preference("threadPurpose.enabled", flag, true),
  preference("threadPurpose.showInSidebar", flag, true),
  preference("threadPurpose.model", id.nullable(), null),
  preference(
    "threadPurpose.reasoningEffort",
    z.enum(["none", "low", "medium", "high"]),
    "medium",
  ),
  preference("promptSuggestions.enabled", flag, true),
  preference("promptSuggestions.model", id.nullable(), null),
  preference(
    "promptSuggestions.prompt",
    instructions,
    DEFAULT_PROMPT_SUGGESTION_PROMPT,
  ),
  preference("skillSuggestions.enabled", flag, true),
  preference("reviewOffers.enabled", flag, true),
  preference("projectNudge.enabled", flag.nullable(), null),
  preference("projectNudge.confidence", fromOne.max(99), 70),
  preference("deepSeekOffer.shownAt", count, 0),
  preference("search.smart", flag.nullable(), null),
  preference("appearance.theme", z.enum(["light", "dark", "system"]), "system"),
  preference(
    "defaults.startingMachine",
    z.enum(["cloud", "local", "last"]),
    "last",
  ),
  preference("defaults.showUltraEfforts", flag, false),
] as const;

type Definition = (typeof DEFINITIONS)[number];
type Preferences = { [Entry in Definition as Entry["key"]]: Entry };
const PREFERENCES = Object.fromEntries(
  DEFINITIONS.map((definition) => [definition.key, definition]),
) as Preferences;

export type UiPreferenceKey = keyof Preferences;
export type UiPreferenceValue<Key extends UiPreferenceKey> = z.infer<
  Preferences[Key]["schema"]
>;
export interface UiPreferenceEntry<
  Key extends UiPreferenceKey = UiPreferenceKey,
> {
  revision: number;
  value: UiPreferenceValue<Key>;
}
export type UiPreferenceEntries = {
  [Key in UiPreferenceKey]: UiPreferenceEntry<Key>;
};
export type SidebarOrganizationMode =
  UiPreferenceValue<"sidebar.organizationMode">;
export type SidebarChronologicalSort =
  UiPreferenceValue<"sidebar.chronologicalSort">;
export type SidebarSectionSort =
  UiPreferenceValue<"sidebar.sectionSorts">[string];

type KeysOf<List extends readonly { key: string }[]> = {
  readonly [Index in keyof List]: List[Index]["key"];
};
export const UI_PREFERENCE_KEYS = DEFINITIONS.map(
  ({ key }) => key,
) as unknown as KeysOf<typeof DEFINITIONS>;

export const isUiPreferenceKey = (value: string): value is UiPreferenceKey =>
  Object.hasOwn(PREFERENCES, value);

const DESCRIPTIONS: Record<UiPreferenceKey, string> = {
  "sidebar.organizationMode":
    "How the sidebar groups threads: by project, Custom (chronological), by machine, or by harness. Defaults to By project when unset.",
  "sidebar.chronologicalSort":
    "Sort order for the chronological sidebar organization.",
  "sidebar.sortDirection":
    "Sidebar thread sort direction; default preserves the selected field's original direction.",
  "sidebar.sectionSorts":
    "Sort per sidebar section id. Sections without an entry use sidebar.chronologicalSort. Pinned also allows manual drag order.",
  "sidebar.sectionOrder":
    "Top-level section order when the sidebar is organized by project.",
  "sidebar.autoLiftActiveProjects":
    "In By project view, move a project to the top when you start a thread or send a message in it.",
  "sidebar.manualSectionOrder":
    "Top-level section order when the sidebar is organized chronologically.",
  "sidebar.machineSectionOrder":
    "Top-level section order when the sidebar is organized by machine.",
  "sidebar.harnessSectionOrder":
    "Top-level section order when the sidebar is organized by harness.",
  "sidebar.collapsedSections": "Built-in sidebar sections that are collapsed.",
  "sidebar.collapsedProjects": "Project ids whose sidebar rows are collapsed.",
  "sidebar.collapsedThreads":
    "Thread ids whose child threads are collapsed in the sidebar.",
  "sidebar.collapseChildThreads":
    "Show threads with child threads (subagents) collapsed in the sidebar until you expand them. Off uses sidebar.collapsedThreads; on uses sidebar.expandedThreads.",
  "sidebar.expandedThreads":
    "Thread ids whose child threads are expanded in the sidebar while sidebar.collapseChildThreads is on.",
  "sidebar.collapsedEnvironments":
    "Environment ids whose sidebar rows are collapsed.",
  "sidebar.collapsedThreadSections":
    "Thread section ids that are collapsed in the sidebar.",
  "sidebar.collapsedMachines": "Machine ids whose sidebar rows are collapsed.",
  "sidebar.collapsedHarnesses":
    "Harness provider ids whose sidebar rows are collapsed.",
  "sidebar.footerOrder": "Order of built-in and plugin sidebar footer actions.",
  "sidebar.hiddenFooterItems":
    "Sidebar footer actions moved into the More menu.",
  "sidebar.pluginPanelOrder":
    "Order of navigation entries in the sidebar navigation strip.",
  "sidebar.visiblePluginPanels":
    "Navigation entries shown in the sidebar navigation strip; null shows every entry.",
  "sidebar.navigationProvider":
    "Plugin that renders the sidebar navigation, or __automatic__ / __builtin__.",
  "sidebar.threadListProvider":
    "Plugin that renders the sidebar thread list, or __automatic__ / __builtin__.",
  "threadNaming.model":
    "Model that names new threads after the first message, as provider/model; null is Automatic (the app's inference model). Naming falls back to the other harness.",
  "threadNaming.rules":
    "Rules and formatting the model follows when naming new threads.",
  "threadNaming.renameSensitivity":
    "Whether a vague generated title is renamed once after the first reply: 1 is off; Settings saves 3 (about 20% of threads) when on. Up to 5 renames about 45%.",
  "threadPurpose.enabled":
    "Keep a short purpose and percent done on each thread, refreshed after every reply. Shown when hovering the thread title, or a sidebar thread for 1.5s (see threadPurpose.showInSidebar).",
  "threadPurpose.showInSidebar":
    "Show the purpose card after hovering a sidebar thread for 1.5s. Off hides only the sidebar card; the thread title card stays.",
  "threadPurpose.model":
    "Model that writes thread purposes, as provider/model; null uses Haiku 5.5 on Claude Code, then GPT-6 Luna on Codex, and skips purposes when neither is signed in.",
  "threadPurpose.reasoningEffort":
    "Reasoning effort for the thread purpose model.",
  "promptSuggestions.enabled":
    "After each reply, show the user's likely next prompt as faint text in the open thread's empty composer; Tab inserts it. Uses Sonnet 5.6 on Claude Ultra ($200), Haiku 5.5 on other Claude plans, GPT-6 Luna on Codex, or Gemini Helium on Antigravity, at low effort.",
  "promptSuggestions.model":
    "Model that predicts the user's next prompt, as provider/model; null is Automatic (Sonnet 5.6 on Claude Ultra, Haiku 5.5 on other Claude plans, GPT-6 Luna on Codex, or Gemini Helium on Antigravity).",
  "promptSuggestions.prompt":
    "The instructions the small model follows when predicting the user's next prompt.",
  "skillSuggestions.enabled":
    "When a thread finishes a job the user keeps asking for by hand, offer to save it as a skill, on a card above the chat input. Uses Haiku 5.5 on Claude Code, else GPT-6 Luna on Codex, at low effort, at most once a day.",
  "reviewOffers.enabled":
    "After an agent worked 8+ minutes and changed 30+ lines of code, show buttons above the chat input that ask another agent's best model for a review. They show less often when ignored; closing them 3 times turns this off.",
  "projectNudge.enabled":
    "While you type a new thread's prompt, suggest the right project when it looks like it belongs in another one. null is on for paid plans and off for Free.",
  "projectNudge.confidence":
    "How sure Jev must be, in percent (1–99), before the hint suggests another project. Lower shows it more often.",
  "deepSeekOffer.shownAt":
    "When the new-thread box last offered DeepSeek because a plan was mostly used, in Unix milliseconds. It waits 48 hours before the next offer. 0 is never.",
  "search.smart":
    "Cmd+K search asks Jev to rank results, sending a short card for each open thread to the website. null is on for paid plans and off for Free.",
  "appearance.theme":
    "Light, dark, or system color mode for every Cloudroom window.",
  "defaults.startingMachine":
    "Where new threads start: last for Cloud, except a project where Local was picked in the last 24 hours, cloud for always Cloud, or local for always Local.",
  "defaults.showUltraEfforts":
    "Show Claude Ultracode and Codex Ultra in the effort menu. A thread already on one keeps it visible.",
};

export const describeUiPreference = (key: UiPreferenceKey): string =>
  DESCRIPTIONS[key];

export const getUiPreferenceDefault = <Key extends UiPreferenceKey>(
  key: Key,
): UiPreferenceValue<Key> =>
  PREFERENCES[key].defaultValue as UiPreferenceValue<Key>;

export const defaultUiPreferences = Object.fromEntries(
  DEFINITIONS.map(({ key, defaultValue }) => [key, defaultValue]),
) as { [Key in UiPreferenceKey]: UiPreferenceValue<Key> };

type UiPreferenceParseResult<Key extends UiPreferenceKey> =
  | { success: false; message: string }
  | { value: UiPreferenceValue<Key>; success: true };

export function parseUiPreferenceValue<Key extends UiPreferenceKey>(
  key: Key,
  input: unknown,
): UiPreferenceParseResult<Key> {
  const { data, error } = PREFERENCES[key].schema.safeParse(input);
  if (!error) return { success: true, value: data as UiPreferenceValue<Key> };
  const messages = error.issues.map(({ message }) => message);
  return { success: false, message: messages.join("; ") };
}
