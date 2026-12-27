import type { JsonValue } from "@cloudroom/domain";
import { z } from "zod";

export type BridgeJsonRpcId = string | number;
export type BridgeJsonRpcLineHandler = (line: string) => void;

export interface BridgeJsonRpcObject {
  [key: string]: JsonValue;
}

export interface BridgeJsonRpcOutputMessage {
  jsonrpc: "2.0";
  id?: BridgeJsonRpcId;
  method?: string;
  params?: JsonValue;
  result?: JsonValue;
  error?: {
    code: number;
    message: string;
    data?: JsonValue;
  };
}

export interface CapturedBridgeJsonRpcOutput {
  messages: BridgeJsonRpcOutputMessage[];
  takeMessages(): BridgeJsonRpcOutputMessage[];
  restore(): void;
}

export interface BridgeJsonRpcTestHarness {
  messages: BridgeJsonRpcOutputMessage[];
  takeMessages(): BridgeJsonRpcOutputMessage[];
  flushWork(): Promise<void>;
  hasResponse(id: BridgeJsonRpcId): boolean;
  restore(): void;
  sendRequest(
    id: BridgeJsonRpcId,
    method: string,
    params: BridgeJsonRpcObject,
  ): void;
  waitForResponse(id: BridgeJsonRpcId): Promise<BridgeJsonRpcOutputMessage>;
}

export interface SendBridgeJsonRpcRequestArgs {
  handleLine: BridgeJsonRpcLineHandler;
  id: BridgeJsonRpcId;
  method: string;
  params: BridgeJsonRpcObject;
}

export interface WaitForBridgeJsonRpcResponseArgs {
  id: BridgeJsonRpcId;
  output: CapturedBridgeJsonRpcOutput;
}

export interface BridgeJsonRpcResponseExistsArgs {
  id: BridgeJsonRpcId;
  output: CapturedBridgeJsonRpcOutput;
}

const MAX_RESPONSE_WAIT_MS = 15_000;

const wireJsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(wireJsonValue),
    z.record(z.string(), wireJsonValue),
  ]),
);

const wireOutputEnvelope: z.ZodType<BridgeJsonRpcOutputMessage> = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: wireJsonValue.optional(),
  result: wireJsonValue.optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: wireJsonValue.optional(),
    })
    .optional(),
});

function decodeChunkText(chunk: string | Uint8Array): string {
  return typeof chunk === "string"
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
        "utf8",
      );
}

function yieldTick(): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, 0);
  });
}

class StdoutRpcCapture implements CapturedBridgeJsonRpcOutput {
  readonly messages: BridgeJsonRpcOutputMessage[] = [];
  readonly #previousWrite: typeof process.stdout.write;
  readonly #installedWrite: typeof process.stdout.write;
  #drainedCount = 0;

  constructor() {
    this.#previousWrite = process.stdout.write;
    this.#installedWrite = ((chunk: string | Uint8Array): boolean => {
      for (const line of decodeChunkText(chunk).split("\n")) {
        if (!line.trim()) continue;
        this.messages.push(wireOutputEnvelope.parse(JSON.parse(line)));
      }
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = this.#installedWrite;
  }

  takeMessages = (): BridgeJsonRpcOutputMessage[] => {
    const unread = this.messages.slice(this.#drainedCount);
    this.#drainedCount = this.messages.length;
    return unread;
  };

  restore = (): void => {
    if (process.stdout.write === this.#installedWrite) {
      process.stdout.write = this.#previousWrite;
    }
  };
}

export function captureBridgeJsonRpcOutput(): CapturedBridgeJsonRpcOutput {
  return new StdoutRpcCapture();
}

export function createBridgeJsonRpcTestHarness(
  handleLine: BridgeJsonRpcLineHandler,
): BridgeJsonRpcTestHarness {
  const capture = captureBridgeJsonRpcOutput();
  const findById = (id: BridgeJsonRpcId) =>
    capture.messages.find((entry) => entry.id === id);

  return {
    messages: capture.messages,
    takeMessages: capture.takeMessages,
    flushWork: yieldTick,
    hasResponse: (id) => findById(id) !== undefined,
    restore: () => capture.restore(),
    sendRequest: (id, method, params) => {
      handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    },
    async waitForResponse(id) {
      const stopAt = Date.now() + MAX_RESPONSE_WAIT_MS;
      for (;;) {
        const hit = findById(id);
        if (hit !== undefined) return hit;
        if (Date.now() >= stopAt) {
          throw new Error(
            `Timed out waiting for JSON-RPC response ${String(id)}`,
          );
        }
        await yieldTick();
      }
    },
  };
}
