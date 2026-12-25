import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import {
  DESKTOP_BROWSER_BROKER_DESCRIPTOR_FILE,
  desktopBrowserBrokerDescriptorSchema,
  desktopBrowserBrokerResponseSchema,
  desktopBrowserChangedSchema,
  desktopBrowserCommandSchema,
  desktopBrowserRegistrationSchema,
  desktopBrowserResultSchemas,
  type DesktopBrowserBrokerDescriptor,
  type DesktopBrowserChanged,
  type DesktopBrowserCommand,
  type DesktopBrowserInstance,
  type DesktopBrowserResult,
} from "@cloudroom/host-daemon-contract";
import { isFsErrorWithCode } from "./fs-errors.js";

const BROKER_LIMITS = {
  wsPath: "/desktop-browser",
  maxPeers: 100,
  maxPendingRequests: 1_000,
  maxWsPayloadBytes: 18 * 1024 * 1024,
  defaultTimeoutMs: 15_000,
  descriptorRenameAttempts: 20,
  descriptorRenameDelayMs: 100,
} as const;

type PeerRecord = {
  readonly socket: WebSocket;
  instances: DesktopBrowserInstance[];
  registered: boolean;
  registrationTimer: ReturnType<typeof setTimeout>;
};

type PendingBrokerCall = {
  readonly command: DesktopBrowserCommand;
  readonly peer: PeerRecord;
  readonly reject: (err: Error) => void;
  readonly resolve: (result: DesktopBrowserResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

export interface DesktopBrowserBroker {
  descriptor: DesktopBrowserBrokerDescriptor;
  setConnected(connected: boolean): void;
  request<C extends DesktopBrowserCommand>(
    command: C,
  ): Promise<DesktopBrowserResult<C["type"]>>;
  close(): Promise<void>;
}

export interface StartDesktopBrowserBrokerOptions {
  readonly dataDir: string;
  readonly hostId: string;
  readonly serverUrl: string;
  readonly onChanged: (event: DesktopBrowserChanged) => void;
  readonly requestTimeoutMs?: number;
}

function peerHasGeneration(
  peer: PeerRecord,
  instanceId: string,
  generation: string,
): boolean {
  return peer.instances.some(
    (inst) => inst.instanceId === instanceId && inst.generation === generation,
  );
}

function checkResponseScope(
  command: DesktopBrowserCommand,
  result: DesktopBrowserResult,
): string | null {
  if ("threadId" in command) {
    const mismatchedTabList =
      "tabs" in result &&
      result.tabs.some((tab) => tab.threadId !== command.threadId);
    if (mismatchedTabList) return "Desktop tab scope mismatch";

    if ("tab" in result) {
      const threadDiffers = result.tab.threadId !== command.threadId;
      const tabDiffers =
        "tabId" in command && result.tab.tabId !== command.tabId;
      if (threadDiffers || tabDiffers) return "Desktop tab scope mismatch";
    }
  }

  if (command.type === "desktop.browser.acquire_control" && "lease" in result) {
    const { lease } = result;
    const leaseValid =
      lease.leaseId === command.leaseId &&
      lease.expiresAt === command.expiresAt &&
      lease.controllerLabel === command.controllerLabel;
    if (!leaseValid) return "Desktop lease scope mismatch";
  }

  return null;
}

async function publishBrokerDescriptor(
  dataDir: string,
  descriptor: DesktopBrowserBrokerDescriptor,
): Promise<string> {
  const finalPath = path.join(dataDir, DESKTOP_BROWSER_BROKER_DESCRIPTOR_FILE);
  const stagingPath = `${finalPath}.${randomUUID()}.tmp`;
  try {
    await mkdir(dataDir, { mode: 0o700, recursive: true });
    await writeFile(stagingPath, JSON.stringify(descriptor), {
      flag: "wx",
      mode: 0o600,
    });
    for (
      let attempt = 1;
      attempt <= BROKER_LIMITS.descriptorRenameAttempts;
      attempt += 1
    ) {
      try {
        await rename(stagingPath, finalPath);
        return finalPath;
      } catch (caught) {
        // On Windows a reader can hold a brief share lock on the descriptor (the desktop
        // app polls this one every 2 s), so retry briefly before failing startup (#2874).
        const lockContention =
          isFsErrorWithCode(caught, "EPERM") ||
          isFsErrorWithCode(caught, "EBUSY");
        if (
          !lockContention ||
          attempt === BROKER_LIMITS.descriptorRenameAttempts
        ) {
          throw caught;
        }
        await delay(BROKER_LIMITS.descriptorRenameDelayMs);
      }
    }
    return finalPath;
  } catch (caught) {
    await rm(stagingPath, { force: true });
    throw caught;
  }
}

class DesktopBrowserBrokerServer implements DesktopBrowserBroker {
  readonly descriptor: DesktopBrowserBrokerDescriptor;

  private readonly expectedBearer: Buffer;
  private readonly expectedOrigin: string;
  private readonly timeoutMs: number;
  private readonly peers = new Set<PeerRecord>();
  private readonly pending = new Map<string, PendingBrokerCall>();
  private connected = false;
  private closed = false;

  constructor(
    private readonly options: StartDesktopBrowserBrokerOptions,
    private readonly httpServer: Server,
    private readonly wsServer: WebSocketServer,
    private readonly descriptorPath: string,
    descriptor: DesktopBrowserBrokerDescriptor,
    expectedBearer: Buffer,
    expectedOrigin: string,
  ) {
    this.descriptor = descriptor;
    this.expectedBearer = expectedBearer;
    this.expectedOrigin = expectedOrigin;
    this.timeoutMs = options.requestTimeoutMs ?? BROKER_LIMITS.defaultTimeoutMs;
    this.httpServer.on("upgrade", (req, socket, head) =>
      this.onUpgrade(req, socket, head),
    );
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    if (!connected) {
      for (const peer of [...this.peers]) this.terminatePeer(peer);
    }
  }

  request<C extends DesktopBrowserCommand>(
    command: C,
  ): Promise<DesktopBrowserResult<C["type"]>>;
  async request(
    rawCommand: DesktopBrowserCommand,
  ): Promise<DesktopBrowserResult> {
    const command = desktopBrowserCommandSchema.parse(rawCommand);
    if (!this.connected || this.closed) {
      throw new Error("Desktop browser broker is disconnected from server");
    }
    if (command.type === "desktop.browser.list_instances") {
      return { instances: [...this.peers].flatMap((peer) => peer.instances) };
    }

    const peer = this.findOwnerPeer(command.instanceId, command.generation);
    if (!peer) {
      throw new Error(
        "Desktop browser instance is unavailable or generation is stale",
      );
    }
    if (this.pending.size >= BROKER_LIMITS.maxPendingRequests) {
      throw new Error("Desktop browser broker is busy");
    }
    if (
      command.type === "desktop.browser.acquire_control" &&
      command.expiresAt <= Date.now()
    ) {
      throw new Error("Desktop browser grant has expired");
    }

    return this.sendCommandToPeer(peer, command);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    for (const peer of [...this.peers]) this.terminatePeer(peer);
    await rm(this.descriptorPath, { force: true });
    await new Promise<void>((resolve) => this.wsServer.close(() => resolve()));
    await new Promise<void>((resolve, reject) =>
      this.httpServer.close((err) => (err ? reject(err) : resolve())),
    );
  }

  private isAuthorized(req: IncomingMessage): boolean {
    if (req.url !== BROKER_LIMITS.wsPath || req.headers.origin) return false;
    const supplied = Buffer.from(req.headers.authorization ?? "");
    return (
      supplied.length === this.expectedBearer.length &&
      timingSafeEqual(supplied, this.expectedBearer)
    );
  }

  private onUpgrade(
    req: IncomingMessage,
    socket: Parameters<WebSocketServer["handleUpgrade"]>[1],
    head: Buffer,
  ): void {
    if (
      !this.connected ||
      this.closed ||
      this.peers.size >= BROKER_LIMITS.maxPeers ||
      !this.isAuthorized(req)
    ) {
      socket.on("error", () => socket.destroy());
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }

    this.wsServer.handleUpgrade(req, socket, head, (ws) => {
      const peer: PeerRecord = {
        instances: [],
        registered: false,
        registrationTimer: setTimeout(
          () => this.terminatePeer(peer),
          this.timeoutMs,
        ),
        socket: ws,
      };
      peer.registrationTimer.unref();
      this.peers.add(peer);

      ws.on("error", () => this.terminatePeer(peer));
      ws.on("close", () => this.removePeer(peer));
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        try {
          this.onPeerMessage(peer, data, isBinary);
        } catch {
          this.terminatePeer(peer);
        }
      });
    });
  }

  private removePeer(peer: PeerRecord): void {
    clearTimeout(peer.registrationTimer);
    this.peers.delete(peer);
    for (const [id, call] of this.pending) {
      if (call.peer !== peer) continue;
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.reject(new Error("Desktop browser disconnected"));
    }
  }

  private terminatePeer(peer: PeerRecord): void {
    this.removePeer(peer);
    peer.socket.terminate();
  }

  private findOwnerPeer(
    instanceId: string,
    generation: string,
  ): PeerRecord | null {
    for (const peer of this.peers) {
      if (peerHasGeneration(peer, instanceId, generation)) return peer;
    }
    return null;
  }

  private sendCommandToPeer(
    peer: PeerRecord,
    command: DesktopBrowserCommand,
  ): Promise<DesktopBrowserResult> {
    return new Promise<DesktopBrowserResult>((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Desktop browser request timed out"));
        this.terminatePeer(peer);
      }, this.timeoutMs);
      timer.unref();

      this.pending.set(requestId, { command, peer, reject, resolve, timer });
      try {
        peer.socket.send(
          JSON.stringify({ command, requestId, type: "request" }),
        );
      } catch {
        this.terminatePeer(peer);
      }
    });
  }

  private onPeerMessage(
    peer: PeerRecord,
    data: Buffer,
    isBinary: boolean,
  ): void {
    if (!this.connected || isBinary) {
      throw new Error("Invalid desktop message");
    }
    const payload: unknown = JSON.parse(data.toString("utf8"));

    const registration = desktopBrowserRegistrationSchema.safeParse(payload);
    if (registration.success) {
      this.applyRegistration(peer, registration.data);
      return;
    }
    if (!peer.registered) {
      throw new Error("Desktop must register");
    }

    const changeEvent = desktopBrowserChangedSchema.safeParse(payload);
    if (changeEvent.success) {
      this.forwardChangeEvent(peer, changeEvent.data);
      return;
    }

    this.settlePeerResponse(
      peer,
      desktopBrowserBrokerResponseSchema.parse(payload),
    );
  }

  private applyRegistration(
    peer: PeerRecord,
    msg: ReturnType<typeof desktopBrowserRegistrationSchema.parse>,
  ): void {
    if (
      msg.hostId !== this.options.hostId ||
      new URL(msg.serverUrl).origin !== this.expectedOrigin
    ) {
      throw new Error("Desktop server identity mismatch");
    }

    const claimed = new Set<string>();
    for (const other of this.peers) {
      if (other === peer) continue;
      for (const inst of other.instances) claimed.add(inst.instanceId);
    }
    for (const inst of msg.instances) {
      if (claimed.has(inst.instanceId)) {
        throw new Error("Duplicate desktop instance");
      }
      claimed.add(inst.instanceId);
    }

    peer.instances = msg.instances;
    peer.registered = true;
    clearTimeout(peer.registrationTimer);

    for (const call of this.pending.values()) {
      if (
        call.peer === peer &&
        "instanceId" in call.command &&
        !peerHasGeneration(
          peer,
          call.command.instanceId,
          call.command.generation,
        )
      ) {
        throw new Error("Desktop generation changed during request");
      }
    }
  }

  private forwardChangeEvent(
    peer: PeerRecord,
    event: DesktopBrowserChanged,
  ): void {
    const validOwner = peerHasGeneration(
      peer,
      event.instanceId,
      event.generation,
    );
    const foreignTab = event.tabs.some(
      (tab) => tab.threadId !== event.threadId,
    );
    if (!validOwner || foreignTab) {
      throw new Error("Desktop snapshot scope mismatch");
    }
    this.options.onChanged(event);
  }

  private settlePeerResponse(
    peer: PeerRecord,
    reply: ReturnType<typeof desktopBrowserBrokerResponseSchema.parse>,
  ): void {
    const call = this.pending.get(reply.requestId);
    if (!call) return;
    if (call.peer !== peer) {
      throw new Error("Desktop response owner mismatch");
    }
    this.pending.delete(reply.requestId);
    clearTimeout(call.timer);

    if (reply.type === "error") {
      call.reject(new Error(reply.message));
      return;
    }

    const resultSchema = desktopBrowserResultSchemas[call.command.type];
    const parsedResult = resultSchema.safeParse(reply.result);
    if (!parsedResult.success) {
      call.reject(new Error("Invalid desktop browser result"));
      this.terminatePeer(peer);
      return;
    }

    const scopeViolation = checkResponseScope(call.command, parsedResult.data);
    if (scopeViolation !== null) {
      call.reject(new Error(scopeViolation));
      this.terminatePeer(peer);
      return;
    }

    call.resolve(parsedResult.data);
  }
}

export async function startDesktopBrowserBroker(
  options: StartDesktopBrowserBrokerOptions,
): Promise<DesktopBrowserBroker> {
  const token = randomBytes(32).toString("hex");
  const expectedBearer = Buffer.from(`Bearer ${token}`);
  const expectedOrigin = new URL(options.serverUrl).origin;

  const httpServer = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wsServer = new WebSocketServer({
    maxPayload: BROKER_LIMITS.maxWsPayloadBytes,
    noServer: true,
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const bound = httpServer.address();
  if (!bound || typeof bound === "string") {
    throw new Error("Desktop broker missing loopback address");
  }

  const descriptor = desktopBrowserBrokerDescriptorSchema.parse({
    hostId: options.hostId,
    serverUrl: expectedOrigin,
    token,
    url: `ws://127.0.0.1:${bound.port}${BROKER_LIMITS.wsPath}`,
    version: 1,
  });

  let descriptorPath: string;
  try {
    descriptorPath = await publishBrokerDescriptor(options.dataDir, descriptor);
  } catch (caught) {
    wsServer.close();
    httpServer.close();
    throw caught;
  }

  return new DesktopBrowserBrokerServer(
    options,
    httpServer,
    wsServer,
    descriptorPath,
    descriptor,
    expectedBearer,
    expectedOrigin,
  );
}
