import { z } from "zod";

export const threadVisibilityValues = ["visible", "hidden"] as const;
export const threadVisibilitySchema = z.enum(threadVisibilityValues);
export type ThreadVisibility = z.infer<typeof threadVisibilitySchema>;

export const DIRECTOR_PLUGIN_ID = "director";
export const DIRECTOR_TELEPORT_MESSAGE = "The Director switches between Cloud and Local automatically. You can’t move it with Teleport.";
export const SIDE_CHAT_PLUGIN_ID = "side-chat";

/** Hidden threads that stay taggable in `@` mentions like any normal thread. */
export function isMentionableHiddenThread(thread: {
  originPluginId: string | null;
  parentThreadId: string | null;
  visibility: ThreadVisibility;
}): boolean {
  return (
    thread.visibility === "hidden" &&
    thread.originPluginId === DIRECTOR_PLUGIN_ID &&
    thread.parentThreadId === null
  );
}

/** Ends the sender tag of a message from the user's Director thread; empty for any other. As in web/lib/mobile.ts. */
export const directorSenderNote = (thread: Parameters<typeof isMentionableHiddenThread>[0] | null) =>
  thread && isMentionableHiddenThread(thread) ? "; the user's Director" : "";
