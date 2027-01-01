import { setTimeout as sleep } from "node:timers/promises";
import { createSharedServerProofFetch } from "@cloudroom/config/app-runtime-file";
import {
  canReplay,
  createCallerProofFetch,
  isLocalCallerProofTarget,
  LOOP_GRANT_ENV,
  LOOP_GRANT_HEADER,
} from "@cloudroom/config/caller-proof";
import {
  HUMAN_CLICK_REQUIRED_CODE,
  HUMAN_CLICK_THREAD_HEADER,
  humanClickAction,
} from "@cloudroom/config/human-click";
import {
  RoomRequestTimeoutError,
  createNodeRoomSdk,
  createRequestTimeoutFetch,
  linuxSandboxRefusedMessage,
  type RoomSdk,
} from "@cloudroom/sdk/node";
import { subscribe } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import type { Dispatcher } from "undici";

type CliRequestInit = RequestInit & { dispatcher?: Dispatcher };

// In a loop's script (#2656): on exit, leave the loop's file only if a request to Cloudroom failed in transport and
// Cloudroom never answered at all (no response headers from its origin), so its outage never turns the loop off.
const unavailableFile = process.env.ROOM_LOOP_UNAVAILABLE_FILE;
const cloudroomOrigin = unavailableFile
  ? originOf(process.env.ROOM_SERVER_URL)
  : null;
let answered = false;
let transportFailed = false;
if (unavailableFile && cloudroomOrigin) {
  subscribe("undici:request:headers", (message) => {
    if (
      (message as { request?: { origin?: unknown } }).request?.origin ===
      cloudroomOrigin
    )
      answered = true;
  });
  process.on("exit", () => {
    if (!transportFailed || answered) return;
    try {
      writeFileSync(unavailableFile, "");
    } catch {}
  });
}

function originOf(url: string | undefined): string | null {
  try {
    return url === undefined ? null : new URL(url).origin;
  } catch {
    return null;
  }
}

// Codes that mean Cloudroom didn't answer. Anything else (a bad port, a blocked connection) is this shell's own setup.
const NO_ANSWER_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** Every request to Cloudroom fails here first, under the caller proof and before a command wraps the error. It counts
 *  when a code above, or our own timeout, is in the error or its causes (AggregateError too), and no EPERM or EACCES. */
function noteLoopTransportFailure(
  input: RequestInfo | URL,
  error: unknown,
): void {
  if (
    !cloudroomOrigin ||
    originOf(input instanceof Request ? input.url : String(input)) !==
      cloudroomOrigin
  )
    return;
  let noAnswer = false;
  const pending = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current))
      continue;
    seen.add(current);
    const { code, name, cause, errors } = current as {
      code?: unknown;
      name?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (code === "EPERM" || code === "EACCES") return;
    if (
      (typeof code === "string" && NO_ANSWER_CODES.has(code)) ||
      name === "TimeoutError" ||
      name === "RoomRequestTimeoutError"
    )
      noAnswer = true;
    pending.push(cause, ...(Array.isArray(errors) ? errors : []));
  }
  if (noAnswer) transportFailed = true;
}

export const CLI_READ_TIMEOUT_MS = 45_000;

// A restarting server refuses connections for a few seconds (#4495). Refused means nothing was sent, so requests go
// again until this long after the first refusal, before the CLI says Cloudroom is not running. An answer resets it.
// One window for the whole process: a caller proof and its request don't each wait it out.
const REFUSED_RETRY_MS = 5_000;
let refusedSinceMs: number | null = null;

/** Every connection attempt was refused: each leaf of the cause chain (AggregateError too) is ECONNREFUSED, the
 *  rule plugin-cli-proxy's "Cloudroom is not running" uses. */
function wasRefused(error: unknown): boolean {
  const leafCodes: unknown[] = [];
  const pending = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) {
      leafCodes.push(undefined);
      continue;
    }
    seen.add(current);
    const { code, cause, errors } = current as {
      code?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    const kids = [
      ...(cause === undefined || cause === null ? [] : [cause]),
      ...(Array.isArray(errors) ? errors : []),
    ];
    if (kids.length === 0) leafCodes.push(code);
    pending.push(...kids);
  }
  return (
    leafCodes.length > 0 && leafCodes.every((code) => code === "ECONNREFUSED")
  );
}

async function retryRefused(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  send: () => Promise<Response>,
): Promise<Response> {
  const signal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, 1_000)) {
    try {
      const response = await send();
      refusedSinceMs = null;
      return response;
    } catch (error) {
      // Claude Code's Linux sandbox refuses every connection, so waiting can't help there.
      if (
        !wasRefused(error) ||
        !canReplay(input, init) ||
        linuxSandboxRefusedMessage() !== undefined
      )
        throw error;
      refusedSinceMs ??= Date.now();
      if (Date.now() + delayMs > refusedSinceMs + REFUSED_RETRY_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // The caller gave up meanwhile: the answer is still that Cloudroom refused.
      if (signal?.aborted) throw error;
    }
  }
}

// The user's own server must prove itself, when this shell can tell (#4456).
// Retry refused connections outside the proof wrapper so a restart re-proves before resending.
const serverProofFetch = createSharedServerProofFetch((input, init) =>
  fetch(input, init),
);
const callerProofFetch = createCallerProofFetch((input, init) =>
  retryRefused(input, init, () => serverProofFetch(input, init)).catch(
    (error: unknown) => {
      noteLoopTransportFailure(input, error);
      throw error;
    },
  ),
);

const HUMAN_CLICK_POLL_MS = 1_000;
// A minute longer than the server keeps a request, so the server's own answer comes first.
const HUMAN_CLICK_WAIT_MS = 11 * 60_000;

const refusal = (code: string, message: string): Response =>
  Response.json({ code, message, error: message }, { status: 403 });

// A plugin or skill install, or a plugin update, needs a click in the app (ADR 0260).
// The server keeps the request and shows it there. Wait for the answer, then
// reply as the action itself did, so callers need no code of their own.
async function waitForHumanClick(
  url: URL,
  method: string,
  response: Response,
): Promise<Response> {
  if (
    response.status !== 403 ||
    humanClickAction(method, url.pathname) === null
  ) {
    return response;
  }
  const asked = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown; requestId?: unknown } | null;
  if (
    asked?.code !== HUMAN_CLICK_REQUIRED_CODE ||
    typeof asked.requestId !== "string"
  ) {
    return response;
  }
  process.stderr.write(
    "Waiting for the user to approve this in the Cloudroom app (up to 10 minutes)...\n",
  );
  const deadline = Date.now() + HUMAN_CLICK_WAIT_MS;
  let request: {
    status?: string;
    response?: { status: number; body: unknown } | null;
  } | null = null;
  // One failed check (a restart, a busy server) is not an answer: keep asking until the
  // deadline, and past it while an approved install is still running.
  while (Date.now() < deadline || request?.status === "running") {
    await sleep(HUMAN_CLICK_POLL_MS);
    const poll = await callerProofFetch(
      new URL(`/api/v1/human-clicks/${asked.requestId}`, url),
    ).catch(() => null);
    // The server forgot the request: it restarted, so nothing will answer.
    if (poll?.status === 404) break;
    request = poll?.ok ? await poll.json().catch(() => null) : null;
    if (
      request !== null &&
      request.status !== "waiting" &&
      request.status !== "running"
    ) {
      break;
    }
  }
  if (request?.status === "done" && request.response) {
    return Response.json(request.response.body, {
      status: request.response.status,
    });
  }
  return request?.status === "declined"
    ? refusal(
        "human_click_declined",
        "The user declined this in the Cloudroom app.",
      )
    : refusal(
        "human_click_unanswered",
        "Nobody approved this in the Cloudroom app in time. Ask the user to open Cloudroom, then run the command again.",
      );
}

/** A sandboxed loop run's thread grant (#5023): only its `loop report` and own archive send it, to this computer only. */
export function loopGrantFor(url: string): string | undefined {
  const grant = process.env[LOOP_GRANT_ENV];
  return grant && isLocalCallerProofTarget(url) ? grant : undefined;
}

const AUTOMATION_RUN_HEADER = "x-cloudroom-automation-run-id";

/** Forward a script loop's run ID so scheduled ticks aren't grouped as spam. */
function withAutomationRunHeader(
  input: RequestInfo | URL,
  init?: CliRequestInit,
): CliRequestInit | undefined {
  const runId = process.env.ROOM_AUTOMATION_RUN_ID?.trim();
  if (!runId) return init;
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (!headers.has(AUTOMATION_RUN_HEADER)) {
    headers.set(AUTOMATION_RUN_HEADER, runId);
  }
  return { ...init, headers };
}

export async function cliFetch(
  input: RequestInfo | URL,
  init?: CliRequestInit,
): Promise<Response> {
  init = withAutomationRunHeader(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  const thread = process.env.ROOM_THREAD_ID;
  // Archive reads it too: an agent's own archive lets its turn end first (#2880).
  const asks =
    humanClickAction(method, url.pathname) !== null ||
    (method.toUpperCase() === "POST" && url.pathname.endsWith("/archive-all"));
  if (thread && asks) {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(HUMAN_CLICK_THREAD_HEADER, thread);
    const grant =
      method.toUpperCase() === "POST" &&
      url.pathname === `/api/v1/threads/${thread}/archive-all`
        ? loopGrantFor(url.href)
        : undefined;
    if (grant) headers.set(LOOP_GRANT_HEADER, grant);
    init = { ...init, headers };
  }
  return waitForHumanClick(url, method, await callerProofFetch(input, init));
}

export function createCliRoomSdk(baseUrl: string, timeoutMs?: number, userAgent?: string): RoomSdk {
  if (timeoutMs === undefined) {
    return createNodeRoomSdk({ baseUrl, fetch: cliFetch });
  }
  const timeoutFetch = createRequestTimeoutFetch({ timeoutMs });
  const proofFetch = createSharedServerProofFetch((input, init) =>
    timeoutFetch(input, init),
  );
  return createNodeRoomSdk({
    baseUrl,
    fetch: async (input, init) => {
      if (userAgent) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("user-agent", userAgent);
        init = { ...init, headers };
      }
      const nextInit = withAutomationRunHeader(input, init);
      try {
        return await retryRefused(input, nextInit, () =>
          proofFetch(input, nextInit),
        );
      } catch (error) {
        noteLoopTransportFailure(input, error);
        if (error instanceof RoomRequestTimeoutError) {
          // Without the chunk (its release folder replaced, #3872) the timeout keeps its own message.
          const proxy = await import("./plugin-cli-proxy.js").catch(
            () => undefined,
          );
          if (proxy) {
            error.message = proxy.describeUnreachableServer(
              baseUrl,
              error,
              timeoutMs,
            );
          }
        }
        throw error;
      }
    },
  });
}
