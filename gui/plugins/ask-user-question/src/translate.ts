import {
  MAX_OPTION_PREVIEW_LENGTH,
  type InteractionPayload,
  type InteractionResponse,
  type ToolInput,
  type ToolResult,
  type ToolResultAnnotation,
} from "./contracts.js";
import { NOT_UNIQUE_MESSAGE } from "./tool-definition.js";

// Leaves 4 KiB of envelope headroom under the host's 64 KiB interaction cap.
export const MAX_INTERACTION_PAYLOAD_BYTES = 60 * 1024;
const utf8 = new TextEncoder();

export class PreviewTooLargeError extends Error {
  constructor(byteLength: number) {
    super(
      `Question payload is too large to display (${byteLength} bytes, limit ${MAX_INTERACTION_PAYLOAD_BYTES}). Shorten or remove option previews and call the tool again.`,
    );
    this.name = "PreviewTooLargeError";
  }
}

const isUnique = (values: readonly string[]) =>
  new Set(values).size === values.length;

export function validateToolInput({ questions }: ToolInput): string | null {
  const valid =
    isUnique(questions.map((q) => q.question)) &&
    questions.every((q) => isUnique(q.options.map((o) => o.label)));
  return valid ? null : NOT_UNIQUE_MESSAGE;
}

export function buildInteractionPayload({
  questions,
}: ToolInput): InteractionPayload {
  return {
    questions: questions.map((q, qi) => ({
      id: `q${qi}`,
      prompt: q.question,
      shortLabel: q.header,
      multiSelect: q.multiSelect,
      allowFreeText: true,
      options: q.options.map((o, oi) => {
        const preview = q.multiSelect
          ? undefined
          : o.preview?.trim().slice(0, MAX_OPTION_PREVIEW_LENGTH) || undefined;
        const base = {
          value: `q${qi}o${oi}`,
          label: o.label,
          description: o.description,
        };
        return preview ? { ...base, preview } : base;
      }),
    })),
  };
}

export function assertInteractionPayloadFits(
  payload: InteractionPayload,
): void {
  const bytes = utf8.encode(JSON.stringify(payload)).byteLength;
  if (bytes > MAX_INTERACTION_PAYLOAD_BYTES) {
    throw new PreviewTooLargeError(bytes);
  }
}

export function buildInteractionTitle({
  questions,
}: InteractionPayload): string {
  const first = questions[0];
  return questions.length === 1 && first
    ? first.shortLabel
    : `${questions.length} questions`;
}

export function buildToolResult(
  payload: InteractionPayload,
  response: InteractionResponse,
): ToolResult {
  const answerEntries: Array<[string, string]> = [];
  const annotationEntries: Array<[string, ToolResultAnnotation]> = [];
  let freeformResponse: string | undefined;

  for (const q of payload.questions) {
    const raw = Object.hasOwn(response.answers, q.id)
      ? response.answers[q.id]
      : undefined;
    if (!raw) continue;

    const chosen = raw.selected.flatMap((value) => {
      const opt = q.options.find((o) => o.value === value);
      return opt ? [opt] : [];
    });

    const selectedText = chosen.map((o) => o.label).join(", ");
    const answerText =
      chosen.length > 0
        ? raw.freeText
          ? `${selectedText}; ${raw.freeText}`
          : selectedText
        : (raw.freeText ?? "");
    if (!answerText) continue;

    answerEntries.push([q.prompt, answerText]);

    if (
      payload.questions.length === 1 &&
      raw.selected.length === 0 &&
      raw.freeText !== undefined
    ) {
      freeformResponse = raw.freeText;
    }

    const previews = chosen.flatMap((o) =>
      o.preview !== undefined ? [o.preview] : [],
    );
    const preview = previews.length > 0 ? previews.join("\n\n") : undefined;
    const notes =
      raw.selected.length > 0 && raw.freeText !== undefined
        ? raw.freeText
        : undefined;
    if (preview !== undefined || notes !== undefined) {
      annotationEntries.push([
        q.prompt,
        {
          ...(preview !== undefined && { preview }),
          ...(notes !== undefined && { notes }),
        },
      ]);
    }
  }

  return {
    questions: payload.questions.map((q) => ({
      question: q.prompt,
      header: q.shortLabel,
      multiSelect: q.multiSelect,
      options: q.options.map((o) => ({
        label: o.label,
        description: o.description ?? o.label,
        ...(o.preview !== undefined && { preview: o.preview }),
      })),
    })),
    answers: Object.fromEntries(answerEntries),
    ...(freeformResponse !== undefined && { response: freeformResponse }),
    ...(annotationEntries.length > 0 && {
      annotations: Object.fromEntries(annotationEntries),
    }),
  };
}
