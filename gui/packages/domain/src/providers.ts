import { z } from "zod";
import {
  extensionKindSchema,
  threadEventItemPresentationSchema,
} from "./event-items.js";
import {
  permissionModeSchema,
  promptMentionCommandTriggerSchema,
  reasoningLevelSchema,
  type ServiceTier,
  serviceTierSchema,
} from "./prompts.js";
import { count, flag, nonEmpty, num, positive, text } from "./shapes.js";
import { completedTurnDisplaySchema } from "./thread-basics.js";

const price = num.nonnegative();

export const availableModelSchema = z.object({
  id: text,
  model: text,
  displayName: text,
  routeProviderId: nonEmpty.optional(),
  description: text,
  supportedReasoningEfforts: z.array(
    z.object({ reasoningEffort: reasoningLevelSchema, description: text }),
  ),
  defaultReasoningEffort: reasoningLevelSchema,
  isDefault: flag,
  /** Speeds beside the standard one. Missing: not known. */
  serviceTiers: z.array(serviceTierSchema).optional(),
  /** Requires a Local thread to reach the endpoint, which may be a proxy. */
  localOnly: flag.optional(),
  /** The user's own model from config.json. */
  private: flag.optional(),
  /** A label like `2.8T`. */
  parameterCount: nonEmpty.optional(),
  /** The model picker's hover card. */
  modelInfo: z
    .object({
      requiresSignIn: flag.optional(),
      creator: nonEmpty.optional(),
      parameters: nonEmpty.optional(),
      contextWindow: positive.optional(),
      vision: flag.optional(),
      zeroDataRetention: flag.optional(),
      creditsPer1M: z
        .object({ input: price, output: price, cachedInput: price.optional() })
        .optional(),
      newUntil: nonEmpty.optional(),
      selfhosted: flag.optional(),
    })
    .optional(),
});
export type AvailableModel = z.infer<typeof availableModelSchema>;
export type ModelReasoningEffort =
  AvailableModel["supportedReasoningEfforts"][number];
export type ModelInfo = NonNullable<AvailableModel["modelInfo"]>;

export type ModelServiceTier = {
  id: ServiceTier;
  label?: string | undefined;
  description?: string | undefined;
};

const composerCommand = z.object({
  trigger: promptMentionCommandTriggerSchema,
  name: nonEmpty.regex(/^[^\s/$]+$/u),
  trailingText: text.regex(/^\s*$/u),
});

export const providerStringsSchema = z.object({
  signInHint: nonEmpty,
  expiredHint: nonEmpty,
  installUrl: nonEmpty,
  signInCommand: nonEmpty.optional(),
  brandPrefix: nonEmpty.optional(),
  planModeCopy: nonEmpty.optional(),
  iconTint: z.object({ light: nonEmpty, dark: nonEmpty }).optional(),
});

const option = z.object({
  id: nonEmpty,
  label: nonEmpty,
  description: nonEmpty.optional(),
});

export const providerInfoSchema = z.object({
  id: text,
  pluginId: nonEmpty,
  displayName: text,
  family: nonEmpty.optional(),
  icon: z.object({ glyph: nonEmpty }).optional(),
  logoUrl: nonEmpty.nullable(),
  maintenance: z.object({ health: flag, usage: flag, installation: flag }),
  capabilities: z.object({
    supportsThreadArchive: flag,
    supportsThreadRename: flag,
    supportsServiceTier: flag,
    supportsNativeUserQuestion: flag,
    supportsFork: flag,
    supportsSessionRewind: flag,
    /** Local only: the agent takes a manual `/compact`. Cloud asks Core. */
    supportsManualCompaction: flag.optional(),
    permissionModes: z.array(permissionModeSchema).min(1),
    modelCatalogScope: z.enum(["host", "workspace"]),
    /** A workspace list's agent asks before it loads a folder's own code (Pi), so any folder may list it. */
    modelCatalogAsksFolderTrust: flag.optional(),
  }),
  composerActions: z.array(
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("skills"),
        trigger: promptMentionCommandTriggerSchema,
      }),
      z.object({ kind: z.literal("plan"), command: composerCommand }),
      z.object({ kind: z.literal("goal"), command: composerCommand }),
    ]),
  ),
  completedTurnDisplay: completedTurnDisplaySchema,
  available: flag,
  strings: providerStringsSchema.optional(),
  serviceTiers: z.array(option).optional(),
  reasoningLevels: z.array(option).optional(),
  extensionKinds: z
    .record(extensionKindSchema, z.object({ item: flag, state: flag }))
    .optional(),
});
export type ProviderInfo = z.infer<typeof providerInfoSchema>;
export type ProviderCapabilities = ProviderInfo["capabilities"];
export type ProviderModelCatalogScope =
  ProviderCapabilities["modelCatalogScope"];
export type ProviderComposerAction = ProviderInfo["composerActions"][number];
export type ProviderComposerCommand = Extract<
  ProviderComposerAction,
  { kind: "plan" }
>["command"];
export type ProviderOptionDescriptor = NonNullable<
  ProviderInfo["serviceTiers"]
>[number];
export type ProviderExtensionKinds = NonNullable<
  ProviderInfo["extensionKinds"]
>;

export const providerRecoveryKindValues = [
  "sessionArchived",
  "authRequired",
  "restartRecommended",
  "staleTurn",
  "rateLimited",
] as const;
export const providerRecoveryKindSchema = z.enum(providerRecoveryKindValues);
export type ProviderRecoveryKind = z.infer<typeof providerRecoveryKindSchema>;

export const toolCallOutputItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("inputText"), text }),
  z.object({ type: z.literal("inputImage"), imageUrl: text }),
]);

export const toolCallRequestSchema = z.object({
  requestId: z.union([nonEmpty, num]),
  threadId: nonEmpty,
  providerThreadId: nonEmpty,
  turnId: nonEmpty,
  callId: nonEmpty,
  tool: nonEmpty,
  arguments: z.unknown().optional(),
});
export type ToolCallRequest = z.infer<typeof toolCallRequestSchema>;

export const toolCallResponseSchema = z.object({
  contentItems: z.array(toolCallOutputItemSchema),
  success: flag,
});
export type ToolCallResponse = z.infer<typeof toolCallResponseSchema>;

export const dynamicToolSchema = z.object({
  name: text,
  description: text,
  inputSchema: z.unknown(),
  presentation: threadEventItemPresentationSchema.optional(),
});
export type DynamicTool = z.infer<typeof dynamicToolSchema>;

function isCleanPath(path: string): boolean {
  return path.split("/").every((part) => !["", ".", ".."].includes(part));
}

export function isAbsoluteProviderSkillRootPath(value: string): boolean {
  const path = value.replaceAll("\\", "/");
  const root = /^(?:[A-Za-z]:)?\//.exec(path)?.[0];
  return root !== undefined && isCleanPath(path.slice(root.length));
}

export function isRelativeProviderSkillRootPath(value: string): boolean {
  const path = value.replaceAll("\\", "/");
  return !/^[A-Za-z]:\//.test(path) && isCleanPath(path);
}

const skillRoots = z
  .array(
    nonEmpty.refine(
      isRelativeProviderSkillRootPath,
      "Skill roots must be relative paths without dot segments",
    ),
  )
  .refine(
    (roots) => new Set(roots).size === roots.length,
    "Skill roots must not contain duplicates",
  )
  .default([]);

export const providerNativeSkillRootsSchema = z.strictObject({
  user: skillRoots,
  project: skillRoots,
});
export type ProviderNativeSkillRoots = z.infer<
  typeof providerNativeSkillRootsSchema
>;

const reasoningLevels = z.strictObject({
  supportedLevels: z.array(reasoningLevelSchema).min(1),
  levelValues: z.partialRecord(reasoningLevelSchema, nonEmpty).optional(),
  defaultLevel: reasoningLevelSchema.optional(),
});

function checkReasoningLevels(
  { supportedLevels, defaultLevel }: z.infer<typeof reasoningLevels>,
  context: z.RefinementCtx,
): void {
  const report = (field: string, message: string) =>
    context.addIssue({ code: "custom", path: [field], message });
  if (new Set(supportedLevels).size !== supportedLevels.length) {
    report("supportedLevels", "supportedLevels must not contain duplicates");
  }
  if (defaultLevel && !supportedLevels.includes(defaultLevel)) {
    report("defaultLevel", "defaultLevel must be one of supportedLevels");
  }
}

export const acpReasoningCliSchema = z
  .strictObject({ flag: nonEmpty, ...reasoningLevels.shape })
  .superRefine(checkReasoningLevels);

export const acpNativeReasoningSchema = z
  .strictObject({ configId: nonEmpty, ...reasoningLevels.shape })
  .superRefine(checkReasoningLevels);

function setsPermissionMode(modes: {
  full?: unknown;
  workspaceWrite?: unknown;
  readonly?: unknown;
}): boolean {
  return Boolean(modes.full ?? modes.workspaceWrite ?? modes.readonly);
}

const cliArgs = z.array(nonEmpty).min(1).optional();

export const acpPermissionCliSchema = z
  .strictObject({
    full: cliArgs,
    workspaceWrite: cliArgs,
    readonly: cliArgs,
    insertAfterArgs: count.optional(),
  })
  .refine(
    setsPermissionMode,
    "permissionCli must configure at least one permission mode",
  );

const envVars = z
  .record(text.regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), text)
  .refine(
    (vars) => Object.keys(vars).length > 0,
    "a permission mode's env must set at least one variable",
  )
  .optional();

export const acpPermissionEnvSchema = z
  .strictObject({ full: envVars, workspaceWrite: envVars, readonly: envVars })
  .refine(
    setsPermissionMode,
    "permissionEnv must configure at least one permission mode",
  );

export const PROVIDER_FORK_VALUES = ["none", "tip", "checkpoint"] as const;
export const providerForkSchema = z.enum(PROVIDER_FORK_VALUES);
export type ProviderFork = z.infer<typeof providerForkSchema>;

export const CLOUD_NATIVE_FORK_PROVIDERS: readonly string[] = [
  "claude-code",
  "codex",
];

/**
 * Every harness can fork (ADR 20261121-141157). A fork clones the source's own
 * session when the same harness can clone it at that point (`native`), and in
 * Cloud only on the same model. Otherwise it copies the chat as text.
 */
export function usesTextFork(
  sourceProvider: string,
  sourceModel: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  toCloud: boolean,
  native: boolean,
): boolean {
  if (!native || (provider ?? sourceProvider) !== sourceProvider) return true;
  if (!toCloud) return false;
  return (
    !CLOUD_NATIVE_FORK_PROVIDERS.includes(sourceProvider) ||
    (model ?? sourceModel) !== sourceModel
  );
}
