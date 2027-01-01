import {
  appDefaultKeybindingsSchema,
  type AppKeybindingOverrides,
  appKeybindingOverridesSchema,
  appKeybindingsSchema,
  type AppSettings,
  appSettingsSchema,
  appSettingsUpdateSchema,
  type AppTheme,
  appThemeSchema,
  appThemeSelectionSchema,
  availableModelSchema,
  type CompletedTurnDisplay,
  completedTurnDisplaySchema,
  experimentChangesSchema,
  type Experiments,
  experimentsSchema,
  featureFlagsSchema,
  hostPlatformSchema,
  type JsonValue,
  jsonValueSchema,
  permissionModeSchema,
  pluginThemeMetaSchema,
  type ProviderInfo,
  providerInfoSchema,
  type UiPreferenceEntries,
  type UiPreferenceKey,
  type UiPreferenceValue,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, num, text } from "@cloudroom/domain/shapes";
import { z } from "zod";
import { rejectMultipleWorkspaceSelectors } from "./shared.js";
import { del, get, post, put } from "@cloudroom/host-daemon-contract/routes";
import type { ApiError } from "./errors.js";
import type {
  ProviderHealth,
  ProviderUsageResponse,
} from "@cloudroom/host-daemon-contract";

export {
  providerInfoSchema as systemProviderInfoSchema,
  type ProviderInfo as SystemProviderInfo,
} from "@cloudroom/domain";

const nums = z.array(num);
const texts = z.array(text);
const nonEmptyOrNull = nonEmpty.nullable();
const jsonOrNull = jsonValueSchema.nullable();

export const machineEnvironmentNameSchema = text
  .regex(/^[A-Z_][A-Z0-9_]*$/u)
  .max(128);

const environmentValue = text
  .max(65_536)
  .refine(
    (value) => !/\0/u.test(value),
    "Environment values cannot contain NUL",
  );

export const machineEnvironmentSetSchema = z.strictObject({
  name: machineEnvironmentNameSchema,
  value: environmentValue,
  note: text.max(1024).nullable().default(null),
});
export type MachineEnvironmentSet = z.infer<typeof machineEnvironmentSetSchema>;

const machineEnvironmentReplaceSchema = z
  .strictObject({
    variables: z.array(
      machineEnvironmentSetSchema.extend({
        value: environmentValue.nullable(),
      }),
    ),
  })
  .superRefine((request, context) => {
    const names = request.variables.map(({ name }) => name);
    names.forEach((name, index) => {
      if (names.indexOf(name) === index) return;
      context.addIssue({
        code: "custom",
        path: ["variables", index, "name"],
        message: "Machine environment variable names must be unique",
      });
    });
  });
export type MachineEnvironmentReplace = z.infer<
  typeof machineEnvironmentReplaceSchema
>;

export type MachineEnvironmentVariable = {
  name: string;
  value: null;
  secret: true;
  note: string | null;
};
export type MachineEnvironmentList = {
  builtInGit: {
    status: "logged in" | "not logged in" | "overridden" | "disabled";
    statusMessage: string;
  };
  variables: MachineEnvironmentVariable[];
};

const modelLoadErrorCode = z.enum([
  "provider_unavailable",
  "missing_executable",
  "auth_required",
  "timeout",
  "failed",
]);

export const piSetupEventSchema = z.strictObject({
  step: z.enum(["login", "models"]),
  outcome: z.enum([
    "started",
    "start_failed",
    "exit_failed",
    "cancelled",
    "ready",
    "empty",
    "host_unavailable",
    "unsupported_version",
    "check_failed",
    ...modelLoadErrorCode.options,
  ]),
});
export type PiSetupEvent = z.infer<typeof piSetupEventSchema>;

export const systemExecutionOptionsResponseSchema = z.object({
  providers: z.array(providerInfoSchema),
  permissionCeiling: permissionModeSchema,
  models: z.array(availableModelSchema),
  selectedOnlyModels: z.array(availableModelSchema),
  modelLoadError: z
    .object({
      providerId: nonEmpty,
      code: modelLoadErrorCode,
      canRestart: flag.optional(),
      /** The agent's own update steps when its CLI looks out of date (#3177). */
      updateHint: nonEmpty.optional(),
      /** The host's scrubbed error when the CLI failed to start or list (#3519). */
      detail: nonEmpty.optional(),
      /** Nothing listed because the machine was away: say to reconnect or resume it, not that the CLI failed (#3519). */
      hostUnavailable: z.enum(["suspended", "disconnected"]).optional(),
    })
    .nullable(),
});
export type SystemExecutionOptionsResponse = z.infer<
  typeof systemExecutionOptionsResponseSchema
>;
export type SystemExecutionOptionsModelLoadError = NonNullable<
  SystemExecutionOptionsResponse["modelLoadError"]
>;
export type SystemExecutionOptionsModelLoadErrorCode =
  SystemExecutionOptionsModelLoadError["code"];

const optionalId = nonEmpty.optional();
const systemInstallableProvidersQuerySchema = z
  .object({ hostId: optionalId, environmentId: optionalId })
  .superRefine(rejectMultipleWorkspaceSelectors);
export type SystemInstallableProvidersQuery = z.infer<
  typeof systemInstallableProvidersQuerySchema
>;
const workspaceQuery = systemInstallableProvidersQuerySchema;

const systemProvidersQuerySchema = workspaceQuery.safeExtend({
  capability: z.enum(["usage"]).optional(),
  /** Returns just that registered provider, without checking any host. */
  providerId: optionalId,
});
export type SystemProvidersQuery = z.infer<typeof systemProvidersQuerySchema>;
const systemProviderStatesQuerySchema = workspaceQuery.safeExtend({
  /** Checks just that provider, never waiting on the others. */
  providerId: optionalId,
});
export type SystemProviderStatesQuery = z.infer<
  typeof systemProviderStatesQuerySchema
>;
const systemExecutionOptionsQuerySchema = workspaceQuery.safeExtend({
  providerId: optionalId,
  /** Lists in that project's checkout on the host, where a new thread there starts (#1236). */
  projectId: optionalId,
});
export type SystemExecutionOptionsQuery = z.infer<
  typeof systemExecutionOptionsQuerySchema
>;
const systemRestartModelDiscoveryRequestSchema = workspaceQuery
  .safeExtend({ providerId: nonEmpty, projectId: optionalId })
  .strict();
export type SystemRestartModelDiscoveryRequest = z.infer<
  typeof systemRestartModelDiscoveryRequestSchema
>;
const systemUsageLimitsQuerySchema = z.object({
  hostId: optionalId,
  providerId: optionalId,
});
export type SystemUsageLimitsQuery = z.infer<
  typeof systemUsageLimitsQuerySchema
>;

interface SystemVoiceTranscriptionForm {
  [key: string]: string | Blob;
}
export const systemVoiceTranscriptionResponseSchema = z.object({
  text,
  /** The configured model, or the Cloudroom backup. Older servers leave it out. */
  source: z.enum(["primary", "backup"]).optional(),
  /** The backup stood in for a main service that is set up but failed, so the text may be wrong. */
  warn: z.literal(true).optional(),
});
export type SystemVoiceTranscriptionResponse = z.infer<
  typeof systemVoiceTranscriptionResponseSchema
>;
export type SystemVoiceTranscriptionJobStartResponse = { id: string };
export type SystemVoiceTranscriptionJobError = {
  code: string;
  message: string;
  retryable?: boolean | undefined;
};
export type SystemVoiceTranscriptionJobResponse =
  | { id: string; status: "pending" }
  | ({ id: string; status: "completed" } & SystemVoiceTranscriptionResponse)
  | { id: string; status: "failed"; error: SystemVoiceTranscriptionJobError };

export type SystemProviderState = ProviderHealth & {
  providerId: string;
  displayName: string;
};
export type SystemProviderStatesResponse = { providers: SystemProviderState[] };

export const systemConfigResponseSchema = z.object({
  serverAccess: z.object({
    providers: z.array(
      z.object({
        id: text,
        displayName: text,
        description: text,
        pluginId: nonEmptyOrNull,
        availability: z
          .discriminatedUnion("status", [
            z.object({
              status: z.literal("available"),
              serverUrl: text.url().optional(),
            }),
            z.object({ status: z.literal("setup-required"), message: text }),
            z.object({ status: z.literal("unavailable"), message: text }),
          ])
          .nullable(),
      }),
    ),
    defaultProviderId: text,
    effectiveUrl: text.nullable(),
    urlSource: z.enum(["setting", "ROOM_EXTERNAL_URL"]).nullable(),
  }),
  generalSettings: appSettingsSchema.extend({
    // Retired settings that older apps still read.
    showUnhandledProviderEvents: flag.optional(),
    providerCompletedTurnDisplay: z
      .record(nonEmpty, completedTurnDisplaySchema)
      .optional(),
    providerOrder: texts.optional(),
  }),
  keybindings: appKeybindingsSchema,
  defaultKeybindings: appDefaultKeybindingsSchema,
  keybindingOverrides: appKeybindingOverridesSchema,
  experiments: experimentsSchema,
  appearance: appThemeSchema,
  customThemes: texts,
  pluginThemes: z.array(pluginThemeMetaSchema),
  featureFlags: featureFlagsSchema,
  hostDaemonPort: num.nullable(),
  localHelperPorts: z.array(z.number().int().min(1).max(65_535)),
  serverUrl: text.url(),
  primaryHostId: text.nullable(),
  primaryHostPlatform: hostPlatformSchema.nullable(),
  telemetryAllowed: flag.optional(),
  /** The user's time zone now: `generalSettings.timeZone`, or this computer's. */
  timeZone: nonEmpty,
  voiceTranscriptionEnabled: flag,
  aiServices: z.object({
    inference: nonEmpty,
    inferenceFallback: nonEmpty,
    transcription: nonEmpty,
    services: z.array(
      z.object({
        id: nonEmpty,
        displayName: nonEmpty,
        kinds: z.array(z.enum(["inference", "voice"])),
        pluginId: nonEmpty,
      }),
    ),
  }),
  dataDir: text,
});
export type SystemConfigResponse = z.infer<typeof systemConfigResponseSchema>;
export type ServerAccessStatus = SystemConfigResponse["serverAccess"];
export type SystemConfigReloadResponse = { ok: true };

export const systemAttentionResponseSchema = z.object({ hasAttention: flag });
export type SystemAttentionResponse = z.infer<
  typeof systemAttentionResponseSchema
>;

export const themeCatalogResponseSchema = z.object({
  dir: text,
  custom: texts,
  plugins: z.array(pluginThemeMetaSchema),
  active: appThemeSchema,
});
export type ThemeCatalogResponse = z.infer<typeof themeCatalogResponseSchema>;

export type SystemVersionResponse = {
  currentVersion: string;
  latestVersion: string | null;
  source: "npm";
  updateAvailable: boolean;
  isDevelopment: boolean;
  upgradeCommand: string;
  desktopVersion?: string | undefined;
};

const machine = { hostId: text, hostName: text };

export const systemCliSkillsStatusResponseSchema = z.object({
  machines: z.array(
    z.object({
      ...machine,
      status: z.enum(["installed", "outdated", "missing", "unknown"]),
    }),
  ),
});
export type SystemCliSkillsStatusResponse = z.infer<
  typeof systemCliSkillsStatusResponseSchema
>;
export type CliSkillMachineStatus =
  SystemCliSkillsStatusResponse["machines"][number]["status"];

const systemInstallCliSkillsRequestSchema = z.object({
  hostIds: z.array(nonEmpty).min(1).max(64),
});
export type SystemInstallCliSkillsRequest = z.infer<
  typeof systemInstallCliSkillsRequestSchema
>;
export const systemInstallCliSkillsResponseSchema = z.object({
  results: z.array(
    z.discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        ...machine,
        installations: z.array(z.object({ name: text, path: text })),
      }),
      z.object({ ok: z.literal(false), ...machine, errorMessage: text }),
    ]),
  ),
});
export type SystemInstallCliSkillsResponse = z.infer<
  typeof systemInstallCliSkillsResponseSchema
>;

const utcOffsetMinutes = text.regex(/^-?\d{1,4}$/).optional();

const systemSkillUsageQuerySchema = z.object({
  days: z.enum(["30", "90", "365"]).optional(),
  utcOffsetMinutes,
});
export type SystemSkillUsageQuery = z.infer<typeof systemSkillUsageQuerySchema>;
/** Daily skill runs, oldest day first, most used skill first. */
export interface SystemSkillUsageResponse {
  startDate: string;
  days: number;
  skills: { name: string; total: number; daily: number[] }[];
}

const systemUsageAnalyticsQuerySchema = z.object({
  metric: z.enum(["agentHours", "models", "tokens", "prompts"]),
  days: z.enum(["7", "30", "90", "365"]).optional(),
  utcOffsetMinutes,
});
export type SystemUsageAnalyticsQuery = z.infer<
  typeof systemUsageAnalyticsQuerySchema
>;

const dailyTokens = { written: nums, read: nums, cached: nums };

/**
 * Settings → Analytics. Only the asked metric is filled. Daily lists run oldest
 * day first, one entry per day from `startDate`.
 */
export const systemUsageAnalyticsResponseSchema = z.object({
  startDate: text,
  days: num,
  /** Hours per day: agents working, split Local and Cloud, and you in the app. */
  agentHours: z.object({ local: nums, cloud: nums, you: nums }).optional(),
  /** Prompts per model, most used first with the rest as "Other", and how many ran Local and Cloud. */
  models: z
    .object({
      local: num,
      cloud: num,
      list: z.array(z.object({ name: text, total: num, daily: nums })),
    })
    .optional(),
  /**
   * The three daily lists start one range early (`days` × 2 entries), so this
   * range can be compared with the one before. The rest covers this range only.
   */
  tokens: z
    .object({
      ...dailyTokens,
      /** Models that used the most first, with the rest as "Other". */
      models: z.array(z.object({ name: text, ...dailyTokens })),
      /** Each day's heaviest threads. */
      top: z.array(
        z.array(z.object({ name: text, written: num, read: num, cached: num })),
      ),
      /** The threads that wrote the most, a parent with its children. */
      threads: z
        .array(
          z.object({
            id: text,
            projectId: text,
            name: text,
            agent: text,
            written: num,
            children: num,
          }),
        )
        .optional(),
      otherThreads: z
        .object({ count: num, written: num })
        .nullable()
        .optional(),
    })
    .optional(),
  /** Your prompts per day, and per hour of the week (Monday 12 AM first, 168 entries). */
  prompts: z.object({ daily: nums, hours: nums }).optional(),
});
export type SystemUsageAnalyticsResponse = z.infer<
  typeof systemUsageAnalyticsResponseSchema
>;

export interface SystemWorktreeStorageResponse {
  /** The computer whose disk was measured: the server's own. Missing on older servers. */
  computerName?: string | null;
  freeBytes: number | null;
  usedBytes: number | null;
  low: boolean;
}

const availability = z
  .discriminatedUnion("status", [
    z.object({ status: z.literal("available") }),
    z.object({ status: z.literal("setup-required"), message: nonEmpty }),
    z.object({ status: z.literal("unavailable"), message: nonEmpty }),
  ])
  .nullable();

export const systemEnvironmentProviderSchema = z.object({
  environmentProviderId: optionalId,
  machineProviderId: nonEmptyOrNull,
  id: nonEmpty,
  displayName: nonEmpty,
  description: nonEmptyOrNull,
  icon: nonEmptyOrNull,
  logoUrl: nonEmptyOrNull,
  pluginId: nonEmpty,
  requires: z.object({
    projectCheckout: flag,
    gitCheckout: flag,
    gitRemote: flag,
    projectless: flag,
  }),
  inputs: jsonOrNull,
  acceptsEmptyInputs: flag,
  availability,
  machineAvailability: z.record(nonEmpty, availability),
  machineInputs: jsonOrNull.optional(),
  machineAcceptsEmptyInputs: flag.optional(),
  machineProviderPluginId: optionalId,
});
export type SystemEnvironmentProvider = z.infer<
  typeof systemEnvironmentProviderSchema
>;
export const systemEnvironmentProvidersResponseSchema = z.object({
  providers: z.array(systemEnvironmentProviderSchema),
});
type SystemEnvironmentProvidersResponse = z.infer<
  typeof systemEnvironmentProvidersResponseSchema
>;
export const systemEnvironmentProvidersQuerySchema = z
  .object({ projectId: optionalId, hostId: optionalId })
  .refine(
    ({ projectId, hostId }) => hostId === undefined || projectId !== undefined,
    { path: ["hostId"], message: "hostId requires projectId" },
  );
export type SystemEnvironmentProvidersQuery = z.infer<
  typeof systemEnvironmentProvidersQuerySchema
>;

export type SystemMachineProvider = {
  id: string;
  displayName: string;
  description: string;
  icon: string;
  logoUrl: string | null;
  pluginId: string;
  inputs: JsonValue | null;
  acceptsEmptyInputs: boolean;
  supportsSuspend: boolean;
};
type SystemMachineProvidersResponse = { providers: SystemMachineProvider[] };

export interface UiPreferencesResponse {
  preferences: UiPreferenceEntries;
}
export interface UiPreferenceResponse<
  Key extends UiPreferenceKey = UiPreferenceKey,
> {
  key: Key;
  revision: number;
  value: UiPreferenceValue<Key>;
}
export const systemRoutes = {
  machineEnvironment: get(
    "/settings/machine-environment",
  ).reply<MachineEnvironmentList>(),
  replaceMachineEnvironment: put("/settings/machine-environment", {
    json: machineEnvironmentReplaceSchema,
  }).reply<MachineEnvironmentList>(),
  attention: get("/system/attention").reply<SystemAttentionResponse>(),
  config: get("/system/config").reply<SystemConfigResponse>(),
  generalSettings: put("/settings/general", {
    json: appSettingsUpdateSchema,
  }).reply<
    AppSettings & {
      showUnhandledProviderEvents?: boolean;
      providerCompletedTurnDisplay?: Record<string, CompletedTurnDisplay>;
      providerOrder?: string[];
    }
  >(),
  keyboardSettings: put("/settings/keyboard", {
    json: appKeybindingOverridesSchema,
  }).reply<AppKeybindingOverrides>(),
  experiments: put("/settings/experiments", {
    json: experimentChangesSchema,
  }).reply<Experiments>(),
  appearance: put("/settings/appearance", {
    json: appThemeSelectionSchema,
  }).reply<AppTheme>(),
  uiPreferences: get("/preferences/ui").reply<UiPreferencesResponse>(),
  updateUiPreference: put("/preferences/ui/:key", {
    json: z.strictObject({ expectedRevision: count, value: z.unknown() }),
  }).replies<
    | [UiPreferenceResponse, 200, "json"]
    | [ApiError, 404, "json"]
    | [ApiError, 409, "json"]
  >(),
  resetUiPreference: del("/preferences/ui/:key").replies<
    [UiPreferenceResponse, 200, "json"] | [ApiError, 404, "json"]
  >(),
  themes: get("/settings/themes").reply<ThemeCatalogResponse>(),
  resolveTheme: get("/settings/themes/:id").reply<AppTheme>(),
  reloadConfig: post(
    "/system/config/reload",
  ).reply<SystemConfigReloadResponse>(),
  cliSkillsStatus: get("/system/cli-skills", {
    query: z.object({ hostIds: text.optional() }).optional(),
  }).reply<SystemCliSkillsStatusResponse>(),
  installCliSkills: post("/system/cli-skills/install", {
    json: systemInstallCliSkillsRequestSchema,
  }).reply<SystemInstallCliSkillsResponse>(),
  skillUsage: get("/system/skill-usage", {
    query: systemSkillUsageQuerySchema.optional(),
  }).reply<SystemSkillUsageResponse>(),
  usageAnalytics: get("/system/usage-analytics", {
    query: systemUsageAnalyticsQuerySchema,
  }).reply<SystemUsageAnalyticsResponse>(),
  worktreeStorage: get("/system/worktree-storage", {
    query: z
      .object({ includeUsage: z.enum(["1", "true"]).optional() })
      .optional(),
  }).reply<SystemWorktreeStorageResponse>(),
  executionOptions: get("/system/execution-options", {
    query: systemExecutionOptionsQuerySchema.optional(),
  }).reply<SystemExecutionOptionsResponse>(),
  restartModelDiscovery: post("/system/execution-options/restart", {
    json: systemRestartModelDiscoveryRequestSchema,
  }).reply<SystemExecutionOptionsResponse>(),
  environmentProviders: get("/system/environment-providers", {
    query: systemEnvironmentProvidersQuerySchema.optional(),
  }).reply<SystemEnvironmentProvidersResponse>(),
  machineProviders: get(
    "/system/machine-providers",
  ).reply<SystemMachineProvidersResponse>(),
  providers: get("/system/providers", {
    query: systemProvidersQuerySchema.optional(),
  }).reply<ProviderInfo[]>(),
  installableProviders: get("/system/providers/installable", {
    query: systemInstallableProvidersQuerySchema.optional(),
  }).reply<ProviderInfo[]>(),
  providerLogo: get("/system/providers/:id/logo").reply<
    Uint8Array,
    200,
    "binary"
  >(),
  providerStates: get("/system/providers/state", {
    query: systemProviderStatesQuerySchema.optional(),
  }).reply<SystemProviderStatesResponse>(),
  usageLimits: get("/system/usage-limits", {
    query: systemUsageLimitsQuerySchema.optional(),
  }).reply<ProviderUsageResponse>(),
  voiceTranscription: post("/system/voice-transcription", {
    form: {} as SystemVoiceTranscriptionForm,
  }).reply<SystemVoiceTranscriptionResponse>(),
  startVoiceTranscriptionJob: post("/system/voice-transcription/jobs", {
    form: {} as SystemVoiceTranscriptionForm,
  }).reply<SystemVoiceTranscriptionJobStartResponse, 202>(),
  voiceTranscriptionJob: get(
    "/system/voice-transcription/jobs/:id",
  ).reply<SystemVoiceTranscriptionJobResponse>(),
  version: get("/system/version", {
    query: z.object({ force: z.enum(["true", "false"]).optional() }).optional(),
  }).reply<SystemVersionResponse>(),
};
