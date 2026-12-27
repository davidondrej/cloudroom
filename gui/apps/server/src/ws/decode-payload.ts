import type { z } from "zod";

const PROTOCOL_ERROR_CLOSE_CODE = 1008;
const PROTOCOL_ERROR_CLOSE_REASON = "invalid-message";
const UTF8_DECODER = new TextDecoder("utf-8");

export interface ClosableSocket {
  close(code?: number, reason?: string): void;
}

type DecodeOutcome<T> = { ok: true; value: T } | { ok: false };

function rawPayloadToText(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
    return UTF8_DECODER.decode(payload);
  }
  return String(payload);
}

function decodeValidatedJson<T>(
  raw: unknown,
  schema: z.ZodType<T>,
): DecodeOutcome<T> {
  const text = rawPayloadToText(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const checked = schema.safeParse(parsed);
  return checked.success ? { ok: true, value: checked.data } : { ok: false };
}

export function parseSocketMessage<T>(
  socket: ClosableSocket,
  raw: unknown,
  schema: z.ZodType<T>,
): T | null {
  const outcome = decodeValidatedJson(raw, schema);
  if (!outcome.ok) {
    socket.close(PROTOCOL_ERROR_CLOSE_CODE, PROTOCOL_ERROR_CLOSE_REASON);
    return null;
  }
  return outcome.value;
}
