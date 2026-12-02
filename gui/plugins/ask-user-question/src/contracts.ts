import { z } from "zod";
import {
  MAX_OPTION_PREVIEW_LENGTH,
  MAX_OPTIONS,
  MAX_QUESTIONS,
} from "@cloudroom/plugin-interaction-contracts";
import { TOO_FEW_OPTIONS_MESSAGE } from "./tool-definition.js";

export {
  ASK_USER_QUESTION_RENDERER_ID,
  MAX_OPTION_PREVIEW_LENGTH,
  interactionPayloadSchema,
  interactionResponseSchema,
  type InteractionAnswer,
  type InteractionPayload,
  type InteractionQuestion,
  type InteractionResponse,
} from "@cloudroom/plugin-interaction-contracts";

const nonBlankText = (blankError: string, description: string) =>
  z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, blankError)
    .describe(description);

export const toolInputSchema = z.strictObject({
  questions: z
    .array(
      z.strictObject({
        question: nonBlankText(
          "Questions cannot be blank",
          'Specific question ending with "?", phrased for single or multi-select.',
        ),
        header: nonBlankText(
          "Headers cannot be blank",
          'Short chip label (max 12 chars), e.g. "Auth method" or "Library".',
        ),
        options: z
          .array(
            z.strictObject({
              label: nonBlankText(
                "Option labels cannot be blank",
                "Concise display label for this choice (1–5 words).",
              ),
              description: nonBlankText(
                "Option descriptions cannot be blank",
                "What this choice means and its key trade-offs.",
              ),
              preview: z
                .string()
                .max(MAX_OPTION_PREVIEW_LENGTH)
                .optional()
                .describe(
                  "Optional monospace preview shown when selected for visual comparisons (single-select only).",
                ),
            }),
          )
          .min(2, TOO_FEW_OPTIONS_MESSAGE)
          .max(MAX_OPTIONS)
          .describe(
            "2–4 distinct choices; omit any 'Other' option because it is added automatically.",
          ),
        multiSelect: z
          .boolean()
          .default(false)
          .describe("Allow selecting multiple non-exclusive options."),
      }),
    )
    .min(1)
    .max(MAX_QUESTIONS)
    .describe("1–4 questions to present in a single card."),
});

export type ToolInput = z.infer<typeof toolInputSchema>;

interface ToolResultOption {
  label: string;
  description: string;
  preview?: string;
}

interface ToolResultQuestion {
  question: string;
  header: string;
  options: ToolResultOption[];
  multiSelect: boolean;
}

export interface ToolResultAnnotation {
  preview?: string;
  notes?: string;
}

export interface ToolResult {
  questions: ToolResultQuestion[];
  answers: Record<string, string>;
  response?: string;
  annotations?: Record<string, ToolResultAnnotation>;
}
