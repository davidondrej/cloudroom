import {
  environmentStatusSchema,
  hostStatusSchema,
  pluginIdSchema,
  threadStatusSchema,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, text } from "@cloudroom/domain/shapes";
import { z } from "zod";

export const apiErrorSchema = z.object({
  code: nonEmpty,
  message: text,
  details: z.unknown().optional(),
  retryable: flag.optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

const hostUnavailableReasonSchema = z.enum([
  "suspended",
  "disconnected",
  "destroyed",
]);

export const hostUnavailableErrorDetailsSchema = z.object({
  reason: hostUnavailableReasonSchema,
  hostStatus: hostStatusSchema.nullable(),
  suspendedAt: count.nullable(),
  destroyedAt: count.nullable(),
});
export type HostUnavailableErrorDetails = z.infer<
  typeof hostUnavailableErrorDetailsSchema
>;

function lifecycleError<Code extends string, Details extends z.ZodType>(
  code: Code,
  details: Details,
) {
  return z.object({
    code: z.literal(code),
    message: text,
    details,
    retryable: flag.optional(),
  });
}

const pluginDetails = z.object({ pluginId: pluginIdSchema });

export const lifecycleApiErrorSchema = z.discriminatedUnion("code", [
  lifecycleError(
    "environment_not_ready",
    z.object({ environmentStatus: environmentStatusSchema, hasPath: flag }),
  ),
  lifecycleError(
    "thread_not_writable",
    z.object({
      reason: z.enum([
        "archived",
        "stopping",
        "deleted",
        "not_started",
        "not_active",
        "errored",
        "already_active",
        "still_starting",
      ]),
      archivedAt: count.nullable(),
      threadStatus: threadStatusSchema,
      /** The refused thread (#1276). Older servers omit it. */
      threadId: text.optional(),
    }),
  ),
  lifecycleError(
    "thread_environment_unavailable",
    z.object({
      reason: z.enum([
        "never_attached",
        "destroyed",
        "provisioning",
        "errored",
      ]),
      environmentStatus: environmentStatusSchema.nullable(),
    }),
  ),
  lifecycleError("host_unavailable", hostUnavailableErrorDetailsSchema),
  lifecycleError(
    "project_unavailable",
    z.object({
      reason: z.enum(["deleted", "pending_deletion"]),
      deletedAt: count.nullable(),
    }),
  ),
  lifecycleError(
    "parent_thread_invalid",
    z.object({
      reason: z.enum([
        "not_found",
        "archived",
        "deleted",
        "self",
        "cycle",
        "too_deep",
      ]),
      subject: z.enum(["parent", "sender"]),
    }),
  ),
  lifecycleError("dispatch_rejected", pluginDetails),
  lifecycleError("dispatch_hook_failed", pluginDetails),
]);
export type LifecycleApiError = z.infer<typeof lifecycleApiErrorSchema>;

type Details<Code extends LifecycleApiError["code"]> = Extract<
  LifecycleApiError,
  { code: Code }
>["details"];
export type EnvironmentNotReadyErrorDetails = Details<"environment_not_ready">;
export type ThreadNotWritableErrorDetails = Details<"thread_not_writable">;
export type ThreadNotWritableReason = ThreadNotWritableErrorDetails["reason"];
export type ThreadEnvironmentUnavailableErrorDetails =
  Details<"thread_environment_unavailable">;
export type ProjectUnavailableErrorDetails = Details<"project_unavailable">;
export type ParentThreadInvalidErrorDetails = Details<"parent_thread_invalid">;
export type ParentThreadInvalidReason =
  ParentThreadInvalidErrorDetails["reason"];
export type ParentThreadInvalidSubject =
  ParentThreadInvalidErrorDetails["subject"];
