import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = 2;
const MAX_JSON_RESULT_BYTES = 8 * 1024 * 1024;
const DEFAULT_DISPOSE_GRACE_MS = 5_000;
const MAX_IGNORE_PATTERNS = 4_096;
const MAX_PATH_BYTES = 16 * 1024;
const MIN_DEBOUNCE_MS = 10;
const MAX_DEBOUNCE_MS = 5_000;
const MAX_WAIT_MS = 30_000;
const VALID_ENV_KEY_RE = /^[^=\x00]+$/u;

type SchemaOutcome =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string }[] };

interface StandardSchemaLike {
  readonly "~standard": {
    readonly validate: (
      value: unknown,
    ) => SchemaOutcome | Promise<SchemaOutcome>;
  };
}

interface HostMethodSpec {
  readonly input: StandardSchemaLike;
  readonly output: StandardSchemaLike;
}

interface HostSignalSpec {
  readonly payload: StandardSchemaLike;
}

interface WatchRequestOptions {
  readonly rootPath: string;
  readonly ignoredPaths?: readonly string[];
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
}

type WatchEventPayload =
  | {
      readonly kind: "changed";
      readonly changes: readonly {
        readonly path: string;
        readonly type: "create" | "update" | "delete";
      }[];
    }
  | { readonly kind: "rescan-required" }
  | { readonly kind: "watch-error"; readonly message: string };

type WatchCallback = (event: WatchEventPayload) => void | Promise<void>;

interface DisposableHandle {
  dispose(): Promise<void>;
}

interface CallContext {
  readonly signal: AbortSignal;
  readonly lifecycle: { readonly signal: AbortSignal };
  readonly experimental_paths: {
    readonly dataDir: string;
    readonly tempDir: string;
    readonly privateTempDir: string;
  };
  experimental_emitSignal(signal: string, payload: unknown): Promise<void>;
  experimental_watch(
    options: WatchRequestOptions,
    listener: WatchCallback,
  ): Promise<DisposableHandle>;
  experimental_retainWorker(): DisposableHandle;
}

interface LoadedHostEntry {
  readonly experimental_apiVersion: 1;
  readonly contract: Readonly<Record<string, HostMethodSpec>>;
  readonly experimental_signals?: Readonly<Record<string, HostSignalSpec>>;
  readonly handlers: Readonly<
    Record<string, (input: unknown, context: CallContext) => unknown>
  >;
  readonly dispose?: () => void | Promise<void>;
}

type InboundMessage =
  | {
      readonly type: "call";
      readonly callId: string;
      readonly method: string;
      readonly input: unknown;
      readonly envVars: Record<string, string>;
    }
  | { readonly type: "cancel"; readonly callId: string }
  | { readonly type: "dispose" }
  | { readonly type: "watch-ready"; readonly watchId: string }
  | {
      readonly type: "watch-start-error";
      readonly watchId: string;
      readonly error: string;
    }
  | {
      readonly type: "watch-event";
      readonly watchId: string;
      readonly sequence: number;
      readonly event: WatchEventPayload;
    };

interface ActiveWatchHandle {
  readonly listener: WatchCallback;
  readonly subscription: DisposableHandle;
  readonly resolve: (handle: DisposableHandle) => void;
  readonly reject: (error: Error) => void;
  ready: boolean;
  disposed: boolean;
}

interface WorkerArgs {
  readonly artifactPath: string;
  readonly pluginId: string;
  readonly generation: string;
  readonly dataDir: string;
  readonly tempDir: string;
  readonly privateTempDir: string;
  readonly disposeTimeoutMs: number;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function hasStandardSchema(value: unknown): value is StandardSchemaLike {
  const rec = asObject(value);
  if (rec === null) return false;
  const standard = asObject(rec["~standard"]);
  return standard !== null && typeof standard.validate === "function";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function postIpc(payload: object): void {
  if (!process.connected) return;
  try {
    process.send?.(payload);
  } catch {
    // Parent IPC channel closed between check and send.
  }
}

function parseWorkerArgs(argv: readonly string[]): WorkerArgs {
  const [
    artifactPath,
    pluginId,
    generation,
    dataDir,
    tempDir,
    privateTempDir,
    timeoutRaw,
  ] = argv;
  const disposeTimeoutMs =
    timeoutRaw === undefined ? DEFAULT_DISPOSE_GRACE_MS : Number(timeoutRaw);
  if (
    artifactPath === undefined ||
    !isAbsolute(artifactPath) ||
    pluginId === undefined ||
    generation === undefined ||
    dataDir === undefined ||
    !isAbsolute(dataDir) ||
    tempDir === undefined ||
    !isAbsolute(tempDir) ||
    privateTempDir === undefined ||
    !isAbsolute(privateTempDir) ||
    !Number.isSafeInteger(disposeTimeoutMs) ||
    disposeTimeoutMs <= 0
  ) {
    throw new Error("invalid host worker arguments");
  }
  return {
    artifactPath,
    pluginId,
    generation,
    dataDir,
    tempDir,
    privateTempDir,
    disposeTimeoutMs,
  };
}

function validateHostEntry(raw: unknown): LoadedHostEntry {
  const obj = asObject(raw);
  if (
    obj === null ||
    obj.experimental_apiVersion !== 1 ||
    asObject(obj.contract) === null ||
    asObject(obj.handlers) === null ||
    (obj.dispose !== undefined && typeof obj.dispose !== "function")
  ) {
    throw new Error("host artifact does not export a valid host entry");
  }

  const contract = obj.contract as Record<string, unknown>;
  const handlers = obj.handlers as Record<string, unknown>;
  for (const [methodName, spec] of Object.entries(contract)) {
    const specObj = asObject(spec);
    if (
      specObj === null ||
      !hasStandardSchema(specObj.input) ||
      !hasStandardSchema(specObj.output) ||
      typeof handlers[methodName] !== "function"
    ) {
      throw new Error(`host artifact has an invalid method "${methodName}"`);
    }
  }

  if (obj.experimental_signals !== undefined) {
    const signals = asObject(obj.experimental_signals);
    if (signals === null) {
      throw new Error("host artifact signals must be an object");
    }
    for (const [signalName, spec] of Object.entries(signals)) {
      const specObj = asObject(spec);
      if (specObj === null || !hasStandardSchema(specObj.payload)) {
        throw new Error(`host artifact has an invalid signal "${signalName}"`);
      }
    }
  }

  return obj as unknown as LoadedHostEntry;
}

function parseWatchEvent(raw: unknown): WatchEventPayload | null {
  const obj = asObject(raw);
  if (obj === null || typeof obj.kind !== "string") return null;
  if (obj.kind === "rescan-required") return { kind: "rescan-required" };
  if (obj.kind === "watch-error" && typeof obj.message === "string") {
    return { kind: "watch-error", message: obj.message };
  }
  if (obj.kind !== "changed" || !Array.isArray(obj.changes)) return null;

  const normalized: Array<{
    path: string;
    type: "create" | "update" | "delete";
  }> = [];
  for (const entry of obj.changes) {
    const item = asObject(entry);
    if (item === null || typeof item.path !== "string") return null;
    if (
      item.type !== "create" &&
      item.type !== "update" &&
      item.type !== "delete"
    ) {
      return null;
    }
    normalized.push({ path: item.path, type: item.type });
  }
  return { kind: "changed", changes: normalized };
}

function parseEnvDictionary(raw: unknown): Record<string, string> | null {
  const target = raw ?? {};
  const obj = asObject(target);
  if (obj === null || Array.isArray(obj)) return null;
  const clean: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(obj)) {
    if (!VALID_ENV_KEY_RE.test(key) || typeof value !== "string") return null;
    clean[key] = value;
  }
  return clean;
}

function decodeInboundMessage(raw: unknown): InboundMessage | null {
  const obj = asObject(raw);
  if (obj === null || typeof obj.type !== "string") return null;

  switch (obj.type) {
    case "dispose":
      return { type: "dispose" };
    case "cancel":
      return typeof obj.callId === "string"
        ? { type: "cancel", callId: obj.callId }
        : null;
    case "watch-ready":
      return typeof obj.watchId === "string"
        ? { type: "watch-ready", watchId: obj.watchId }
        : null;
    case "watch-start-error":
      return typeof obj.watchId === "string" && typeof obj.error === "string"
        ? { type: "watch-start-error", watchId: obj.watchId, error: obj.error }
        : null;
    case "watch-event": {
      if (
        typeof obj.watchId !== "string" ||
        typeof obj.sequence !== "number" ||
        !Number.isSafeInteger(obj.sequence)
      ) {
        return null;
      }
      const event = parseWatchEvent(obj.event);
      return event === null
        ? null
        : {
            type: "watch-event",
            watchId: obj.watchId,
            sequence: obj.sequence,
            event,
          };
    }
    case "call": {
      if (typeof obj.callId !== "string" || typeof obj.method !== "string") {
        return null;
      }
      const envVars = parseEnvDictionary(obj.envVars);
      if (envVars === null) return null;
      return {
        type: "call",
        callId: obj.callId,
        method: obj.method,
        input: obj.input,
        envVars,
      };
    }
    default:
      return null;
  }
}

function normalizeWatchRequest(options: WatchRequestOptions): {
  readonly rootPath: string;
  readonly ignoredPaths: readonly string[];
  readonly debounceMs: number;
  readonly maxWaitMs: number;
} {
  if (asObject(options) === null) {
    throw new Error("invalid host watch options");
  }
  const ignoredPaths = options.ignoredPaths ?? [];
  const debounceMs = options.debounceMs ?? 75;
  const maxWaitMs = options.maxWaitMs ?? 500;
  const invalid =
    typeof options.rootPath !== "string" ||
    !isAbsolute(options.rootPath) ||
    Buffer.byteLength(options.rootPath) > MAX_PATH_BYTES ||
    !Array.isArray(ignoredPaths) ||
    ignoredPaths.length > MAX_IGNORE_PATTERNS ||
    ignoredPaths.some(
      (item) =>
        typeof item !== "string" || Buffer.byteLength(item) > MAX_PATH_BYTES,
    ) ||
    !Number.isInteger(debounceMs) ||
    debounceMs < MIN_DEBOUNCE_MS ||
    debounceMs > MAX_DEBOUNCE_MS ||
    !Number.isInteger(maxWaitMs) ||
    maxWaitMs < debounceMs ||
    maxWaitMs > MAX_WAIT_MS;
  if (invalid) {
    throw new Error("invalid host watch options");
  }
  return {
    rootPath: options.rootPath,
    ignoredPaths: [...ignoredPaths],
    debounceMs,
    maxWaitMs,
  };
}

async function runSchemaValidation(
  schema: StandardSchemaLike,
  value: unknown,
): Promise<unknown> {
  const outcome = await schema["~standard"].validate(value);
  if (outcome.issues !== undefined) {
    throw new Error(outcome.issues.map((issue) => issue.message).join("; "));
  }
  return outcome.value;
}

function enforceJsonPayload(value: unknown, label: string): unknown {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    encoded = undefined;
  }
  if (encoded === undefined) {
    throw new Error(`${label} is not JSON-serializable`);
  }
  if (Buffer.byteLength(encoded) > MAX_JSON_RESULT_BYTES) {
    throw new Error(`${label} exceeds ${MAX_JSON_RESULT_BYTES} bytes`);
  }
  return JSON.parse(encoded);
}

/**
 * Reference-counted overlay on `process.env`: the first active call applies
 * its contributed env vars, overlapping calls keep that snapshot stable, and
 * original values are restored once all overlapping calls finish.
 */
class ScopedProcessEnvOverlay {
  private readonly target: NodeJS.ProcessEnv;
  private activeDepth = 0;
  private appliedKeys: string[] = [];
  private savedValues = new Map<string, string | undefined>();

  constructor(target: NodeJS.ProcessEnv) {
    this.target = target;
  }

  acquire(overrides: Record<string, string>): () => void {
    if (this.activeDepth === 0) {
      this.appliedKeys = Object.keys(overrides);
      this.savedValues.clear();
      for (const key of this.appliedKeys) {
        this.savedValues.set(key, this.target[key]);
        this.target[key] = overrides[key];
      }
    }
    this.activeDepth += 1;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeDepth -= 1;
      if (this.activeDepth !== 0) return;
      for (const key of this.appliedKeys) {
        const prior = this.savedValues.get(key);
        if (prior === undefined) {
          delete this.target[key];
        } else {
          this.target[key] = prior;
        }
      }
      this.appliedKeys = [];
      this.savedValues.clear();
    };
  }
}

class HostWorkerRuntime {
  private readonly args: WorkerArgs;
  private readonly envOverlay = new ScopedProcessEnvOverlay(process.env);
  private readonly lifecycleController = new AbortController();
  private readonly activeCalls = new Map<string, AbortController>();
  private readonly watches = new Map<string, ActiveWatchHandle>();
  private entry: LoadedHostEntry | null = null;
  private nextWatchId = 1;
  private nextLeaseId = 1;
  private disposing = false;

  constructor(args: WorkerArgs) {
    this.args = args;
  }

  async start(): Promise<void> {
    process.once("disconnect", () => {
      void this.dispose();
    });
    if (!process.connected) {
      void this.dispose();
      return;
    }

    try {
      postIpc({
        type: "startup-stage",
        stage: "importing",
        protocolVersion: PROTOCOL_VERSION,
        pluginId: this.args.pluginId,
        generation: this.args.generation,
      });
      const startedAt = performance.now();
      const loadedModule = await import(
        pathToFileURL(this.args.artifactPath).href
      );
      if (this.disposing) {
        process.exit(0);
      }
      this.entry = validateHostEntry(loadedModule.default);
      const pluginLoadDurationMs = Math.max(
        0,
        Math.round(performance.now() - startedAt),
      );

      process.on("message", (raw: unknown) => {
        this.onMessage(raw);
      });
      postIpc({
        type: "ready",
        protocolVersion: PROTOCOL_VERSION,
        pluginId: this.args.pluginId,
        generation: this.args.generation,
        pluginLoadDurationMs,
      });
    } catch (error) {
      if (this.disposing) {
        process.exit(1);
      }
      this.reportStartupFailureAndExit(describeError(error));
    }
  }

  private onMessage(raw: unknown): void {
    const message = decodeInboundMessage(raw);
    if (message === null) return;
    switch (message.type) {
      case "call":
        void this.executeCall(message);
        return;
      case "cancel":
        this.activeCalls.get(message.callId)?.abort();
        return;
      case "watch-ready":
        this.markWatchReady(message.watchId);
        return;
      case "watch-start-error":
        this.failWatchStart(message.watchId, message.error);
        return;
      case "watch-event":
        this.deliverWatchEvent(
          message.watchId,
          message.sequence,
          message.event,
        );
        return;
      case "dispose":
        void this.dispose();
        return;
    }
  }

  private async executeCall(
    message: Extract<InboundMessage, { type: "call" }>,
  ): Promise<void> {
    if (this.disposing || this.entry === null) return;
    const activeEntry = this.entry;

    if (this.activeCalls.has(message.callId)) {
      postIpc({
        type: "result",
        callId: message.callId,
        ok: false,
        error: `duplicate host plugin call ${message.callId}`,
      });
      return;
    }

    const spec = activeEntry.contract[message.method];
    const handler = activeEntry.handlers[message.method];
    if (spec === undefined || handler === undefined) {
      postIpc({
        type: "result",
        callId: message.callId,
        ok: false,
        error: `unknown host method "${message.method}"`,
      });
      return;
    }

    const callController = new AbortController();
    this.activeCalls.set(message.callId, callController);
    let contextActive = true;
    let releaseEnv: (() => void) | undefined;

    try {
      releaseEnv = this.envOverlay.acquire(message.envVars);
      callController.signal.throwIfAborted();
      const validatedInput = await runSchemaValidation(
        spec.input,
        message.input,
      );
      const context = this.buildCallContext({
        entry: activeEntry,
        signal: callController.signal,
        isContextActive: () => contextActive,
      });
      const rawOutput = await handler(validatedInput, context);
      const validatedOutput = await runSchemaValidation(spec.output, rawOutput);
      const output = enforceJsonPayload(
        validatedOutput,
        `host output for ${message.method}`,
      );
      postIpc({ type: "result", callId: message.callId, ok: true, output });
    } catch (error) {
      postIpc({
        type: "result",
        callId: message.callId,
        ok: false,
        error: describeError(error),
      });
    } finally {
      contextActive = false;
      this.activeCalls.delete(message.callId);
      releaseEnv?.();
    }
  }

  private buildCallContext(args: {
    readonly entry: LoadedHostEntry;
    readonly signal: AbortSignal;
    readonly isContextActive: () => boolean;
  }): CallContext {
    return {
      signal: args.signal,
      lifecycle: { signal: this.lifecycleController.signal },
      experimental_paths: {
        dataDir: this.args.dataDir,
        tempDir: this.args.tempDir,
        privateTempDir: this.args.privateTempDir,
      },
      experimental_emitSignal: async (signalName, payload) => {
        const signalSpec = args.entry.experimental_signals?.[signalName];
        if (signalSpec === undefined) {
          throw new Error(`unknown host signal "${signalName}"`);
        }
        const validated = await runSchemaValidation(
          signalSpec.payload,
          payload,
        );
        postIpc({
          type: "signal",
          signal: signalName,
          payload: enforceJsonPayload(validated, `host signal ${signalName}`),
        });
      },
      experimental_watch: (options, listener) =>
        this.openWatch(options, listener, args.signal),
      experimental_retainWorker: () => {
        if (
          !args.isContextActive() ||
          this.disposing ||
          args.signal.aborted ||
          this.lifecycleController.signal.aborted
        ) {
          throw new Error("host call context is no longer active");
        }
        const leaseId = String(this.nextLeaseId++);
        let released = false;
        postIpc({ type: "lease-acquire", leaseId });
        return {
          async dispose() {
            if (released) return;
            released = true;
            postIpc({ type: "lease-release", leaseId });
          },
        };
      },
    };
  }

  private openWatch(
    options: WatchRequestOptions,
    listener: WatchCallback,
    callSignal: AbortSignal,
  ): Promise<DisposableHandle> {
    const validated = normalizeWatchRequest(options);
    if (typeof listener !== "function") {
      throw new Error("host watch listener must be a function");
    }
    if (this.disposing || this.lifecycleController.signal.aborted) {
      throw new Error("host worker is disposing");
    }

    const watchId = String(this.nextWatchId++);
    let resolve!: (handle: DisposableHandle) => void;
    let reject!: (error: Error) => void;
    const readyPromise = new Promise<DisposableHandle>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const subscription: DisposableHandle = {
      dispose: async () => {
        const handle = this.watches.get(watchId);
        if (handle === undefined || handle.disposed) return;
        handle.disposed = true;
        this.watches.delete(watchId);
        postIpc({ type: "watch-stop", watchId });
        if (!handle.ready) {
          handle.reject(new Error("host watch was disposed"));
        }
      },
    };

    const handle: ActiveWatchHandle = {
      listener,
      subscription,
      resolve,
      reject,
      ready: false,
      disposed: false,
    };
    this.watches.set(watchId, handle);

    const onAbort = (): void => {
      void subscription.dispose();
    };
    callSignal.addEventListener("abort", onAbort, { once: true });
    this.lifecycleController.signal.addEventListener("abort", onAbort, {
      once: true,
    });
    const detachAbort = (): void => {
      callSignal.removeEventListener("abort", onAbort);
      this.lifecycleController.signal.removeEventListener("abort", onAbort);
    };
    void readyPromise.then(detachAbort, detachAbort);

    if (callSignal.aborted || this.lifecycleController.signal.aborted) {
      void subscription.dispose();
      return readyPromise;
    }

    postIpc({
      type: "watch-start",
      watchId,
      rootPath: validated.rootPath,
      ignoredPaths: [...validated.ignoredPaths],
      debounceMs: validated.debounceMs,
      maxWaitMs: validated.maxWaitMs,
    });
    return readyPromise;
  }

  private markWatchReady(watchId: string): void {
    const handle = this.watches.get(watchId);
    if (handle === undefined || handle.disposed || handle.ready) return;
    handle.ready = true;
    handle.resolve(handle.subscription);
  }

  private failWatchStart(watchId: string, error: string): void {
    const handle = this.watches.get(watchId);
    if (handle === undefined || handle.disposed || handle.ready) return;
    handle.disposed = true;
    this.watches.delete(watchId);
    handle.reject(new Error(error));
  }

  private deliverWatchEvent(
    watchId: string,
    sequence: number,
    event: WatchEventPayload,
  ): void {
    const handle = this.watches.get(watchId);
    if (handle === undefined || handle.disposed) {
      postIpc({ type: "watch-ack", watchId, sequence });
      return;
    }
    void Promise.resolve()
      .then(() => handle.listener(event))
      .catch((error) => {
        process.stderr.write(
          `Host watch listener failed: ${describeError(error)}\n`,
        );
      })
      .finally(() => {
        postIpc({ type: "watch-ack", watchId, sequence });
      });
  }

  private async dispose(): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    setTimeout(() => process.exit(1), this.args.disposeTimeoutMs);
    this.lifecycleController.abort();
    for (const controller of this.activeCalls.values()) {
      controller.abort();
    }
    this.activeCalls.clear();
    try {
      await Promise.all(
        [...this.watches.values()].map((watch) => watch.subscription.dispose()),
      );
      await this.entry?.dispose?.();
    } finally {
      if (process.connected) process.disconnect?.();
      process.exit(0);
    }
  }

  private reportStartupFailureAndExit(error: string): void {
    if (!process.connected || typeof process.send !== "function") {
      process.exit(1);
    }
    const deadline = setTimeout(() => process.exit(1), 500);
    try {
      process.send({ type: "startup-error", error }, () => {
        clearTimeout(deadline);
        process.exit(1);
      });
    } catch {
      clearTimeout(deadline);
      process.exit(1);
    }
  }
}

const workerArgs = parseWorkerArgs(process.argv.slice(2));
await new HostWorkerRuntime(workerArgs).start();
