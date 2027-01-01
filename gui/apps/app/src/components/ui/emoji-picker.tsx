import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import type { AppShortcutPresentation } from "@/lib/settings/shortcuts";
import type { EMOJI_GROUPS } from "../../lib/emoji-data";

type Emoji = (typeof EMOJI_GROUPS)[number][1][number];

// One full row of the grid.
const MAX_RECENT_EMOJIS = 8;
const RECENT_EMOJIS_STORAGE_KEY = "room.recentEmojis";

// Loaded on first open so the 100 KB list stays out of the main bundle.
let emojisPromise: Promise<Emoji[]> | null = null;
function loadEmojis() {
  emojisPromise ??= import("../../lib/emoji-data").then((module) =>
    module.EMOJI_GROUPS.flatMap(([, emojis]) => emojis),
  );
  return emojisPromise;
}

function readRecentEmojis(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY) ?? "[]",
    );
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function saveRecentEmoji(emoji: string): void {
  const recents = [
    emoji,
    ...readRecentEmojis().filter((item) => item !== emoji),
  ].slice(0, MAX_RECENT_EMOJIS);
  try {
    localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(recents));
  } catch {}
}

// Ranks exact names first, then name matches, then keyword matches.
function searchEmojis(emojis: Emoji[], query: string): Emoji[] {
  const normalized = query.trim().toLowerCase();
  const terms = normalized.split(/\s+/);
  const tiers: Emoji[][] = [[], [], []];
  for (const emoji of emojis) {
    const name = ` ${emoji[1].toLowerCase()}`;
    const has = (text: string) =>
      terms.every((term) => text.includes(` ${term}`));
    if (!has(`${name} ${emoji[2]}`)) continue;
    tiers[name === ` ${normalized}` ? 0 : has(name) ? 1 : 2]!.push(emoji);
  }
  return tiers.flat();
}

interface EmojiPickerProps {
  /** The picker opens under this, not under its own small button, so it covers nothing in the popup. */
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  autoFocusSearch: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  shortcut: AppShortcutPresentation;
  /** The picked emoji, or "" for none. */
  value: string;
  onPick: (emoji: string) => void;
  disabled?: boolean;
}

export function EmojiPicker({
  anchorRef,
  open,
  onOpenChange,
  autoFocusSearch,
  searchRef,
  shortcut,
  value,
  onPick,
  disabled,
}: EmojiPickerProps) {
  const [emojis, setEmojis] = useState<Emoji[] | null>(null);
  const [query, setQuery] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const label = value ? "Change emoji" : "Add emoji";

  useEffect(() => {
    if (open && !emojis) void loadEmojis().then(setEmojis);
  }, [open, emojis]);

  const results = emojis && query.trim() ? searchEmojis(emojis, query) : null;
  const recents = useMemo(
    () =>
      open && emojis
        ? readRecentEmojis().flatMap((recent) =>
            emojis.filter((emoji) => emoji[0] === recent),
          )
        : [],
    [open, emojis],
  );

  const pick = (emoji: string) => {
    if (emoji) saveRecentEmoji(emoji);
    onPick(emoji);
    handleOpenChange(false);
  };

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) setQuery("");
  };

  const renderEmoji = (emoji: Emoji) => (
    <button
      key={emoji[0]}
      type="button"
      aria-label={emoji[1]}
      className="flex h-8 cursor-pointer items-center justify-center rounded-md text-[19px] leading-none transition-colors hover:bg-state-hover"
      onClick={() => pick(emoji[0])}
    >
      {emoji[0]}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger
              asChild
              onMouseDown={(event) => event.preventDefault()}
            >
              <button
                ref={triggerRef}
                type="button"
                aria-label={label}
                aria-keyshortcuts={shortcut.ariaKeyshortcuts}
                disabled={disabled}
                className={cn(
                  "relative isolate flex h-7 w-[18px] shrink-0 cursor-pointer items-center justify-center text-[17px] leading-none text-subtle-foreground outline-none transition-colors before:absolute before:-inset-x-[3px] before:inset-y-0.5 before:-z-10 before:rounded-[7px] before:transition-colors hover:text-foreground hover:before:bg-state-hover focus-visible:before:ring-1 focus-visible:before:ring-ring disabled:pointer-events-none data-[state=open]:text-foreground data-[state=open]:before:bg-state-hover",
                  // Lines the bare plus up with the title above it.
                  !value && "-translate-x-[3px]",
                )}
              >
                {value || <Icon name="Plus" className="size-4" />}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          {/* Gray, not the usual lime: in this popup only Save turns lime. */}
          <TooltipContent
            side="top"
            align="start"
            alignOffset={value ? 0 : 3}
            className="border border-menu-border bg-menu-surface px-2 py-1 text-muted-foreground shadow-menu"
          >
            {label} ({shortcut.label})
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent
        align="start"
        side="bottom"
        // Past the popup's own padding, so it starts below the card.
        sideOffset={32}
        collisionPadding={16}
        mobileTitle={label}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (
            autoFocusSearch ||
            document.activeElement === triggerRef.current
          ) {
            searchRef.current?.focus();
          }
        }}
        className="flex w-[284px] flex-col overflow-hidden rounded-xl p-0 sm:max-h-[max(9rem,50dvh-7.5rem)]"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div className="relative shrink-0 p-2 pb-1">
          <Icon
            name="Search"
            className="pointer-events-none absolute left-4.5 top-1/2 mt-0.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchRef}
            aria-label="Search emoji"
            placeholder="Search emoji"
            value={query}
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value);
              if (scrollRef.current) scrollRef.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.stopPropagation();
              if (results?.[0]) pick(results[0][0]);
            }}
            className={cn(
              "h-8 rounded-lg border-0 bg-state-hover pl-8 pr-2 text-sm shadow-none focus-visible:ring-0",
              value && "pr-17",
            )}
          />
          {value ? (
            <button
              type="button"
              className="absolute right-4.5 top-1/2 mt-0.5 -translate-y-1/2 cursor-pointer text-xs text-muted-foreground transition-colors hover:text-foreground"
              onClick={() => pick("")}
            >
              Remove
            </button>
          ) : null}
        </div>
        {!results && recents.length ? (
          <div
            role="group"
            aria-label="Recent emoji"
            className="mx-2 grid shrink-0 grid-cols-8 border-b border-border py-1"
          >
            {recents.map(renderEmoji)}
          </div>
        ) : null}
        <div
          ref={scrollRef}
          className="h-44 overflow-y-auto overflow-x-hidden overscroll-contain px-2 pb-1.5 pt-1"
          onWheel={(event) => event.stopPropagation()}
        >
          {!emojis || results?.length === 0 ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              {emojis ? "No emoji found." : "Loading emoji…"}
            </p>
          ) : (
            <div className="grid grid-cols-8">
              {(results ?? emojis).map(renderEmoji)}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
