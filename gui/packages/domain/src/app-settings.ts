import { z } from "zod";
import { completedTurnDisplaySchema } from "./completed-turn-display.js";
import { isValidGitBranchName } from "./git-checkout.js";

export const MANAGED_BRANCH_PREFIX_MAX_LENGTH = 64;

export const DEFAULT_MANAGED_BRANCH_PREFIX = "room/";
export const NEVER_STOP_DEFAULT_MODEL = "cloudroom/deepseek-v4.1-flash-1214";

export const CODEX_CONTEXT_WINDOW_MIN = 100_000;
export const CODEX_CONTEXT_WINDOW_MAX = 872_000;
export const CODEX_CONTEXT_WINDOW_DEFAULT = 272_000;
export const CODEX_CONTEXT_WINDOW_USABLE_RATIO = 0.95;
/** Quick picks: the raw Codex window to save, and the usable size users see. */
export const CODEX_CONTEXT_WINDOW_PRESETS = [
  { raw: 500_000, label: "475k" },
  { raw: CODEX_CONTEXT_WINDOW_MAX, label: "828k" },
] as const;

export const codexContextWindowSchema = z
  .number()
  .int()
  .min(CODEX_CONTEXT_WINDOW_MIN)
  .max(CODEX_CONTEXT_WINDOW_MAX)
  .nullable();

export const managedBranchPrefixSchema = z
  .string()
  .max(MANAGED_BRANCH_PREFIX_MAX_LENGTH)
  .refine((prefix) => isValidGitBranchName(`${prefix}slug-thr_id`), {
    message: "Prefix must start a valid git branch name",
  });

export const appSettingsSchema = z
  .object({
    showKeyboardHints: z.boolean(),
    steerActiveThreadOnEnter: z.boolean(),
    showDiagnosticEvents: z.boolean(),
    defaultProviderId: z.string().min(1).nullable(),
    collapseFinishedTurns: z.boolean().default(true),
    streamerMode: z.boolean(),
    telemetryEnabled: z.boolean(),
    commandGuardEnabled: z.boolean().default(true),
    systemPromptEnabled: z.boolean().default(true),
    bugReportsEnabled: z.boolean().default(true),
    macCommandReviewEnabled: z.boolean().default(true),
    agentQuestionsEnabled: z.boolean().default(true),
    stripAiCoAuthorsEnabled: z.boolean().default(true),
    /** Automatically saves user-attached chat files to Cloud Storage on send. */
    autoSaveUploadsToCloud: z.boolean().default(false),
    cloudroomInferenceEnabled: z.boolean().default(true),
    /** Raw Codex CLI `model_context_window` override (100k–872k), or null for Codex's default. */
    codexContextWindow: codexContextWindowSchema.default(null),
    /** Automatically bridge threads to Cloudroom Agent when a subscription plan limit hits. */
    neverStopEnabled: z.boolean().default(false),
    /** Cloudroom Agent model used by Never Stop auto-failover. */
    neverStopModel: z.string().min(1).default(NEVER_STOP_DEFAULT_MODEL),
    /** Switch bridged threads back to their original agent once the plan limit resets. */
    neverStopAutoReturn: z.boolean().default(true),
    providerAutoUpdate: z.array(z.string().min(1)).default([]),
    hiddenProviderIds: z.array(z.string().min(1)).default([]),
    /** Harness order dragged in Settings → Harness. Empty: the default first, then the most used. */
    customProviderOrder: z.array(z.string().min(1)).default([]),
    managedBranchPrefix: managedBranchPrefixSchema,
    machineServerUrl: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return (
          ["http:", "https:"].includes(url.protocol) &&
          !url.username &&
          !url.password
        );
      })
      .nullable(),
    machineGitCredentialsEnabled: z.boolean(),
    defaultMachineAccess: z.string().min(1).nullable(),
  })
  .strict();
export type AppSettings = z.infer<typeof appSettingsSchema>;

export const defaultAppSettings: AppSettings = {
  showKeyboardHints: true,
  steerActiveThreadOnEnter: false,
  showDiagnosticEvents: false,
  defaultProviderId: null,
  collapseFinishedTurns: true,
  streamerMode: false,
  telemetryEnabled: true,
  commandGuardEnabled: true,
  systemPromptEnabled: true,
  bugReportsEnabled: true,
  macCommandReviewEnabled: true,
  agentQuestionsEnabled: true,
  stripAiCoAuthorsEnabled: true,
  autoSaveUploadsToCloud: false,
  cloudroomInferenceEnabled: true,
  codexContextWindow: null,
  neverStopEnabled: false,
  neverStopModel: NEVER_STOP_DEFAULT_MODEL,
  neverStopAutoReturn: true,
  providerAutoUpdate: [],
  hiddenProviderIds: [],
  customProviderOrder: [],
  managedBranchPrefix: DEFAULT_MANAGED_BRANCH_PREFIX,
  machineServerUrl: null,
  defaultMachineAccess: null,
  machineGitCredentialsEnabled: true,
};

export const appSettingsUpdateSchema = z.union([
  appSettingsSchema.extend({
    collapseFinishedTurns: z.boolean().optional(),
    commandGuardEnabled: z.boolean().optional(),
    systemPromptEnabled: z.boolean().optional(),
    bugReportsEnabled: z.boolean().optional(),
    macCommandReviewEnabled: z.boolean().optional(),
    agentQuestionsEnabled: z.boolean().optional(),
    stripAiCoAuthorsEnabled: z.boolean().optional(),
    autoSaveUploadsToCloud: z.boolean().optional(),
    cloudroomInferenceEnabled: z.boolean().optional(),
    codexContextWindow: codexContextWindowSchema.optional(),
    neverStopEnabled: z.boolean().optional(),
    neverStopModel: z.string().min(1).optional(),
    neverStopAutoReturn: z.boolean().optional(),
    providerAutoUpdate: z.array(z.string().min(1)).optional(),
    hiddenProviderIds: z.array(z.string().min(1)).optional(),
    customProviderOrder: z.array(z.string().min(1)).optional(),
    telemetryEnabled: z.boolean().optional(),
    showUnhandledProviderEvents: z.boolean().optional(),
    // Retired: replaced by collapseFinishedTurns. Older apps still send it.
    providerCompletedTurnDisplay: z
      .record(z.string().min(1), completedTurnDisplaySchema)
      .optional(),
    // Retired: harness order now follows usage. Older apps still send it.
    providerOrder: z.array(z.string()).optional(),
  }),
  appSettingsSchema.omit({ showDiagnosticEvents: true }).extend({
    collapseFinishedTurns: z.boolean().optional(),
    commandGuardEnabled: z.boolean().optional(),
    systemPromptEnabled: z.boolean().optional(),
    bugReportsEnabled: z.boolean().optional(),
    macCommandReviewEnabled: z.boolean().optional(),
    agentQuestionsEnabled: z.boolean().optional(),
    stripAiCoAuthorsEnabled: z.boolean().optional(),
    autoSaveUploadsToCloud: z.boolean().optional(),
    cloudroomInferenceEnabled: z.boolean().optional(),
    codexContextWindow: codexContextWindowSchema.optional(),
    neverStopEnabled: z.boolean().optional(),
    neverStopModel: z.string().min(1).optional(),
    neverStopAutoReturn: z.boolean().optional(),
    providerAutoUpdate: z.array(z.string().min(1)).optional(),
    hiddenProviderIds: z.array(z.string().min(1)).optional(),
    customProviderOrder: z.array(z.string().min(1)).optional(),
    telemetryEnabled: z.boolean().optional(),
    showUnhandledProviderEvents: z.boolean(),
    providerCompletedTurnDisplay: z
      .record(z.string().min(1), completedTurnDisplaySchema)
      .optional(),
    providerOrder: z.array(z.string()).optional(),
  }),
]);
export type AppSettingsUpdate = z.infer<typeof appSettingsUpdateSchema>;
