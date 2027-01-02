export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type Harness = "codex" | "pi" | "cursor" | "claude-code" | "fx" | "opencode" | "hermes" | "devin" | "droid" | "kimi" | "antigravity" | "openclaw" | "agent-zero" | "omp" | "grok" | "dsh" | "a0lite";
export type CodexAuthStatus = {
  state: "missing" | "waiting" | "connected" | "limited" | "unavailable" | "error" | "expired";
  email: string | null; plan: string | null; message: string | null;
  login_id: string | null; verification_url: string | null; user_code: string | null;
};
export type TeleportFile = { path: string; size: number; sha256: string; kind: "native" | "lineage" | "context" | "project" | "attachment"; executable: boolean; symlink?: boolean; origin?: string };
export type TeleportManifest = {
  request_id: string; harness: Harness; native_id: string; model: string; provider: string | null; reasoning: string | null;
  workspace: string; workspace_name: string; files: TeleportFile[]; handoff: string;
  service_tier?: string | null; command_guard_enabled?: boolean; strip_ai_co_authors?: boolean; codex_context_window?: number; system_prompt?: string;
  thread_id?: string; project_id?: string;
  queued: (string | { text: string; reasoning?: string; service_tier?: string })[];
  /** A fork starts idle with no handoff; its first message is a `rewind` with `fork`. */
  fork?: boolean;
};
export type TeleportStatus = {
  request_id: string; session_id: string | null; phase: "uploading" | "running" | "complete" | "cancelled";
  output_started: boolean; error: string | null; error_detail?: string | null; workspace: string;
  files: { index: number; offset: number; complete: boolean; path: string | null }[];
};
export type TeleportCheck = { harness: Harness; model: string; provider?: string; reasoning: string | null; service_tier: string | null };
export type TeleportCheckResult = { ok: true } | {
  ok: false; code: "harness_not_configured" | "login_required" | "models_unavailable" | "model_unavailable" | "setting_unavailable" | "probe_failed";
  error: string; models: { model: string; reasoning_levels: string[] }[] | null;
};
export type Workspace = { id: string; path: string; parent?: string };
type Upload = { body: ReadableStream<Uint8Array>; length: number; contentType?: string };
/** Hex-encoded bytes keep binary input and output intact. `keep`: the command outlives a request a proxy drops (#1970);
 *  it goes in the query, which older cores ignore. */
export type VmRun = { command: string; stdin?: string; cwd?: string; keep?: boolean };
export type VmRunResult = { code: number | null; stdout: string; stderr: string; truncated: boolean };
export type Receipt = {
  request_id: string;
  command: string;
  state: string;
  input: Json;
  model?: string;
  provider?: string;
  workspace?: { id: string; path: string };
  error?: string;
};
export type Acceptance = { session_id: string; receipt: Receipt; saving: Json };
export type SessionRecord = {
  sequence: number;
  session_id: string;
  kind: string;
  data: Json;
  native?: string;
  timestamp_ms?: number;
};
export type Session = {
  session_id: string;
  harness: Harness;
  state: string;
  native_id: string | null;
  current_request: string | null;
  last_sequence: number;
  queue: string[];
  receipts: { [id: string]: Receipt };
  /** Cores with `cloud_threads` (#237): the newest app prompt, and the session this one continues. */
  last_app_prompt?: { request_id: string; sequence: number } | null;
  continued?: { from?: string; history?: string | null } | null;
  title?: string | null;
  pinned?: boolean;
  /** The session's folder. An older thread's start receipt lacks it; Core's startup repair saves it here (#2934). */
  workspace?: { id: string; path: string };
};
export type SessionSummary = {
  session_id: string;
  harness: Harness;
  model: string | null;
  provider: string | null;
  state: string;
  workspace: Workspace | null;
  parent_session: string | null;
  current_request: string | null;
  queued: number;
  last_sequence: number;
  last_activity_ms: number | null;
  /** Cores with `cloud_threads` (#237). */
  title?: string | null;
  archived?: boolean;
  /** Newer Cores: the record that archived it, while nothing the user did came after (#4560). None after a restore or
   *  the user's work, and for an archive an older Core saved. */
  archived_since?: number | null;
  parent_thread?: string | null;
  last_app_prompt?: { request_id: string; sequence: number } | null;
};

const legacyAntigravitySignInRequired = "Sign in with Google or enter a Gemini API key to use Antigravity in Cloud. Your prompt is saved.";
export const antigravitySignInRequired = "Sign in with Google or enter a Gemini API key to use Antigravity in Cloud (Settings → Agents → Harness → Antigravity, or run `room-cli cloud antigravity` on the computer running the Cloudroom app). Local `agy` logins do not sync to Cloud automatically. Your prompt is saved.";
const rejectionMessages: Record<string, string> = {
  antigravity_auth_required: antigravitySignInRequired,
  hermes_auth_required: "Hermes has no API key or login in Cloud. Sign in to Hermes or add a provider API key in Settings → Cloud environment. Your prompt is saved.",
  hermes_local_provider: "Cloud cannot reach your local Hermes provider. Start a Local thread or switch Hermes to a cloud provider and retry. Your prompt is saved.",
  cursor_auth_required: "Connect your Cursor account to use Cursor in Cloud. Your prompt is saved.",
  cursor_auth_unavailable: "Cursor in Cloud didn't answer the login check. Cloudroom tries again by itself.",
  cursor_auth_busy: "Close Cursor sessions before changing the cloud login. Existing threads were not changed.",
  teleport_rejected: "Teleport could not validate its saved conversation or files. The source is preserved. Check the transfer details and core logs before retrying.",
  teleport_cancelled: "This transfer was cancelled. Local history is preserved.",
  teleport_running: "Cloud execution already owns this transfer. Use Stop instead of Cancel.",
  codex_auth_required: "Connect your ChatGPT subscription to use Codex in Cloud. Your prompt is saved.",
  claude_auth_required: "Connect your Claude subscription to use Claude Code in Cloud. Your prompt is saved.",
  claude_auth_unavailable: "Claude Code in Cloud didn't answer the login check. Cloudroom tries again by itself.",
  codex_auth_unavailable: "Codex in Cloud didn't answer the login check. Cloudroom tries again by itself.",
  codex_usage_limit: "Your Codex usage limit is reached. Sign in with another ChatGPT account to keep working, or wait for it to reset.",
  codex_auth_busy: "Finish active Codex work before signing in. Running threads were not changed.",
  invalid_provider: "Select a valid inference provider for Pi.",
  invalid_model: "This model is unavailable on Cloud. Refresh the model selection.",
  invalid_reasoning_effort: "This reasoning level is unavailable for the cloud model. Select a supported level.",
  request_conflict: "This request ID belongs to different content. Start a new request.",
  harness_not_configured: "Configure the selected harness on Cloud before starting.",
  invalid_workspace: "The cloud folder could not be selected. Check its name and saved mapping.",
  storage_blocked: "Cloud storage is temporarily blocking new work. Your request will retry.",
  service_stopping: "Cloud is restarting. Your request will retry.",
  service_draining: "The cloud sandbox is going to sleep. Your request will wake it and retry.",
  session_waking: "The agent is waking up. Your request will retry.",
  model_catalog_unavailable: "Cloud model discovery is unavailable. Your request will retry.",
  invalid_service_tier: "This service tier is unavailable for the cloud model.",
  invalid_attachment: "The attachment could not be stored on Cloud.",
  attachment_permission_denied: "Cloud folder permission denied",
  attachment_too_large: "The attachment exceeds the Cloud size limit (10 MiB per image, 100 MiB per file).",
  // Another computer holds the thread (#237): the send fails, so it isn't sent later into a session that's gone.
  moving: "This thread is moving to a computer. Send it again when that's done.",
  switching: "This thread is switching agents. Send it again in a moment.",
};
// Thread errors with these messages ask the user to connect an account, not retry blindly.
export const authRequiredMessages = new Set([rejectionMessages.antigravity_auth_required, legacyAntigravitySignInRequired, rejectionMessages.codex_auth_required, rejectionMessages.cursor_auth_required, rejectionMessages.claude_auth_required]);
// Why Core could not check the Claude login (core/src/session/mod.rs, #1222). Only these exact causes are shown.
const claudeCheckCauses = ["the login check timed out", "the Claude CLI could not run", "the Claude CLI exited with an error", "the Claude CLI gave an unreadable answer"];
const transientRejections = new Set(["storage_blocked", "service_stopping", "service_draining", "session_waking", "model_catalog_unavailable", "codex_auth_unavailable", "claude_auth_unavailable", "cursor_auth_unavailable"]);

export class CloudroomError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly retryable: boolean;

  constructor(message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.name = "CloudroomError";
    this.status = status;
    this.code = code;
    this.retryable = code === "vps_missing" || code === "sandbox_archived"
      ? false
      : code && Object.hasOwn(rejectionMessages, code)
        ? transientRejections.has(code)
        : status === null || status >= 500 || [408, 409, 429].includes(status);
  }
}

export class CloudroomConnectionError extends CloudroomError {
  readonly networkCode: string | null;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "CloudroomConnectionError";
    const detail = cause instanceof Error && cause.cause ? cause.cause : cause;
    const code = detail && typeof detail === "object" && "code" in detail ? detail.code : null;
    this.networkCode = typeof code === "string" && [
      "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
      "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
    ].includes(code) ? code : null;
  }
}

/** Cores before `room_ids` refuse a thread or project ID as an unknown field, before doing anything, so the request
 *  goes again once without them (#199). */
async function withoutIds<
  B extends { thread_id?: string; project_id?: string },
  T,
>(body: B, send: (body: B) => Promise<T>): Promise<T> {
  try {
    return await send(body);
  } catch (error) {
    if (
      !(
        error instanceof CloudroomError &&
        error.status === 422 &&
        /unknown field `(thread_id|project_id)`/.test(error.message)
      )
    )
      throw error;
    const rest = { ...body };
    delete rest.thread_id;
    delete rest.project_id;
    return await send(rest);
  }
}

/** Reads the core's `{ code, error }` body. The error text is shown to the user (ADR 0123). */
async function rejection(response: Response): Promise<{ code: string | null; error: string | null }> {
  const none = { code: null, error: null };
  const text = await read(response, 4096).catch(() => null);
  if (text === null) return none;
  let body: { code?: unknown; error?: unknown } | null = null;
  try { body = JSON.parse(text); } catch { return { code: null, error: text.trim().slice(0, 500) || null }; }
  const error = typeof body?.error === "string" ? body.error.slice(0, 500) : null;
  if (typeof body?.code === "string" && Object.hasOwn(rejectionMessages, body.code)) return { code: body.code, error };
  const legacy: Record<string, string> = {
    "invalid reasoning effort": "invalid_reasoning_effort", "invalid model": "invalid_model",
    "storage unsafe; new execution is blocked": "storage_blocked", "service is stopping": "service_stopping", "service is draining": "service_draining",
    // Core 0.1.100 and older also says this while a sandbox stops. Retried, so a message with an image is not lost.
    "storage unsafe; uploads are blocked": "storage_blocked",
  };
  return { code: error !== null && Object.hasOwn(legacy, error) ? legacy[error] : null, error };
}

/** A sandbox's agent can replace its Core, so no answer is trusted to end: this reads at most `limit` bytes, else null. */
async function read(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > limit) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Core never compresses. Node's fetch decodes br and zstd whatever the request asks for, and their windows (up to
 *  128 MiB) are memory no limit here sees, so only gzip's and deflate's 32 KiB window is allowed (as in #1129). */
async function uncompressed(response: Response): Promise<void> {
  if (["identity", "gzip", "x-gzip", "deflate"].includes(response.headers.get("content-encoding")?.trim().toLowerCase() || "identity")) return;
  await response.body?.cancel().catch(() => {});
  throw new CloudroomError("Cloudroom sent a compressed answer this app does not read");
}

/** JSON values in `text`, counted without parsing it as in web/lib/history.ts, and only until the count passes `limit`.
 *  Parsing tiny values (`[{},{},...]`) takes about 30 times their bytes in memory, so a byte limit alone doesn't bound it. */
export function values(text: string, limit: number): number {
  let count = 1;
  for (let i = 0; i < text.length && count <= limit; i++) {
    const char = text.charCodeAt(i);
    if (char === 0x2c || char === 0x5b || char === 0x7b) count++;
    else if (char === 0x22) {
      // A string is skipped whole: its closing quote has an even number of backslashes before it.
      for (let slashes = 1; slashes % 2 && i !== -1;) {
        i = text.indexOf('"', i + 1);
        for (slashes = 0; text.charCodeAt(i - 1 - slashes) === 0x5c; slashes++);
      }
      if (i === -1) break;
    }
  }
  return count;
}

/** fetch() hides the network cause (ECONNREFUSED, DNS, TLS) in `error.cause`. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause : null;
  const code = cause && "code" in cause && typeof cause.code === "string" ? `${cause.code} ` : "";
  return cause ? `${error.message}: ${code}${cause.message}` : error.message;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CloudroomError("Invalid Cloudroom response");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string")
    throw new CloudroomError("Invalid Cloudroom response");
  return value;
}

function sequence(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CloudroomError("Invalid Cloudroom sequence");
  }
  return value;
}

function json(value: unknown): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const items = Array.isArray(value) ? value : Object.values(object(value));
  for (const item of items) json(item);
  return value as Json;
}

function attachAcceptance(value: Record<string, unknown>, sessionId: string, id: string): Acceptance {
  const accepted = { session_id: text(value.session_id), receipt: receipt(value.receipt), saving: json(value.saving) };
  if (accepted.session_id !== sessionId || accepted.receipt.request_id !== id || accepted.receipt.command !== "attach") {
    throw new CloudroomError("Cloudroom acceptance does not match the command");
  }
  return accepted;
}

function receipt(value: unknown): Receipt {
  const item = object(value);
  return {
    request_id: text(item.request_id),
    command: text(item.command),
    state: text(item.state),
    input: json(item.input),
    ...(item.model === undefined ? {} : { model: text(item.model) }),
    ...(item.provider === undefined ? {} : { provider: text(item.provider) }),
    ...(item.workspace === undefined || item.workspace === null
      ? {}
      : { workspace: { id: text(object(item.workspace).id), path: text(object(item.workspace).path) } }),
  };
}

function record(value: unknown, sessionId: string): SessionRecord {
  const item = object(value);
  if (item.session_id !== sessionId)
    throw new CloudroomError("Cloudroom session mismatch");
  return {
    sequence: sequence(item.sequence),
    session_id: sessionId,
    kind: text(item.kind),
    data: json(item.data),
    ...(item.native === undefined ? {} : { native: text(item.native) }),
    ...(item.timestamp_ms === undefined
      ? {}
      : { timestamp_ms: sequence(item.timestamp_ms) }),
  };
}

function requestId(value: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new CloudroomError(
      "request_id must be 1–64 letters, digits, underscores or hyphens",
      400,
    );
  }
  return value;
}

/** The first message of a thread the user made in the app, such as a fork, keeps its `first_` request ID: Core still
 *  counts it as the user's own. One of a fork an unattended loop's agent asked for shows no computer pick until the
 *  user writes (#5005). Headers, as older Cores refuse unknown body fields. */
function marks(person: boolean | undefined, unattended?: boolean): Record<string, string> {
  return { ...(person ? { "X-Cloudroom-Person": "1" } : {}), ...(unattended ? { "X-Cloudroom-Unattended": "1" } : {}) };
}

function sessionPath(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id))
    throw new CloudroomError("A valid Cloudroom session ID is required", 400);
  return `/v1/sessions/${encodeURIComponent(id)}`;
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Core's largest `vm run` answer: 16 MiB each of stdout and stderr, hex encoded (`BODY` in core/src/mac/mod.rs). */
const VM_RUN_BYTES = 5 * MAX_RESPONSE_BYTES;
/** `events()` keeps every record it replays, so it stops past this many characters or JSON values of them. */
const REPLAY_CHARS = 64 * 1024 * 1024;
const REPLAY_VALUES = 1024 * 1024;
/** JSON values per answer. At 16 bytes a value, the byte limits bind first for any real answer. */
const ANSWER_VALUES = 1024 * 1024;
/** JSON values per record, as in saved history and the phone's stream (web/lib/history.ts). */
export const RECORD_VALUES = 256 * 1024;
const STREAM_SILENCE_MS = 45_000;
/** The most one upload request may carry: some sandbox proxies drop requests over about 8 MB. */
export const UPLOAD_PART = 4 * 1024 * 1024;
const VM_RUN_TIMEOUT = 5 * 60_000;

export class CloudroomClient {
  /** This Mac's helper device, sent with commands to Cores with `mac_device`: a sleeping Mac's pairing moves only to
   *  the Mac using the thread (#608). */
  macDevice?: string;
  /** This computer's name, so a thread can say which one it waits for. */
  macName?: string;
  #base: string;
  #token: string;
  #gateToken?: string;
  #timeoutMs: number;

  constructor(options: { url: string; token: string; gateToken?: string; timeoutMs?: number }) {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch {
      throw new CloudroomError("Invalid Cloudroom URL");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new CloudroomError(
        "Use an HTTPS core URL without credentials, query or fragment",
      );
    }
    if (!options.token || /[^\x21-\x7e]/.test(options.token)) {
      throw new CloudroomError("A core access token is required");
    }
    if (options.gateToken !== undefined && !/^[a-zA-Z0-9._~-]{1,4096}$/.test(options.gateToken)) {
      throw new CloudroomError("Invalid gate credential");
    }
    this.#base = url.href.replace(/\/$/, "");
    this.#token = options.token;
    this.#gateToken = options.gateToken;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs <= 0) {
      throw new CloudroomError("timeoutMs must be a positive integer");
    }
  }

  /** True when both clients target the same Core origin and credentials. */
  sameConnection(other: CloudroomClient): boolean {
    return this.#base === other.#base && this.#token === other.#token && this.#gateToken === other.#gateToken;
  }

  async prepareTeleport(manifest: TeleportManifest): Promise<TeleportStatus> {
    return await withoutIds(manifest, body => this.#json("/v1/teleports", body)) as unknown as TeleportStatus;
  }
  /** Ask the VM to run the same Claude Code version as this Mac (ADR 0133). It switches only while no Claude session runs. */
  async matchClaudeVersion(version: string): Promise<{ state: "current" | "updating" | "waiting" | "failed"; installed?: string; target: string; error?: string | null }> {
    return await this.#json("/v1/accounts/claude/version", { version }) as unknown as { state: "current" | "updating" | "waiting" | "failed"; installed?: string; target: string; error?: string | null };
  }
  async checkTeleport(check: TeleportCheck, signal?: AbortSignal): Promise<TeleportCheckResult> {
    // One real model request runs on the VM, so allow longer than ordinary commands.
    return await this.#json("/v1/teleports/check", check, signal, undefined, 120_000) as unknown as TeleportCheckResult;
  }
  async teleportStatus(id: string): Promise<TeleportStatus> {
    return await this.#json(`/v1/teleports/${encodeURIComponent(id)}`) as unknown as TeleportStatus;
  }
  async activateTeleport(id: string, retryRequestId?: string): Promise<TeleportStatus> {
    return await this.#json(`/v1/teleports/${encodeURIComponent(id)}/activate`, retryRequestId ? { retry_request_id: retryRequestId } : {}) as unknown as TeleportStatus;
  }
  async cancelTeleport(id: string): Promise<TeleportStatus> {
    return await this.#json(`/v1/teleports/${encodeURIComponent(id)}/cancel`, {}) as unknown as TeleportStatus;
  }
  /** A part is up to 4 MiB, so it gets the same 2 minutes as a project copy piece: in 30 s it fails on any upload under 1.1 Mbit/s. */
  async uploadTeleport(id: string, index: number, offset: number, sha256: string, bytes: Uint8Array, size?: number): Promise<TeleportStatus> {
    return await this.#json(`/v1/teleports/${encodeURIComponent(id)}/files/${index}?offset=${offset}&sha256=${encodeURIComponent(sha256)}${size === undefined ? "" : `&size=${size}`}`, undefined, undefined, {
      body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }), length: bytes.length, contentType: "application/octet-stream",
    }, 120_000) as unknown as TeleportStatus;
  }

  /** Runs a shell command on the VM as its agent account (ADR 0113). Without a `signal`, it gives up after
   *  `VM_RUN_TIMEOUT`. Raw `bytes` replace hex stdin, halving the upload; older cores answer 404. */
  async runOnVm({ keep, ...input }: VmRun, signal: AbortSignal = AbortSignal.timeout(VM_RUN_TIMEOUT), bytes?: Uint8Array<ArrayBuffer>): Promise<VmRunResult> {
    const raw = bytes ? `/raw?${new URLSearchParams({ command: input.command, ...(input.cwd ? { cwd: input.cwd } : {}) })}` : keep ? "?keep=true" : "";
    let response: Response;
    try {
      response = await fetch(`${this.#base}/v1/vm/run${raw}`, {
        method: "POST",
        headers: { ...this.#headers(), Accept: "application/json", "Content-Type": bytes ? "application/octet-stream" : "application/json" },
        body: bytes ?? JSON.stringify(input),
        redirect: "error",
        signal,
      });
    } catch (error) {
      throw new CloudroomConnectionError(`Cloudroom is unreachable: ${describe(error)}`, error);
    }
    await uncompressed(response);
    if (!response.ok) {
      // Only Core's own `{ error }` is shown, not a proxy's page.
      const json = response.headers.get("content-type")?.includes("application/json");
      // The relay in front of a VPS sandbox (gui/apps/connect) marks its own answers. These two say the command never
      // reached Core: no tunnel to the VPS, or Core's port refused the connection. Its caller may send it again (#2958).
      const relay = !json && response.headers.get("x-cloudroom-tunnel-error") === "1" ? await read(response, 4096).catch(() => null) : null;
      const offline =
        !json &&
        response.status === 503 &&
        (response.headers.get("x-cloudroom-tunnel-offline") === "1" ||
          response.headers.get("x-bb-tunnel-offline") === "1");
      const { error } = json ? await rejection(response) : { error: null };
      await response.body?.cancel().catch(() => {});
      if (offline || (response.status === 502 && relay?.includes("connect ECONNREFUSED"))) {
        throw new CloudroomConnectionError(`Cloudroom is unreachable: the cloud sandbox ${offline ? "is offline" : "refused the connection"} (HTTP ${response.status})`, { code: "ECONNREFUSED" });
      }
      throw new CloudroomError(error ?? `Cloudroom rejected the request (HTTP ${response.status})`, response.status);
    }
    const cutOff = (error: unknown) => new CloudroomConnectionError(`The cloud's answer was cut off: ${describe(error)}`, error);
    const text = await read(response, VM_RUN_BYTES).catch((error: unknown) => { throw cutOff(error); });
    if (text === null) throw new CloudroomError("The cloud's answer is over the 80 MiB limit");
    if (values(text, ANSWER_VALUES) > ANSWER_VALUES) throw new CloudroomError("The cloud's answer is too complex to read");
    let value: unknown;
    try { value = JSON.parse(text); } catch (error) { throw cutOff(error); }
    // Callers turn the output into Buffers, and Buffer.from() also takes `{ length: n }`, so every field is checked.
    const { code, stdout, stderr, truncated } = object(value);
    const output = (hex: unknown) => typeof hex === "string" && hex.length <= 2 * MAX_RESPONSE_BYTES && hex.length % 2 === 0;
    if ((code !== null && !Number.isSafeInteger(code)) || !output(stdout) || !output(stderr))
      throw new CloudroomError("Invalid Cloudroom response");
    return { code, stdout, stderr, truncated: truncated === true } as VmRunResult;
  }

  /** True when an agent there couldn't reach this Mac, so the app should check its connection now (#608). */
  async reportMac(report: { access: string; problem: string | null; unsupported?: boolean; device?: string }): Promise<boolean> {
    return (await this.#json("/v1/mac/helper", report)).check === true;
  }

  /** Every request's headers. Core never compresses, so they ask for no encoding (see `uncompressed`). */
  #headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#token}`,
      // Some sandbox proxies replace Authorization with their own login.
      "X-Cloudroom-Token": this.#token,
      ...(this.#gateToken ? { Cookie: `_port_auth=${this.#gateToken}` } : {}),
      "Accept-Encoding": "identity",
    };
  }

  async #request(
    path: string,
    body?: Json,
    signal?: AbortSignal,
    upload?: Upload,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.#base}${path}`, {
        method: body === undefined && !upload ? "GET" : "POST",
        headers: {
          ...this.#headers(),
          Accept: path.includes("/stream?")
            ? "text/event-stream"
            : "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(upload ? { "Content-Type": upload.contentType ?? "application/gzip", "Content-Length": String(upload.length) } : {}),
          ...headers,
        },
        ...(upload ? { body: upload.body, duplex: "half" } : body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (signal?.aborted)
        throw new DOMException(
          "Cloudroom request cancelled or timed out",
          "AbortError",
        );
      throw new CloudroomConnectionError(
        `Cloudroom is unreachable (${describe(error)}). For an unconfirmed command, retry the same request_id.`,
        error,
      );
    }
    await uncompressed(response);
    if (!response.ok) {
      // Auth failures may echo credentials, so their body is never read.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new CloudroomError(`Cloudroom authentication failed (HTTP ${response.status})`, response.status, null);
      }
      const { code: known, error } = await rejection(response);
      await response.body?.cancel().catch(() => {});
      // Only 400/409 codes steer retry decisions; other statuses keep status-based rules.
      const code = response.status === 400 || response.status === 409 ? known : null;
      const cause = code === "claude_auth_unavailable" ? claudeCheckCauses.find((c) => error === `Claude account could not be verified: ${c}`) : undefined;
      const message = code ? `${rejectionMessages[code]}${cause ? ` Cause: ${cause}.` : ""}` : `Cloudroom rejected the request (HTTP ${response.status})${error ? `: ${error}` : ""}`;
      throw new CloudroomError(message, response.status, code);
    }
    return response;
  }

  async #json(
    path: string,
    body?: Json,
    signal?: AbortSignal,
    upload?: Upload,
    timeoutMs = this.#timeoutMs,
    headers: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.#request(
      path,
      body,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      upload,
      headers,
    );
    if ((body !== undefined || upload) && response.status !== 202) {
      await response.body?.cancel();
      throw new CloudroomError(
        "Cloudroom did not acknowledge command acceptance",
      );
    }
    if (!response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel();
      throw new CloudroomError("Expected a Cloudroom JSON response");
    }
    if (!response.body) throw new CloudroomError("Empty Cloudroom response");
    const text = await read(response, MAX_RESPONSE_BYTES).catch((error: unknown) => {
      throw new CloudroomConnectionError("Cloudroom response disconnected. Retry unconfirmed commands with the same request_id.", error);
    });
    if (text === null) throw new CloudroomError("Cloudroom response exceeds the size limit");
    if (values(text, ANSWER_VALUES) > ANSWER_VALUES) throw new CloudroomError("Cloudroom response is too complex to read");
    try {
      return object(JSON.parse(text));
    } catch (error) {
      if (error instanceof CloudroomError) throw error;
      throw new CloudroomError(
        "Incomplete or invalid Cloudroom response. Retry unconfirmed commands with the same request_id.",
      );
    }
  }

  async #command(
    path: string,
    command: string,
    body: { request_id: string } & Record<string, Json>,
    sessionId?: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Acceptance> {
    requestId(body.request_id);
    const value = await this.#json(path, body, signal, undefined, undefined, { ...(this.macDevice ? { "X-Cloudroom-Mac-Device": this.macDevice } : {}), ...(this.macName ? { "X-Cloudroom-Mac-Name": this.macName } : {}), ...headers });
    const accepted = {
      session_id: text(value.session_id),
      receipt: receipt(value.receipt),
      saving: json(value.saving),
    };
    if (
      (sessionId !== undefined && accepted.session_id !== sessionId) ||
      accepted.receipt.request_id !== body.request_id ||
      accepted.receipt.command !== command
    ) {
      throw new CloudroomError(
        "Cloudroom acceptance does not match the command",
      );
    }
    return accepted;
  }

  health(signal?: AbortSignal) {
    return this.#json("/v1/health", undefined, signal);
  }
  ready(signal?: AbortSignal) {
    return this.#json("/v1/ready", undefined, signal);
  }
  dashboard(signal?: AbortSignal) {
    return this.#json("/v1/dashboard", undefined, signal);
  }
  /** The latest 1,000 sessions, newest activity first. */
  async listSessions(signal?: AbortSignal): Promise<{ total: number; sessions: SessionSummary[] }> {
    const value = await this.#json("/v1/sessions", undefined, signal);
    if (!Array.isArray(value.sessions)) throw new CloudroomError("Invalid Cloudroom session list");
    return { total: sequence(value.total), sessions: value.sessions.map(item => object(item) as SessionSummary) };
  }
  async codexAuth(action?: "login" | "cancel", id?: string, signal?: AbortSignal): Promise<CodexAuthStatus> {
    const value = await this.#json(`/v1/accounts/codex${action ? `/${action}` : ""}`, action ? { request_id: requestId(id ?? "") } : undefined, signal);
    if (!["missing", "waiting", "connected", "limited", "unavailable", "error", "expired"].includes(String(value.state))) throw new CloudroomError("Invalid Codex account status");
    const nullable = (key: string) => value[key] === null ? null : text(value[key]);
    const result = { state: value.state as CodexAuthStatus["state"], email: nullable("email"), plan: nullable("plan"), message: nullable("message"), login_id: nullable("login_id"), verification_url: nullable("verification_url"), user_code: nullable("user_code") };
    if (result.verification_url !== null && result.verification_url !== "https://auth.openai.com/codex/device") throw new CloudroomError("Unexpected Codex sign-in URL");
    return result;
  }

  async claudeAuth(action?: "login" | "cancel" | "complete" | "token" | "key", id?: string, code?: string, state?: string, signal?: AbortSignal): Promise<CodexAuthStatus> {
    const value = await this.#json(`/v1/accounts/claude${action ? `/${action}` : ""}`, action ? { request_id: requestId(id ?? ""), ...(action === "complete" ? { code, state } : {}), ...(action === "token" ? { token: code, ...(state ? { plan: state } : {}) } : {}), ...(action === "key" ? { api_key: code } : {}) } : undefined, signal, undefined, action === "key" ? 60_000 : undefined);
    if (!["missing", "waiting", "connected", "unavailable", "error", "expired"].includes(String(value.state))) throw new CloudroomError("Invalid Claude account status");
    const nullable = (key: string) => value[key] === null ? null : text(value[key]);
    const result = { state: value.state as CodexAuthStatus["state"], email: nullable("email"), plan: nullable("plan"), message: nullable("message"), login_id: nullable("login_id"), verification_url: nullable("verification_url"), user_code: nullable("user_code") };
    if (result.verification_url !== null) {
      const url = new URL(result.verification_url);
      if (url.protocol !== "https:" || url.username || url.password || !["claude.ai", "claude.com", "platform.claude.com"].includes(url.hostname) || !["/oauth/authorize", "/cai/oauth/authorize"].includes(url.pathname)) throw new CloudroomError("Unexpected Claude sign-in URL");
    }
    return result;
  }

  /** Saves one Pi provider key on the VM. Returns provider names only, never secrets. */
  async piApiKey(provider: string, key: string, signal?: AbortSignal): Promise<{ providers: string[] }> {
    const value = await this.#json("/v1/accounts/pi/key", { provider, key }, signal);
    if (!Array.isArray(value.providers) || !value.providers.every(name => typeof name === "string")) throw new CloudroomError("Invalid Pi account status");
    return { providers: value.providers };
  }

  /** Saves the Mac's custom Pi providers on the VM and installs its packages, which can take minutes. */
  async piSetup(setup: { providers: Record<string, unknown>; packages: unknown[] }, signal?: AbortSignal): Promise<void> {
    await this.#json("/v1/accounts/pi/setup", setup as Json, signal, undefined, 600_000);
  }

  async cursorAuth(action?: "login" | "cancel" | "key", id?: string, apiKey?: string, signal?: AbortSignal): Promise<CodexAuthStatus> {
    const value = await this.#json(`/v1/accounts/cursor${action ? `/${action}` : ""}`, action ? { request_id: requestId(id ?? ""), ...(action === "key" ? { api_key: apiKey } : {}) } : undefined, signal);
    if (!["missing", "waiting", "connected", "limited", "unavailable", "error", "expired"].includes(String(value.state))) throw new CloudroomError("Invalid Cursor account status");
    const nullable = (key: string) => value[key] === null ? null : text(value[key]);
    const result = { state: value.state as CodexAuthStatus["state"], email: nullable("email"), plan: nullable("plan"), message: nullable("message"), login_id: nullable("login_id"), verification_url: nullable("verification_url"), user_code: nullable("user_code") };
    if (result.verification_url !== null) {
      const url = new URL(result.verification_url);
      if (url.origin !== "https://cursor.com" || url.pathname !== "/loginDeepControl" || url.username || url.password) throw new CloudroomError("Unexpected Cursor sign-in URL");
    }
    return result;
  }

  capabilities(signal?: AbortSignal, options?: { models?: boolean; harness?: string }) {
    const query = new URLSearchParams();
    if (options?.models === false) query.set("models", "false");
    if (options?.harness) query.set("harness", options.harness);
    const suffix = query.size ? `?${query}` : "";
    return this.#json(`/v1/capabilities${suffix}`, undefined, signal);
  }

  async workspace(id: string, signal?: AbortSignal): Promise<Workspace | null> {
    requestId(id);
    try {
      const value = await this.#json(`/v1/workspaces/${id}`, undefined, signal);
      if (value.id !== id) throw new CloudroomError("Cloudroom workspace mismatch");
      return { id, path: text(value.path), ...(value.parent === undefined ? {} : { parent: text(value.parent) }) };
    } catch (error) {
      if (error instanceof CloudroomError && error.status === 404) return null;
      throw error;
    }
  }

  /** A project copy's heartbeat for `room-cli files wait` (#2168). Older cores answer 404. */
  async alive(id: string, signal?: AbortSignal): Promise<void> {
    requestId(id);
    await this.#json(`/v1/workspaces/${id}/alive`, {}, signal);
  }

  start(id: string, harness: Harness = "codex", options: { model?: string; reasoning?: string; workspace?: string; workspace_name?: string; provider?: string; command_guard_enabled?: boolean; strip_ai_co_authors?: boolean; codex_context_window?: number; system_prompt?: string; parent_session?: string; parent_thread?: string; thread_id?: string; project_id?: string; prompt?: string; title?: string; fork?: { session: string; fresh?: boolean; before?: string; through?: string; last_turn_id?: string }; continue_from?: string } = {}, signal?: AbortSignal) {
    if (harness !== "codex" && harness !== "pi" && harness !== "cursor" && harness !== "claude-code" && harness !== "fx" && harness !== "opencode" && harness !== "hermes" && harness !== "devin" && harness !== "droid" && harness !== "kimi" && harness !== "antigravity" && harness !== "openclaw" && harness !== "agent-zero" && harness !== "omp" && harness !== "grok" && harness !== "dsh" && harness !== "a0lite")
      throw new CloudroomError("Unsupported Cloudroom harness");
    return withoutIds({ request_id: id, harness, ...options }, body => this.#command("/v1/sessions", "start", body, undefined, {}, signal));
  }

  /** An agent switch or project move through Core (`cloud_threads`, #237): a new session that continues `from` with Core's
   *  own history. `pending`: the website hasn't confirmed it yet; Core keeps trying. */
  async continueSession(id: string, harness: Harness, from: string, options: { model?: string; reasoning?: string; workspace?: string; workspace_name?: string; provider?: string; thread_id?: string; project_id?: string; omit_last_reply?: boolean } = {}): Promise<Acceptance & { pending: boolean }> {
    requestId(id);
    // Core answers within about 2 minutes: up to 60 s for the new agent to start, then 60 s for the website.
    const value = await withoutIds({ request_id: id, harness, continue_from: from, ...options }, body => this.#json("/v1/sessions", body, undefined, undefined, 150_000));
    const accepted = { session_id: text(value.session_id), receipt: receipt(value.receipt), saving: json(value.saving), pending: value.pending === true };
    if (accepted.receipt.request_id !== id || accepted.receipt.command !== "start") throw new CloudroomError("Cloudroom acceptance does not match the command");
    return accepted;
  }

  prompt(
    sessionId: string,
    id: string,
    prompt: string,
    reasoning?: string,
    extra: { content?: Json; attachments?: Json; service_tier?: string; hard_queue?: boolean; sender?: string; auto_compact_window?: number; person?: boolean; unattended?: boolean } = {},
    signal?: AbortSignal,
  ) {
    if ((!prompt.trim() && extra.attachments === undefined) || new TextEncoder().encode(prompt).length > 256 * 1024) {
      throw new CloudroomError("Prompt must contain 1–262144 bytes of text", 400);
    }
    return this.#command(
      `${sessionPath(sessionId)}/prompts`,
      "prompt",
      {
        request_id: id,
        text: prompt,
        ...(reasoning ? { reasoning } : {}),
        ...(extra.content === undefined ? {} : { content: extra.content }),
        ...(extra.attachments === undefined ? {} : { attachments: extra.attachments }),
        ...(extra.service_tier ? { service_tier: extra.service_tier } : {}),
        ...(extra.hard_queue ? { hard_queue: true } : {}),
        ...(extra.auto_compact_window === undefined ? {} : { auto_compact_window: extra.auto_compact_window }),
      },
      sessionId,
      // Another thread's tell: Core notes when it took it (#2633). A header, as older Cores refuse unknown body fields.
      // Only a thread ID, so the header can never fail the send.
      { ...(extra.sender && /^thr_[\w-]{1,60}$/.test(extra.sender) ? { "X-Cloudroom-Sender": extra.sender } : {}), ...marks(extra.person, extra.unattended) },
      signal,
    );
  }

  edit(
    sessionId: string,
    id: string,
    targetRequestId: string,
    expectedRevision: number,
    prompt: string,
    extra: { content?: Json; attachments?: Json; reasoning?: string; service_tier?: string } = {},
  ) {
    return this.#command(
      `${sessionPath(sessionId)}/edit`,
      "edit",
      {
        request_id: id,
        target_request_id: requestId(targetRequestId),
        expected_revision: expectedRevision,
        text: prompt,
        ...extra,
      },
      sessionId,
    );
  }

  cancel(sessionId: string, id: string, targetRequestId: string) {
    return this.#command(
      `${sessionPath(sessionId)}/cancel`,
      "cancel",
      { request_id: id, target_request_id: requestId(targetRequestId) },
      sessionId,
    );
  }

  reorder(sessionId: string, id: string, order: string[]) {
    return this.#command(
      `${sessionPath(sessionId)}/reorder`,
      "reorder",
      { request_id: id, order: order.map(requestId) },
      sessionId,
    );
  }

  /** The user's model pick (`set_model`), or an effort alone (`set_effort`): the session runs it from its next turn. */
  setModel(sessionId: string, id: string, model: string | undefined, reasoning?: string, idleOnly = false, speed?: string) {
    return this.#command(
      `${sessionPath(sessionId)}/model`,
      "model",
      { request_id: id, ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}), ...(idleOnly ? { idle_only: true } : {}), ...(speed ? { service_tier: speed } : {}) },
      sessionId,
    );
  }

  steer(sessionId: string, id: string, targetRequestId: string, text: string, signal?: AbortSignal, interrupt?: boolean) {
    if (!text.trim() || new TextEncoder().encode(text).length > 256 * 1024) {
      throw new CloudroomError("Prompt must contain 1–262144 bytes of text", 400);
    }
    return this.#command(
      `${sessionPath(sessionId)}/steer`,
      "steer",
      { request_id: id, target_request_id: requestId(targetRequestId), text, ...(interrupt ? { interrupt: true } : {}) },
      sessionId,
      {},
      signal,
    );
  }

  /** `then` (Cores with `compact_after_turn`) is sent once compaction ends, saying how it went. */
  compact(sessionId: string, id: string, then?: string) {
    return this.#command(`${sessionPath(sessionId)}/compact`, "compact", { request_id: id, ...(then ? { then } : {}) }, sessionId);
  }

  /** Resets the harness's conversation in place while keeping the Core session, workspace, and loops. */
  clearContext(sessionId: string, id: string) {
    return this.#command(`${sessionPath(sessionId)}/clear`, "clear", { request_id: id }, sessionId);
  }

  /** The user's goal control: pause or resume (`status`), replace the `objective`, or `clear`. */
  goal(sessionId: string, id: string, goal: { status?: "active" | "paused"; objective?: string; clear?: boolean }) {
    return this.#command(`${sessionPath(sessionId)}/goal`, "goal", { request_id: id, ...goal }, sessionId);
  }

  /** `fork` also gives a whole-conversation copy its own native identity, with no checkpoint. */
  rewind(sessionId: string, id: string, before?: string, lastTurnId?: string, replacement?: { request_id: string; text: string; content?: Json; attachments?: Json; reasoning?: string; service_tier?: string; auto_compact_window?: number }, fork = false, isPerson = false, unattended = false) {
    return this.#command(
      `${sessionPath(sessionId)}/rewind`,
      "rewind",
      {
        request_id: id,
        ...(before ? { before } : {}),
        ...(lastTurnId ? { last_turn_id: lastTurnId } : {}),
        ...(replacement ? { replacement } : {}),
        ...(fork ? { fork: true } : {}),
      },
      sessionId,
      marks(isPerson, unattended),
    );
  }

  async attach(
    sessionId: string,
    id: string,
    name: string,
    kind: "image" | "file",
    upload: Upload,
    signal?: AbortSignal,
  ): Promise<Acceptance> {
    requestId(id);
    if (!Number.isSafeInteger(upload.length) || upload.length <= 0 || upload.length > 100 * 1024 * 1024) {
      throw new CloudroomError("Attachment exceeds the size limit", 400);
    }
    const query = new URLSearchParams({ request_id: id, name, kind });
    const value = await this.#json(
      `${sessionPath(sessionId)}/attachments?${query}`,
      undefined,
      signal,
      { ...upload, contentType: "application/octet-stream" },
    );
    return attachAcceptance(value, sessionId, id);
  }

  /** Sends an attachment in `UPLOAD_PART` pieces (core `upload_parts`); the last part returns the acceptance.
   *  A retry resends every part: the core ignores parts it already has. */
  async attachInParts(
    sessionId: string,
    id: string,
    name: string,
    kind: "image" | "file",
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<Acceptance> {
    requestId(id);
    if (bytes.length > 100 * 1024 * 1024) throw new CloudroomError("Attachment exceeds the size limit", 400);
    let offset = 0;
    do {
      const part = bytes.subarray(offset, offset + UPLOAD_PART);
      const query = new URLSearchParams({ request_id: id, name, kind, offset: String(offset), total: String(bytes.length) });
      const value = await this.#json(`${sessionPath(sessionId)}/attachments?${query}`, undefined, signal, {
        body: new ReadableStream({ start(controller) { controller.enqueue(part); controller.close(); } }), length: part.length, contentType: "application/octet-stream",
      });
      if (value.receipt !== undefined) return attachAcceptance(value, sessionId, id);
      offset += part.length;
    } while (offset < bytes.length);
    throw new CloudroomError("Cloudroom did not save the attachment");
  }

  interrupt(sessionId: string, id: string, targetRequestId: string) {
    return this.#command(
      `${sessionPath(sessionId)}/interrupt`,
      "interrupt",
      { request_id: id, target_request_id: requestId(targetRequestId) },
      sessionId,
    );
  }

  /** `after`: a Stop held while the sandbox slept stops only that turn (Cores with `cloud_threads`, #237). Its receipt
   *  says `ignored` when another turn runs. */
  stop(sessionId: string, id: string, after?: string, signal?: AbortSignal) {
    return this.#command(`${sessionPath(sessionId)}/stop`, "stop", { request_id: id, ...(after ? { after } : {}) }, sessionId, {}, signal);
  }

  /** Holds the session for Teleport to Local (#237): until `release`, a close, or 5 minutes without renewal, Core refuses
   *  every other client's change with code `moving`. */
  async freeze(sessionId: string, id: string, release = false): Promise<void> {
    requestId(id);
    // Core answers 200, not a command's 202, so any success counts (#1554).
    const response = await this.#request(
      `${sessionPath(sessionId)}/freeze`,
      { request_id: id, ...(release ? { release: true } : {}) },
      AbortSignal.timeout(this.#timeoutMs),
    );
    await response.body?.cancel();
  }

  /** The user's rename and archive or restore of a session Core keeps them for: one sharing another thread's sandbox (#237). */
  async renameSession(sessionId: string, id: string, title: string): Promise<void> {
    requestId(id);
    await this.#json(`${sessionPath(sessionId)}/title`, { request_id: id, title });
  }
  async archiveSession(sessionId: string, id: string, archived: boolean): Promise<void> {
    requestId(id);
    const response = await this.#request(
      `${sessionPath(sessionId)}/archive`,
      { request_id: id, archived },
      AbortSignal.timeout(this.#timeoutMs),
    );
    await response.body?.cancel();
  }

  /** The request-status endpoint includes the session's current archive flag without loading its history.
   *  Core returns the flag even when there is no receipt with this name. */
  async isSessionArchived(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const { archived } = await this.#json(`${sessionPath(sessionId)}/requests/archive`, undefined, signal);
    if (typeof archived !== "boolean") throw new CloudroomError("Invalid Cloudroom archive status");
    return archived;
  }

  resume(sessionId: string, id: string, keepPaused = false, signal?: AbortSignal, sendNow?: string) {
    return this.#command(`${sessionPath(sessionId)}/resume`, "resume", { request_id: id, ...(keepPaused ? { keep_paused: true } : {}), ...(sendNow ? { send_now: sendNow } : {}) }, sessionId, {}, signal);
  }

  sleep(sessionId: string, id: string, signal?: AbortSignal) {
    return this.#command(`${sessionPath(sessionId)}/sleep`, "sleep", { request_id: id }, sessionId, {}, signal);
  }

  /** Pre-warms a sleeping session in Core before the user sends a message (older Cores 404). */
  async wakeSession(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.#json(`${sessionPath(sessionId)}/wake`, {}, signal)).waking === true;
  }

  /** Makes a child session top-level, so its parent hears no more about it. `afterArchive`: the app only follows its
   *  parent's archive, so that parent's next archive still reaches it (#4451). Older Cores ignore it. */
  async detach(sessionId: string, afterArchive = false): Promise<void> {
    await this.#json(`${sessionPath(sessionId)}/detach`, afterArchive ? { after_archive: true } : {});
  }

  /** Answers an agent's secret request. `null` cancels it, and `reason` tells the agent why. */
  async answerSecret(sessionId: string, id: string, values: Record<string, string> | null, reason?: string): Promise<void> {
    const path = `${sessionPath(sessionId)}/secrets/${encodeURIComponent(id)}`;
    if (values) {
      await this.#json(path, { values });
      return;
    }
    // Cores before 0.1.76 reject unknown fields, so they get the cancel without its reason.
    await this.#json(path, reason ? { reason } : {}).catch((error: unknown) => {
      if (!(error instanceof CloudroomError && error.status === 422)) throw error;
      return this.#json(path, {});
    });
  }

  /** Answers the card that asks which of the user's computers runs a Mac command: a computer's short ID, or null for
   *  Don't run. `remember` keeps that computer for the rest of the sandbox's commands. */
  async answerComputerPick(sessionId: string, id: string, computer: string | null, remember: boolean): Promise<void> {
    await this.#json(`${sessionPath(sessionId)}/computer/${encodeURIComponent(id)}`, { computer, remember });
  }

  /** Answers the card that asks to allow Mac access for one restricted Cloud loop thread. */
  async answerMacAccess(sessionId: string, id: string, allowed: boolean): Promise<void> {
    await this.#json(`${sessionPath(sessionId)}/mac-access/${encodeURIComponent(id)}`, { allowed });
  }

  /** Answers the card that asks to unlock full Cloud thread access for one restricted Cloud loop thread. */
  async answerAccessUnlock(sessionId: string, id: string, allowed: boolean): Promise<void> {
    await this.#json(`${sessionPath(sessionId)}/access-unlock/${encodeURIComponent(id)}`, { allowed });
  }

  /** Answers an agent's request for a child in its own sandbox: the child thread started, or why it could not. A
   *  thread request (ADR 0286) gets its `output`. */
  async answerChild(sessionId: string, id: string, answer: { thread: string } | { error: string } | { output: unknown }): Promise<void> {
    await this.#json(`${sessionPath(sessionId)}/children/${encodeURIComponent(id)}`, answer as Json);
  }

  /** `freeze`: Teleport to Local's, so the close happens only while it still holds (#237). */
  close(sessionId: string, id: string, freeze?: string) {
    return this.#command(
      `${sessionPath(sessionId)}/close`,
      "close",
      { request_id: id, ...(freeze ? { freeze } : {}) },
      sessionId,
    );
  }

  async sessionWorkspace(sessionId: string, signal?: AbortSignal): Promise<{ path: string; branch: string | null; head: string | null }> {
    const value = await this.#json(`${sessionPath(sessionId)}/workspace`, undefined, signal);
    return {
      path: text(value.path),
      branch: value.branch === null ? null : text(value.branch),
      head: value.head === null ? null : text(value.head),
    };
  }

  async session(sessionId: string, signal?: AbortSignal): Promise<Session> {
    const value = object(
      (await this.#json(sessionPath(sessionId), undefined, signal)).session,
    );
    if (
      value.session_id !== sessionId ||
      (value.harness !== "codex" && value.harness !== "pi" && value.harness !== "cursor" && value.harness !== "claude-code" && value.harness !== "fx" && value.harness !== "opencode" && value.harness !== "hermes" && value.harness !== "devin" && value.harness !== "droid" && value.harness !== "kimi" && value.harness !== "antigravity" && value.harness !== "openclaw" && value.harness !== "agent-zero" && value.harness !== "omp" && value.harness !== "grok" && value.harness !== "dsh" && value.harness !== "a0lite")
    ) {
      throw new CloudroomError(
        "Cloudroom session mismatch or unsupported harness",
      );
    }
    if (!Array.isArray(value.queue))
      throw new CloudroomError("Invalid Cloudroom queue");
    return {
      session_id: sessionId,
      harness: value.harness,
      state: text(value.state),
      native_id: value.native_id === null ? null : text(value.native_id),
      current_request:
        value.current_request === null ? null : text(value.current_request),
      last_sequence: sequence(value.last_sequence),
      queue: value.queue.map(text),
      receipts: Object.fromEntries(
        Object.entries(object(value.receipts)).map(([id, item]) => [
          id,
          receipt(item),
        ]),
      ),
      ...(value.last_app_prompt && typeof value.last_app_prompt === "object" ? { last_app_prompt: value.last_app_prompt as Session["last_app_prompt"] } : {}),
      ...(value.continued && typeof value.continued === "object" ? { continued: value.continued as Session["continued"] } : {}),
      ...(typeof value.title === "string" ? { title: value.title } : {}),
      ...(value.workspace === undefined || value.workspace === null
        ? {}
        : { workspace: { id: text(object(value.workspace).id), path: text(object(value.workspace).path) } }),
    };
  }

  /** Reads one page from Core. Use nextAfter to continue until an empty page. */
  async eventsPage(
    sessionId: string,
    after = 0,
    signal?: AbortSignal,
  ): Promise<{ events: SessionRecord[]; nextAfter: number | null }> {
    let cursor = sequence(after);
    const value = await this.#json(`${sessionPath(sessionId)}/events?after=${cursor}`, undefined, signal);
    if (!Array.isArray(value.events)) throw new CloudroomError("Invalid Cloudroom history page");
    const events = value.events.map((entry) => {
      const item = record(entry, sessionId);
      if (item.sequence <= cursor) throw new CloudroomError("Cloudroom history is out of order");
      cursor = item.sequence;
      return item;
    });
    return { events, nextAfter: events.length ? cursor : null };
  }

  /** Replays history up to the session's current end. It keeps every record, so it is for short histories and stops
   *  past `REPLAY_CHARS` or `REPLAY_VALUES`; `stream()` reads a long one without keeping it. */
  async events(
    sessionId: string,
    after = 0,
    signal?: AbortSignal,
  ): Promise<SessionRecord[]> {
    let cursor = sequence(after);
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const replaySignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const lastSequence = (await this.session(sessionId, replaySignal))
      .last_sequence;
    if (cursor >= lastSequence) return [];
    const records: SessionRecord[] = [];
    const kept = { chars: 0, values: 0 };
    for await (const [item, chars, count] of this.#stream(sessionId, {
      after,
      signal: replaySignal,
      noForms: true, // A replay never shows a secret form, so Core must not count it as shown (#915).
    })) {
      if (item.sequence <= cursor)
        throw new CloudroomError("Cloudroom history is out of order");
      if (item.sequence > lastSequence) break;
      kept.chars += chars;
      kept.values += count;
      if (kept.chars > REPLAY_CHARS || kept.values > REPLAY_VALUES)
        throw new CloudroomError("Cloudroom history exceeds the replay limit");
      records.push(item);
      cursor = item.sequence;
      if (cursor === lastSequence) return records;
    }
    throw new CloudroomError("Incomplete Cloudroom history");
  }

  async *stream(
    sessionId: string,
    options: { after?: number; signal: AbortSignal; onConnected?: () => void | Promise<void> },
  ): AsyncGenerator<SessionRecord> {
    let cursor = sequence(options.after ?? 0);
    for await (const [item] of this.#stream(sessionId, options)) {
      if (item.sequence > cursor) {
        cursor = item.sequence;
        yield item;
      }
    }
  }

  /** Yields each record with its JSON text's length and value count (0 and 1 for a stub). */
  async *#stream(
    sessionId: string,
    options: { after?: number; signal: AbortSignal; onConnected?: () => void | Promise<void>; noForms?: boolean },
  ): AsyncGenerator<[SessionRecord, number, number]> {
    const cursor = sequence(options.after ?? 0);
    const response = await this.#request(
      `${sessionPath(sessionId)}/stream?after=${cursor}`,
      undefined,
      options.signal,
      undefined,
      // Apps that show forms also show computer-pick, legacy Mac-access, and full-access unlock cards (core/src/mac/pick.rs).
      options.noForms
        ? { "X-Cloudroom-No-Forms": "1" }
        : { "X-Cloudroom-Computer-Pick": "1", "X-Cloudroom-Mac-Access-Ask": "1", "X-Cloudroom-Access-Unlock": "1" },
    );
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      throw new CloudroomError("Expected a Cloudroom event stream");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new CloudroomError("Empty Cloudroom stream");
    const decoder = new TextDecoder();
    let buffer = "";
    let data: string[] = [];
    let event = "";
    let id = "";
    let frameSize = 0;
    // An oversized record is read past, not kept, so one huge tool output can't stop the stream for good (#581).
    let skipping = false;
    const skip = () => {
      if (event !== "record" || !/^\d+$/.test(id)) throw new CloudroomError("Cloudroom event exceeds the size limit");
      skipping = true;
      data = [];
    };
    try {
      options.signal.throwIfAborted();
      await options.onConnected?.();
      while (true) {
        let silence: ReturnType<typeof setTimeout> | undefined;
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => { silence = setTimeout(() => reject(new Error("no data for 45 s")), STREAM_SILENCE_MS); }),
        ]).catch((error: unknown) => {
          options.signal.throwIfAborted();
          throw new CloudroomConnectionError("Cloudroom event stream disconnected", error);
        }).finally(() => clearTimeout(silence));
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (line === "") {
            const text = skipping ? "" : data.join("\n");
            const count = values(text, RECORD_VALUES);
            // A record with too many values is read past too, as saved history does.
            if (event === "record" && count > RECORD_VALUES) skip();
            // Its place in history stays, shown as a stub like the website's saved one, so the cursor moves on.
            if (skipping) yield [{ sequence: sequence(Number(id)), session_id: sessionId, kind: "oversized", data: { oversized_bytes: frameSize } }, 0, 1];
            else if (event === "record" && data.length > 0) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                throw new CloudroomError("Invalid Cloudroom event JSON");
              }
              const item = record(parsed, sessionId);
              if (id !== String(item.sequence))
                throw new CloudroomError("Cloudroom event cursor mismatch");
              yield [item, text.length, count];
            }
            data = [];
            event = "";
            id = "";
            frameSize = 0;
            skipping = false;
          } else if (skipping) {
            frameSize += line.length;
          } else if (!line.startsWith(":")) {
            frameSize += line.length;
            if (frameSize > MAX_RESPONSE_BYTES) {
              skip();
              continue;
            }
            const separator = line.indexOf(":");
            const field = separator === -1 ? line : line.slice(0, separator);
            const content =
              separator === -1
                ? ""
                : line.slice(separator + 1).replace(/^ /, "");
            if (field === "data") data.push(content);
            if (field === "event") event = content;
            if (field === "id") id = content;
          }
        }
        if (!skipping && buffer.length + frameSize > MAX_RESPONSE_BYTES) skip();
        if (skipping) {
          frameSize += buffer.length;
          buffer = "";
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
