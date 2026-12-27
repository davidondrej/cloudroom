import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { environmentHostProgressSchema } from "room-environment-provider-host/progress";

export const worktreeBaseBranchSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("named"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("default") }).strict(),
]);
export type WorktreeBaseBranch = z.infer<typeof worktreeBaseBranchSchema>;

export const worktreeHostContract = defineRpcContract({
  create: {
    input: z
      .object({
        operationId: z.string().min(1),
        sourcePath: z.string().min(1),
        // The thread's own folder, used when sourcePath lacks the named base commit (#2893).
        threadCheckout: z.string().min(1).optional(),
        pathKey: z.string().min(1),
        branchName: z.string().min(1),
        baseBranch: worktreeBaseBranchSchema,
        // What the diff panel compares against, when not the start branch: a fork starts from its snapshot branch but compares against main.
        diffBase: worktreeBaseBranchSchema.optional(),
        branchMode: z.enum(["reset", "reuse-existing"]),
        // A rebuild in place keeps its old folder name, even after the checkout was renamed (#1213).
        folderName: z.string().min(1).optional(),
      })
      .strict(),
    output: z.discriminatedUnion("status", [
      z
        .object({
          status: z.literal("created"),
          path: z.string().min(1),
          baseBranch: z.string().min(1).nullable(),
        })
        .strict(),
      z
        .object({ status: z.literal("failed"), message: z.string().min(1) })
        .strict(),
    ]),
  },
  remove: {
    input: z
      .object({
        operationId: z.string().min(1),
        pathKey: z.string().min(1),
        path: z.string().min(1).nullable(),
      })
      .strict(),
    output: z.discriminatedUnion("status", [
      z.object({ status: z.literal("removed") }).strict(),
      z
        .object({ status: z.literal("failed"), message: z.string().min(1) })
        .strict(),
    ]),
  },
});

export const worktreeHostSignals = {
  progress: {
    payload: environmentHostProgressSchema,
  },
} as const;
