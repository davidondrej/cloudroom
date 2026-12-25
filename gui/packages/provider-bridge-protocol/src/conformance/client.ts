import type { ThreadEvent } from "@cloudroom/domain";
import { z } from "zod";
import type { BridgeDeltaEventCollector } from "../testing/bridge-delta-assembly.js";
import { THREAD_DELTA_NOTIFICATION_METHOD } from "../thread-delta.js";
import type { BridgeConformanceTransport } from "./types.js";

export interface JsonRpcWireMessage {
  jsonrpc?: unknown;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

export interface AssembledConformanceEvent {
  threadId: string;
  event: ThreadEvent;
  logIndex: number;
}

const WAIT_STEP_MS = 15;
const REQ_ID_CHARS = "23456789abcdefghijkmnpqrstuvwxyz";
const REQ_ID_WIDTH = 10;

const threadAddressSchema = z.object({ threadId: z.string() }).passthrough();

function pause(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms);
  });
}

function makeRpcFrame(
  method: string,
  params: unknown,
  id?: number,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    ...(id !== undefined ? { id } : {}),
    method,
    ...(params !== undefined ? { params } : {}),
  };
}

export class ConformanceClient {
  readonly log: JsonRpcWireMessage[] = [];
  readonly events: AssembledConformanceEvent[] = [];
  #seq = 0;

  constructor(
    private readonly transport: BridgeConformanceTransport,
    private readonly timeoutMs: number,
    private readonly collector: BridgeDeltaEventCollector,
  ) {}

  drainIntoLog(): void {
    for (const item of this.transport.takeMessages()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const msg = item as JsonRpcWireMessage;
      const logIndex = this.log.length;
      this.log.push(msg);

      if (msg.method === THREAD_DELTA_NOTIFICATION_METHOD) {
        const assembled = this.collector.assembleMessage(msg);
        const { threadId } = threadAddressSchema.parse(msg.params);
        for (const event of assembled) {
          this.events.push({ threadId, event, logIndex });
        }
      }
    }
  }

  sendRaw(line: string): void {
    this.transport.send(line);
  }

  notify(method: string, params?: unknown): void {
    this.transport.send(JSON.stringify(makeRpcFrame(method, params)));
  }

  request(method: string, params?: unknown): number {
    const id = ++this.#seq;
    this.transport.send(JSON.stringify(makeRpcFrame(method, params, id)));
    return id;
  }

  async waitFor<T>(probe: () => T | undefined): Promise<T | null> {
    const limit = Date.now() + this.timeoutMs;
    for (;;) {
      this.drainIntoLog();
      const matched = probe();
      if (matched !== undefined) return matched;
      if (Date.now() > limit) return null;
      await pause(WAIT_STEP_MS);
    }
  }

  waitForResponse(id: number): Promise<JsonRpcWireMessage | null> {
    return this.waitFor(() => this.responsesFor(id)[0]);
  }

  async settle(quietMs: number): Promise<void> {
    const endAt = Date.now() + quietMs;
    while (Date.now() < endAt) {
      this.drainIntoLog();
      await pause(WAIT_STEP_MS);
    }
    this.drainIntoLog();
  }

  responsesFor(id: number): JsonRpcWireMessage[] {
    return this.log.filter((msg) => msg.id === id && msg.method === undefined);
  }

  notifications(method?: string): JsonRpcWireMessage[] {
    return this.log.filter(
      (msg) =>
        msg.id === undefined &&
        typeof msg.method === "string" &&
        (method === undefined || msg.method === method),
    );
  }
}

let reqCounter = 0;

export function nextConformanceClientRequestId(): string {
  let n = ++reqCounter;
  const base = REQ_ID_CHARS.length;
  const digits = new Array<string>(REQ_ID_WIDTH);
  for (let i = REQ_ID_WIDTH - 1; i >= 0; i -= 1) {
    digits[i] = REQ_ID_CHARS[n % base]!;
    n = Math.floor(n / base);
  }
  return `creq_${digits.join("")}`;
}
