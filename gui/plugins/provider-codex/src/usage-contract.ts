import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

const nonEmptyText = () => z.string().min(1);

export const usagePlanSchema = z.object({
  id: nonEmptyText(),
  multiplier: z.number().int().positive().nullable(),
});

export const usageWindowKindSchema = z.enum([
  "five-hour",
  "daily",
  "weekly",
  "custom",
]);

const baseAccountMeta = {
  plan: usagePlanSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

const costBucketSchema = z.object({
  usedUsdCents: z.number().nonnegative(),
  limitUsdCents: z.number().positive(),
});

const quotaWindowSchema = z.object({
  kind: usageWindowKindSchema.default("custom"),
  id: nonEmptyText(),
  label: nonEmptyText(),
  usedPercent: z
    .number()
    .nonnegative()
    .describe("Percentage consumed; may exceed 100 for overage."),
  resetsAt: z
    .string()
    .nullable()
    .describe("ISO timestamp, or null when no reset is known."),
  model: z
    .string()
    .nullable()
    .describe("Applicable model family, or null for all models."),
  cost: costBucketSchema.nullable(),
});

const paidCreditsSchema = z
  .object({
    detail: nonEmptyText().nullable(),
  })
  .nullable()
  .default(null)
  .describe(
    "Set while requests bill paid usage credits at API prices instead of the plan; detail is spend or balance text.",
  );

function simpleStatusVariant<
  T extends "not_installed" | "unauthenticated" | "expired",
>(status: T) {
  return z.object({ status: z.literal(status), ...baseAccountMeta });
}

const usagePayloadSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    ...baseAccountMeta,
    windows: z.array(quotaWindowSchema),
    credits: paidCreditsSchema,
  }),
  simpleStatusVariant("not_installed"),
  simpleStatusVariant("unauthenticated"),
  simpleStatusVariant("expired"),
  z.object({
    status: z.literal("error"),
    ...baseAccountMeta,
    message: z.string(),
  }),
]);

export const usageAccountKeySchema = nonEmptyText()
  .nullable()
  .default(null)
  .describe(
    "Provider-issued quota account identity, namespaced by issuer and account/organization scope. Never use email, a display label, a source-local ID, or credentials. Null means unknown; unknown accounts must not be merged.",
  );

const resourceScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shared") }),
  z.object({
    kind: z.literal("host"),
    hostId: nonEmptyText(),
    hostName: nonEmptyText(),
  }),
]);

export const usageResourceSchema = z.object({
  accountKey: usageAccountKeySchema,
  id: nonEmptyText().describe("Stable resource ID within this source plugin."),
  providerId: nonEmptyText(),
  label: nonEmptyText(),
  scope: resourceScopeSchema,
});

export const usageResourceListSchema = z.object({
  label: nonEmptyText()
    .optional()
    .describe(
      "Declares a shared group even when empty. Host-only sources omit it; machine groups use host names.",
    ),
  resources: z.array(usageResourceSchema),
});

export const usageMeasurementSchema = z.object({
  accountKey: usageAccountKeySchema,
  observedAt: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe(
      "Last successful measurement time in epoch milliseconds; null if never observed.",
    ),
  usage: usagePayloadSchema,
});

export const usageListInputSchema = z.object({});

export const usageFetchInputSchema = z.object({
  resourceId: nonEmptyText(),
  refresh: z
    .boolean()
    .describe(
      "False permits a cached measurement but still returns actual usage. True requests a fresh collection attempt for this resource only.",
    ),
});

export type UsageResourceList = z.infer<typeof usageResourceListSchema>;
export type UsageMeasurement = z.infer<typeof usageMeasurementSchema>;
export type UsageResource = z.infer<typeof usageResourceSchema> &
  UsageMeasurement;

export const usageListMethod = "provider-usage.v1.listResources";
export const usageFetchMethod = "provider-usage.v1.getResource";

export const usageSourceRpcContract = defineRpcContract({
  [usageListMethod]: {
    input: usageListInputSchema,
    output: usageResourceListSchema,
    experimental_description:
      "Cheap complete inventory of resources owned by this source. Reads local metadata only; never refreshes quota or contacts providers. IDs are stable and source-local. Resource order is display order. Shared label preserves empty groups. Resources may disappear between list and fetch.",
  },
  [usageFetchMethod]: {
    input: usageFetchInputSchema,
    output: usageMeasurementSchema,
    experimental_description:
      "Returns actual usage for exactly one listed resource, even when refresh is false. False permits cached observations; true requests a fresh attempt. Never collects other resources as a side effect. A removed resource fails the RPC; consumers relist. Per-account authentication and collection failures are usage states. observedAt is the last successful measurement time.",
  },
});
