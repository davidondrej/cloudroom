import { terminalClientMessageSchema } from "@cloudroom/server-contract";
import { ApiError } from "../errors.js";
import {
  closeTerminal,
  getTerminal,
  resizeTerminal,
  typeInto,
} from "../services/terminals/terminals.js";
import {
  addViewer,
  ownsSize,
  removeViewer,
  type Viewer,
} from "../services/terminals/viewers.js";
import type { WorkSessionDeps } from "../types.js";
import { parseSocketMessage } from "./decode-payload.js";
import type { HubSocket } from "./hub/types.js";

function sendError(socket: HubSocket, error: unknown): void {
  const { code, message } =
    error instanceof ApiError
      ? error.body
      : { code: "terminal_socket_error", message: String(error) };
  socket.send(JSON.stringify({ type: "error", code, message }));
}

/** One window's connection to one terminal. */
export function terminalSocket(
  deps: WorkSessionDeps,
  terminalId: string,
  sinceSeq: number,
) {
  let viewer: Viewer | undefined;
  return {
    onOpen(_event: unknown, socket: HubSocket) {
      try {
        const terminal = getTerminal(deps, terminalId);
        viewer = addViewer(deps, terminal, socket, sinceSeq);
      } catch (error) {
        sendError(socket, error);
        socket.close(1008, "terminal_not_found");
      }
    },
    onMessage({ data }: { data: unknown }, socket: HubSocket) {
      const message = parseSocketMessage(
        socket,
        data,
        terminalClientMessageSchema,
      );
      if (!message) return;
      try {
        if (message.type === "ping")
          socket.send(JSON.stringify({ type: "pong" }));
        else if (message.type === "input")
          typeInto(deps, terminalId, message.dataBase64);
        else if (message.type === "close")
          closeTerminal(deps, terminalId, { mode: "force", reason: "user" });
        else if (viewer && ownsSize(viewer))
          resizeTerminal(deps, terminalId, message);
      } catch (error) {
        sendError(socket, error);
      }
    },
    onClose() {
      if (viewer) removeViewer(viewer);
    },
  };
}
