import { useCallback, useRef, useState, type ReactNode } from "react";
import { Button } from "./button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";

interface ConfirmDialogProps {
  modal?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

/** The one popup that asks before a click: narrow, a big title, and no X, because Cancel says it. */
export function ConfirmDialog({
  modal = true,
  open,
  onOpenChange,
  children,
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={modal}>
      {/* md: only, because below 768px DialogContent becomes a bottom drawer. */}
      <DialogContent
        hideCloseButton
        className="md:top-[33%] md:max-w-[440px] md:gap-5"
      >
        {open ? children : null}
      </DialogContent>
    </Dialog>
  );
}

interface ConfirmQuestion {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  /** Red, unless the click takes nothing away. */
  confirmVariant?: "destructive" | "default";
}

interface ConfirmDialogContentProps extends ConfirmQuestion {
  pending?: boolean;
  error?: string | null;
  /** Small note left of the buttons, like a keyboard hint. */
  hint?: ReactNode;
  onConfirm: () => void;
}

export function ConfirmDialogContent({
  title,
  description,
  confirmLabel,
  confirmVariant = "destructive",
  pending = false,
  error = null,
  hint = null,
  onConfirm,
}: ConfirmDialogContentProps) {
  return (
    <>
      <DialogHeader className="space-y-2">
        <DialogTitle className="text-2xl [overflow-wrap:anywhere]">
          {title}
        </DialogTitle>
        <DialogDescription className="text-[13px] leading-relaxed [overflow-wrap:anywhere]">
          {description}
        </DialogDescription>
      </DialogHeader>
      {error === null ? null : (
        <p
          role="alert"
          className="text-[13px] leading-relaxed text-destructive-text [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}
      <DialogFooter>
        {hint === null ? null : (
          <span className="mr-auto hidden items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground sm:flex">
            {hint}
          </span>
        )}
        <DialogClose asChild>
          <Button type="button" variant="secondary" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button
          type="button"
          variant={confirmVariant}
          disabled={pending}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Asks with that popup instead of the browser's own gray one: `if (await ask({ … })) remove();`. Render `popup`
 * next to what asks.
 */
export function useConfirm() {
  const [question, setQuestion] = useState<ConfirmQuestion | null>(null);
  const answer = useRef<((yes: boolean) => void) | null>(null);
  const ask = useCallback(
    (next: ConfirmQuestion) =>
      new Promise<boolean>((resolve) => {
        // A newer question replaces an open one, which counts as a no.
        answer.current?.(false);
        answer.current = resolve;
        setQuestion(next);
      }),
    [],
  );
  const close = (yes: boolean) => {
    answer.current?.(yes);
    answer.current = null;
    setQuestion(null);
  };
  const popup = (
    <ConfirmDialog open={question !== null} onOpenChange={() => close(false)}>
      {question === null ? null : (
        <ConfirmDialogContent {...question} onConfirm={() => close(true)} />
      )}
    </ConfirmDialog>
  );
  return { ask, popup };
}
