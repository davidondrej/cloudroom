import type {
  PendingInteraction,
  PendingInteractionUserQuestionQuestion,
} from "@cloudroom/domain";
import { assertNever } from "./assert-never.js";
import { describePendingInteractionToolUse } from "./pending-interaction-tool-use.js";

export function formatPendingInteractionUserQuestionOptionLabel({
  question,
  value,
}: {
  question: PendingInteractionUserQuestionQuestion;
  value: string;
}): string {
  return (
    question.options?.find((option) => option.value === value)?.label ?? value
  );
}

export function formatPendingInteractionSummary({
  interaction,
}: {
  interaction: PendingInteraction;
}): string {
  const { payload } = interaction;
  if (payload.kind === "user_question") {
    return payload.questions[0]?.prompt ?? "User answer requested";
  }
  if (payload.kind !== "approval") {
    return payload.title;
  }
  if (payload.reason) {
    return payload.reason;
  }

  const { subject } = payload;
  switch (subject.kind) {
    case "command":
      return subject.command;
    case "file_change":
      return "File changes pending approval";
    case "plan":
      return "Plan ready for review";
    case "tool_use":
      return describePendingInteractionToolUse({ ...payload, subject }).title;
    case "permission_grant":
      return subject.toolName ?? "Permission request";
    default:
      return assertNever(subject);
  }
}
