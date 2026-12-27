import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { WebSocket as NodeWebSocket } from "ws";
import {
  chunkBody,
  type Frame,
  type HeaderPair,
} from "@cloudroom/tunnel-contract";
import type { OriginDiagnostics } from "./diagnostics.js";

/** Pause reading origin responses above this send-buffer watermark so heartbeats stay responsive. */
const MAX_QUEUED_BYTES = 256 * 1024;
const QUEUE_POLL_MS = 10;

export const UNREGISTERED_PORT_BODY = "this port is not shared";
export const INVALID_PATH_BODY = "invalid tunnel path";

const utf8Encode = new TextEncoder();

export interface OriginHttpRequestArgs {
  body: Buffer | undefined;
  headers: Record<string, string>;
  method: string;
  signal: AbortSignal;
  url: URL;
}

export function requestOriginHttp(
  args: OriginHttpRequestArgs,
): Promise<IncomingMessage> {
  const transport = args.url.protocol === "https:" ? httpsRequest : httpRequest;
  const options: RequestOptions = {
    method: args.method,
    signal: args.signal,
    headers:
      args.body === undefined
        ? args.headers
        : { ...args.headers, "Content-Length": String(args.body.byteLength) },
  };
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = transport(args.url, options, resolve);
    req.once("error", reject);
    req.end(args.body);
  });
}

function readRawResponseHeaders(response: IncomingMessage): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
    pairs.push([response.rawHeaders[i]!, response.rawHeaders[i + 1]!]);
  }
  return pairs;
}

async function waitForQueueDrain(
  tunnel: NodeWebSocket,
  signal: AbortSignal,
): Promise<void> {
  while (
    tunnel.bufferedAmount > MAX_QUEUED_BYTES &&
    tunnel.readyState === NodeWebSocket.OPEN &&
    !signal.aborted
  ) {
    await new Promise<void>((resolve) => setTimeout(resolve, QUEUE_POLL_MS));
  }
}

export function sendHttpRejection(
  streamId: number,
  status: number,
  message: string,
  send: (frame: Frame) => void,
): void {
  send({
    type: "resp-head",
    streamId,
    status,
    headers: [["content-type", "text/plain; charset=utf-8"]],
  });
  for (const chunk of chunkBody(streamId, utf8Encode.encode(message))) {
    send(chunk);
  }
  send({ type: "body-end", streamId });
}

export interface RelayHttpStreamArgs {
  streamId: number;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer | undefined;
  signal: AbortSignal;
  tunnel: NodeWebSocket;
  send: (frame: Frame) => void;
  diagnostics: OriginDiagnostics;
}

export async function relayHttpStream(
  args: RelayHttpStreamArgs,
): Promise<void> {
  const response = await requestOriginHttp(args);
  if (args.signal.aborted) {
    response.destroy();
    return;
  }
  const responseHeaders = readRawResponseHeaders(response);
  args.diagnostics.onHeaders(responseHeaders);
  const status = response.statusCode ?? 502;
  args.send({
    type: "resp-head",
    streamId: args.streamId,
    status,
    headers: responseHeaders,
  });

  let responseBytes = 0;
  for await (const rawChunk of response) {
    const bytes =
      rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(String(rawChunk));
    responseBytes += bytes.byteLength;
    for (const chunk of chunkBody(args.streamId, bytes)) args.send(chunk);
    await waitForQueueDrain(args.tunnel, args.signal);
  }
  if (args.signal.aborted) return;

  args.send({ type: "body-end", streamId: args.streamId });
  args.diagnostics.onComplete(
    status,
    responseBytes,
    response.headers["content-encoding"],
  );
}
