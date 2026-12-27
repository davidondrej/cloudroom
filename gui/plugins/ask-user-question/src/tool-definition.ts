export const TOOL_DESCRIPTION = `Use this tool only when you are blocked on a decision that is genuinely the user's to make — one you cannot resolve from the request, the code, or conventional defaults. If the request, the codebase, or a conventional default already answers it, pick the obvious option, mention it in your reply, and continue.

Rules:
- Every question automatically includes an "Other" free-text choice; do not add one yourself.
- Set multiSelect: true when choices are not mutually exclusive.
- If you recommend a specific option, place it first and add "(Recommended)" at the end of its label.
- Plan mode: switch into plan mode with EnterPlanMode, not this tool. Once in plan mode, use this tool to clarify requirements or approaches before finalizing the plan. Never ask "Is my plan ready?", "Should I proceed?", or otherwise refer to "the plan" — the user cannot see it until you call ExitPlanMode for approval.
- Single-select options may include an optional \`preview\` (multi-line text shown in a monospace box beneath the selected option) when users need to compare concrete artifacts such as UI mockups, code snippets, diagrams, or config examples. Skip previews for simple preference choices and never attach them to multiSelect questions.
`;

export const TOO_FEW_OPTIONS_MESSAGE =
  "Rejected before showing the user: a question had fewer than 2 options, and a single option is not a decision. Do not retry this call and do not invent a filler second option; instead state the one path you are taking and continue with the task. If this call also included questions with 2–4 options (each with distinct labels), you may re-ask those alone in a new call. Ask only when the user has at least two genuinely distinct choices.";

export const NOT_UNIQUE_MESSAGE =
  "Question texts must be unique, and option labels must be unique within each question.";

export function buildTimeoutMessage(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.round(elapsedMs / 1000))
    : 0;
  return `No response after ${seconds}s — the user may be away. Continue using your best judgment based on the context so far; you can re-ask this question later if it is still relevant.`;
}
