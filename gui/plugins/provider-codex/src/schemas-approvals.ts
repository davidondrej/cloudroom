import {
  pendingInteractionCommandActionSchema,
  pendingInteractionFileSystemPermissionsSchema,
  pendingInteractionMacOsPermissionsSchema,
  pendingInteractionNetworkPermissionsSchema,
  type PendingInteractionCommandAction,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";

const simpleDecisionSchema = z.enum([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type CodexSimpleCommandApprovalDecision = z.infer<
  typeof simpleDecisionSchema
>;

const policyAmendmentSchemas = [
  z.object({
    acceptWithExecpolicyAmendment: z.object({
      execpolicy_amendment: z.array(z.string()),
    }),
  }),
  z.object({
    applyNetworkPolicyAmendment: z.object({
      network_policy_amendment: z.object({
        host: z.string(),
        action: z.enum(["allow", "deny"]),
      }),
    }),
  }),
] as const;

const commandApprovalDecisionSchema = z.union([
  simpleDecisionSchema,
  policyAmendmentSchemas[0],
  policyAmendmentSchemas[1],
]);
export type CodexCommandApprovalDecision = z.infer<
  typeof commandApprovalDecisionSchema
>;

const fsPermissionSchema = z
  .object({
    read: z.array(z.string()).nullable(),
    write: z.array(z.string()).nullable(),
  })
  .transform(({ read, write }) =>
    pendingInteractionFileSystemPermissionsSchema.parse({
      read: read ?? [],
      write: write ?? [],
    }),
  );

const netPermissionSchema = z
  .object({ enabled: z.boolean().nullable() })
  .transform((value) =>
    pendingInteractionNetworkPermissionsSchema.parse(value),
  );

const macOsAutomationSchema = z.union([
  z.literal("none"),
  z.literal("all"),
  z.object({ bundle_ids: z.array(z.string()) }).transform(({ bundle_ids }) => ({
    kind: "bundle_ids" as const,
    bundleIds: bundle_ids,
  })),
]);

const macOsPermissionSchema = z
  .object({
    preferences: z.string(),
    automations: macOsAutomationSchema,
    launchServices: z.boolean(),
    accessibility: z.boolean(),
    calendar: z.boolean(),
    reminders: z.boolean(),
    contacts: z.string(),
  })
  .transform((value) => pendingInteractionMacOsPermissionsSchema.parse(value));

const additionalPermissionsSchema = z.object({
  network: netPermissionSchema.nullable(),
  fileSystem: fsPermissionSchema.nullable(),
  macos: macOsPermissionSchema.nullable().optional(),
});
export type CodexAdditionalPermissions = z.infer<
  typeof additionalPermissionsSchema
>;

const requestedPermissionsSchema = z.object({
  network: netPermissionSchema.nullable(),
  fileSystem: fsPermissionSchema.nullable(),
});
export type CodexRequestedPermissionProfile = z.infer<
  typeof requestedPermissionsSchema
>;

const validatedCommandActionsSchema = z
  .array(z.object({ type: z.string() }).passthrough())
  .nullable()
  .optional()
  .transform(
    (entries, ctx): PendingInteractionCommandAction[] | null | undefined => {
      if (entries == null) return entries;
      const out: PendingInteractionCommandAction[] = [];
      for (const entry of entries) {
        const res = pendingInteractionCommandActionSchema.safeParse(entry);
        if (!res.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Invalid command action",
          });
          return z.NEVER;
        }
        out.push(res.data);
      }
      return out;
    },
  );

const approvalTargetFields = {
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
};

export const codexCommandExecutionRequestApprovalParamsSchema = z.object({
  ...approvalTargetFields,
  approvalId: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  commandActions: validatedCommandActionsSchema,
  additionalPermissions: additionalPermissionsSchema.nullable().optional(),
  availableDecisions: z
    .array(commandApprovalDecisionSchema)
    .nullable()
    .optional(),
});

export const codexFileChangeRequestApprovalParamsSchema = z.object({
  ...approvalTargetFields,
  reason: z.string().nullable().optional(),
  grantRoot: z.string().nullable().optional(),
});

export const codexPermissionsRequestApprovalParamsSchema = z.object({
  ...approvalTargetFields,
  reason: z.string().nullable(),
  permissions: requestedPermissionsSchema,
});
