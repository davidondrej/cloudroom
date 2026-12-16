import type { IncomingMessage, ServerResponse } from "node:http";

/** An error with an HTTP status. The reply body is `{error: message, code?}`, which the app reads. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Reads a request body as bytes, refusing more than `max` bytes. */
export async function readBuffer(
  request: IncomingMessage,
  max: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, "Request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Reads a request body as text, refusing more than `max` bytes. */
export async function readText(
  request: IncomingMessage,
  max: number,
): Promise<string> {
  return (await readBuffer(request, max)).toString("utf8");
}

/** Reads a JSON object body. An empty body is `{}`. */
export async function readJson(
  request: IncomingMessage,
  max: number,
): Promise<Record<string, unknown>> {
  const text = await readText(request, max);
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  if (!response.headersSent) {
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
  }
  response.end(JSON.stringify(value));
}
