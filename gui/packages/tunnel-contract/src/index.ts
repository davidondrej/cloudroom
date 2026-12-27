/** Protocol v2: clients ping every 4 s, letting the relay drop a silent tunnel after 12 s. */
export const PROTOCOL_VERSION = 2;
export const TUNNEL_PROTOCOL_QUERY_PARAM = "v";
export const HEARTBEAT_REQUEST = "bbt:hb";
export const HEARTBEAT_RESPONSE = "bbt:hb-ack";
export const MAX_CHUNK_BYTES = 1024 * 1024;

const HEADER_BYTES = 5;
const MAX_STREAM_ID = 0xffffffff;

const TAG = {
  openHttp: 1,
  bodyChunk: 2,
  bodyEnd: 3,
  respHead: 4,
  openWs: 5,
  wsOpenAck: 6,
  wsData: 7,
  closeStream: 8,
} as const;

export type HeaderPair = [name: string, value: string];

export interface OpenHttpFrame {
  type: "open-http";
  streamId: number;
  method: string;
  path: string;
  headers: HeaderPair[];
  hasBody: boolean;
  target?: string;
}

interface BodyChunkFrame {
  type: "body-chunk";
  streamId: number;
  data: Uint8Array;
}

interface BodyEndFrame {
  type: "body-end";
  streamId: number;
}

interface RespHeadFrame {
  type: "resp-head";
  streamId: number;
  status: number;
  headers: HeaderPair[];
}

export interface OpenWsFrame {
  type: "open-ws";
  streamId: number;
  path: string;
  headers: HeaderPair[];
  protocols: string[];
  target?: string;
}

interface WsOpenAckFrame {
  type: "ws-open-ack";
  streamId: number;
  protocol: string | null;
}

interface WsDataFrame {
  type: "ws-data";
  streamId: number;
  isBinary: boolean;
  data: Uint8Array;
}

interface CloseStreamFrame {
  type: "close-stream";
  streamId: number;
  code: number;
  reason: string;
}

export type Frame =
  | OpenHttpFrame
  | BodyChunkFrame
  | BodyEndFrame
  | RespHeadFrame
  | OpenWsFrame
  | WsOpenAckFrame
  | WsDataFrame
  | CloseStreamFrame;

const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder();

function allocatePacket(
  tag: number,
  streamId: number,
  payloadLen: number,
): Uint8Array {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > MAX_STREAM_ID) {
    throw new Error(`tunnel-contract: stream id out of range: ${streamId}`);
  }
  const packet = new Uint8Array(HEADER_BYTES + payloadLen);
  packet[0] = tag;
  packet[1] = (streamId >>> 24) & 0xff;
  packet[2] = (streamId >>> 16) & 0xff;
  packet[3] = (streamId >>> 8) & 0xff;
  packet[4] = streamId & 0xff;
  return packet;
}

function encodeJson(
  tag: number,
  streamId: number,
  payload: unknown,
): Uint8Array {
  const bytes = utf8Encode.encode(JSON.stringify(payload));
  const packet = allocatePacket(tag, streamId, bytes.byteLength);
  packet.set(bytes, HEADER_BYTES);
  return packet;
}

function encodeBodyChunk(frame: BodyChunkFrame): Uint8Array {
  if (frame.data.byteLength > MAX_CHUNK_BYTES) {
    throw new Error(
      `tunnel-contract: body chunk of ${frame.data.byteLength} bytes exceeds MAX_CHUNK_BYTES`,
    );
  }
  const packet = allocatePacket(
    TAG.bodyChunk,
    frame.streamId,
    frame.data.byteLength,
  );
  packet.set(frame.data, HEADER_BYTES);
  return packet;
}

function encodeWsData(frame: WsDataFrame): Uint8Array {
  const packet = allocatePacket(
    TAG.wsData,
    frame.streamId,
    1 + frame.data.byteLength,
  );
  packet[HEADER_BYTES] = frame.isBinary ? 1 : 0;
  packet.set(frame.data, HEADER_BYTES + 1);
  return packet;
}

export function encodeFrame(frame: Frame): Uint8Array {
  switch (frame.type) {
    case "open-http":
      return encodeJson(TAG.openHttp, frame.streamId, {
        method: frame.method,
        path: frame.path,
        headers: frame.headers,
        hasBody: frame.hasBody,
        ...(frame.target !== undefined ? { target: frame.target } : {}),
      });
    case "body-chunk":
      return encodeBodyChunk(frame);
    case "body-end":
      return allocatePacket(TAG.bodyEnd, frame.streamId, 0);
    case "resp-head":
      return encodeJson(TAG.respHead, frame.streamId, {
        status: frame.status,
        headers: frame.headers,
      });
    case "open-ws":
      return encodeJson(TAG.openWs, frame.streamId, {
        path: frame.path,
        headers: frame.headers,
        protocols: frame.protocols,
        ...(frame.target !== undefined ? { target: frame.target } : {}),
      });
    case "ws-open-ack":
      return encodeJson(TAG.wsOpenAck, frame.streamId, {
        protocol: frame.protocol,
      });
    case "ws-data":
      return encodeWsData(frame);
    case "close-stream":
      return encodeJson(TAG.closeStream, frame.streamId, {
        code: frame.code,
        reason: frame.reason,
      });
  }
}

function failMalformed(kind: string): never {
  throw new Error(`tunnel-contract: malformed ${kind} frame payload`);
}

function parseJsonObject(
  payload: Uint8Array,
  kind: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode.decode(payload));
  } catch {
    failMalformed(kind);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    failMalformed(kind);
  }
  return parsed as Record<string, unknown>;
}

function asString(value: unknown, kind: string): string {
  if (typeof value !== "string") failMalformed(kind);
  return value;
}

function asInteger(value: unknown, kind: string): number {
  if (typeof value !== "number" || !Number.isInteger(value))
    failMalformed(kind);
  return value;
}

function asHeaderPairs(value: unknown, kind: string): HeaderPair[] {
  if (!Array.isArray(value)) failMalformed(kind);
  return value.map((entry) => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string"
    ) {
      failMalformed(kind);
    }
    return [entry[0], entry[1]] as HeaderPair;
  });
}

function asStringList(value: unknown, kind: string): string[] {
  if (!Array.isArray(value)) failMalformed(kind);
  return value.map((item) => asString(item, kind));
}

function decodeOpenHttp(streamId: number, payload: Uint8Array): OpenHttpFrame {
  const obj = parseJsonObject(payload, "open-http");
  if (typeof obj.hasBody !== "boolean") failMalformed("open-http");
  const frame: OpenHttpFrame = {
    type: "open-http",
    streamId,
    method: asString(obj.method, "open-http"),
    path: asString(obj.path, "open-http"),
    headers: asHeaderPairs(obj.headers, "open-http"),
    hasBody: obj.hasBody,
  };
  if (typeof obj.target === "string") frame.target = obj.target;
  return frame;
}

function decodeOpenWs(streamId: number, payload: Uint8Array): OpenWsFrame {
  const obj = parseJsonObject(payload, "open-ws");
  const frame: OpenWsFrame = {
    type: "open-ws",
    streamId,
    path: asString(obj.path, "open-ws"),
    headers: asHeaderPairs(obj.headers, "open-ws"),
    protocols: asStringList(obj.protocols, "open-ws"),
  };
  if (typeof obj.target === "string") frame.target = obj.target;
  return frame;
}

function decodeJsonReply(
  tag: number,
  streamId: number,
  payload: Uint8Array,
): Frame {
  if (tag === TAG.respHead) {
    const obj = parseJsonObject(payload, "resp-head");
    return {
      type: "resp-head",
      streamId,
      status: asInteger(obj.status, "resp-head"),
      headers: asHeaderPairs(obj.headers, "resp-head"),
    };
  }
  if (tag === TAG.wsOpenAck) {
    const obj = parseJsonObject(payload, "ws-open-ack");
    if (obj.protocol !== null && typeof obj.protocol !== "string") {
      failMalformed("ws-open-ack");
    }
    return { type: "ws-open-ack", streamId, protocol: obj.protocol };
  }
  const obj = parseJsonObject(payload, "close-stream");
  return {
    type: "close-stream",
    streamId,
    code: asInteger(obj.code, "close-stream"),
    reason: asString(obj.reason, "close-stream"),
  };
}

export function decodeFrame(message: ArrayBuffer | Uint8Array): Frame {
  const bytes =
    message instanceof Uint8Array ? message : new Uint8Array(message);
  if (bytes.byteLength < HEADER_BYTES) {
    throw new Error(
      `tunnel-contract: frame too short (${bytes.byteLength} bytes)`,
    );
  }
  const tag = bytes[0]!;
  const streamId =
    ((bytes[1]! << 24) | (bytes[2]! << 16) | (bytes[3]! << 8) | bytes[4]!) >>>
    0;
  const payload = bytes.subarray(HEADER_BYTES);
  switch (tag) {
    case TAG.openHttp:
      return decodeOpenHttp(streamId, payload);
    case TAG.bodyChunk:
      return { type: "body-chunk", streamId, data: payload };
    case TAG.bodyEnd:
      return { type: "body-end", streamId };
    case TAG.openWs:
      return decodeOpenWs(streamId, payload);
    case TAG.respHead:
    case TAG.wsOpenAck:
    case TAG.closeStream:
      return decodeJsonReply(tag, streamId, payload);
    case TAG.wsData:
      if (payload.byteLength < 1) {
        throw new Error("tunnel-contract: ws-data frame missing binary flag");
      }
      return {
        type: "ws-data",
        streamId,
        isBinary: payload[0] === 1,
        data: payload.subarray(1),
      };
    default:
      throw new Error(`tunnel-contract: unknown frame type ${tag}`);
  }
}

export function* chunkBody(
  streamId: number,
  data: Uint8Array,
): Generator<BodyChunkFrame> {
  for (let start = 0; start < data.byteLength; start += MAX_CHUNK_BYTES) {
    yield {
      type: "body-chunk",
      streamId,
      data: data.subarray(
        start,
        Math.min(start + MAX_CHUNK_BYTES, data.byteLength),
      ),
    };
  }
}
