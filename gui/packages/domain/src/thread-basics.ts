import { z } from "zod";

export const threadStatusValues = [
  /** Never ran yet: its first message still waits, and nothing is set up. */
  "pending",
  "idle",
  "starting",
  "active",
  "stopping",
  "error",
] as const;
export const threadStatusSchema = z.enum(threadStatusValues);
export type ThreadStatus = z.infer<typeof threadStatusSchema>;

export const threadVisibilityValues = ["visible", "hidden"] as const;
export const threadVisibilitySchema = z.enum(threadVisibilityValues);
export type ThreadVisibility = z.infer<typeof threadVisibilitySchema>;

export const threadOriginKindValues = ["fork"] as const;
export const threadOriginKindSchema = z.enum(threadOriginKindValues);
export type ThreadOriginKind = z.infer<typeof threadOriginKindSchema>;

export const COMPLETED_TURN_DISPLAY_VALUES = ["collapse", "flat"] as const;
export const completedTurnDisplaySchema = z.enum(COMPLETED_TURN_DISPLAY_VALUES);
export type CompletedTurnDisplay = z.infer<typeof completedTurnDisplaySchema>;
export const DEFAULT_COMPLETED_TURN_DISPLAY: CompletedTurnDisplay = "collapse";

export const SIDE_CHAT_PLUGIN_ID = "side-chat";
export const DIRECTOR_PLUGIN_ID = "director";
export const DIRECTOR_TELEPORT_MESSAGE =
  "The Director switches between Cloud and Local automatically. You can’t move it with Teleport.";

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

/** Ends the sender tag of a message from the user's Director. As in web/lib/mobile.ts. */
export const directorSenderNote = (
  thread: Parameters<typeof isMentionableHiddenThread>[0] | null,
) =>
  thread && isMentionableHiddenThread(thread) ? "; the user's Director" : "";
