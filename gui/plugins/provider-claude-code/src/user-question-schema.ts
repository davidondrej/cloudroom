import {
  USER_QUESTION_MAX_OPTIONS,
  USER_QUESTION_MAX_QUESTIONS,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";

export const CLAUDE_USER_QUESTION_TOOL_NAME = "AskUserQuestion";

const questionOptionSchema = z.object({
  // Claude Code mods such as $.ui.ask may send empty option descriptions (#2687).
  description: z.string(),
  label: z.string().min(1),
  preview: z.string().optional(),
});

const questionItemSchema = z.object({
  header: z.string().min(1),
  multiSelect: z.boolean(),
  options: z.array(questionOptionSchema).min(2).max(USER_QUESTION_MAX_OPTIONS),
  question: z.string().min(1),
});
export type ClaudeUserQuestion = z.infer<typeof questionItemSchema>;

const uniqueQuestionListSchema = z
  .array(questionItemSchema)
  .min(1)
  .max(USER_QUESTION_MAX_QUESTIONS)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    for (let idx = 0; idx < list.length; idx += 1) {
      const prompt = list[idx]!.question;
      if (seen.has(prompt)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Claude user-question prompts must be unique",
          path: [idx, "question"],
        });
      } else {
        seen.add(prompt);
      }
    }
  });

export const claudeUserQuestionInputSchema = z.object({
  questions: uniqueQuestionListSchema,
});
export type ClaudeUserQuestionInput = z.infer<
  typeof claudeUserQuestionInputSchema
>;

export interface ClaudeUserQuestionRequestParams {
  threadId: string;
  providerThreadId: string;
  turnId: string | null;
  itemId: string;
  questions: ClaudeUserQuestion[];
}

export const claudeUserQuestionOutputSchema = z.object({
  annotations: z
    .record(
      z.string().min(1),
      z.object({
        notes: z.string().optional(),
        preview: z.string().optional(),
      }),
    )
    .optional(),
  answers: z.record(z.string().min(1), z.string().min(1)),
  questions: uniqueQuestionListSchema,
});
export type ClaudeUserQuestionOutput = z.infer<
  typeof claudeUserQuestionOutputSchema
>;
