import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { QUESTION_SELECT_APP_COMMAND_IDS, type PendingInteractionUserQuestionQuestion } from "@cloudroom/domain";
import { QuestionForm } from "@cloudroom/shared-ui/question-form";
import { QuestionFormHostProvider } from "@cloudroom/shared-ui/question-form-host";
import {
  useAppCommandContext,
  useAppCommandShortcuts,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body";
import { useResolveThreadPendingInteraction } from "@/hooks/mutations/thread-interaction-mutations";
import { useStopThread } from "@/hooks/mutations/thread-runtime-mutations";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { isEditableKeyboardTarget } from "@/lib/settings/shortcuts";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";

export const SCROLL_FOOTER_ATTRIBUTE = "data-scroll-footer";
const FLEX_CARD_ATTR = "data-sticky-footer-flex";
// Chat kept visible above the card: this much, or a third of a small window,
// but never at the cost of a card's room for one option and Submit (#3677).
const CHAT_STRIP_MAX_PX = 180;
const CARD_MIN_PX = 120;

export function useStickyFooterAvailableHeight(cardRef: RefObject<HTMLElement | null>): number | null {
  const getScroll = useBottomAnchoredScroll()?.getScrollElement ?? null;
  const [maxHeight, setMaxHeight] = useState<number | null>(null);

  useEffect(() => {
    const node = cardRef.current;
    const scroller = getScroll?.() ?? null;
    const footer = node?.closest<HTMLElement>(`[${SCROLL_FOOTER_ATTRIBUTE}]`);
    if (!node || !scroller || !footer) {
      setMaxHeight(null);
      return;
    }

    node.setAttribute(FLEX_CARD_ATTR, "");
    const update = () => {
      const cards = footer.querySelectorAll<HTMLElement>(`[${FLEX_CARD_ATTR}]`);
      let flexHeight = 0;
      cards.forEach((el) => (flexHeight += el.offsetHeight));
      const fixed = footer.offsetHeight - flexHeight;
      const view = scroller.clientHeight;
      const count = Math.max(1, cards.length);
      const strip = Math.max(0, Math.min(CHAT_STRIP_MAX_PX, Math.floor(view / 3), view - fixed - count * CARD_MIN_PX));
      const next = Math.floor(Math.max(0, view - fixed - strip) / count);
      setMaxHeight((prev) => (prev === next ? prev : next));
    };

    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    observer?.observe(footer);
    return () => {
      observer?.disconnect();
      node.removeAttribute(FLEX_CARD_ATTR);
    };
  }, [cardRef, getScroll]);

  return maxHeight;
}

export function ThreadQuestionFormHost({ children }: { children: ReactNode }) {
  const handlerRef = useRef<((index: number) => boolean) | null>(null);
  const [active, setActive] = useState(false);
  const focused = useOptionalPaneContext()?.isFocused ?? true;
  const bindings = useAppCommandShortcuts(QUESTION_SELECT_APP_COMMAND_IDS);

  const registerChoiceHandler = useCallback((fn: (index: number) => boolean) => {
    handlerRef.current = fn;
    setActive(true);
    return () => {
      handlerRef.current = null;
      setActive(false);
    };
  }, []);

  const value = useMemo(
    () => ({
      shortcuts: new Map(
        QUESTION_SELECT_APP_COMMAND_IDS.flatMap((cmd, i) => {
          const b = bindings.get(cmd);
          return b ? [[String(i), b] as const] : [];
        }),
      ),
      registerChoiceHandler,
    }),
    [bindings, registerChoiceHandler],
  );

  const enabled = focused && active;
  useAppCommandContext("questionOpen", enabled);
  useIndexedAppCommandHandlers(
    QUESTION_SELECT_APP_COMMAND_IDS,
    (index, inv) => (enabled && !isEditableKeyboardTarget(inv.target) ? (handlerRef.current?.(index) ?? false) : false),
    100,
    enabled,
  );

  return <QuestionFormHostProvider value={value}>{children}</QuestionFormHostProvider>;
}

export function UserQuestionAnswerForm({
  interactionId,
  isResolving,
  questions,
  threadId,
}: {
  interactionId: string;
  isResolving: boolean;
  questions: readonly PendingInteractionUserQuestionQuestion[];
  threadId: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const maxHeight = useStickyFooterAvailableHeight(ref);
  const resolve = useResolveThreadPendingInteraction();
  const stop = useStopThread();

  const normalized = useMemo(
    () => questions.map((q, i) => ({ ...q, shortLabel: q.shortLabel ?? `Question ${i + 1}`, options: q.options ?? [] })),
    [questions],
  );
  const busy = resolve.isPending || isResolving;
  const error = resolve.error
    ? getMutationErrorMessage({
        error: resolve.error,
        fallbackMessage: "Failed to submit answer",
        lifecycleOperation: "resolve_interaction",
      })
    : null;

  return (
    <div ref={ref} className="flex min-h-0 flex-col" style={maxHeight === null ? undefined : { maxHeight }}>
      <QuestionForm
        key={interactionId}
        questions={normalized}
        disabled={busy}
        cancelDisabled={busy || stop.isPending}
        onSubmit={(answers) => {
          void resolve.mutateAsync({ threadId, interactionId, resolution: { kind: "user_answer", answers } }).catch(() => {});
        }}
        onCancel={() => stop.mutate(threadId)}
      />
      {error ? (
        <div className="mt-2 shrink-0 rounded-md border border-surface-destructive-border bg-surface-destructive px-3 py-2 text-xs text-destructive-text">
          {error}
        </div>
      ) : null}
    </div>
  );
}
