import {
  CALLER_PROOF_STATUS_HEADER,
  CALLER_PROOF_WAIT_MS,
  CALLER_TOKEN_HEADER,
  callerTokenFor,
  createCallerProofFetch,
  createServerProofFetch,
  DAEMON_CALLER_PROOF_PATH,
  isServerProofValid,
  newServerChallenge,
  renewCallerToken,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
} from "@cloudroom/config/caller-proof";
import { HUMAN_CLICK_HEADER } from "@cloudroom/config/human-click";
import { isLoopbackHostname } from "@cloudroom/config/loopback";
import { DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST } from "@cloudroom/host-daemon-contract";
import { appDataDir } from "./app-paths.js";

const CONFIG_TIMEOUT_MS = 5_000;
const RELOAD_COOLDOWN_MS = 10_000;
const DAEMON_REFRESH_COOLDOWN_MS = 5_000;

export interface LocalCallerOrigins {
  app: string | null;
  daemons: ReadonlySet<string>;
  server: string | null;
}

export interface CallerTokenTarget {
  origin: string;
  proofPath?: string;
}

interface HeaderDetails {
  frame?: { parent: unknown } | null;
  method?: string;
  requestHeaders: Record<string, string>;
  url: string;
  webContentsId?: number;
}

interface CompletedDetails {
  frame?: { parent: unknown } | null;
  responseHeaders?: Record<string, string[]>;
  statusCode: number;
  url: string;
  webContentsId?: number;
}

// Every reply from this computer's server, and from its host daemon, must prove it is this user's Cloudroom. Caller
// proofs go through this too, so the app writes no proof file for a program that took the port, or a helper port from
// localHelperPorts, and passes on another service's challenge (#4455).
export const serverProofFetch = createServerProofFetch(appDataDir, (input, init) =>
  fetch(input, init),
);
export const localServerFetch = createCallerProofFetch(serverProofFetch);

function httpOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

// The path as the server reads it: decoded, like Hono's.
function serverPath(url: string): string {
  const { pathname } = new URL(url);
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

export function callerTokenTarget(
  url: string,
  origins: LocalCallerOrigins,
): CallerTokenTarget | null {
  const origin = httpOrigin(url);
  if (origin === null) return null;
  if (origins.daemons.has(origin)) {
    return { origin, proofPath: DAEMON_CALLER_PROOF_PATH };
  }
  if (
    origins.server !== null &&
    (origin === origins.server || origin === origins.app)
  ) {
    return { origin: origins.server };
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), CALLER_PROOF_WAIT_MS).unref?.();
    }),
  ]);
}

function headerValue(
  headers: Record<string, string[]> | undefined,
  name: string,
): string | undefined {
  for (const [key, values] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name) return values[0];
  }
  return undefined;
}

async function readLocalHelperPorts(serverUrl: string): Promise<number[]> {
  // Windows serves it only to a caller that proves it (caller-proof.ts).
  const response = await localServerFetch(
    new URL("/api/v1/system/config", serverUrl),
    { signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS) },
  );
  if (!response.ok) return [];
  const body: unknown = await response.json();
  const ports =
    typeof body === "object" && body !== null
      ? (body as { localHelperPorts?: unknown }).localHelperPorts
      : undefined;
  return Array.isArray(ports)
    ? ports.filter(
        (port): port is number =>
          Number.isInteger(port) && port > 0 && port <= 65_535,
      )
    : [];
}

export function createLocalCallerAuth(args: {
  isAppWebContents(id: number): boolean;
  localServerUrl(): string;
  reloadAppWindows(): void;
  /** The human-click header for a request, or null when it needs none (ADR 0260). */
  signHumanClick?(method: string, path: string): string | null;
}) {
  let origins: LocalCallerOrigins = {
    app: null,
    daemons: new Set(),
    server: null,
  };
  let lastReloadAt = 0;
  let lastDaemonRefreshAt = 0;

  async function refreshDaemons(): Promise<void> {
    const ports = await readLocalHelperPorts(args.localServerUrl()).catch(
      () => null,
    );
    if (ports === null) return;
    origins = {
      ...origins,
      daemons: new Set(
        ports.map(
          (port) => `http://${DEFAULT_HOST_DAEMON_LOCAL_BIND_HOST}:${port}`,
        ),
      ),
    };
  }

  function tokenFor(
    target: CallerTokenTarget,
    force = false,
  ): Promise<string | null> {
    return withTimeout(
      callerTokenFor(target.origin, {
        fetch: serverProofFetch,
        force,
        proofPath: target.proofPath,
      }),
      null,
    );
  }

  return {
    async prepare(serverUrl: string, appUrl: string): Promise<void> {
      origins = {
        ...origins,
        app: httpOrigin(appUrl),
        server: httpOrigin(serverUrl),
      };
      await tokenFor({ origin: serverUrl }, true);
      await refreshDaemons();
    },
    clear(): void {
      origins = { ...origins, app: null, server: null };
    },
    daemonOrigins: (): ReadonlySet<string> => origins.daemons,
    refreshDaemons,
    beforeSendHeaders(
      details: HeaderDetails,
      callback: (response: { requestHeaders: Record<string, string> }) => void,
    ): void {
      const target =
        details.webContentsId !== undefined &&
        args.isAppWebContents(details.webContentsId)
          ? callerTokenTarget(details.url, origins)
          : null;
      if (target === null) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      // A human click is only the app's own page asking the server: never a frame
      // inside the page, a worker, or the daemon. Read now: a frame can be gone
      // later. A request Electron can't place gets no signature.
      let ownPage = false;
      try {
        ownPage =
          target.proofPath === undefined &&
          details.frame != null &&
          details.frame.parent === null;
      } catch {
        ownPage = false;
      }
      void tokenFor(target).then((token) => {
        const requestHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(details.requestHeaders)) {
          const lower = name.toLowerCase();
          if (lower !== CALLER_TOKEN_HEADER && lower !== HUMAN_CLICK_HEADER) {
            requestHeaders[name] = value;
          }
        }
        if (token !== null) requestHeaders[CALLER_TOKEN_HEADER] = token;
        const click = ownPage
          ? args.signHumanClick?.(
              details.method ?? "GET",
              serverPath(details.url),
            )
          : null;
        if (click) requestHeaders[HUMAN_CLICK_HEADER] = click;
        callback({ requestHeaders });
      });
    },
    completed(details: CompletedDetails): void {
      const status = headerValue(
        details.responseHeaders,
        CALLER_PROOF_STATUS_HEADER,
      );
      if (
        details.statusCode !== 401 ||
        (status !== "invalid" && status !== "required") ||
        details.webContentsId === undefined ||
        !args.isAppWebContents(details.webContentsId) ||
        (details.frame !== undefined &&
          details.frame !== null &&
          details.frame.parent !== null)
      ) {
        return;
      }
      const target = callerTokenTarget(details.url, origins);
      if (target === null) {
        if (
          isLoopbackHostname(new URL(details.url).hostname) &&
          Date.now() - lastDaemonRefreshAt > DAEMON_REFRESH_COOLDOWN_MS
        ) {
          lastDaemonRefreshAt = Date.now();
          void refreshDaemons();
        }
        return;
      }
      void (async () => {
        const previous = await tokenFor(target);
        if (status === "required" && previous !== null) return;
        const renewed = await withTimeout(
          renewCallerToken(
            target.origin,
            previous,
            target.proofPath,
            serverProofFetch,
          ),
          null,
        );
        if (
          target.proofPath === undefined &&
          renewed !== null &&
          renewed !== previous &&
          Date.now() - lastReloadAt > RELOAD_COOLDOWN_MS
        ) {
          lastReloadAt = Date.now();
          args.reloadAppWindows();
        }
      })();
    },
  };
}

interface GatedRequest {
  id: number;
  requestHeaders: Record<string, string>;
  url: string;
}

interface GatedReply {
  id: number;
  responseHeaders?: Record<string, string[]>;
  url: string;
}

// Requests whose reply never came stay at most this many.
const MAX_OPEN_CHALLENGES = 2_000;
// Set again on each request to the server, so no reply comes from a cache unchecked.
const GATE_HEADERS = new Set([SERVER_CHALLENGE_HEADER, "cache-control", "pragma"]);

/**
 * The app session's check on this computer's own server: each request to it
 * carries a fresh server challenge, and a reply without the right answer is
 * refused (isServerProofValid). That covers pages, scripts, plugin bundles,
 * API calls, WebSocket handshakes and redirects alike, so a program that takes
 * the port after the app checked it, such as while the server restarts,
 * can't feed the privileged window anything.
 *
 * A refused reply also blocks the port: from then on every request to it is
 * cancelled (`blocks`), so that program reads no more prompts or secrets, until
 * a check with a server proof passes (`unblock`).
 *
 * Replies from the helper daemons (`daemonOrigins`, from localHelperPorts) need
 * the same proof, as the host daemon signs with the same key, so a program on a
 * free helper port can't pose as this computer's daemon (#4455). A refused one
 * is only dropped: it never blocks the server's port.
 */
export function createLocalServerGate(args: {
  daemonOrigins?(): ReadonlySet<string>;
  dataDir(): string;
  serverUrl(): string;
}) {
  const challenges = new Map<number, string>();
  let blocked = false;
  const isLocal = (url: string) => {
    const origin = httpOrigin(url);
    return origin !== null && origin === httpOrigin(args.serverUrl());
  };
  // The origin whose proof a reply needs, or null when the gate leaves it alone.
  const gatedOrigin = (url: string): string | null => {
    const origin = httpOrigin(url);
    return origin !== null &&
      (origin === httpOrigin(args.serverUrl()) ||
        args.daemonOrigins?.().has(origin) === true)
      ? origin
      : null;
  };
  return {
    get blocked(): boolean {
      return blocked;
    },
    /** True: cancel this request, as a reply from its server failed its proof. */
    blocks(url: string): boolean {
      return blocked && isLocal(url);
    },
    unblock(): void {
      blocked = false;
    },
    beforeSendHeaders(details: GatedRequest): void {
      if (gatedOrigin(details.url) === null) return;
      for (const name of Object.keys(details.requestHeaders)) {
        if (GATE_HEADERS.has(name.toLowerCase())) delete details.requestHeaders[name];
      }
      const challenge = newServerChallenge();
      details.requestHeaders[SERVER_CHALLENGE_HEADER] = challenge;
      details.requestHeaders["cache-control"] = "no-cache";
      details.requestHeaders.pragma = "no-cache";
      challenges.delete(details.id);
      challenges.set(details.id, challenge);
      if (challenges.size > MAX_OPEN_CHALLENGES) {
        const oldest = challenges.keys().next().value;
        if (oldest !== undefined) challenges.delete(oldest);
      }
    },
    /** False: refuse this reply. */
    headersReceived(details: GatedReply): boolean {
      const origin = gatedOrigin(details.url);
      if (origin === null) return true;
      const challenge = challenges.get(details.id);
      // A redirect asks again with a new challenge.
      challenges.delete(details.id);
      const proven =
        challenge !== undefined &&
        isServerProofValid({
          challenge,
          dataDir: args.dataDir(),
          proof: headerValue(details.responseHeaders, SERVER_PROOF_HEADER),
          serverUrl: origin,
        });
      if (!proven && isLocal(details.url)) blocked = true;
      return proven;
    },
    finished(id: number): void {
      challenges.delete(id);
    },
  };
}
