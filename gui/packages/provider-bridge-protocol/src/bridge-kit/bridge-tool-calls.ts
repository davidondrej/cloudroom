import { z } from "zod";
import { toolCallResultSchema } from "../bridge-requests.js";

export interface BridgeToolCallRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: "item/tool/call";
  params: {
    providerThreadId: string;
    threadId?: string;
    turnId: string | null;
    callId: string;
    tool: string;
    arguments: Record<string, unknown>;
  };
}

export interface BridgeToolCallImage {
  data: string;
  mimeType: string;
}

export type BridgeToolCallContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

const jsonRpcId = z.union([z.string(), z.number()]);

export const bridgeRequestEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcId,
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const jsonRpcFailureSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcId,
  error: z.object({
    code: z.number(),
    message: z.string().optional(),
    data: z.unknown().optional(),
  }),
});

const jsonRpcSuccessSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcId,
  result: z.unknown(),
});

export type BridgeJsonRpcResponse =
  | z.infer<typeof jsonRpcSuccessSchema>
  | z.infer<typeof jsonRpcFailureSchema>;

function hasExplicitMethodField(candidate: unknown): boolean {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    Reflect.get(candidate, "method") !== undefined
  );
}

export function decodeBridgeJsonRpcResponse(
  input: unknown,
): BridgeJsonRpcResponse | null {
  if (hasExplicitMethodField(input)) return null;
  for (const schema of [jsonRpcFailureSchema, jsonRpcSuccessSchema] as const) {
    const attempt = schema.safeParse(input);
    if (attempt.success) return attempt.data;
  }
  return null;
}

const DATA_URI_BASE64_RE = /^data:(.+);base64,(.+)$/s;

function decodeDataUriImage(uri: string): BridgeToolCallImage | null {
  const parts = DATA_URI_BASE64_RE.exec(uri);
  if (parts === null) return null;
  const [, mimeType, data] = parts;
  return mimeType && data ? { data, mimeType } : null;
}

function makeTextOnlyOutcome(text: string, isError: boolean) {
  return {
    content: text,
    contentBlocks: [{ type: "text" as const, text }],
    images: [] as BridgeToolCallImage[],
    isError,
  };
}

export function decodeToolCallResponsePayload(result: unknown): {
  content: string;
  contentBlocks: BridgeToolCallContent[];
  images: BridgeToolCallImage[];
  isError: boolean;
} {
  const validated = toolCallResultSchema.safeParse(result);
  if (!validated.success) {
    return makeTextOnlyOutcome("Invalid tool call response", true);
  }

  const lines: string[] = [];
  const blocks: BridgeToolCallContent[] = [];
  const images: BridgeToolCallImage[] = [];

  for (const item of validated.data.contentItems) {
    if (item.type === "inputText") {
      lines.push(item.text);
      if (item.text) blocks.push({ type: "text", text: item.text });
      continue;
    }

    const parsedImage = decodeDataUriImage(item.imageUrl);
    if (parsedImage !== null) {
      images.push(parsedImage);
      blocks.push({
        type: "image",
        data: parsedImage.data,
        mimeType: parsedImage.mimeType,
      });
    } else {
      lines.push(item.imageUrl);
      blocks.push({ type: "text", text: item.imageUrl });
    }
  }

  const isError = !validated.data.success;
  if (blocks.length === 0) {
    const label = isError ? "Tool call failed" : "OK";
    return {
      content: label,
      contentBlocks: [{ type: "text", text: label }],
      images,
      isError,
    };
  }

  return {
    content: lines.join("\n"),
    contentBlocks: blocks,
    images,
    isError,
  };
}

export function buildBridgeToolCallContent(result: {
  content: string;
  contentBlocks?: BridgeToolCallContent[];
  images?: BridgeToolCallImage[];
}): BridgeToolCallContent[] {
  if (result.contentBlocks !== undefined) return result.contentBlocks;

  const textBlocks: BridgeToolCallContent[] = result.content
    ? [{ type: "text", text: result.content }]
    : [];
  const imageBlocks: BridgeToolCallContent[] = (result.images ?? []).map(
    ({ data, mimeType }) => ({ type: "image", data, mimeType }),
  );
  return [...textBlocks, ...imageBlocks];
}
