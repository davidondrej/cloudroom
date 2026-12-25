import { z } from "zod";

export const PI_PLUGIN_ID = "provider-pi";
export const PI_EXTENSION_UI_KIND = `${PI_PLUGIN_ID}/extension-ui`;
export const PI_EXTENSION_UI_RENDERER_ID = "extension-ui";
export const PI_EXTENSION_UI_MAX_OPTIONS = 64;

const UI_LIMITS = {
  title: 200,
  option: 512,
  placeholder: 1_024,
  message: 8_192,
  prefill: 65_536,
} as const;

const uiDialogMethodSchema = z.enum(["select", "confirm", "input", "editor"]);

const sharedUiFields = {
  method: uiDialogMethodSchema,
  options: z
    .array(z.string().max(UI_LIMITS.option))
    .max(PI_EXTENSION_UI_MAX_OPTIONS)
    .optional(),
  message: z.string().max(UI_LIMITS.message).optional(),
  placeholder: z.string().max(UI_LIMITS.placeholder).optional(),
  prefill: z.string().max(UI_LIMITS.prefill).optional(),
};

export const piExtensionUiRequestSchema = z
  .object({
    id: z.union([z.string().min(1), z.number()]),
    title: z
      .string()
      .max(UI_LIMITS.title)
      .refine((text) => text.trim().length > 0, {
        message: "Extension UI title cannot be blank",
      }),
    timeout: z.number().int().positive().optional(),
    ...sharedUiFields,
  })
  .superRefine((dialog, ctx) => {
    if (
      dialog.method === "select" &&
      (!dialog.options || dialog.options.length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "select requests require a non-empty options list",
      });
    }
  });

export type PiExtensionUiRequest = z.infer<typeof piExtensionUiRequestSchema>;

export const piExtensionUiPayloadDataSchema = z.object({
  requestId: z.string().min(1),
  ...sharedUiFields,
});

export type PiExtensionUiPayloadData = z.infer<
  typeof piExtensionUiPayloadDataSchema
>;

export const piExtensionUiResolutionSchema = z.object({
  kind: z.literal("request_answer"),
  value: z.unknown(),
});

export type PiExtensionUiResolution = z.infer<
  typeof piExtensionUiResolutionSchema
>;

export type PiExtensionUiResponseFields =
  | { value: string }
  | { confirmed: boolean }
  | { cancelled: true };

export interface InteractionUiRequest {
  jsonrpc: "2.0";
  id: string;
  method: "interaction/request";
  params: {
    providerThreadId: string;
    threadId: string;
    turnId: null;
    payload: {
      kind: typeof PI_EXTENSION_UI_KIND;
      title: string;
      data: PiExtensionUiPayloadData;
    };
  };
}

export interface RuntimeInteractionUiResponse {
  id: string | number;
  result?: unknown;
  error?: { message?: string };
}

const CANCELLED: PiExtensionUiResponseFields = { cancelled: true };

export function resolveExtensionUiResponseFields(
  request: PiExtensionUiRequest,
  resolution: PiExtensionUiResolution,
): PiExtensionUiResponseFields {
  const answer = resolution.value;
  switch (request.method) {
    case "confirm":
      return typeof answer === "boolean" ? { confirmed: answer } : CANCELLED;
    case "select":
      return typeof answer === "string" && request.options?.includes(answer)
        ? { value: answer }
        : CANCELLED;
    case "input":
    case "editor":
      return typeof answer === "string" ? { value: answer } : CANCELLED;
  }
}
