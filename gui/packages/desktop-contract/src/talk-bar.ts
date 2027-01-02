import { z } from "zod";
import type { RoomDesktopInfoUnsubscribe } from "./info.js";

/** What the user did with the talk bar, the small pill the talk key opens over any app. `id`: one per opening. */
export const roomDesktopTalkBarActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("open"), id: z.number() }),
  /** Throws away what they said. A message already on its way still goes. */
  z.object({ type: z.literal("cancel"), id: z.number() }),
  /** The pill is gone, and they didn't ask for that. What they said goes to the New thread box. */
  z.object({ type: z.literal("leave"), id: z.number() }),
  /** What is in the pill's box now. */
  z.object({ type: z.literal("typed"), id: z.number(), text: z.string() }),
  /** The next place: the Director, then a new thread in each of a few projects. */
  z.object({ type: z.literal("switch"), id: z.number() }),
  /** Stop listening and show the text, to edit it. */
  z.object({ type: z.literal("edit"), id: z.number() }),
  /** `text` is null while they talk: then the recording is the message. */
  z.object({
    type: z.literal("send"),
    id: z.number(),
    text: z.string().nullable(),
  }),
]);
export type RoomDesktopTalkBarAction = z.infer<
  typeof roomDesktopTalkBarActionSchema
>;

/** What the pill shows. The app window does the work, so the pill stays small. */
export const roomDesktopTalkBarStateSchema = z.object({
  id: z.number(),
  target: z.object({
    kind: z.enum(["director", "thread"]),
    label: z.string(),
    /** The Director's icon as SVG, or an emoji. Null is the page's own icon. */
    icon: z.string().nullable(),
    color: z.string().nullable(),
    /** Where a new thread goes. Null until the New thread settings have loaded, and for the Director. */
    place: z.enum(["cloud", "local"]).nullable(),
    project: z.string().nullable(),
  }),
  /** Null until live words are on. */
  words: z.object({ settled: z.string(), changing: z.string() }).nullable(),
  /**
   * "opening": the mic opens. "writing": the recording turns into text. "waiting": the text is theirs to edit.
   * "sent" and "failed" end it. A message that failed to send goes back to "waiting".
   */
  step: z.enum([
    "opening",
    "talking",
    "writing",
    "waiting",
    "sending",
    "sent",
    "failed",
  ]),
  /** While "writing": the text goes out by itself once it is there. */
  willSend: z.boolean(),
  note: z.string().nullable(),
  /** Text to put in the box, once per `key`. */
  insert: z.object({ key: z.number(), text: z.string() }).nullable(),
});
export type RoomDesktopTalkBarState = z.infer<
  typeof roomDesktopTalkBarStateSchema
>;

export interface RoomDesktopTalkBarApi {
  onAction(
    listener: (action: RoomDesktopTalkBarAction) => void,
  ): RoomDesktopInfoUnsubscribe;
  /** Null when this window is done with it. */
  update(state: RoomDesktopTalkBarState | null): void;
  /** How loud the mic is, 0 to 1. */
  level(level: number): void;
}
