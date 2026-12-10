import {
  useCallback,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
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
import { EmojiPicker } from "../ui/emoji-picker";

// Dark mode: a lighter neutral card with a black drop shadow instead of the
// lime-tinted theme border, so the dialog's edge reads without an outline.
export const RENAME_DIALOG_DARK_SHELL_CLASS =
  "dark:border-transparent dark:bg-[color-mix(in_oklab,var(--ink)_10.5%,var(--canvas))] dark:shadow-[0_24px_60px_-12px_rgb(0_0_0/0.7)]";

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
        className={cn(RENAME_DIALOG_DARK_SHELL_CLASS, shellClassName)}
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
  onRename: (name: string) => void;
}

export function RenameDialogContent({
  entityLabel,
  initialName,
  pending,
  autoCapitalize,
  compact = false,
  onRename,
}: RenameDialogContentProps) {
  const [nextName, setNextName] = useState(initialName);
  const [validationMessage, setValidationMessage] = useState<string | null>(
    null,
  );
  const capitalizedLabel = capitalize(entityLabel);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Where the emoji goes: the cursor or selection when the emoji popup opened.
  const emojiRangeRef = useRef<[number, number] | null>(null);

  const saveEmojiRange = () => {
    const input = inputRef.current;
    const length = nextName.length;
    const start = input?.selectionStart ?? length;
    const end = input?.selectionEnd ?? length;
    // The dialog opens with the whole name selected; append instead of replacing it.
    emojiRangeRef.current =
      start === 0 && end === length ? [length, length] : [start, end];
  };

  const insertEmoji = (emoji: string) => {
    const input = inputRef.current;
    const [start, end] = emojiRangeRef.current ?? [
      nextName.length,
      nextName.length,
    ];
    const before = nextName.slice(0, start);
    const atEnd = end === nextName.length;
    const text = atEnd && before && !before.endsWith(" ") ? ` ${emoji}` : emoji;
    setNextName(before + text + nextName.slice(end));
    setValidationMessage(null);
    const cursor = start + text.length;
    emojiRangeRef.current = [cursor, cursor];
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(cursor, cursor);
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    const trimmedName = nextName.trim();
    if (!trimmedName) {
      setValidationMessage(`${capitalizedLabel} name cannot be empty.`);
      return;
    }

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
        className={compact ? "space-y-3" : "space-y-4"}
        onSubmit={handleSubmit}
      >
        <div className={compact ? "space-y-1.5" : "space-y-2"}>
          <Input
            ref={inputRef}
            aria-label={`${capitalizedLabel} name`}
            className="h-auto rounded-none border-0 border-b-2 px-0 pb-2 text-lg font-medium tracking-tight [border-image:linear-gradient(90deg,color-mix(in_oklab,var(--ink)_55%,transparent)_60%,transparent)_1] focus-visible:ring-0"
            value={nextName}
            autoCapitalize={autoCapitalize}
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setNextName(event.target.value);
              setValidationMessage(null);
            }}
          />
          {validationMessage ? (
            <p className="text-sm text-destructive">{validationMessage}</p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
            <kbd className="rounded border border-foreground/25 px-1.5 py-0.5 font-sans">
              ↵
            </kbd>
            to save
          </span>
          <div className="mr-auto">
            <EmojiPicker
              onOpen={saveEmojiRange}
              onPick={insertEmoji}
              disabled={pending}
            />
          </div>
          <DialogClose asChild>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="rounded-full px-4 text-[13px]"
            >
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="submit"
            size="sm"
            className="rounded-full border-0 px-4 text-[13px] font-semibold"
            disabled={pending}
          >
            Save
          </Button>
        </div>
      </form>
    </>
  );
}
