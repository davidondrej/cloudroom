import { connect } from "node:net";
import {
  CALLER_TOKEN_HEADER,
  createServerProofFetch,
  isLocalCallerProofTarget,
  proveLocalCaller,
  SERVER_CALLER_PROOF_PATH,
  ServerProofError,
} from "@cloudroom/config/caller-proof";
import { z } from "zod";

const healthResponseSchema = z
  .object({
    ok: z.boolean(),
  })
  .passthrough();

const systemConfigResponseSchema = z
  .object({
    hostDaemonPort: z.number().int().min(1).max(65_535),
    voiceTranscriptionEnabled: z.boolean(),
  })
  .passthrough();

export type ServerProbeResult =
  | BusyServerProbeResult
  | CompatibleServerProbeResult
  | IncompatibleServerProbeResult
  | UnavailableServerProbeResult
  | UnverifiedServerProbeResult;

export type ServerProbeFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface CompatibleServerProbeResult {
  kind: "compatible";
  serverUrl: string;
}

// Something accepts connections on the port but does not answer: a server started there fails with EADDRINUSE (#2806).
interface BusyServerProbeResult {
  kind: "busy";
  reason: string;
  serverUrl: string;
}

interface IncompatibleServerProbeResult {
  kind: "incompatible";
  reason: string;
  serverUrl: string;
}

interface UnavailableServerProbeResult {
  kind: "unavailable";
  reason: string;
  serverUrl: string;
}

// The port answers, but not as this user's Cloudroom: its reply lacks the server proof made with the key in the app's
// own data folder (a sandboxed agent, another OS account, an older Cloudroom). Never attached to.
interface UnverifiedServerProbeResult {
  kind: "unverified";
  reason: string;
  serverUrl: string;
}

interface ProbeRoomServerArgs {
  /** Only for this computer's own server: every reply must carry its server proof for this data folder. */
  dataDir?: string;
  fetchImpl?: ServerProbeFetch;
  serverUrl: string;
  timeoutMs: number;
}

interface ProbeLocalServerArgs extends ProbeRoomServerArgs {
  /** This app's own data folder, never one a server names. */
  dataDir: string;
}

interface WaitForCompatibleServerArgs {
  /** This app's own data folder, never one a server names. */
  dataDir: string;
  fetchImpl?: ServerProbeFetch;
  intervalMs: number;
  serverUrl: string;
  timeoutMs: number;
}

interface FetchJsonArgs<TValue> {
  fetchImpl: ServerProbeFetch;
  headers?: Record<string, string>;
  schema: z.ZodType<TValue>;
  signal: AbortSignal;
  url: string;
}

type FetchJsonResult<TValue> =
  | FetchJsonFailureResult
  | FetchJsonSuccessResult<TValue>;

type FetchJsonFailureResult =
  | FetchJsonHttpErrorResult
  | FetchJsonNetworkErrorResult
  | FetchJsonSchemaErrorResult
  | FetchJsonUnverifiedResult;

interface FetchJsonSuccessResult<TValue> {
  kind: "success";
  value: TValue;
}

interface FetchJsonHttpErrorResult {
  kind: "http-error";
  status: number;
}

interface FetchJsonSchemaErrorResult {
  kind: "schema-error";
  message: string;
}

interface FetchJsonNetworkErrorResult {
  kind: "network-error";
  message: string;
}

interface FetchJsonUnverifiedResult {
  kind: "unverified";
  message: string;
}

interface SleepArgs {
  delayMs: number;
}

async function sleep(args: SleepArgs): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, args.delayMs);
  });
}

// A free port answers at once: on Windows 10 1709 and later Node turns off the 2 s of retries after a refused loopback
// connect (0-2 ms on Windows Server 2025). Only a loopback that something blocks takes this long.
const PORT_CHECK_TIMEOUT_MS = 5_000;

// Busy only when a listener accepted the connect, even one that then stays silent, closes, sends junk or resets
// (on Linux loopback an accept-then-reset arrives as ECONNRESET). Every other connect error and a timeout count as
// free, as before #2806: a server started there reports the real problem.
async function isPortFree(serverUrl: string): Promise<boolean> {
  const url = new URL(serverUrl);
  return await new Promise<boolean>((resolvePromise) => {
    const socket = connect({
      host: url.hostname,
      port: Number(url.port || 80),
    });
    const finish = (free: boolean): void => {
      clearTimeout(timeout);
      socket.destroy();
      resolvePromise(free);
    };
    const timeout = setTimeout(() => finish(true), PORT_CHECK_TIMEOUT_MS);
    socket.on("connect", () => finish(false));
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code !== "ECONNRESET"),
    );
  });
}

function endpointUrl(serverUrl: string, path: string): string {
  return new URL(path, serverUrl).toString();
}

async function fetchJson<TValue>(
  args: FetchJsonArgs<TValue>,
): Promise<FetchJsonResult<TValue>> {
  try {
    const response = await args.fetchImpl(args.url, {
      ...(args.headers === undefined ? {} : { headers: args.headers }),
      signal: args.signal,
    });
    if (!response.ok) {
      return {
        kind: "http-error",
        status: response.status,
      };
    }

    const parsed = args.schema.safeParse(await response.json());
    if (!parsed.success) {
      return {
        kind: "schema-error",
        message: parsed.error.message,
      };
    }

    return {
      kind: "success",
      value: parsed.data,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: error instanceof ServerProofError ? "unverified" : "network-error",
      message,
    };
  }
}

function formatFetchFailure(result: FetchJsonFailureResult): string {
  if (result.kind === "http-error") {
    return `HTTP ${result.status}`;
  }
  return result.message;
}

export async function probeRoomServer(
  args: ProbeRoomServerArgs,
): Promise<ServerProbeResult> {
  const { dataDir } = args;
  const baseFetch = args.fetchImpl ?? globalThis.fetch;
  // Before a caller proof or a read: the first reply already has to prove it.
  const fetchImpl: ServerProbeFetch =
    dataDir === undefined
      ? baseFetch
      : createServerProofFetch(() => dataDir, baseFetch as typeof fetch);
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, args.timeoutMs);

  try {
    const healthResult = await fetchJson({
      fetchImpl,
      schema: healthResponseSchema,
      signal: controller.signal,
      url: endpointUrl(args.serverUrl, "/health"),
    });

    if (healthResult.kind === "network-error") {
      return {
        kind: "unavailable",
        reason: healthResult.message,
        serverUrl: args.serverUrl,
      };
    }

    if (healthResult.kind === "unverified") {
      return {
        kind: "unverified",
        reason: healthResult.message,
        serverUrl: args.serverUrl,
      };
    }

    if (healthResult.kind !== "success") {
      return {
        kind: "incompatible",
        reason: `/health returned ${formatFetchFailure(healthResult)}`,
        serverUrl: args.serverUrl,
      };
    }

    if (!healthResult.value.ok) {
      return {
        kind: "incompatible",
        reason: "/health did not report ok=true",
        serverUrl: args.serverUrl,
      };
    }

    // Proving local caller identity skips the server's macOS lsof check on /api/v1/system/config.
    // Skip when a caller injected fetchImpl (remote/authenticated fetches and unit-test stubs).
    // With `dataDir`, the proof's replies must carry the server proof too, so it writes no file for a lookalike.
    const callerToken =
      args.fetchImpl === undefined && isLocalCallerProofTarget(args.serverUrl)
        ? await proveLocalCaller({
            baseUrl: args.serverUrl,
            fetch: fetchImpl as typeof fetch,
            proofPath: SERVER_CALLER_PROOF_PATH,
            signal: controller.signal,
          })
        : null;

    const configResult = await fetchJson({
      fetchImpl,
      ...(callerToken === null
        ? {}
        : { headers: { [CALLER_TOKEN_HEADER]: callerToken } }),
      schema: systemConfigResponseSchema,
      signal: controller.signal,
      url: endpointUrl(args.serverUrl, "/api/v1/system/config"),
    });

    if (configResult.kind === "network-error") {
      return {
        kind: "unavailable",
        reason: `/api/v1/system/config returned ${formatFetchFailure(configResult)}`,
        serverUrl: args.serverUrl,
      };
    }

    if (configResult.kind !== "success") {
      return {
        kind: configResult.kind === "unverified" ? "unverified" : "incompatible",
        reason: `/api/v1/system/config returned ${formatFetchFailure(configResult)}`,
        serverUrl: args.serverUrl,
      };
    }

    return {
      kind: "compatible",
      serverUrl: args.serverUrl,
    };
  } finally {
    clearTimeout(timeout);
  }
}

// For this computer's own server port, where "unavailable" must mean free: a server started there won't hit EADDRINUSE.
export async function probeLocalServer(
  args: ProbeLocalServerArgs,
): Promise<ServerProbeResult> {
  if (await isPortFree(args.serverUrl)) {
    return {
      kind: "unavailable",
      reason: "Nothing listens on the port",
      serverUrl: args.serverUrl,
    };
  }
  const result = await probeRoomServer(args);
  return result.kind === "unavailable" ? { ...result, kind: "busy" } : result;
}

// Node's clocks keep running while a Mac sleeps. A gap far longer than one poll round means the
// Mac slept mid-startup, so that gap does not count toward the startup timeout.
const MAX_AWAKE_POLL_GAP_MS = 10_000;

function createAwakeTimeout(timeoutMs: number): () => boolean {
  let awakeMs = 0;
  let last = performance.now();
  return () => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    if (gap <= MAX_AWAKE_POLL_GAP_MS) awakeMs += gap;
    return awakeMs > timeoutMs;
  };
}

// Keep each probe well below MAX_AWAKE_POLL_GAP_MS so a hung probe still counts toward the startup timeout,
// without tying HTTP request timeouts to the short poll interval (STARTUP_POLL_INTERVAL_MS = 250 ms).
const PROBE_REQUEST_TIMEOUT_MS = 5_000;

export async function waitForCompatibleServer(
  args: WaitForCompatibleServerArgs,
): Promise<ServerProbeResult> {
  const timedOut = createAwakeTimeout(args.timeoutMs);
  const probeTimeoutMs = Math.min(PROBE_REQUEST_TIMEOUT_MS, args.timeoutMs);
  let lastResult: ServerProbeResult = {
    kind: "unavailable",
    reason: "Probe has not started",
    serverUrl: args.serverUrl,
  };

  while (!timedOut()) {
    lastResult = await probeRoomServer({
      dataDir: args.dataDir,
      ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
      serverUrl: args.serverUrl,
      timeoutMs: probeTimeoutMs,
    });

    if (
      lastResult.kind === "compatible" ||
      lastResult.kind === "incompatible" ||
      lastResult.kind === "unverified"
    ) {
      return lastResult;
    }

    await sleep({ delayMs: args.intervalMs });
  }

  return {
    kind: "unavailable",
    reason: `Timed out after ${args.timeoutMs}ms waiting for Cloudroom server. Last probe: ${lastResult.reason}`,
    serverUrl: args.serverUrl,
  };
}
