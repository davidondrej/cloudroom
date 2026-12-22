import {
  terminalClientMessageSchema,
  terminalServerMessageSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";
import { parseSocketMessage } from "./decode-payload.js";

interface TerminalTransportSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

type TerminalHandlerDeps = Pick<AppDeps, "terminalSessions">;

function rejectTerminalSocket(
  socket: TerminalTransportSocket,
  error: unknown,
): void {
  const descriptor =
    error instanceof ApiError
      ? { code: error.body.code, message: error.body.message }
      : {
          code: "terminal_socket_error",
          message: error instanceof Error ? error.message : String(error),
        };
  const frame = terminalServerMessageSchema.parse({
    type: "error",
    code: descriptor.code,
    message: descriptor.message,
  });
  socket.send(JSON.stringify(frame));
  socket.close(1008, descriptor.code);
}

export function onTerminalSocketOpen(
  deps: TerminalHandlerDeps,
  args: {
    socket: TerminalTransportSocket;
    sinceSeq: number;
    terminalId: string;
  },
): void {
  try {
    deps.terminalSessions.attachBrowserTerminal(args);
  } catch (error) {
    rejectTerminalSocket(args.socket, error);
  }
}

export function onTerminalSocketMessage(
  deps: TerminalHandlerDeps,
  args: {
    raw: unknown;
    socket: TerminalTransportSocket;
    terminalId: string;
  },
): void {
  const parsed = parseSocketMessage(
    args.socket,
    args.raw,
    terminalClientMessageSchema,
  );
  if (parsed === null) {
    return;
  }

  try {
    deps.terminalSessions.handleBrowserTerminalMessage({
      message: parsed,
      socket: args.socket,
      terminalId: args.terminalId,
    });
  } catch (error) {
    rejectTerminalSocket(args.socket, error);
  }
}

export function onTerminalSocketClose(
  deps: TerminalHandlerDeps,
  args: {
    socket: TerminalTransportSocket;
    terminalId: string;
  },
): void {
  deps.terminalSessions.detachBrowserTerminal(args);
}
