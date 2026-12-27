import type { BridgeErrorData, ProviderRecoveryHint } from "../errors.js";

export type BridgeJsonRpcId = string | number;

type WireResponseFrame =
  | { jsonrpc: "2.0"; id: BridgeJsonRpcId; result: unknown }
  | {
      jsonrpc: "2.0";
      id: BridgeJsonRpcId;
      error: { code: number; message: string; data?: BridgeErrorData };
    };

export type BridgeSendError = (
  id: BridgeJsonRpcId,
  code: number,
  message: string,
  data?: BridgeErrorData,
) => void;

const FALLBACK_BRIDGE_ERROR_CODE = -32000;

export class BridgeRecoveryError extends Error {
  readonly code: number;
  readonly recovery: ProviderRecoveryHint;

  constructor(params: {
    code: number;
    message: string;
    recovery: ProviderRecoveryHint;
    cause?: unknown;
  }) {
    super(
      params.message,
      params.cause !== undefined ? { cause: params.cause } : undefined,
    );
    this.name = "BridgeRecoveryError";
    this.code = params.code;
    this.recovery = params.recovery;
  }
}

export function createBridgeIo<TMessage>(
  options: { write?: (line: string) => void } = {},
): {
  send: (message: TMessage | WireResponseFrame) => void;
  sendError: BridgeSendError;
  sendResult: (id: BridgeJsonRpcId, result: unknown) => void;
} {
  const sink =
    options.write ?? ((serialized: string) => process.stdout.write(serialized));

  function send(frame: TMessage | WireResponseFrame): void {
    sink(`${JSON.stringify(frame)}\n`);
  }

  function sendResult(id: BridgeJsonRpcId, result: unknown): void {
    send({ jsonrpc: "2.0", id, result });
  }

  function sendError(
    id: BridgeJsonRpcId,
    code: number,
    message: string,
    data?: BridgeErrorData,
  ): void {
    const error =
      data !== undefined ? { code, message, data } : { code, message };
    send({ jsonrpc: "2.0", id, error });
  }

  return { send, sendError, sendResult };
}

function tryDecodeJsonLine(raw: string): { ok: true; value: unknown } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return null;
  }
}

export function createBridgeLineHandler(args: {
  handleParsedMessage: (message: unknown) => void;
}): (line: string) => void {
  const { handleParsedMessage } = args;
  return (line: string) => {
    const decoded = tryDecodeJsonLine(line);
    if (decoded !== null) {
      handleParsedMessage(decoded.value);
    }
  };
}

function extractErrorCodeReason(caught: unknown): BridgeErrorData | undefined {
  if (!(caught instanceof Error)) return undefined;
  const code = Reflect.get(caught, "code");
  return typeof code === "string" && code.length > 0
    ? { reason: code }
    : undefined;
}

function reportRequestFailure(
  id: BridgeJsonRpcId,
  caught: unknown,
  sendError: BridgeSendError,
): void {
  if (caught instanceof BridgeRecoveryError) {
    sendError(id, caught.code, caught.message, { recovery: caught.recovery });
    return;
  }
  const text = caught instanceof Error ? caught.message : String(caught);
  sendError(
    id,
    FALLBACK_BRIDGE_ERROR_CODE,
    text,
    extractErrorCodeReason(caught),
  );
}

export function runBridgeRequest<
  TRequest extends { id: BridgeJsonRpcId },
>(args: {
  handleRequest: (request: TRequest) => Promise<void>;
  request: TRequest;
  sendError: BridgeSendError;
}): void {
  const { handleRequest, request, sendError } = args;
  handleRequest(request).catch((caught: unknown) => {
    reportRequestFailure(request.id, caught, sendError);
  });
}
