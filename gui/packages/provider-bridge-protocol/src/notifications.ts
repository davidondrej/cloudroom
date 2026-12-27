import { z } from "zod";
import { providerRecoveryHintSchema } from "./errors.js";

export const BRIDGE_NOTIFICATION_METHODS = {
  threadIdentity: "thread/identity",
  sessionReplaced: "session/replaced",
  providerRaw: "provider/raw",
  providerRecovery: "provider/recovery",
  error: "error",
} as const;

const nonEmptyString = () => z.string().min(1);

export const threadIdentityNotificationSchema = z
  .object({
    threadId: nonEmptyString(),
    providerThreadId: nonEmptyString(),
    sessionRestorable: z.boolean().optional(),
  })
  .passthrough();

export const sessionReplacedNotificationSchema = z
  .object({
    threadId: nonEmptyString(),
    providerThreadId: nonEmptyString().nullable(),
    reason: nonEmptyString(),
    contextLost: z.boolean().default(false),
    showRuntimeNote: z.boolean().default(false),
  })
  .passthrough();

export const providerRecoveryNotificationSchema = z
  .object({
    threadId: nonEmptyString().optional(),
    ...providerRecoveryHintSchema.shape,
  })
  .passthrough();

export type ProviderRecoveryNotification = z.infer<
  typeof providerRecoveryNotificationSchema
>;

export const errorNotificationSchema = z
  .object({
    threadId: nonEmptyString().optional(),
    providerThreadId: nonEmptyString().optional(),
    message: nonEmptyString(),
  })
  .passthrough();
