import { z } from "zod";
import {
  defaultResolvedCodeTheme,
  resolvedCodeThemeSchema,
} from "./code-colors.js";
import { isValidGitBranchName } from "./git-state.js";
import { NEVER_STOP_DEFAULT_MODEL, currentModel } from "./latest-models.js";
import { flag, nonEmpty, num, positive, text } from "./shapes.js";
import { completedTurnDisplaySchema } from "./thread-basics.js";

export const FAVICON_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
] as const;
export const faviconColorPreferenceSchema = z.enum([
  "default",
  ...FAVICON_COLORS,
]);
export type FaviconColorPreference = z.infer<
  typeof faviconColorPreferenceSchema
>;
export type FaviconColor = Exclude<FaviconColorPreference, "default">;
export const defaultFaviconColor: FaviconColorPreference = "default";

export const MANAGED_BRANCH_PREFIX_MAX_LENGTH = 64;
export const DEFAULT_MANAGED_BRANCH_PREFIX = "room/";

export const CODEX_CONTEXT_WINDOW_MIN = 100_000;
export const CODEX_CONTEXT_WINDOW_MAX = 872_000;
export const CODEX_CONTEXT_WINDOW_DEFAULT = 272_000;
export const CODEX_CONTEXT_WINDOW_USABLE_RATIO = 0.95;
/** The window to save, and the usable size users see. */
export const CODEX_CONTEXT_WINDOW_PRESETS = [
  { raw: 500_000, label: "475k" },
  { raw: CODEX_CONTEXT_WINDOW_MAX, label: "828k" },
] as const;

export const managedBranchPrefixSchema = text
  .max(MANAGED_BRANCH_PREFIX_MAX_LENGTH)
  .refine(
    (start) => isValidGitBranchName(`${start}slug-thr_id`),
    "Prefix must start a valid git branch name",
  );

const httpUrl = z.url({ abort: true }).refine((value) => {
  const { protocol, username, password } = new URL(value);
  return /^https?:$/.test(protocol) && !username && !password;
});

/** A name Intl and cron both know, like Asia/Bangkok. Not an offset like +07:00, which cron refuses. */
const timeZone = text.refine((name) => {
  try {
    return /^[A-Za-z]/.test(name) && Boolean(Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
}, "Use a time zone name like Europe/Warsaw");

const codexContextWindow = num
  .int()
  .min(CODEX_CONTEXT_WINDOW_MIN)
  .max(CODEX_CONTEXT_WINDOW_MAX)
  .nullable();

export const appSettingsSchema = z.strictObject({
  showKeyboardHints: flag,
  steerActiveThreadOnEnter: flag,
  showDiagnosticEvents: flag,
  defaultProviderId: nonEmpty.nullable(),
  collapseFinishedTurns: flag.default(true),
  /** Keeps the agent's latest thought open while Uncensored or Cloudroom works. */
  showThinking: flag.default(true),
  streamerMode: flag,
  telemetryEnabled: flag,
  commandGuardEnabled: flag.default(true),
  systemPromptEnabled: flag.default(true),
  bugReportsEnabled: flag.default(true),
  macCommandReviewEnabled: flag.default(true),
  agentQuestionsEnabled: flag.default(true),
  stripAiCoAuthorsEnabled: flag.default(true),
  /** Saves files attached in chat to Cloud Storage on send. */
  autoSaveUploadsToCloud: flag.default(false),
  cloudroomInferenceEnabled: flag.default(true),
  /** Uses less memory, CPU and graphics on this computer (docs/scopes/lite-mode.md). */
  liteMode: flag.default(false),
  /** Agents write times in it, and loops on "My time" move with it. Null: this computer's. */
  timeZone: timeZone.nullable().default(null),
  /** Overrides Codex's `model_context_window`. Null: Codex's default. */
  codexContextWindow: codexContextWindow.default(null),
  /** Moves threads to Cloudroom Agent when a plan limit hits. */
  neverStopEnabled: flag.default(false),
  neverStopModel: nonEmpty.transform(currentModel).default(NEVER_STOP_DEFAULT_MODEL),
  /** Moves them back once the limit resets. */
  neverStopAutoReturn: flag.default(true),
  /** Lets Cloudroom Agent answer when the first message to another agent fails. */
  firstMessageFallback: flag.default(true),
  providerAutoUpdate: z.array(nonEmpty).default([]),
  hiddenProviderIds: z.array(nonEmpty).default([]),
  /** Empty: the default first, then the most used. */
  customProviderOrder: z.array(nonEmpty).default([]),
  managedBranchPrefix: managedBranchPrefixSchema,
  machineServerUrl: httpUrl.nullable(),
  machineGitCredentialsEnabled: flag,
  defaultMachineAccess: nonEmpty.nullable(),
});
export type AppSettings = z.infer<typeof appSettingsSchema>;

/** The schema fills in the other defaults. */
export const defaultAppSettings: AppSettings = {
  ...appSettingsSchema.omit({ machineGitCredentialsEnabled: true }).parse({
    showKeyboardHints: true,
    steerActiveThreadOnEnter: false,
    showDiagnosticEvents: false,
    defaultProviderId: null,
    streamerMode: false,
    telemetryEnabled: true,
    managedBranchPrefix: DEFAULT_MANAGED_BRANCH_PREFIX,
    machineServerUrl: null,
    defaultMachineAccess: null,
  }),
  // Kept out above only to stay the last key in the output.
  machineGitCredentialsEnabled: true,
};

type WithoutDefaults<Shape> = {
  [Key in keyof Shape]: Shape[Key] extends z.ZodDefault<infer Field>
    ? z.ZodOptional<Field>
    : Shape[Key];
};
/** An update must not reset what it leaves out. */
const updateShape = Object.fromEntries(
  Object.entries(appSettingsSchema.shape).map(([key, field]) => [
    key,
    field instanceof z.ZodDefault ? field.unwrap().optional() : field,
  ]),
) as WithoutDefaults<typeof appSettingsSchema.shape>;

const updateSchema = z.strictObject({
  ...updateShape,
  telemetryEnabled: flag.optional(),
  // Retired, but older apps still send these.
  showUnhandledProviderEvents: flag.optional(),
  providerCompletedTurnDisplay: z
    .record(nonEmpty, completedTurnDisplaySchema)
    .optional(),
  providerOrder: z.array(text).optional(),
});

export const appSettingsUpdateSchema = z.union([
  updateSchema,
  updateSchema
    .omit({ showDiagnosticEvents: true })
    .extend({ showUnhandledProviderEvents: flag }),
]);
export type AppSettingsUpdate = z.infer<typeof appSettingsUpdateSchema>;

const THEME_DESCRIPTIONS = {
  default: "The standard Cloudroom look",
  nord: "Cool, muted arctic blues",
  dracula: "Dark, high-contrast purple and pink",
  solarized: "Balanced light and dark (Schoonover palette)",
  gruvbox: "Warm retro earth tones",
  catppuccin: "Soothing pastel — Latte light, Mocha dark",
};
export type BuiltInThemeId = keyof typeof THEME_DESCRIPTIONS;
export const BUILTIN_THEME_IDS = Object.keys(
  THEME_DESCRIPTIONS,
) as BuiltInThemeId[];

export const builtInThemes: readonly {
  id: BuiltInThemeId;
  name: string;
  description: string;
}[] = BUILTIN_THEME_IDS.map((id) => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  description: THEME_DESCRIPTIONS[id],
}));

export function isBuiltInThemeId(id: string): id is BuiltInThemeId {
  return Object.hasOwn(THEME_DESCRIPTIONS, id);
}

export const formatPluginThemeId = (pluginId: string, themeId: string) =>
  `plugin:${pluginId}:${themeId}`;

export const CUSTOM_THEME_CSS_MAX_LENGTH = 256_000;
const CUSTOM_THEME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export const customThemeNameSchema = nonEmpty
  .max(64)
  .regex(
    CUSTOM_THEME_NAME,
    "Custom theme names may use letters, digits, '.', '_', and '-' and cannot start with '.'",
  )
  .refine((name) => !/^\.\.?$/.test(name), "Invalid custom theme name")
  .refine(
    (id) => !isBuiltInThemeId(id),
    "Custom theme name collides with a built-in palette id",
  );

export const appThemeSelectionSchema = z.object({
  themeId: nonEmpty,
  faviconColor: faviconColorPreferenceSchema,
});
export type AppThemeSelection = z.infer<typeof appThemeSelectionSchema>;

export const appThemeSchema = z.object({
  themeId: nonEmpty,
  customCss: text.max(CUSTOM_THEME_CSS_MAX_LENGTH).nullable(),
  faviconColor: faviconColorPreferenceSchema,
  resolvedCodeTheme: resolvedCodeThemeSchema.default(defaultResolvedCodeTheme),
});
export type AppTheme = z.infer<typeof appThemeSchema>;

export const defaultAppTheme: AppTheme = {
  themeId: "default",
  customCss: null,
  faviconColor: defaultFaviconColor,
  resolvedCodeTheme: defaultResolvedCodeTheme,
};

export const pluginThemeMetaSchema = z.object({
  id: nonEmpty,
  pluginId: nonEmpty,
  name: nonEmpty,
  description: text.nullable(),
});
export type PluginThemeMeta = z.infer<typeof pluginThemeMetaSchema>;

export const experimentKeys = [
  "changelogPreview",
  "hideLaptopHints",
  "mobileApp",
  "multiMachinePicker",
  "sidebarProgressiveDisclosure",
  "timelineWindowing",
] as const;
export const experimentKeySchema = z.enum(experimentKeys);
export type Experiments = Record<z.infer<typeof experimentKeySchema>, boolean>;

export const defaultExperiments: Experiments = {
  changelogPreview: false,
  hideLaptopHints: false,
  mobileApp: false,
  multiMachinePicker: false,
  sidebarProgressiveDisclosure: false,
  timelineWindowing: true,
};

/** Drops keys of experiments that ended. */
export const experimentChangesSchema = z
  .record(text, flag)
  .transform((changes): Partial<Experiments> =>
    Object.fromEntries(
      experimentKeys.flatMap((key) =>
        key in changes ? [[key, changes[key]]] : [],
      ),
    ),
  );
export const experimentsSchema = experimentChangesSchema.transform(
  (changes): Experiments => ({ ...defaultExperiments, ...changes }),
);

export const featureFlagsSchema = z.object({
  placeholder: flag,
  timelineWindowEventBudget: positive,
});
export type FeatureFlags = z.infer<typeof featureFlagsSchema>;
export const defaultFeatureFlags: FeatureFlags = {
  placeholder: false,
  timelineWindowEventBudget: 1500,
};
