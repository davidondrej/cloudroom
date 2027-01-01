import { findTerminals } from "@cloudroom/db";
import type {
  TerminalOutputChunk,
  TerminalServerMessage,
  TerminalSession,
} from "@cloudroom/server-contract";
import type { WorkSessionDeps } from "../../types.js";
import type { HubSocket } from "../../ws/hub/types.js";
import { callHostOnlineRpc } from "../hosts/online-rpc.js";

/** The most a window reads at once, so it also arrives in time over a slow connection. */
const WINDOW_READ_BYTES = 512 * 1024;
const READ_TIMEOUT_MS = 10_000;
/** A window this far behind is cut off. It connects again by itself. */
const MAX_UNSENT_BYTES = 32 * 1024 * 1024;

/** A window that shows a terminal. */
export interface Viewer {
  hostId: string;
  /** Set while it reads what it missed: the output that comes in meanwhile. */
  held: TerminalOutputChunk[] | null;
  /** The terminal's. */
  id: string;
  /** The next output number it needs. */
  next: number;
  socket: HubSocket;
}

/** Oldest first. A terminal takes its size from its newest window. */
const viewers = new Set<Viewer>();

const viewersOf = (id: string) =>
  [...viewers].filter((viewer) => viewer.id === id);

export function readFromComputer(
  deps: WorkSessionDeps,
  { hostId, id }: Pick<TerminalSession, "hostId" | "id">,
  sinceSeq: number,
  tailBytes: number,
) {
  return callHostOnlineRpc(deps, {
    hostId,
    command: { type: "terminal.read", terminalId: id, sinceSeq, tailBytes },
    timeoutMs: READ_TIMEOUT_MS,
  });
}

export function addViewer(
  deps: WorkSessionDeps,
  { hostId, id }: TerminalSession,
  socket: HubSocket,
  next: number,
): Viewer {
  const viewer = { hostId, held: null, id, next, socket };
  viewers.add(viewer);
  catchUp(deps, viewer);
  return viewer;
}

export function removeViewer(viewer: Viewer): void {
  viewers.delete(viewer);
}

export function ownsSize(viewer: Viewer): boolean {
  return viewersOf(viewer.id).at(-1) === viewer;
}

export function tellViewers(session: TerminalSession): void {
  for (const viewer of viewersOf(session.id)) {
    if (session.status !== "exited")
      send(viewer, { type: "session-updated", session });
    // One that still reads hears of the end after the last output.
    else if (!viewer.held) sendEnd(viewer, session);
  }
}

export function showOutput(
  hostId: string,
  id: string,
  chunk: TerminalOutputChunk,
): void {
  for (const viewer of viewersOf(id)) {
    if (viewer.hostId !== hostId) continue;
    if (viewer.held) viewer.held.push(chunk);
    else sendOutput(viewer, chunk);
  }
}

/** The computer is back: its windows get what they missed. */
export function catchUpViewers(deps: WorkSessionDeps, id: string): void {
  for (const viewer of viewersOf(id)) catchUp(deps, viewer);
}

function catchUp(deps: WorkSessionDeps, viewer: Viewer): void {
  const { next } = viewer;
  const held: TerminalOutputChunk[] = [];
  viewer.held = held;
  readFromComputer(deps, viewer, next, WINDOW_READ_BYTES)
    // The computer is away, or has no output left.
    .catch(() => null)
    .then((missed) => {
      // The computer came back during the read: the newer read sends it all.
      if (viewer.held !== held) return;
      viewer.held = null;
      const [session] = findTerminals(deps.db, { id: viewer.id });
      if (!session) throw new Error("Terminal was deleted");
      send(viewer, {
        type: "attached",
        session,
        replayStartSeq: missed?.chunks[0]?.seq ?? missed?.nextSeq ?? next,
        nextSeq: missed?.nextSeq ?? next,
      });
      for (const chunk of missed ? [...missed.chunks, ...held] : [])
        sendOutput(viewer, chunk);
      if (session.status === "exited") sendEnd(viewer, session);
    })
    .catch(() => viewer.socket.close(1011, "terminal-read-failed"));
}

function sendOutput(viewer: Viewer, chunk: TerminalOutputChunk): void {
  if (chunk.seq < viewer.next) return;
  viewer.next = chunk.seq + 1;
  send(viewer, { type: "output", chunk });
}

function sendEnd(viewer: Viewer, session: TerminalSession): void {
  send(viewer, { type: "exited", session });
  removeViewer(viewer);
}

function send(viewer: Viewer, message: TerminalServerMessage): void {
  const { socket } = viewer;
  if ((socket.raw?.bufferedAmount ?? 0) > MAX_UNSENT_BYTES) {
    removeViewer(viewer);
    socket.close(1013, "terminal-backpressure");
  } else socket.send(JSON.stringify(message));
}
