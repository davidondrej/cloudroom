import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  useQuestionFormHost,
  type QuestionShortcut,
} from "@cloudroom/shared-ui/question-form-host";
import {
  answerStateFor,
  buildQuestionAnswers,
  createInitialFormState,
  isQuestionAnswered,
  resolveQuestionShortcutChoice,
  type Question,
  type QuestionAnswer,
  type QuestionFormState,
} from "@cloudroom/shared-ui/question-form-state";

const FREE_TEXT_MIN_HEIGHT = 84;
const FREE_TEXT_MAX_HEIGHT = 158;
const PREVIEW_MAX_HEIGHT = 220;

function fitTextareaHeight(textarea: HTMLTextAreaElement | null): void {
  if (!textarea) return;
  textarea.style.height = "auto";
  const height = Math.min(
    Math.max(textarea.scrollHeight, FREE_TEXT_MIN_HEIGHT),
    FREE_TEXT_MAX_HEIGHT,
  );
  textarea.style.height = `${height}px`;
}

function OptionButton({
  checked,
  label,
  description,
  onSelect,
  shortcut,
}: {
  checked: boolean;
  label: string;
  description?: string;
  onSelect: () => void;
  shortcut?: QuestionShortcut;
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start gap-3 rounded-md px-2 py-2 text-left transition-colors",
        checked ? "bg-surface-selected" : "hover:bg-state-hover",
      )}
    >
      <kbd
        aria-hidden="true"
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md border font-sans text-xs font-medium",
          checked
            ? "border-primary bg-primary/10 text-primary-text"
            : "border-foreground/15 text-muted-foreground",
        )}
      >
        {shortcut ? (
          shortcut.label
        ) : checked ? (
          <Icon name="Check" className="size-3" />
        ) : null}
      </kbd>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">
          {label}
        </span>
        {description ? (
          <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
            {description}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export interface QuestionFormProps {
  questions: readonly Question[];
  disabled: boolean;
  cancelDisabled: boolean;
  onSubmit: (answers: Record<string, QuestionAnswer>) => void;
  onCancel: () => void;
}

export function QuestionForm({
  questions,
  disabled,
  cancelDisabled,
  onSubmit,
  onCancel,
}: QuestionFormProps) {
  const [formState, setFormState] = useState<QuestionFormState>(() =>
    createInitialFormState(questions),
  );
  const [currentIndex, setCurrentIndex] = useState(0);
  const freeTextRef = useRef<HTMLTextAreaElement>(null);
  const isPointerCoarse = usePointerCoarse();
  const { shortcuts, registerChoiceHandler } = useQuestionFormHost();

  const currentQuestion = questions[currentIndex] ?? null;
  const currentState = currentQuestion
    ? answerStateFor(formState, currentQuestion)
    : null;
  const answered = (q: Question, state: QuestionFormState) =>
    isQuestionAnswered(q, answerStateFor(state, q));
  const allAnswered =
    questions.length > 0 && questions.every((q) => answered(q, formState));

  const advance = (state: QuestionFormState): void => {
    if (disabled) return;
    const remaining: number[] = [];
    questions.forEach((q, idx) => {
      if (!answered(q, state)) remaining.push(idx);
    });
    if (remaining.length === 0) {
      onSubmit(buildQuestionAnswers(questions, state));
      return;
    }
    setCurrentIndex(
      remaining.find((idx) => idx > currentIndex) ??
        remaining[0] ??
        currentIndex,
    );
  };

  const pickOption = (question: Question, optionValue: string): void => {
    const prev = answerStateFor(formState, question);
    const selected = !question.multiSelect
      ? [optionValue]
      : prev.selected.includes(optionValue)
        ? prev.selected.filter((v) => v !== optionValue)
        : [...prev.selected, optionValue];
    const next: QuestionFormState = {
      ...formState,
      [question.id]: {
        ...prev,
        selected,
        otherSelected: question.multiSelect && prev.otherSelected,
      },
    };
    setFormState(next);
    if (
      !question.multiSelect &&
      !question.options.some((opt) => opt.preview) &&
      !allAnswered
    ) {
      advance(next);
    }
  };

  const selectOther = (question: Question): void => {
    const prev = answerStateFor(formState, question);
    setFormState({
      ...formState,
      [question.id]: question.multiSelect
        ? { ...prev, otherSelected: !prev.otherSelected }
        : { ...prev, selected: [], otherSelected: true },
    });
  };

  const handleShortcutChoice = useEffectEvent((index: number): boolean => {
    if (!currentQuestion) return false;
    const choice = resolveQuestionShortcutChoice(currentQuestion, index);
    if (!choice) return false;
    if (choice.kind === "option") pickOption(currentQuestion, choice.value);
    else selectOther(currentQuestion);
    return true;
  });

  useEffect(() => {
    if (disabled) return;
    return registerChoiceHandler((index) => handleShortcutChoice(index));
  }, [disabled, registerChoiceHandler]);

  const currentQuestionId = currentQuestion?.id;
  const otherSelected = currentState?.otherSelected ?? false;
  const otherText = currentState?.otherText ?? "";
  useLayoutEffect(() => {
    if (otherSelected) fitTextareaHeight(freeTextRef.current);
  }, [currentQuestionId, otherSelected, otherText]);

  if (!currentQuestion || !currentState) return null;

  const hasMultipleQuestions = questions.length > 1;
  const hasPreview = currentQuestion.options.some((opt) => opt.preview);
  const showFooter =
    allAnswered ||
    currentQuestion.multiSelect ||
    currentState.otherSelected ||
    hasPreview;
  const currentAnswered = answered(currentQuestion, formState);
  const isLastOpen = questions.every(
    (q, idx) => idx === currentIndex || answered(q, formState),
  );
  const noteStart = currentQuestion.prompt.search(/\?\s/) + 1;

  const confirm = () => {
    if (currentAnswered) advance(formState);
  };

  const handleFreeTextKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    if (!event.repeat) confirm();
  };

  const cancelButton = (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={cancelDisabled}
      onClick={onCancel}
      className="-my-1 -mr-2 h-6 shrink-0 px-2 font-normal text-subtle-foreground"
    >
      Cancel
    </Button>
  );

  return (
    <div className="flex max-h-[calc(100dvh-6rem)] min-h-0 flex-col text-xs text-muted-foreground">
      {hasMultipleQuestions ? (
        <div className="mb-3 flex shrink-0 items-center gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-4 overflow-x-auto">
            {questions.map((question, idx) => {
              const isActive = idx === currentIndex;
              return (
                <button
                  key={question.id}
                  type="button"
                  onClick={() => setCurrentIndex(idx)}
                  aria-pressed={isActive}
                  title={question.prompt}
                  className={cn(
                    "flex shrink-0 items-center gap-1 rounded-sm text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isActive
                      ? "text-foreground"
                      : "text-subtle-foreground hover:text-foreground",
                  )}
                >
                  {answered(question, formState) ? (
                    <Icon
                      name="Check"
                      className="size-3 text-primary-text"
                      aria-hidden
                    />
                  ) : null}
                  <span className="truncate" style={{ maxWidth: "180px" }}>
                    {question.shortLabel}
                  </span>
                </button>
              );
            })}
          </div>
          {cancelButton}
        </div>
      ) : null}

      <div className="min-h-0 touch-pan-y overflow-y-auto overscroll-contain px-2 -mx-2">
        <fieldset disabled={disabled} className="min-w-0">
          <legend className="sr-only">{currentQuestion.prompt}</legend>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1 whitespace-pre-line text-base font-semibold leading-snug text-foreground">
              {noteStart > 0 ? (
                <>
                  {currentQuestion.prompt.slice(0, noteStart)}
                  <span className="font-normal text-muted-foreground">
                    {currentQuestion.prompt.slice(noteStart)}
                  </span>
                </>
              ) : (
                currentQuestion.prompt
              )}
            </div>
            {hasMultipleQuestions ? null : cancelButton}
          </div>

          <div className="mt-2.5 -mx-2 space-y-0.5">
            {currentQuestion.options.map((option, idx) => {
              const checked = currentState.selected.includes(option.value);
              return (
                <div key={option.value}>
                  <OptionButton
                    checked={checked}
                    label={option.label}
                    description={option.description}
                    onSelect={() => pickOption(currentQuestion, option.value)}
                    shortcut={shortcuts.get(String(idx))}
                  />
                  {checked && option.preview ? (
                    <pre
                      className="mx-2.5 mb-1 mt-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-raised px-2.5 py-2 font-mono text-xs leading-relaxed text-foreground"
                      style={{ maxHeight: `${PREVIEW_MAX_HEIGHT}px` }}
                    >
                      {option.preview}
                    </pre>
                  ) : null}
                </div>
              );
            })}
            {currentQuestion.allowFreeText &&
            currentQuestion.options.length > 0 ? (
              <OptionButton
                checked={currentState.otherSelected}
                label="Other…"
                onSelect={() => selectOther(currentQuestion)}
                shortcut={shortcuts.get(String(currentQuestion.options.length))}
              />
            ) : null}
          </div>

          {currentState.otherSelected ? (
            <textarea
              ref={freeTextRef}
              aria-label={`${currentQuestion.shortLabel} answer`}
              value={currentState.otherText}
              rows={1}
              autoFocus={!isPointerCoarse}
              autoComplete="off"
              onChange={(event) => {
                setFormState({
                  ...formState,
                  [currentQuestion.id]: {
                    ...currentState,
                    otherText: event.target.value,
                  },
                });
                fitTextareaHeight(event.target);
              }}
              onKeyDown={handleFreeTextKeyDown}
              placeholder="Type your own answer…"
              className="mt-2 w-full resize-none overflow-y-auto rounded-md border border-border bg-surface-raised px-3 py-2 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-ring/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
              style={{
                minHeight: `${FREE_TEXT_MIN_HEIGHT}px`,
                maxHeight: `${FREE_TEXT_MAX_HEIGHT}px`,
              }}
            />
          ) : null}
        </fieldset>
      </div>

      {showFooter ? (
        <div className="mt-3 flex shrink-0 items-center justify-between gap-2">
          <span>
            {currentQuestion.multiSelect ? "Pick any that apply" : null}
          </span>
          <Button
            type="button"
            size="sm"
            disabled={disabled || !currentAnswered}
            onClick={confirm}
          >
            {disabled ? (
              <Icon name="Spinner" className="size-3 animate-spin" />
            ) : null}
            {isLastOpen ? "Submit" : "Next"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
