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
});
