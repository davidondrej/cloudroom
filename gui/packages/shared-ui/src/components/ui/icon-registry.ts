import type { ComponentType } from "react";
import type { IconSvgElement } from "./hugeicons-icon";

export const EXTENDED_ICON_NAMES = [
  "AiBrain01",
  "AiBrowser",
  "AiContentGenerator01",
  "AlignLeft",
  "AppleLogo",
  "AppWindow",
  "ArchiveRestore",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowReloadHorizontal",
  "ArrowUp",
  "ArrowUpDown",
  "ArrowTurnBackward",
  "ArrowTurnDown",
  "ArrowTurnForward",
  "ArrowUpRight",
  "Battery",
  "Beaker",
  "BellDot",
  "Browser",
  "Brain",
  "Calendar",
  "CalendarCheckOut02",
  "ChartColumn",
  "ChevronUp",
  "ChevronsDown",
  "ChevronsUp",
  "ChevronsUpDown",
  "CircleArrowShrink",
  "Clean",
  "Clock",
  "Cloud",
  "CloudOff",
  "Coffee",
  "Columns2",
  "CornerDownLeft",
  "CornerDownRight",
  "CreditCard",
  "Cursor",
  "Discord",
  "DiscordLogo",
  "DataTransfer",
  "DateTime",
  "Github",
  "GithubLogo",
  "DragDropHorizontal",
  "DragDropVertical",
  "EditFile",
  "ElectricPlugs",
  "Eye",
  "EyeOff",
  "Explore",
  "ExternalLink",
  "FileDiff",
  "File",
  "FileAttachment",
  "FileQuestion",
  "FileText",
  "FileAudio",
  "FileCode",
  "FileSpreadsheet",
  "FileVideo",
  "FileZip",
  "FolderOpen",
  "FolderEdit",
  "FolderMinus",
  "Fork",
  "GitBranch",
  "GitMerge",
  "GitPullRequest",
  "GitPullRequestArrow",
  "GitPullRequestClosed",
  "GitPullRequestDraft",
  "Globe",
  "HardDrive",
  "GridView",
  "Image",
  "Laptop",
  "Server",
  "Layers",
  "Limitation",
  "Link",
  "ListView",
  "Lock",
  "LogOut",
  "Mail",
  "Memory",
  "Cpu",
  "MailOpen",
  "Maximize2",
  "Mic",
  "Minimize2",
  "MoveTo",
  "NewTab",
  "PackageReceive",
  "Palette",
  "PanelBottom",
  "PanelRight",
  "Paperclip",
  "Pause",
  "PictureInPicture",
  "Pin",
  "PinOff",
  "Play",
  "Plug02",
  "Plus",
  "Puzzle",
  "Repeat",
  "RotateCcw",
  "Rows2",
  "SecurityCheck",
  "Sent",
  "SideChat",
  "Smartphone",
  "Smile",
  "Sort",
  "Square",
  "SquareLock02",
  "SquareUnlock02",
  "Star",
  "TextWrap",
  "TimeSchedule",
  "UserRound",
  "Volume",
  "VolumeOff",
  "ZoomIn",
  "WifiOff",
  "ZoomOut",
] as const;

export type ExtendedIconName = (typeof EXTENDED_ICON_NAMES)[number];

export type ExtendedIconMap = Readonly<
  Record<ExtendedIconName, IconSvgElement>
>;

interface AppIconDefinition {
  component: ComponentType<{ className?: string }>;
  key: string;
}

function createRegistryStore<T>(initial: T, skipEqual = false) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (skipEqual && value === next) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const extendedStore = createRegistryStore<ExtendedIconMap | null>(null, true);
const appIconStore = createRegistryStore<
  ReadonlyMap<string, AppIconDefinition>
>(new Map());

export function registerExtendedIcons(map: ExtendedIconMap): void {
  extendedStore.set(map);
}

export const getExtendedIcons = extendedStore.get;
export const subscribeExtendedIcons = extendedStore.subscribe;

export function setAppIcons(
  next: ReadonlyMap<string, AppIconDefinition>,
): void {
  appIconStore.set(next);
}

export function getAppIcon(name: string): AppIconDefinition | undefined {
  return appIconStore.get().get(name);
}

export const subscribeAppIcons = appIconStore.subscribe;
