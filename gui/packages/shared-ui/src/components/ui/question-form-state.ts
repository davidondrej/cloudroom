export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
  preview?: string;
}

export interface Question {
  id: string;
  prompt: string;
  shortLabel: string;
  multiSelect: boolean;
  allowFreeText: boolean;
  options: readonly QuestionOption[];
}

export type QuestionAnswer = {
  selected: string[];
  freeText?: string;
};

export interface QuestionAnswerState {
  selected: string[];
  otherSelected: boolean;
  otherText: string;
}

export type QuestionFormState = Record<string, QuestionAnswerState>;

export type QuestionShortcutChoice =
  | { kind: "option"; value: string }
  | { kind: "other" }
  | null;

function emptyAnswerState(question: Question): QuestionAnswerState {
  return {
    selected: [],
    otherSelected: question.options.length === 0,
    otherText: "",
  };
}

function knownOptionValues(
  question: Question,
  values: readonly string[],
): string[] {
  const valid = new Set(question.options.map((opt) => opt.value));
  return values.filter((v) => valid.has(v));
}

export function createInitialFormState(
  questions: readonly Question[],
): QuestionFormState {
  return Object.fromEntries(questions.map((q) => [q.id, emptyAnswerState(q)]));
}

export function answerStateFor(
  formState: QuestionFormState,
  question: Question,
): QuestionAnswerState {
  const existing = Object.hasOwn(formState, question.id)
    ? formState[question.id]
    : undefined;
  return existing ?? emptyAnswerState(question);
}

export function isQuestionAnswered(
  question: Question,
  state: QuestionAnswerState,
): boolean {
  return (
    knownOptionValues(question, state.selected).length > 0 ||
    (state.otherSelected && state.otherText.trim().length > 0)
  );
}

export function buildQuestionAnswers(
  questions: readonly Question[],
  formState: QuestionFormState,
): Record<string, QuestionAnswer> {
  return Object.fromEntries(
    questions.map((question) => {
      const state = answerStateFor(formState, question);
      const trimmed = state.otherText.trim();
      const withFreeText = state.otherSelected && trimmed.length > 0;
      const selected =
        !question.multiSelect && state.otherSelected
          ? []
          : knownOptionValues(question, state.selected);
      const answer: QuestionAnswer = withFreeText
        ? { selected, freeText: trimmed }
        : { selected };
      return [question.id, answer] as const;
    }),
  );
}

export function resolveQuestionShortcutChoice(
  question: Question,
  index: number,
): QuestionShortcutChoice {
  const option = question.options[index];
  if (option) return { kind: "option", value: option.value };
  if (
    question.allowFreeText &&
    question.options.length > 0 &&
    index === question.options.length
  ) {
    return { kind: "other" };
  }
  return null;
}
