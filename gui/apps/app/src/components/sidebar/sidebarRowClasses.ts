import {
  COARSE_POINTER_CHILD_ICON_BUTTON_CLASS,
  COARSE_POINTER_DOT_SIZE_CLASS,
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { CONTEXT_SELECTION_SURFACE_CLASS } from "@/components/ui/context-selection";

const INDENT_METRICS = Object.freeze({
  rootInsetPx: 8,
  levelStepPx: 24,
  guideCenterOffsetPx: 7,
});

const CONTROL_SURFACES = Object.freeze({
  tone: [
    "text-subtle-foreground",
    "hover:text-muted-foreground",
    "focus-visible:text-muted-foreground",
    "data-[state=open]:text-muted-foreground",
  ].join(" "),
  backgrounds: [
    "hover:bg-state-hover",
    "focus-visible:bg-state-hover",
    "active:bg-state-active",
    "data-[state=open]:bg-state-active",
    "data-[state=open]:hover:bg-state-active",
    "data-[state=open]:focus-visible:bg-state-active",
  ].join(" "),
});

const ROW_SURFACES = Object.freeze({
  base: "flex w-full items-center gap-2 rounded-md pr-0 text-sm transition-colors",
  glyphSlot:
    "inline-flex shrink-0 items-center justify-center text-subtle-foreground",
  text: "text-sidebar-foreground",
  groupText: "text-muted-foreground",
  standardPadding: "pl-2",
  selected: `${CONTEXT_SELECTION_SURFACE_CLASS} bb-sidebar-selected-row text-sidebar-foreground`,
  interactive:
    "cursor-pointer text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
  splitOpen: "bb-sidebar-open-in-split-row",
  computerUse: "bb-sidebar-computer-use-row",
});

const STATUS_TOKENS = Object.freeze({
  unreadDot: `rounded-full bg-foreground ${COARSE_POINTER_DOT_SIZE_CLASS}`,
  // Red on a row that burns credits fast (.room-credit-burn in theme.css).
  workingColor:
    "text-[color:var(--room-working,color-mix(in_oklab,var(--muted-foreground)_50%,transparent))]",
  successColor: "text-success-foreground",
  successDot:
    "size-[5px] rounded-full bg-muted-foreground/60 max-md:pointer-coarse:size-1.5",
  // The soft yellow "Needs you" chip (David, 2026-11-13, design Y3), here and on the phone's home list.
  needsYouChip:
    "rounded-full border border-attention/55 px-2 text-[11.5px] leading-[18px] font-semibold text-attention",
});

export const SIDEBAR_ROW_BASE_CLASS = ROW_SURFACES.base;
export const SIDEBAR_ROW_GLYPH_SLOT_CLASS = ROW_SURFACES.glyphSlot;
export const SIDEBAR_STANDARD_ROW_PADDING_CLASS = ROW_SURFACES.standardPadding;
export const SIDEBAR_ROW_TEXT_CLASS = ROW_SURFACES.text;
export const SIDEBAR_GROUP_TEXT_CLASS = ROW_SURFACES.groupText;
export const SIDEBAR_ROW_INTERACTIVE_STATE_CLASS = ROW_SURFACES.interactive;
export const SIDEBAR_ROW_SELECTED_STATE_CLASS = ROW_SURFACES.selected;
export const SIDEBAR_ROW_OPEN_IN_SPLIT_STATE_CLASS = ROW_SURFACES.splitOpen;
export const SIDEBAR_ROW_COMPUTER_USE_STATE_CLASS = ROW_SURFACES.computerUse;

export const SIDEBAR_UNREAD_DOT_CLASS = STATUS_TOKENS.unreadDot;
export const SIDEBAR_WORKING_STATUS_COLOR_CLASS = STATUS_TOKENS.workingColor;
export const SIDEBAR_SUCCESS_STATUS_COLOR_CLASS = STATUS_TOKENS.successColor;
export const SIDEBAR_SUCCESS_STATUS_DOT_CLASS = STATUS_TOKENS.successDot;
export const SIDEBAR_NEEDS_YOU_CHIP_CLASS = STATUS_TOKENS.needsYouChip;

export const SIDEBAR_CONTROL_TONE_CLASS = CONTROL_SURFACES.tone;
export const SIDEBAR_CONTROL_STATE_CLASS = `${CONTROL_SURFACES.tone} ${CONTROL_SURFACES.backgrounds}`;
export const SIDEBAR_CONTROL_BUTTON_CLASS = [
  COARSE_POINTER_ROW_ACTION_SIZE_CLASS,
  SIDEBAR_CONTROL_STATE_CLASS,
  "relative m-0 shrink-0 cursor-pointer rounded-md p-0 outline-none ring-sidebar-ring focus-visible:ring-2",
].join(" ");
export const SIDEBAR_CONTROL_PAIR_SIZE_CLASS =
  "h-7 w-[3.625rem] max-md:pointer-coarse:h-9 max-md:pointer-coarse:w-[4.625rem]";

export const SIDEBAR_FOOTER_ACTION_CLASS = cn(
  COARSE_POINTER_CHILD_ICON_BUTTON_CLASS,
  "text-muted-foreground hover:text-sidebar-foreground [&>[data-icon-root]]:opacity-80",
);

export const SIDEBAR_MORE_ACTION_TRIGGER_CLASS = [
  "relative m-1 h-5 w-5",
  "after:absolute after:left-1/2 after:top-1/2 after:h-7 after:w-7 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']",
  "max-md:pointer-coarse:m-0 max-md:pointer-coarse:h-9 max-md:pointer-coarse:w-9 max-md:pointer-coarse:after:hidden",
].join(" ");

export function getSidebarThreadRowPaddingLeft(depth: number): number {
  return INDENT_METRICS.rootInsetPx + depth * INDENT_METRICS.levelStepPx;
}

export function getSidebarThreadGroupLineLeft(depth: number): number {
  return (
    getSidebarThreadRowPaddingLeft(depth) + INDENT_METRICS.guideCenterOffsetPx
  );
}
