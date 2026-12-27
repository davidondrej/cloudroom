import { z } from "zod";

const nonEmptyText = () => z.string().min(1);
const nullableNonEmptyText = () => nonEmptyText().nullable();

export const providerMaintenanceParamsSchema = z
  .object({
    providerId: nonEmptyText(),
    cwd: nonEmptyText().optional(),
    providerOptions: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type ProviderMaintenanceParams = z.infer<
  typeof providerMaintenanceParamsSchema
>;

export const providerInstallationRequirementSchema = z.enum(["thread_rewind"]);

export type ProviderInstallationRequirement = z.infer<
  typeof providerInstallationRequirementSchema
>;

export const providerInstallationStatusParamsSchema =
  providerMaintenanceParamsSchema.extend({
    requirement: providerInstallationRequirementSchema.optional(),
  });

export type ProviderInstallationStatusParams = z.infer<
  typeof providerInstallationStatusParamsSchema
>;

const loginOptionSchema = z.object({
  label: nonEmptyText(),
  command: nonEmptyText(),
});

export const providerHealthSchema = z
  .object({
    status: z.enum([
      "ready",
      "not_installed",
      "unauthenticated",
      "expired",
      "unsupported_version",
      "unknown",
    ]),
    statusMessage: nullableNonEmptyText(),
    accountEmail: z.string().nullable(),
    planLabel: nullableNonEmptyText(),
    installedVersion: nullableNonEmptyText(),
    installationOnly: z.literal(true).optional(),
    modelCount: z.number().int().nonnegative().optional(),
    localOnly: z.boolean().optional(),
    minimumSupportedVersion: nullableNonEmptyText(),
    canInstall: z.boolean(),
    canUpdate: z.boolean(),
    loginCommand: nullableNonEmptyText(),
    loginOptions: z.array(loginOptionSchema).optional(),
  })
  .passthrough();

export type ProviderHealth = z.infer<typeof providerHealthSchema>;

const usageWindowCostSchema = z.object({
  usedUsdCents: z.number().int().nonnegative(),
  limitUsdCents: z.number().int().positive(),
});

export const providerUsageWindowSchema = z
  .object({
    label: nonEmptyText(),
    usedPercent: z.number().min(0).max(100),
    resetsAt: nullableNonEmptyText(),
    cost: usageWindowCostSchema.optional(),
  })
  .passthrough();

export type ProviderUsageWindow = z.infer<typeof providerUsageWindowSchema>;

/** Present when requests draw from paid usage credits instead of a flat plan; `detail` describes spend or balance. */
export const providerUsageCreditsSchema = z.object({
  detail: nullableNonEmptyText(),
});

export type ProviderUsageCredits = z.infer<typeof providerUsageCreditsSchema>;

const usageStatusOnlyVariant = <TStatus extends string>(status: TStatus) =>
  z.object({ status: z.literal(status) }).passthrough();

export const providerUsageSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      accountEmail: z.string().email().nullable(),
      planLabel: nullableNonEmptyText(),
      windows: z.array(providerUsageWindowSchema),
      credits: providerUsageCreditsSchema.nullable().optional(),
    })
    .passthrough(),
  usageStatusOnlyVariant("not_installed"),
  usageStatusOnlyVariant("unauthenticated"),
  usageStatusOnlyVariant("expired"),
  z
    .object({
      status: z.literal("error"),
      message: nonEmptyText(),
      planLabel: nullableNonEmptyText().default(null),
      accountEmail: z.string().nullable().default(null),
    })
    .passthrough(),
]);

export type ProviderUsage = z.infer<typeof providerUsageSchema>;

export const providerHealthResultSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }).passthrough(),
  z
    .object({
      supported: z.literal(true),
      health: providerHealthSchema,
    })
    .passthrough(),
]);

export type ProviderHealthResult = z.infer<typeof providerHealthResultSchema>;

export const providerUsageResultSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }).passthrough(),
  z
    .object({
      supported: z.literal(true),
      usage: providerUsageSchema,
    })
    .passthrough(),
]);

export type ProviderUsageResult = z.infer<typeof providerUsageResultSchema>;

export const providerInstallationActionKindSchema = z.enum([
  "install",
  "update",
]);

export type ProviderInstallationActionKind = z.infer<
  typeof providerInstallationActionKindSchema
>;

export const providerInstallationActionSchema = z
  .object({
    kind: providerInstallationActionKindSchema,
    label: z.enum(["Install", "Update"]),
    command: nonEmptyText(),
  })
  .passthrough();

export type ProviderInstallationAction = z.infer<
  typeof providerInstallationActionSchema
>;

export const providerInstallationSourceSchema = z.enum([
  "notInstalled",
  "npmGlobal",
  "external",
]);

export type ProviderInstallationSource = z.infer<
  typeof providerInstallationSourceSchema
>;

export const providerInstallationStatusSchema = z
  .object({
    executableName: nonEmptyText(),
    executablePath: nullableNonEmptyText(),
    installed: z.boolean(),
    installSource: providerInstallationSourceSchema,
    currentVersion: nullableNonEmptyText(),
    latestVersion: nullableNonEmptyText(),
    minimumSupportedVersion: nullableNonEmptyText(),
    npmPackageName: nullableNonEmptyText(),
    npmGlobalPackageVersion: nullableNonEmptyText(),
    installAction: providerInstallationActionSchema.nullable(),
    needsUpdate: z.boolean(),
    versionUnsupported: z.boolean(),
  })
  .passthrough();

export type ProviderInstallationStatus = z.infer<
  typeof providerInstallationStatusSchema
>;

export const providerInstallationRunParamsSchema =
  providerMaintenanceParamsSchema.extend({
    action: providerInstallationActionKindSchema,
  });

export type ProviderInstallationRunParams = z.infer<
  typeof providerInstallationRunParamsSchema
>;

export const providerInstallationCommandSchema = z
  .object({
    command: nonEmptyText(),
    args: z.array(z.string()).max(64),
    displayCommand: nonEmptyText(),
  })
  .passthrough();

export type ProviderInstallationCommand = z.infer<
  typeof providerInstallationCommandSchema
>;

export const providerInstallationVerificationSchema = z.discriminatedUnion(
  "kind",
  [
    z.object({ kind: z.literal("installed") }).passthrough(),
    z
      .object({
        kind: z.literal("version_changed"),
        previousVersion: nonEmptyText(),
      })
      .passthrough(),
    z
      .object({
        kind: z.literal("version_at_least"),
        version: nonEmptyText(),
      })
      .passthrough(),
  ],
);

export type ProviderInstallationVerification = z.infer<
  typeof providerInstallationVerificationSchema
>;

export const providerInstallationRunResultSchema = z.discriminatedUnion(
  "available",
  [
    z
      .object({
        available: z.literal(false),
        message: nonEmptyText(),
      })
      .passthrough(),
    z
      .object({
        available: z.literal(true),
        command: providerInstallationCommandSchema,
        verification: providerInstallationVerificationSchema,
        /** Secondary installer command tried only when the primary command fails or verification does not pass. */
        fallback: providerInstallationCommandSchema.optional(),
      })
      .passthrough(),
  ],
);

export type ProviderInstallationRunResult = z.infer<
  typeof providerInstallationRunResultSchema
>;
