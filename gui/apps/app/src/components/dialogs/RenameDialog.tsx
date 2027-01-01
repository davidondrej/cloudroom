import {
  useCallback,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { isMacKeyboardPlatform, matchesAppShortcut } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { browserPlatform, presentAppShortcut } from "@/lib/settings/shortcuts";
import { EmojiPicker } from "../ui/emoji-picker";

const EMOJI_SHORTCUT = {
  key: "e",
  mod: true,
  meta: false,
  control: false,
  alt: false,
  shift: false,
};

// One emoji at the start of a name: a flag, a keycap, or a pictograph. No `v` flag: Safari 16 rejects it.
const LEADING_EMOJI =
  /^(?:\p{Regional_Indicator}{2}|[\d#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*)/u;

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

interface RenameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shellClassName?: string;
  children: ReactNode;
}

export function RenameDialog({
  open,
  onOpenChange,
  shellClassName,
  children,
}: RenameDialogProps) {
  const isPointerCoarse = usePointerCoarse();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const capturedOpenFocusRef = useRef(false);

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      if (!capturedOpenFocusRef.current) {
        const activeElement = document.activeElement;
        returnFocusRef.current =
          activeElement instanceof HTMLElement &&
          activeElement !== document.body
            ? activeElement
            : null;
        capturedOpenFocusRef.current = true;
      }

      event.preventDefault();
      if (isPointerCoarse) return;

      const input =
        contentRef.current?.querySelector<HTMLInputElement>("input");
      if (input) {
        input.focus();
        input.select();
      }
    },
    [isPointerCoarse],
  );

  const handleAfterCloseAutoFocus = useCallback(() => {
    const returnFocus = returnFocusRef.current;
    returnFocusRef.current = null;
    capturedOpenFocusRef.current = false;
    if (
      returnFocus?.isConnected &&
      returnFocus.closest('[aria-hidden="true"], [inert]') === null
    ) {
      returnFocus.focus({ preventScroll: true });
    }
  }, []);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        // Closes at once: its content is gone by then, so a fade would show an empty box.
        className={cn(shellClassName, "data-[state=closed]:animate-none!")}
        hideCloseButton
        onOpenAutoFocus={handleOpenAutoFocus}
        onAfterCloseAutoFocus={handleAfterCloseAutoFocus}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

interface RenameDialogContentProps {
  entityLabel: string;
  initialName: string;
  pending: boolean;
  autoCapitalize: "words" | "sentences";
  compact?: boolean;
  maxLength?: number;
  /** Why the last save failed. Typing hides it. */
  errorMessage?: string | null;
  onRename: (name: string) => void;
}

export function RenameDialogContent({
  entityLabel,
  initialName,
  pending,
  autoCapitalize,
  compact = false,
  maxLength,
  errorMessage = null,
  onRename,
}: RenameDialogContentProps) {
  const [emoji, setEmoji] = useState(
    () => initialName.match(LEADING_EMOJI)?.[0] ?? "",
  );
  const [nextName, setNextName] = useState(() =>
    initialName.slice(emoji.length).trimStart(),
  );
  const [validationMessage, setValidationMessage] = useState<string | null>(
    null,
  );
  const [hiddenError, setHiddenError] = useState<string | null>(null);
  const shownMessage =
    validationMessage ?? (errorMessage === hiddenError ? null : errorMessage);
  const capitalizedLabel = capitalize(entityLabel);
  const formRef = useRef<HTMLFormElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const emojiSearchRef = useRef<HTMLInputElement | null>(null);
  const [emojiOpenedBy, setEmojiOpenedBy] = useState<
    "shortcut" | "button" | null
  >(null);
  const platform = browserPlatform();
  const isMac = isMacKeyboardPlatform(platform);

  const pickEmoji = (next: string) => {
    setEmoji(next);
    setValidationMessage(null);
    setHiddenError(errorMessage);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    const trimmedName = `${emoji} ${nextName}`.trim();
    if (!trimmedName) {
      setValidationMessage(`${capitalizedLabel} name cannot be empty.`);
      return;
    }

    setHiddenError(null);
    onRename(trimmedName);
  };

  return (
    <>
      <DialogTitle className="text-[13px] font-medium text-muted-foreground">
        Rename {entityLabel}
      </DialogTitle>
      <DialogDescription className="sr-only">
        Enter a new {entityLabel} name.
      </DialogDescription>
      <form
        ref={formRef}
        className={compact ? "space-y-3" : "space-y-4"}
        onSubmit={handleSubmit}
        onKeyDown={(event) => {
          if (pending || event.nativeEvent.isComposing) return;
          if (
            event.key === "Tab" &&
            !event.shiftKey &&
            event.target === inputRef.current &&
            emojiOpenedBy &&
            emojiSearchRef.current
          ) {
            event.preventDefault();
            emojiSearchRef.current.focus();
            return;
          }
          if (!matchesAppShortcut(event, EMOJI_SHORTCUT, isMac)) return;
          event.preventDefault();
          event.stopPropagation();
          if (emojiOpenedBy) emojiSearchRef.current?.focus();
          else setEmojiOpenedBy("shortcut");
        }}
      >
        <div className={compact ? "space-y-1.5" : "space-y-2"}>
          <div className="flex items-center gap-1.5 border-b-2 pb-2 [border-image:linear-gradient(90deg,color-mix(in_oklab,var(--ink)_55%,transparent)_60%,transparent)_1]">
            <EmojiPicker
              anchorRef={formRef}
              open={emojiOpenedBy !== null}
              autoFocusSearch={emojiOpenedBy === "shortcut"}
              onOpenChange={(open) => {
                setEmojiOpenedBy(open ? "button" : null);
                if (
                  !open &&
                  document.activeElement === emojiSearchRef.current
                ) {
                  inputRef.current?.focus({ preventScroll: true });
                }
              }}
              searchRef={emojiSearchRef}
              shortcut={presentAppShortcut(EMOJI_SHORTCUT, platform)}
              value={emoji}
              onPick={pickEmoji}
              disabled={pending}
            />
            <Input
              ref={inputRef}
              aria-label={`${capitalizedLabel} name`}
              className="h-auto min-w-0 flex-1 rounded-none border-0 px-0 py-0 text-lg font-medium tracking-tight selection:bg-foreground/15 focus-visible:ring-0 disabled:opacity-100"
              value={nextName}
              autoCapitalize={autoCapitalize}
              autoCorrect="off"
              spellCheck={false}
              disabled={pending}
              maxLength={
                maxLength && emoji ? maxLength - emoji.length - 1 : maxLength
              }
              onKeyDown={(event) => {
                // At the start of the name, Backspace removes the emoji too.
                const { selectionStart, selectionEnd } = event.currentTarget;
                if (event.key !== "Backspace" || selectionStart || selectionEnd)
                  return;
                setEmoji("");
              }}
              onChange={(event) => {
                setNextName(event.target.value);
                setValidationMessage(null);
                setHiddenError(errorMessage);
              }}
            />
          </div>
          {shownMessage ? (
            <p className="text-sm text-destructive">{shownMessage}</p>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
            <kbd className="rounded border border-foreground/25 px-1.5 py-0.5 font-sans">
              ↵
            </kbd>
            to save
          </span>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="rounded-full px-4 text-[13px] text-muted-foreground"
            >
              Cancel
            </Button>
          </DialogClose>
          {/* Gray until you reach for it, then lime (David, 2026-12-24). Fades both ways, and stays lime while it saves. */}
          <Button
            type="submit"
            size="sm"
            className="rounded-full border-0 bg-foreground/20 px-4 text-[13px] font-semibold text-foreground hover:bg-primary hover:text-primary-foreground hover:duration-150 active:bg-primary active:text-primary-foreground disabled:bg-primary disabled:text-primary-foreground disabled:opacity-100"
            disabled={pending}
          >
            Save
          </Button>
        </div>
      </form>
    </>
  );
}
