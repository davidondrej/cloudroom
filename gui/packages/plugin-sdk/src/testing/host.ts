import type {
  ExperimentalHostEntry,
  ExperimentalHostSignals,
  ExperimentalHostWatchListener,
  ExperimentalHostWatchOptions,
  ExperimentalHostWatchSubscription,
  ExperimentalHostWorkerLease,
  PluginRpcContract,
  StandardSchemaV1,
  StandardSchemaV1InferInput,
  StandardSchemaV1InferOutput,
} from "@cloudroom/plugin-sdk";

const MAX_HOST_PAYLOAD_BYTES = 8 * 1024 * 1024;
const DEFAULT_WATCH_DEBOUNCE_MS = 75;
const DEFAULT_WATCH_MAX_WAIT_MS = 500;

type HostMethodName<Contract extends PluginRpcContract> = keyof Contract &
  string;

type HostSignalName<Signals extends ExperimentalHostSignals> = keyof Signals &
  string;

export type ExperimentalHostHarnessSignal<
  Signals extends ExperimentalHostSignals,
> = {
  [SignalName in HostSignalName<Signals>]: {
    readonly signal: SignalName;
    readonly payload: StandardSchemaV1InferOutput<
      Signals[SignalName]["payload"]
    >;
  };
}[HostSignalName<Signals>];

export interface ExperimentalCreateHostEntryHarnessOptions {
  readonly experimental_paths?: {
    readonly dataDir: string;
    readonly tempDir: string;
    readonly privateTempDir?: string;
  };
  readonly experimental_watch?: (
    options: ExperimentalHostWatchOptions,
    listener: ExperimentalHostWatchListener,
  ) =>
    | ExperimentalHostWatchSubscription
    | Promise<ExperimentalHostWatchSubscription>;
}

export interface ExperimentalHostEntryHarness<
  Contract extends PluginRpcContract,
  Signals extends ExperimentalHostSignals,
> {
  /** Invoke one handler through the same validation boundaries as the daemon. */
  experimental_call<MethodName extends HostMethodName<Contract>>(
    method: MethodName,
    input: StandardSchemaV1InferInput<Contract[MethodName]["input"]>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<StandardSchemaV1InferOutput<Contract[MethodName]["output"]>>;
  /** Validated signals emitted by handlers, in emission order. */
  experimental_getSignals(): readonly ExperimentalHostHarnessSignal<Signals>[];
  /** Number of worker-retention leases currently held by the entry. */
  experimental_getRetainedWorkerLeaseCount(): number;
  /** Aborted before the entry's dispose hook runs. */
  readonly experimental_lifecycleSignal: AbortSignal;
  /** Abort active calls and run the entry's dispose hook once. */
  experimental_dispose(): Promise<void>;
}

interface HostHarnessState<
  Contract extends PluginRpcContract,
  Signals extends ExperimentalHostSignals,
> {
  readonly entry: ExperimentalHostEntry<Contract, Signals>;
  readonly options: ExperimentalCreateHostEntryHarnessOptions;
  readonly paths: {
    readonly dataDir: string;
    readonly tempDir: string;
    readonly privateTempDir?: string;
  };
  readonly lifecycle: AbortController;
  readonly inFlightCalls: Set<AbortController>;
  readonly signals: Array<{ signal: string; payload: unknown }>;
  readonly watchers: Set<ExperimentalHostWatchSubscription>;
  readonly leases: Set<ExperimentalHostWorkerLease>;
  disposeTask: Promise<void> | null;
}

async function parseStandardSchema<Schema extends StandardSchemaV1>(
  schema: Schema,
  value: unknown,
): Promise<StandardSchemaV1InferOutput<Schema>> {
  const outcome = await schema["~standard"].validate(value);
  if (outcome.issues !== undefined) {
    throw new Error(outcome.issues.map((issue) => issue.message).join("; "));
  }
  return outcome.value;
}

function roundTripTransportValue<Value>(value: Value, label: string): Value {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    encoded = undefined;
  }
  if (encoded === undefined) {
    throw new Error(`${label} is not JSON-serializable`);
  }
  if (Buffer.byteLength(encoded) > MAX_HOST_PAYLOAD_BYTES) {
    throw new Error(`${label} exceeds ${MAX_HOST_PAYLOAD_BYTES} bytes`);
  }
  return JSON.parse(encoded) as Value;
}

async function validateThroughWire<Schema extends StandardSchemaV1>(
  schema: Schema,
  value: unknown,
  label: string,
): Promise<StandardSchemaV1InferOutput<Schema>> {
  const beforeWire = await parseStandardSchema(schema, value);
  const acrossWire = roundTripTransportValue(beforeWire, label);
  return parseStandardSchema(schema, acrossWire);
}

function bindCallAbortController(
  lifecycleSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  const triggerAbort = (): void => controller.abort();
  lifecycleSignal.addEventListener("abort", triggerAbort, { once: true });
  callerSignal?.addEventListener("abort", triggerAbort, { once: true });
  if (lifecycleSignal.aborted || callerSignal?.aborted === true) {
    controller.abort();
  }
  return {
    controller,
    detach() {
      lifecycleSignal.removeEventListener("abort", triggerAbort);
      callerSignal?.removeEventListener("abort", triggerAbort);
    },
  };
}

function createHostCallContext<
  Contract extends PluginRpcContract,
  Signals extends ExperimentalHostSignals,
>(
  state: HostHarnessState<Contract, Signals>,
  callSignal: AbortSignal,
  isCallActive: () => boolean,
) {
  return {
    signal: callSignal,
    lifecycle: { signal: state.lifecycle.signal },
    experimental_paths: state.paths,
    async experimental_emitSignal<SignalName extends HostSignalName<Signals>>(
      signalName: SignalName,
      payload: StandardSchemaV1InferInput<Signals[SignalName]["payload"]>,
    ) {
      const descriptor = state.entry.experimental_signals?.[signalName];
      if (descriptor === undefined) {
        throw new Error(`unknown host signal "${String(signalName)}"`);
      }
      const delivered = await validateThroughWire(
        descriptor.payload,
        payload,
        `host signal ${String(signalName)}`,
      );
      state.signals.push({ signal: String(signalName), payload: delivered });
    },
    async experimental_watch(
      watchOptions: ExperimentalHostWatchOptions,
      listener: ExperimentalHostWatchListener,
    ) {
      if (state.lifecycle.signal.aborted) {
        throw new Error("host entry harness is disposed");
      }
      const resolved: ExperimentalHostWatchOptions = {
        rootPath: watchOptions.rootPath,
        ignoredPaths: watchOptions.ignoredPaths ?? [],
        debounceMs: watchOptions.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS,
        maxWaitMs: watchOptions.maxWaitMs ?? DEFAULT_WATCH_MAX_WAIT_MS,
      };
      const inner = await (state.options.experimental_watch?.(
        resolved,
        listener,
      ) ?? { dispose: async () => undefined });
      let closed = false;
      const handle: ExperimentalHostWatchSubscription = {
        async dispose() {
          if (closed) return;
          closed = true;
          state.watchers.delete(handle);
          await inner.dispose();
        },
      };
      state.watchers.add(handle);
      return handle;
    },
    experimental_retainWorker(): ExperimentalHostWorkerLease {
      if (
        !isCallActive() ||
        callSignal.aborted ||
        state.lifecycle.signal.aborted
      ) {
        throw new Error("host call context is no longer active");
      }
      let released = false;
      const lease: ExperimentalHostWorkerLease = {
        async dispose() {
          if (released) return;
          released = true;
          state.leases.delete(lease);
        },
      };
      state.leases.add(lease);
      return lease;
    },
  };
}

/**
 * In-process harness for testing a plugin host entry across daemon-equivalent
 * schema validation, JSON transport, abort propagation, and disposal checks.
 */
export function experimental_createHostEntryHarness<
  Contract extends PluginRpcContract,
  Signals extends ExperimentalHostSignals,
>(
  entry: ExperimentalHostEntry<Contract, Signals>,
  harnessOptions: ExperimentalCreateHostEntryHarnessOptions = {},
): ExperimentalHostEntryHarness<Contract, Signals> {
  const state: HostHarnessState<Contract, Signals> = {
    entry,
    options: harnessOptions,
    paths: harnessOptions.experimental_paths ?? {
      dataDir: "/test/plugin-data",
      tempDir: "/test/plugin-temp",
    },
    lifecycle: new AbortController(),
    inFlightCalls: new Set(),
    signals: [],
    watchers: new Set(),
    leases: new Set(),
    disposeTask: null,
  };

  return {
    get experimental_lifecycleSignal() {
      return state.lifecycle.signal;
    },

    async experimental_call(methodName, input, options = {}) {
      if (state.disposeTask !== null) {
        throw new Error("host entry harness is disposed");
      }
      const methodContract = state.entry.contract[methodName];
      const handler = state.entry.handlers[methodName];
      if (methodContract === undefined || handler === undefined) {
        throw new Error(`unknown host method "${String(methodName)}"`);
      }

      const { controller, detach } = bindCallAbortController(
        state.lifecycle.signal,
        options.signal,
      );
      state.inFlightCalls.add(controller);
      let open = true;
      try {
        const wireInput = await validateThroughWire(
          methodContract.input,
          input,
          `host input for ${methodName}`,
        );
        const context = createHostCallContext(
          state,
          controller.signal,
          () => open,
        );
        const rawOutput = await handler(wireInput, context);
        return await validateThroughWire(
          methodContract.output,
          rawOutput,
          `host output for ${methodName}`,
        );
      } finally {
        open = false;
        state.inFlightCalls.delete(controller);
        detach();
      }
    },

    experimental_getSignals() {
      return state.signals as ExperimentalHostHarnessSignal<Signals>[];
    },

    experimental_getRetainedWorkerLeaseCount() {
      return state.leases.size;
    },

    experimental_dispose() {
      if (state.disposeTask === null) {
        state.disposeTask = (async () => {
          state.lifecycle.abort();
          for (const active of state.inFlightCalls) active.abort();
          state.inFlightCalls.clear();
          await Promise.all(
            [...state.watchers].map((watcher) => watcher.dispose()),
          );
          try {
            await state.entry.dispose?.();
          } finally {
            state.leases.clear();
          }
        })();
      }
      return state.disposeTask;
    },
  };
}
