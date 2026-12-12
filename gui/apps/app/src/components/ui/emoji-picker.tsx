import { useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import type { AppShortcutPresentation } from "../../lib/app-keybindings";
import type { EMOJI_GROUPS } from "../../lib/emoji-data";

type EmojiGroups = typeof EMOJI_GROUPS;
type Emoji = EmojiGroups[number][1][number];

// One tab icon per Unicode group, in emoji-data.ts order.
const GROUP_ICONS = ["😀", "👋", "🐻", "🍔", "✈️", "⚽", "💡", "🔣", "🏁"];

// Loaded on first open so the 100 KB list stays out of the main bundle.
let emojiGroupsPromise: Promise<EmojiGroups> | null = null;
function loadEmojiGroups() {
  emojiGroupsPromise ??= import("../../lib/emoji-data").then(
    (module) => module.EMOJI_GROUPS,
  );
  return emojiGroupsPromise;
}

// Ranks exact names first, then name matches, then keyword matches.
function searchEmojis(groups: EmojiGroups, query: string): Emoji[] {
  const normalized = query.trim().toLowerCase();
  const terms = normalized.split(/\s+/);
  const tiers: Emoji[][] = [[], [], []];
  for (const [, emojis] of groups) {
    for (const emoji of emojis) {
      const name = ` ${emoji[1].toLowerCase()}`;
      const has = (text: string) =>
        terms.every((term) => text.includes(` ${term}`));
      if (!has(`${name} ${emoji[2]}`)) continue;
      tiers[name === ` ${normalized}` ? 0 : has(name) ? 1 : 2]!.push(emoji);
    }
  }
  return tiers.flat();
}

interface EmojiPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  shortcut: AppShortcutPresentation;
  onPick: (emoji: string) => void;
  disabled?: boolean;
}

export function EmojiPicker({
  open,
  onOpenChange,
  searchRef,
  shortcut,
  onPick,
  disabled,
}: EmojiPickerProps) {
  const [groups, setGroups] = useState<EmojiGroups | null>(null);
  const [query, setQuery] = useState("");
  const [hovered, setHovered] = useState<Emoji | null>(null);
  const [activeGroup, setActiveGroup] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open && !groups) void loadEmojiGroups().then(setGroups);
  }, [open, groups]);

  const results = groups && query.trim() ? searchEmojis(groups, query) : null;
  const preview = hovered ?? results?.[0] ?? null;

  const pick = (emoji: string) => {
    onPick(emoji);
    handleOpenChange(false);
  };

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (next) return;
    setQuery("");
    setHovered(null);
    setActiveGroup(0);
  };

  const scrollToGroup = (index: number) => {
    const section = scrollRef.current?.querySelector<HTMLElement>(
      `[data-emoji-group="${index}"]`,
    );
    if (scrollRef.current && section) {
      scrollRef.current.scrollTop = section.offsetTop;
    }
    setActiveGroup(index);
  };

  const handleScroll = () => {
    const container = scrollRef.current;
    if (!container || results) return;
    const sections =
      container.querySelectorAll<HTMLElement>("[data-emoji-group]");
    let current = 0;
    sections.forEach((section, index) => {
      if (section.offsetTop <= container.scrollTop + 8) current = index;
    });
    setActiveGroup(current);
  };

  const renderEmoji = (emoji: Emoji) => (
    <button
      key={emoji[0]}
      type="button"
      aria-label={emoji[1]}
      className="flex h-9 items-center justify-center rounded-md text-[22px] leading-none transition-colors hover:bg-state-hover"
      onMouseEnter={() => setHovered(emoji)}
      onClick={() => pick(emoji[0])}
    >
      {emoji[0]}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild onMouseDown={(event) => event.preventDefault()}>
        <button
          ref={triggerRef}
          type="button"
          aria-label="Insert emoji"
          aria-keyshortcuts={shortcut.ariaKeyshortcuts}
          disabled={disabled}
          className="flex h-8 items-center justify-center gap-1.5 rounded-full px-2 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-50 data-[state=open]:bg-state-hover data-[state=open]:text-foreground"
        >
          <Icon name="Smile" className="size-4" />
          <kbd className="hidden whitespace-nowrap rounded border border-foreground/25 px-1.5 py-0.5 font-sans text-xs sm:inline">
            {shortcut.label}
          </kbd>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={8}
        collisionPadding={16}
        mobileTitle="Insert emoji"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          // Mouse and shortcut opens keep the cursor in the name; a keyboard
          // open from the focused button moves to search so Tab can't close it.
          if (document.activeElement === triggerRef.current) {
            searchRef.current?.focus();
          }
        }}
        className="flex w-[348px] flex-col overflow-hidden rounded-xl p-0 sm:max-h-[max(12rem,50dvh-6rem)]"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div className="relative border-b border-border p-1.5">
          <Icon
            name="Search"
            className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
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
              setHovered(null);
              if (scrollRef.current) scrollRef.current.scrollTop = 0;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.stopPropagation();
              if (results?.[0]) pick(results[0][0]);
            }}
            className="h-8 border-0 bg-transparent pl-8 pr-2 text-sm shadow-none focus-visible:ring-0"
          />
        </div>
        {results ? null : (
          <div className="flex justify-between border-b border-border px-1.5 py-1">
            {GROUP_ICONS.map((icon, index) => (
              <button
                key={icon}
                type="button"
                aria-label={groups?.[index]?.[0] ?? icon}
                className={cn(
                  "flex size-8 items-center justify-center rounded-md text-base leading-none opacity-50 grayscale transition hover:opacity-100 hover:grayscale-0",
                  index === activeGroup &&
                    "bg-state-hover opacity-100 grayscale-0",
                )}
                onClick={() => scrollToGroup(index)}
              >
                {icon}
              </button>
            ))}
          </div>
        )}
        <div
          ref={scrollRef}
          className="relative h-72 overflow-y-auto overflow-x-hidden overscroll-contain px-1.5 pb-1.5"
          onScroll={handleScroll}
          onWheel={(event) => event.stopPropagation()}
          onMouseLeave={() => setHovered(null)}
        >
          {!groups ? (
            <p className="py-10 text-center text-xs text-muted-foreground">
              Loading emoji…
            </p>
          ) : results ? (
            results.length ? (
              <div className="grid grid-cols-9 pt-1.5">
                {results.map(renderEmoji)}
              </div>
            ) : (
              <p className="py-10 text-center text-xs text-muted-foreground">
                No emoji found.
              </p>
            )
          ) : (
            groups.map(([name, emojis], index) => (
              <section key={name} data-emoji-group={index}>
                <h3 className="sticky top-0 z-10 bg-popover px-1 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">
                  {name}
                </h3>
                <div className="grid grid-cols-9">
                  {emojis.map(renderEmoji)}
                </div>
              </section>
            ))
          )}
        </div>
        <div className="flex h-11 shrink-0 items-center gap-2 border-t border-border px-3">
          {preview ? (
            <>
              <span className="text-2xl leading-none">{preview[0]}</span>
              <span className="truncate text-xs text-muted-foreground">
                {preview[1]}
              </span>
            </>
          ) : (
            <span className="text-xs text-muted-foreground">Pick an emoji</span>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
