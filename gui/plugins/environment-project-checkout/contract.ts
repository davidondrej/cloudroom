import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { environmentHostProgressSchema } from "room-environment-provider-host/progress";
import { z } from "zod";

const nonEmptyString = z.string().min(1);

export const checkoutBranchSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), name: nonEmptyString }).strict(),
  z.object({ kind: z.literal("new"), baseBranch: nonEmptyString }).strict(),
]);
export type CheckoutBranchSelection = z.infer<
  typeof checkoutBranchSelectionSchema
>;

export const checkoutBranchSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), name: nonEmptyString }).strict(),
  z
    .object({
      kind: z.literal("new"),
      name: nonEmptyString,
      baseBranch: nonEmptyString,
    })
    .strict(),
]);
export type CheckoutBranch = z.infer<typeof checkoutBranchSchema>;

export const gitCheckoutRefSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("branch"),
      branchName: nonEmptyString,
      headSha: nonEmptyString,
    })
    .strict(),
  z.object({ kind: z.literal("unborn"), branchName: nonEmptyString }).strict(),
  z.object({ kind: z.literal("detached"), headSha: nonEmptyString }).strict(),
  z.object({ kind: z.literal("unknown"), reason: z.string() }).strict(),
]);
export type GitCheckoutRef = z.infer<typeof gitCheckoutRefSchema>;

export const workspaceGitOperationSchema = z.union([
  z.object({ kind: z.literal("none") }).strict(),
  z
    .object({
      kind: z.enum(["rebase", "merge", "cherry-pick", "revert"]),
      hasConflicts: z.boolean(),
    })
    .strict(),
]);
export type WorkspaceGitOperation = z.infer<typeof workspaceGitOperationSchema>;

export const checkoutInspectionSchema = z.union([
  z.object({ isGitRepo: z.literal(false) }).strict(),
  z
    .object({
      isGitRepo: z.literal(true),
      checkout: gitCheckoutRefSchema,
      hasUncommittedChanges: z.boolean(),
      operation: workspaceGitOperationSchema,
    })
    .strict(),
]);
export type CheckoutInspection = z.infer<typeof checkoutInspectionSchema>;

export const checkoutHostContract = defineRpcContract({
  attach: {
    input: z
      .object({
        operationId: nonEmptyString,
        path: nonEmptyString,
        branch: checkoutBranchSchema.nullable(),
      })
      .strict(),
    output: z.discriminatedUnion("status", [
      z
        .object({
          status: z.literal("attached"),
          path: nonEmptyString,
          branchName: nonEmptyString.nullable(),
        })
        .strict(),
      z
        .object({ status: z.literal("failed"), message: nonEmptyString })
        .strict(),
    ]),
  },
  inspectCheckout: {
    input: z.object({ path: nonEmptyString }).strict(),
    output: checkoutInspectionSchema,
  },
});

export const checkoutHostSignals = {
  progress: { payload: environmentHostProgressSchema },
} as const;
