import { z } from "zod";

export const CODEX_PLUGIN_ID = "provider-codex";
export const CODEX_GOAL_EXTENSION_KIND = `${CODEX_PLUGIN_ID}/goal` as const;
export const CODEX_MACOS_PERMISSION_EXTENSION_KIND =
  `${CODEX_PLUGIN_ID}/macos-permission` as const;

export const codexGoalStatusSchema = z.enum([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);

export const codexGoalSchema = z.object({
  objective: z.string(),
  status: codexGoalStatusSchema,
  tokenBudget: z.number().nullable(),
  tokensUsed: z.number(),
  timeUsedSeconds: z.number(),
});

export const codexGoalStateSchema = codexGoalSchema.nullable();
export type CodexGoalState = z.infer<typeof codexGoalStateSchema>;

const accessModeSchema = z.enum(["none", "read_only", "read_write"]);

export const codexMacOsAutomationSchema = z.union([
  z.literal("none"),
  z.literal("all"),
  z.object({
    kind: z.literal("bundle_ids"),
    bundleIds: z.array(z.string()),
  }),
]);

export const codexMacOsPermissionsSchema = z.object({
  preferences: accessModeSchema,
  automations: codexMacOsAutomationSchema,
  launchServices: z.boolean(),
  accessibility: z.boolean(),
  calendar: z.boolean(),
  reminders: z.boolean(),
  contacts: accessModeSchema,
});
export type CodexMacOsPermissions = z.infer<typeof codexMacOsPermissionsSchema>;

export const codexMacOsPermissionItemSchema = z.object({
  approvalItemId: z.string(),
  reason: z.string().nullable(),
  permissions: codexMacOsPermissionsSchema,
});
export type CodexMacOsPermissionItem = z.infer<
  typeof codexMacOsPermissionItemSchema
>;

export const codexExtensionKinds = {
  goal: { state: codexGoalStateSchema },
  "macos-permission": { item: codexMacOsPermissionItemSchema },
} as const;

const BOOLEAN_CAPABILITY_LABELS: ReadonlyArray<
  readonly [
    keyof Pick<
      CodexMacOsPermissions,
      "launchServices" | "accessibility" | "calendar" | "reminders"
    >,
    string,
  ]
> = [
  ["launchServices", "launch services"],
  ["accessibility", "accessibility"],
  ["calendar", "calendar"],
  ["reminders", "reminders"],
];

function formatAccessCapability(
  name: string,
  mode: CodexMacOsPermissions["preferences"],
): string | null {
  if (mode === "none") return null;
  return `${name} (${mode.replaceAll("_", " ")})`;
}

export function summarizeCodexMacOsPermissions(
  permissions: CodexMacOsPermissions,
): string[] {
  const entries: string[] = [];

  const pref = formatAccessCapability("preferences", permissions.preferences);
  if (pref !== null) entries.push(pref);

  const auto = permissions.automations;
  if (auto === "all") {
    entries.push("automation of every app");
  } else if (typeof auto === "object") {
    const targets =
      auto.bundleIds.length > 0 ? auto.bundleIds.join(", ") : "no apps";
    entries.push(`automation of ${targets}`);
  }

  for (const [key, label] of BOOLEAN_CAPABILITY_LABELS) {
    if (permissions[key]) entries.push(label);
  }

  const contacts = formatAccessCapability("contacts", permissions.contacts);
  if (contacts !== null) entries.push(contacts);

  return entries;
}
