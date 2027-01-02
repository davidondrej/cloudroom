/** What the user did: from the pill to the shell, and on to the app window. */
export const TALK_BAR_ACTION_CHANNEL = "room-desktop:talk-bar-action";
export const TALK_BAR_STATE_CHANNEL = "room-desktop:talk-bar-state";
export const TALK_BAR_LEVEL_CHANNEL = "room-desktop:talk-bar-level";
/** From the shell to the pill. */
export const TALK_BAR_VIEW_CHANNEL = "room-desktop:talk-bar-view";
/** Where the pill and its words are in the window, whenever that changes. */
export const TALK_BAR_BOX_CHANNEL = "room-desktop:talk-bar-box";

export interface TalkBarBox {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The glass behind it fades along. */
  opacity: number;
}
export interface TalkBarBoxes {
  pill: TalkBarBox;
  caption: TalkBarBox | null;
  /** Their text waits to be edited, so it takes clicks too. Anywhere else, clicks go to the app below. */
  isEditable: boolean;
}

export type TalkBarView =
  | { type: "show"; id: number; handsFree: boolean; note: string | null }
  | { type: "hide" }
  /** The talk key, while the text waits. */
  | { type: "submit" };
