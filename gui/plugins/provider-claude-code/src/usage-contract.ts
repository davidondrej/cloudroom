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

export const usageAccountKeySchema = nonEmptyText()
  .nullable()
  .default(null)
  .describe(
    "Provider-issued quota account identity, namespaced by issuer and account/organization scope. Never use email, a display label, a source-local ID, or credentials. Null means unknown; unknown accounts must not be merged.",
  );

const sharedAccountInfoShape = {
  accountEmail: z.string().nullable(),
  plan: usagePlanSchema.nullable().default(null),
  planLabel: z.string().nullable(),
};

const windowCostSchema = z.object({
  limitUsdCents: z.number().positive(),
  usedUsdCents: z.number().nonnegative(),
});

const quotaWindowSchema = z.object({
  cost: windowCostSchema.nullable(),
  id: nonEmptyText(),
  kind: usageWindowKindSchema.default("custom"),
  label: nonEmptyText(),
  model: z
    .string()
    .nullable()
    .describe("Applicable model family, or null for all models."),
  resetsAt: z
    .string()
    .nullable()
    .describe("ISO timestamp, or null when no reset is known."),
  usedPercent: z
    .number()
    .nonnegative()
    .describe("Percentage consumed; may exceed 100 for overage."),
});

const creditsStatusSchema = z
  .object({ detail: nonEmptyText().nullable() })
  .nullable()
  .default(null)
  .describe(
    "Set while requests bill paid usage credits at API prices instead of the plan; detail is spend or balance text.",
  );

const quotaSnapshotSchema = z.discriminatedUnion("status", [
  z.object({
    ...sharedAccountInfoShape,
    credits: creditsStatusSchema,
    status: z.literal("ok"),
    windows: z.array(quotaWindowSchema),
  }),
  z.object({ ...sharedAccountInfoShape, status: z.literal("not_installed") }),
  z.object({
    ...sharedAccountInfoShape,
    status: z.literal("unauthenticated"),
  }),
  z.object({ ...sharedAccountInfoShape, status: z.literal("expired") }),
  z.object({
    ...sharedAccountInfoShape,
    message: z.string(),
    status: z.literal("error"),
  }),
]);

export const usageResourceSchema = z.object({
  accountKey: usageAccountKeySchema,
  id: nonEmptyText().describe("Stable resource ID within this source plugin."),
  label: nonEmptyText(),
  providerId: nonEmptyText(),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({
      hostId: nonEmptyText(),
      hostName: nonEmptyText(),
      kind: z.literal("host"),
    }),
  ]),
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
  usage: quotaSnapshotSchema,
});

export const usageListInputSchema = z.object({});

export const usageFetchInputSchema = z.object({
  refresh: z
    .boolean()
    .describe(
      "False permits a cached measurement but still returns actual usage. True requests a fresh collection attempt for this resource only.",
    ),
  resourceId: nonEmptyText(),
});

export type UsageResourceList = z.infer<typeof usageResourceListSchema>;
export type UsageMeasurement = z.infer<typeof usageMeasurementSchema>;
export type UsageResource = z.infer<typeof usageResourceSchema> &
  UsageMeasurement;

export const usageListMethod = "provider-usage.v1.listResources";
export const usageFetchMethod = "provider-usage.v1.getResource";

export const usageSourceRpcContract = defineRpcContract({
  [usageListMethod]: {
    experimental_description:
      "Cheap complete inventory of resources owned by this source. Reads local metadata only; never refreshes quota or contacts providers. IDs are stable and source-local. Resource order is display order. Shared label preserves empty groups. Resources may disappear between list and fetch.",
    input: usageListInputSchema,
    output: usageResourceListSchema,
  },
  [usageFetchMethod]: {
    experimental_description:
      "Returns actual usage for exactly one listed resource, even when refresh is false. False permits cached observations; true requests a fresh attempt. Never collects other resources as a side effect. A removed resource fails the RPC; consumers relist. Per-account authentication and collection failures are usage states. observedAt is the last successful measurement time.",
    input: usageFetchInputSchema,
    output: usageMeasurementSchema,
  },
});
