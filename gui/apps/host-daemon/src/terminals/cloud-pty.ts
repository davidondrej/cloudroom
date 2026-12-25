import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type {
  TerminalPtyDisposable,
  TerminalPtyExit,
  TerminalPtyProcess,
} from "./terminal-manager.js";

const OUTPUT = 0;
const EXIT = 1;
const HELLO = 2;
const PING = 3;
/** Core's largest frame (MAX_FRAME in core/src/runtime/terminal.rs). A longer one is a broken sandbox. */
const MAX_FRAME = 1024 * 1024;
/** Keeps input messages under Cloudflare Workers' 1 MiB WebSocket limit and Core's MAX_FRAME. */
const INPUT_CHUNK = 64 * 1024;
const MAX_WS_PAYLOAD = MAX_FRAME + 64 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const INPUT = 0;
const RESIZE = 1;
const PING_INTERVAL_MS = 25_000;
const SILENCE_LIMIT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 20_000;
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;
const GIVE_UP_MS = 60 * 60_000;
const LOST_NOTICE =
  "\r\n\u001b[2mConnection to the cloud sandbox lost. Reconnecting…\u001b[0m\r\n";
const BACK_NOTICE = "\u001b[2mReconnected.\u001b[0m\r\n";

export interface CloudTerminalTarget {
  gateToken?: string;
  session: string | null;
  token: string;
  url: string;
}

export interface OpenCloudPtyArgs {
  cols: number;
  command: string | null;
  rows: number;
  target: CloudTerminalTarget;
  terminalId: string;
}

export interface CloudPty {
  cwd: string;
  pty: TerminalPtyProcess;
  shell: string;
}

interface Hello {
  cwd: string;
  offset: number;
  shell: string;
}

export class CloudTerminalError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

function headers(target: CloudTerminalTarget): Record<string, string> {
  return {
    Authorization: `Bearer ${target.token}`,
    "X-Cloudroom-Token": target.token,
    ...(target.gateToken ? { Cookie: `_port_auth=${target.gateToken}` } : {}),
  };
}

function terminalUrl(
  args: OpenCloudPtyArgs,
  query: Record<string, string>,
): URL {
  const url = new URL(
    `/v1/terminals/${encodeURIComponent(args.terminalId)}`,
    args.target.url,
  );
  url.search = new URLSearchParams(query).toString();
  return url;
}

function refusal(status: number, body: string): CloudTerminalError {
  let error: unknown = null;
  try {
    error = (JSON.parse(body) as { error?: unknown }).error;
  } catch {
    error = null;
  }
  if (status === 404 && typeof error !== "string") {
    return new CloudTerminalError(
      "This cloud sandbox runs a Cloudroom version without terminals. It updates on its own; try again after the next update.",
      status,
    );
  }
  return new CloudTerminalError(
    `The cloud sandbox refused the terminal (HTTP ${status}): ${typeof error === "string" ? error : body.slice(0, 500) || "no details"}`,
    status,
  );
}

const wsAccept = (key: string) =>
  createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");

function wsEncode(opcode: number, data: Buffer): Buffer {
  const len = data.byteLength;
  const headLen = len <= 125 ? 2 : len <= 65535 ? 4 : 10;
  const out = Buffer.allocUnsafe(headLen + 4 + len);
  out[0] = 0x80 | opcode;
  if (len <= 125) {
    out[1] = 0x80 | len;
  } else if (len <= 65535) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = randomBytes(4);
  mask.copy(out, headLen);
  for (let i = 0; i < len; i++) {
    out[headLen + 4 + i] = data[i]! ^ mask[i & 3]!;
  }
  return out;
}

function connect(
  args: OpenCloudPtyArgs,
  query: Record<string, string>,
): Promise<{ head: Buffer; socket: Socket; websocket: boolean }> {
  const url = terminalUrl(args, query);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const key = randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const request = send(url, {
      headers: {
        ...headers(args.target),
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
      method: "GET",
      timeout: CONNECT_TIMEOUT_MS,
    });
    request.on("upgrade", (response, socket, head) => {
      const accept = response.headers["sec-websocket-accept"];
      if (accept !== undefined && accept !== wsAccept(key)) {
        socket.destroy();
        reject(
          new CloudTerminalError(
            "The cloud sandbox sent an invalid WebSocket handshake",
            null,
          ),
        );
        return;
      }
      socket.setNoDelay(true);
      socket.setTimeout(0);
      resolve({ head, socket, websocket: accept !== undefined });
    });
    request.on("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        if (body.length < 64 * 1024) body += chunk;
      });
      response.on("end", () => reject(refusal(response.statusCode ?? 0, body)));
      response.on("error", reject);
    });
    request.on("timeout", () =>
      request.destroy(
        new CloudTerminalError(
          `The cloud sandbox did not answer within ${CONNECT_TIMEOUT_MS / 1000} seconds`,
          null,
        ),
      ),
    );
    request.on("error", (error) =>
      reject(
        error instanceof CloudTerminalError
          ? error
          : new CloudTerminalError(
              `The cloud sandbox is unreachable: ${error.message}`,
              null,
            ),
      ),
    );
    request.end();
  });
}

function shellGone(error: unknown): boolean {
  return (
    error instanceof CloudTerminalError &&
    error.status !== null &&
    error.status < 500 &&
    error.status !== 429
  );
}

function closeRemote(args: OpenCloudPtyArgs): void {
  const url = terminalUrl(args, {});
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const request = send(url, {
    headers: headers(args.target),
    method: "DELETE",
    timeout: CONNECT_TIMEOUT_MS,
  });
  request.on("response", (response) => response.resume());
  request.on("timeout", () => request.destroy());
  request.on("error", () => undefined);
  request.end();
}

function frame(kind: number, data: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(data.byteLength, 1);
  return Buffer.concat([header, data]);
}

function resizeFrame(cols: number, rows: number): Buffer {
  const data = Buffer.alloc(4);
  data.writeUInt16BE(cols, 0);
  data.writeUInt16BE(rows, 2);
  return frame(RESIZE, data);
}

class Connection {
  private buffer = Buffer.alloc(0);
  private wsBuffer = Buffer.alloc(0);
  private wsInMessage = false;
  private lastHeard = Date.now();
  private readonly ping: ReturnType<typeof setInterval>;

  constructor(
    readonly socket: Socket,
    private readonly websocket: boolean,
    private readonly onFrame: (kind: number, data: Buffer) => void,
    onClose: () => void,
  ) {
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("close", () => {
      clearInterval(this.ping);
      onClose();
    });
    socket.on("error", () => socket.destroy());
    this.ping = setInterval(() => {
      if (Date.now() - this.lastHeard > SILENCE_LIMIT_MS) {
        socket.destroy();
        return;
      }
      this.send(frame(PING, Buffer.alloc(0)));
    }, PING_INTERVAL_MS);
  }

  send(data: Buffer): void {
    if (!this.socket.destroyed) {
      this.socket.write(this.websocket ? wsEncode(0x2, data) : data);
    }
  }

  close(): void {
    clearInterval(this.ping);
    this.socket.destroy();
  }

  receive(chunk: Buffer): void {
    if (this.websocket) this.receiveWs(chunk);
    else this.receiveFrames(chunk);
  }

  private receiveWs(chunk: Buffer): void {
    this.wsBuffer = Buffer.concat([this.wsBuffer, chunk]);
    while (this.wsBuffer.byteLength >= 2) {
      const b0 = this.wsBuffer[0]!;
      const b1 = this.wsBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) !== 0) {
        this.socket.destroy();
        return;
      }
      const len7 = b1 & 0x7f;
      const headLen = len7 <= 125 ? 2 : len7 === 126 ? 4 : 10;
      if (this.wsBuffer.byteLength < headLen) return;
      const len =
        len7 <= 125
          ? len7
          : len7 === 126
            ? this.wsBuffer.readUInt16BE(2)
            : Number(
                this.wsBuffer.readBigUInt64BE(2) > BigInt(MAX_WS_PAYLOAD)
                  ? MAX_WS_PAYLOAD + 1
                  : this.wsBuffer.readBigUInt64BE(2),
              );
      if (len > MAX_WS_PAYLOAD || (opcode >= 0x8 && (!fin || len > 125))) {
        this.socket.destroy();
        return;
      }
      if (this.wsBuffer.byteLength < headLen + len) return;
      const payload = this.wsBuffer.subarray(headLen, headLen + len);
      this.wsBuffer = this.wsBuffer.subarray(headLen + len);
      this.lastHeard = Date.now();
      if (opcode === 0x2 && !this.wsInMessage) {
        this.wsInMessage = !fin;
        if (payload.byteLength > 0) this.receiveFrames(payload);
      } else if (opcode === 0x0 && this.wsInMessage) {
        this.wsInMessage = !fin;
        if (payload.byteLength > 0) this.receiveFrames(payload);
      } else if (opcode === 0x9) {
        if (!this.socket.destroyed) this.socket.write(wsEncode(0x0a, payload));
      } else if (opcode === 0x0a) {
        continue;
      } else {
        this.socket.destroy();
        return;
      }
      if (this.socket.destroyed) return;
    }
  }

  private receiveFrames(chunk: Buffer): void {
    this.lastHeard = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.byteLength >= 5) {
      const length = this.buffer.readUInt32BE(1);
      if (length > MAX_FRAME) {
        // The close reconnects, as after any drop.
        this.buffer = Buffer.alloc(0);
        this.socket.destroy();
        return;
      }
      if (this.buffer.byteLength < 5 + length) return;
      const kind = this.buffer.readUInt8(0);
      const data = this.buffer.subarray(5, 5 + length);
      this.buffer = this.buffer.subarray(5 + length);
      this.onFrame(kind, data);
      if (this.socket.destroyed) return;
    }
  }
}

export async function openCloudPty(args: OpenCloudPtyArgs): Promise<CloudPty> {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: TerminalPtyExit) => void>();
  const queuedData: string[] = [];
  let queuedExit: TerminalPtyExit | null = null;
  const decoder = new StringDecoder("utf8");
  const pendingInput: Buffer[] = [];
  let received = 0;
  let size = { cols: args.cols, rows: args.rows };
  let connection: Connection | null = null;
  let reconnecting = false;
  let ended = false;
  let exitConfirmed = false;
  let closing = false;

  const emit = (text: string) => {
    if (text.length === 0) return;
    if (dataListeners.size === 0) queuedData.push(text);
    else for (const listener of dataListeners) listener(text);
  };

  const end = (exitCode: number | null) => {
    if (ended) return;
    ended = true;
    emit(decoder.end());
    connection?.close();
    connection = null;
    const event = { exitCode };
    if (exitListeners.size === 0) queuedExit = event;
    else for (const listener of exitListeners) listener(event);
  };

  const attach = async (since: number, opening: boolean): Promise<Hello> => {
    const { head, socket, websocket } = await connect(args, {
      cols: String(size.cols),
      rows: String(size.rows),
      since: String(since),
      ...(args.target.session ? { session: args.target.session } : {}),
      ...(opening && args.command !== null ? { command: args.command } : {}),
    });
    return new Promise<Hello>((resolve, reject) => {
      let hello: Hello | null = null;
      const current: Connection = new Connection(
        socket,
        websocket,
        (kind, data) => {
          if (kind === HELLO) {
            try {
              hello = JSON.parse(data.toString("utf8")) as Hello;
              received = hello.offset;
            } catch {
              socket.destroy();
              return;
            }
            if (ended) {
              socket.destroy();
            } else {
              connection = current;
              current.send(resizeFrame(size.cols, size.rows));
              for (const input of pendingInput.splice(0)) {
                current.send(frame(INPUT, input));
              }
            }
            resolve(hello);
          } else if (hello !== null && kind === OUTPUT) {
            received += data.byteLength;
            emit(decoder.write(data));
          } else if (hello !== null && kind === EXIT) {
            let code: number | null;
            try {
              code = (
                JSON.parse(data.toString("utf8")) as { code: number | null }
              ).code;
            } catch {
              socket.destroy();
              return;
            }
            exitConfirmed = true;
            end(code);
          }
        },
        () => {
          if (hello === null) {
            reject(
              new CloudTerminalError(
                "The cloud terminal closed before it started",
                null,
              ),
            );
          } else if (connection === current) {
            connection = null;
            void reconnect();
          }
        },
      );
      current.receive(head);
    });
  };

  const reconnect = async () => {
    if (reconnecting || ended || closing) return;
    reconnecting = true;
    emit(LOST_NOTICE);
    const giveUpAt = Date.now() + GIVE_UP_MS;
    let delay = RETRY_FIRST_MS;
    while (!ended && !closing) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (ended || closing) break;
      try {
        await attach(received, false);
        if (!ended) emit(BACK_NOTICE);
        break;
      } catch (error) {
        if (shellGone(error) || Date.now() > giveUpAt) {
          end(null);
          break;
        }
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      }
    }
    reconnecting = false;
  };

  const hello = await attach(0, true);
  const pty: TerminalPtyProcess = {
    dispose: () => {
      ended = true;
      connection?.close();
      connection = null;
      if (exitConfirmed) closeRemote(args);
    },
    kill: () => {
      closing = true;
      closeRemote(args);
      if (connection === null) end(null);
    },
    onData: (listener): TerminalPtyDisposable => {
      dataListeners.add(listener);
      for (const text of queuedData.splice(0)) listener(text);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener): TerminalPtyDisposable => {
      exitListeners.add(listener);
      const event = queuedExit;
      queuedExit = null;
      if (event !== null) listener(event);
      return { dispose: () => exitListeners.delete(listener) };
    },
    resize: (cols, rows) => {
      size = { cols, rows };
      connection?.send(resizeFrame(cols, rows));
    },
    write: (data) => {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      for (let offset = 0; offset < bytes.byteLength; offset += INPUT_CHUNK) {
        const chunk = bytes.subarray(offset, offset + INPUT_CHUNK);
        if (connection === null) pendingInput.push(chunk);
        else connection.send(frame(INPUT, chunk));
      }
    },
  };
  return { cwd: hello.cwd, pty, shell: hello.shell };
}
