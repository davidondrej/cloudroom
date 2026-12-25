import {
  ProviderResponseEncodeError,
  type PendingInteractionUserQuestionQuestion,
  type UserQuestionPendingInteractionPayload,
  type UserQuestionPendingInteractionResolution,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type {
  ClaudeUserQuestion,
  ClaudeUserQuestionOutput,
  ClaudeUserQuestionRequestParams,
} from "./user-question-schema.js";

export function buildClaudeUserQuestionPayload(
  args: ClaudeUserQuestionRequestParams,
): UserQuestionPendingInteractionPayload {
  return {
    kind: "user_question",
    questions: args.questions.map((item, qIdx) => {
      const id = `${args.itemId}:question-${qIdx + 1}`;
      return {
        allowFreeText: true,
        id,
        multiSelect: item.multiSelect,
        options: item.options.map((opt, oIdx) => ({
          label: opt.label,
          value: `${id}:option-${oIdx + 1}`,
          ...(opt.description.trim() ? { description: opt.description } : {}),
        })),
        prompt: item.question,
        shortLabel: item.header,
      };
    }),
  };
}

function encodeQuestionBackToClaude(
  q: PendingInteractionUserQuestionQuestion,
): ClaudeUserQuestion {
  if (!q.options || q.options.length === 0) {
    throw new ProviderResponseEncodeError(
      `User question '${q.id}' has no options to return to Claude`,
    );
  }
  return {
    header: q.shortLabel ?? q.prompt.slice(0, 12),
    multiSelect: q.multiSelect,
    options: q.options.map((opt) => ({
      description: opt.description ?? opt.label,
      label: opt.label,
    })),
    question: q.prompt,
  };
}

function encodeSingleAnswer(
  q: PendingInteractionUserQuestionQuestion,
  resolution: UserQuestionPendingInteractionResolution,
): { text: string; note?: string } {
  const answer = resolution.answers[q.id];
  if (!answer) {
    throw new ProviderResponseEncodeError(
      `Missing answer for user question '${q.id}'`,
    );
  }
  const labelByValue = new Map(
    (q.options ?? []).map((opt) => [opt.value, opt.label]),
  );
  const chosenLabels = answer.selected.map((val) => {
    const label = labelByValue.get(val);
    if (label === undefined) {
      throw new ProviderResponseEncodeError(
        `Unknown selected option '${val}' for user question '${q.id}'`,
      );
    }
    return label;
  });
  if (chosenLabels.length > 0) {
    const joined = chosenLabels.join(", ");
    return {
      ...(answer.freeText !== undefined ? { note: answer.freeText } : {}),
      text: answer.freeText ? `${joined}; ${answer.freeText}` : joined,
    };
  }
  if (answer.freeText) {
    return { text: answer.freeText };
  }
  throw new ProviderResponseEncodeError(
    `Answer for user question '${q.id}' is empty`,
  );
}

export function encodeClaudeUserQuestionOutput(
  payload: UserQuestionPendingInteractionPayload,
  resolution: UserQuestionPendingInteractionResolution,
): ClaudeUserQuestionOutput {
  const seenPrompts = new Set<string>();
  const answers: Record<string, string> = {};
  const annotations: Record<string, { notes?: string }> = {};

  for (const question of payload.questions) {
    if (seenPrompts.has(question.prompt)) {
      throw new ProviderResponseEncodeError(
        `Claude user-question prompts must be unique; duplicate prompt '${question.prompt}'`,
      );
    }
    seenPrompts.add(question.prompt);
    const encoded = encodeSingleAnswer(question, resolution);
    answers[question.prompt] = encoded.text;
    if (encoded.note !== undefined) {
      annotations[question.prompt] = { notes: encoded.note };
    }
  }

  return {
    answers,
    questions: payload.questions.map(encodeQuestionBackToClaude),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}
