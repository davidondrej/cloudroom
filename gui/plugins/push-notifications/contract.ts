import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const clientChannelSchema = z.enum(["web", "desktop"]);
export type ClientChannel = z.infer<typeof clientChannelSchema>;

export const CLIENT_NOTIFICATION_CHANNEL = "notification";
export const clientNotificationSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    body: z.string(),
    threadId: z.string().nullable(),
    channels: z.array(clientChannelSchema),
    // All a notification tells while Streamer mode is on.
    kind: z.enum(["question", "loop", "error", "finished"]).optional(),
    // A quiet customer's next step: a click types `say` into the thread.
    quiet: z.object({ say: z.string().nullable() }).strict().optional(),
  })
  .strict();
export type ClientNotification = z.infer<typeof clientNotificationSchema>;

export const pushNotificationsRpcContract = defineRpcContract({
  "notifications.test": {
    input: z.object({ channel: clientChannelSchema }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  // The phone turned push on or off: the Mac asks again whether the account has a phone.
  "notifications.phonesChanged": {
    input: z.object({}).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  // The one notification a paying customer gets after a quiet weekday, for the window that can show it now.
  "notifications.quiet": {
    input: z.object({ opened: z.literal(true).optional() }).strict(),
    output: z
      .object({
        nudge: z
          .object({
            title: z.string(),
            body: z.string(),
            threadId: z.string(),
            say: z.string().nullable(),
          })
          .nullable(),
      })
      .strict(),
  },
});
