import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { MAX_JSON_RPC_LINE_BYTES } from "./bounded-line-reader.js";
import { createLineSplitter } from "./line-splitter.js";

export const PROVIDER_BRIDGE_RECORD_DIR_ENV = "ROOM_PROVIDER_BRIDGE_RECORD_DIR";

export const BRIDGE_RECORDING_DIRECTIONS = [
  "runtime→bridge",
  "bridge→runtime",
  "provider→bridge",
  "bridge→provider",
] as const;

export type BridgeRecordingDirection =
  (typeof BRIDGE_RECORDING_DIRECTIONS)[number];

export type BridgeRecordingRuntimeDirection = Extract<
  BridgeRecordingDirection,
  "runtime→bridge" | "bridge→runtime"
>;

export const BRIDGE_RECORDING_PROCESS_SCOPE = "_process";

export interface BridgeRecordingEntry {
  ts: number;
  run: number;
  seq: number;
  dir: BridgeRecordingDirection;
  line: string;
}

export interface RecordBridgeLineArgs {
  direction: BridgeRecordingDirection;
  line: string;
  threadId: string | null;
}

export interface BridgeRecorderChildStreams {
  stdin?: Writable | null;
  stdout?: Readable | null;
}

export interface BridgeRecorder {
  record(args: RecordBridgeLineArgs): void;
  recordRuntimeLine(
    direction: BridgeRecordingRuntimeDirection,
    line: string,
  ): void;
  recordChildIo(
    child: BridgeRecorderChildStreams,
    scope: { threadId: string | null },
  ): void;
  close(): void;
}

export function bridgeRecordingFileName(
  direction: BridgeRecordingDirection,
): string {
  return `${direction}.ndjson`;
}

export function createRecordingLineSplitter(
  onLine: (line: string) => void,
  maxLineBytes: number = MAX_JSON_RPC_LINE_BYTES,
): { push: (chunk: string | Uint8Array) => void } {
  const { push } = createLineSplitter({ maxLineBytes, onLine });
  return { push };
}

// Credentials must never reach a recording file. Keys ending in a credential
// word are masked anywhere; `env`/`envVars`/`environment` maps use the broader
// rule from scripts/provider-recordings/redact.mjs. Lines with nothing to mask
// are written byte-for-byte so replay stays exact.
const CREDENTIAL_KEY =
  /(token|secret|password|passwd|apikey|cookie|authorization|credentials?|loopgrant)$/;
const SECRET_ENV_KEY =
  /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|LOOP_GRANT)/i;
const ENV_MAP_KEYS = new Set(["env", "envVars", "environment"]);
// Forward match (no lookbehind) keeps this linear on long whitespace runs.
const BEARER_VALUE = /(bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/gi;
const REDACTED = "REDACTED";
const UNREDACTABLE_LINE = '{"redacted":"unparseable"}';

function redactCredentials(value: unknown, inEnvMap: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => {
      // ACP represents an MCP server's environment as name/value pairs.
      if (
        inEnvMap &&
        typeof entry?.name === "string" &&
        SECRET_ENV_KEY.test(entry.name) &&
        typeof entry.value === "string" &&
        entry.value !== ""
      ) {
        entry = { ...entry, value: REDACTED };
      }
      return redactCredentials(entry, false);
    });
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(value)) {
    const secret = inEnvMap
      ? SECRET_ENV_KEY.test(key)
      : CREDENTIAL_KEY.test(key.toLowerCase().replace(/[-_]/g, ""));
    out[key] =
      secret && typeof child === "string" && child !== ""
        ? REDACTED
        : redactCredentials(child, ENV_MAP_KEYS.has(key));
  }
  return out;
}

function redactRecordingLine(line: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line.replace(BEARER_VALUE, `$1${REDACTED}`);
  }
  let out = line;
  try {
    const redacted = JSON.stringify(redactCredentials(parsed, false));
    if (redacted !== JSON.stringify(parsed)) {
      out = redacted;
    }
  } catch {
    // Never fall back to the raw line: it may hold the credential.
    return UNREDACTABLE_LINE;
  }
  return out.replace(BEARER_VALUE, `$1${REDACTED}`);
}

function sanitizeThreadFolder(threadId: string | null): string {
  if (!threadId) return BRIDGE_RECORDING_PROCESS_SCOPE;
  const slug = threadId.replace(/[^A-Za-z0-9_.-]+/g, "-");
  return !slug || slug.startsWith("_") ? `t-${slug}` : slug;
}

interface ParsedRouteHeader {
  readonly id: string | number | undefined;
  readonly method: string | undefined;
  readonly threadId: string | null;
}

function parseRouteHeader(line: string): ParsedRouteHeader | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id =
    typeof rec.id === "string" || typeof rec.id === "number"
      ? rec.id
      : undefined;
  const method = typeof rec.method === "string" ? rec.method : undefined;
  const params =
    rec.params && typeof rec.params === "object"
      ? (rec.params as Record<string, unknown>)
      : null;
  const threadId =
    typeof params?.threadId === "string" ? params.threadId : null;
  return { id, method, threadId };
}

class RuntimeThreadCorrelator {
  readonly #inflightByOrigin: Record<
    BridgeRecordingRuntimeDirection,
    Map<string, string | null>
  > = {
    "runtime→bridge": new Map(),
    "bridge→runtime": new Map(),
  };

  resolveThread(
    direction: BridgeRecordingRuntimeDirection,
    line: string,
  ): string | null {
    const header = parseRouteHeader(line);
    if (header === null) return null;
    if (header.id === undefined) return header.threadId;

    const idKey = `${typeof header.id}:${String(header.id)}`;
    if (header.method !== undefined) {
      this.#inflightByOrigin[direction].set(idKey, header.threadId);
      return header.threadId;
    }

    const peer: BridgeRecordingRuntimeDirection =
      direction === "runtime→bridge" ? "bridge→runtime" : "runtime→bridge";
    const peerMap = this.#inflightByOrigin[peer];
    if (!peerMap.has(idKey)) return header.threadId;

    const routed = peerMap.get(idKey) ?? null;
    peerMap.delete(idKey);
    return routed;
  }
}

class LaneFileStore {
  readonly #fds = new Map<string, number>();

  constructor(private readonly rootDir: string) {}

  append(
    scopeFolder: string,
    direction: BridgeRecordingDirection,
    payload: string,
  ): void {
    const fd = this.#acquireDescriptor(scopeFolder, direction);
    writeSync(fd, payload);
  }

  closeAll(): void {
    const handles = [...this.#fds.values()];
    this.#fds.clear();
    for (const fd of handles) {
      try {
        closeSync(fd);
      } catch {
        // Ignore teardown close errors.
      }
    }
  }

  #acquireDescriptor(
    scopeFolder: string,
    direction: BridgeRecordingDirection,
  ): number {
    const key = `${scopeFolder}\u0000${direction}`;
    const existing = this.#fds.get(key);
    if (existing !== undefined) return existing;

    const folderPath = join(this.rootDir, scopeFolder);
    mkdirSync(folderPath, { recursive: true, mode: 0o700 });
    const fd = openSync(
      join(folderPath, bridgeRecordingFileName(direction)),
      "a",
      0o600,
    );
    this.#fds.set(key, fd);

    if (process.platform !== "win32") {
      try {
        chmodSync(folderPath, 0o700);
      } catch {
        // Best-effort permission tightening.
      }
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Best-effort permission tightening.
      }
    }
    return fd;
  }
}

class FileBridgeRecorder implements BridgeRecorder {
  readonly #rootDir: string;
  readonly #lanes: LaneFileStore;
  readonly #correlator = new RuntimeThreadCorrelator();
  readonly #runId = Date.now();
  #seq = 0;
  #closed = false;

  constructor(dir: string) {
    this.#rootDir = resolve(dir);
    this.#lanes = new LaneFileStore(this.#rootDir);
  }

  record(args: RecordBridgeLineArgs): void {
    if (this.#closed) return;
    const entry: BridgeRecordingEntry = {
      ts: Date.now(),
      run: this.#runId,
      seq: ++this.#seq,
      dir: args.direction,
      line: redactRecordingLine(args.line),
    };
    try {
      this.#lanes.append(
        sanitizeThreadFolder(args.threadId),
        args.direction,
        `${JSON.stringify(entry)}\n`,
      );
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      process.stderr.write(
        `provider bridge recorder: failed to append to ${this.#rootDir}: ${msg}\n`,
      );
    }
  }

  recordRuntimeLine(
    direction: BridgeRecordingRuntimeDirection,
    line: string,
  ): void {
    const threadId = this.#correlator.resolveThread(direction, line);
    this.record({ direction, line, threadId });
  }

  recordChildIo(
    child: BridgeRecorderChildStreams,
    scope: { threadId: string | null },
  ): void {
    if (child.stdout) {
      const reader = createRecordingLineSplitter((line) =>
        this.record({
          direction: "provider→bridge",
          line,
          threadId: scope.threadId,
        }),
      );
      child.stdout.on("data", (chunk: Buffer | string) => reader.push(chunk));
    }

    if (child.stdin) {
      const writer = createRecordingLineSplitter((line) =>
        this.record({
          direction: "bridge→provider",
          line,
          threadId: scope.threadId,
        }),
      );
      const originalWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((
        chunk: string | Uint8Array,
        ...args: unknown[]
      ): boolean => {
        writer.push(chunk);
        return (originalWrite as (...callArgs: unknown[]) => boolean)(
          chunk,
          ...args,
        );
      }) as typeof child.stdin.write;
    }
  }

  close(): void {
    this.#closed = true;
    this.#lanes.closeAll();
  }
}

export function createBridgeRecorder(args: { dir: string }): BridgeRecorder {
  return new FileBridgeRecorder(args.dir);
}

// Keep the global symbol and `resolved`/`recorder` property names stable so
// mixed-version host and plugin bundles in the same process share one recorder.
const GLOBAL_RECORDER_SLOT = Symbol.for("bb.providerBridgeRecorder");

interface GlobalRecorderSlot {
  resolved: boolean;
  recorder: BridgeRecorder | null;
}

export function getBridgeRecorder(): BridgeRecorder | null {
  const holder = globalThis as unknown as Record<symbol, GlobalRecorderSlot>;
  let slot = holder[GLOBAL_RECORDER_SLOT];
  if (slot === undefined) {
    slot = { resolved: false, recorder: null };
    holder[GLOBAL_RECORDER_SLOT] = slot;
  }
  if (!slot.resolved) {
    slot.resolved = true;
    const targetDir = process.env[PROVIDER_BRIDGE_RECORD_DIR_ENV]?.trim();
    slot.recorder = targetDir ? createBridgeRecorder({ dir: targetDir }) : null;
  }
  return slot.recorder;
}

export function experimental_isProviderBridgeRecording(): boolean {
  return getBridgeRecorder() !== null;
}

export function experimental_recordProviderChildIo(
  child: BridgeRecorderChildStreams,
  scope: { threadId: string | null },
): void {
  getBridgeRecorder()?.recordChildIo(child, scope);
}
