import { validatePluginMetadata } from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

type RoomSdk = RoomPluginApi["sdk"];

/** Recorded call made against a fake `sdk` proxy, with dot-joined path. */
export interface FakeSdkCall {
  path: string;
  args: unknown[];
}

/** Stub signature preserving parameter types while permitting partial return values. */
type LooseStub<F> = F extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : never;

/** Nested partial stub tree matching the shape of `RoomSdk`. */
type FakeSdkOverrideTree<T> = {
  [K in keyof T]?: T[K] extends (...args: never[]) => unknown
    ? LooseStub<T[K]>
    : FakeSdkOverrideTree<T[K]>;
};

export type FakeSdkOverrides = FakeSdkOverrideTree<RoomSdk>;

export interface FakeSdkHarness {
  /** Recorded calls in invocation order (excluding argument-validation rejections). */
  readonly calls: FakeSdkCall[];
  /** Argument tuples for every recorded call matching one dot-joined path. */
  callsTo(path: string): unknown[][];
  /** Register or replace a stub implementation for a dot-joined SDK path. */
  stub(path: string, implementation: (...args: never[]) => unknown): void;
}

type StubFn = (...args: unknown[]) => unknown;
type ArgNormalizer = (pluginId: string, args: unknown[]) => unknown[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeThreadOriginCall(
  pluginId: string,
  args: unknown[],
): unknown[] {
  if (args.length === 0 || !isRecord(args[0])) return args;
  const payload = args[0] as {
    origin?: string;
    originPluginId?: string;
    pluginMetadata?: unknown;
  };
  const rest = args.slice(1);
  if (payload.pluginMetadata !== undefined) {
    return [
      {
        ...payload,
        pluginMetadata: validatePluginMetadata(payload.pluginMetadata),
        origin: "plugin",
        originPluginId: pluginId,
      },
      ...rest,
    ];
  }
  const resolvedOrigin = payload.origin ?? "plugin";
  const attributed: Record<string, unknown> = {
    ...payload,
    origin: resolvedOrigin,
  };
  if (resolvedOrigin === "plugin") {
    attributed.originPluginId = payload.originPluginId ?? pluginId;
  }
  return [attributed, ...rest];
}

function createMetadataNormalizer(validateSet: boolean): ArgNormalizer {
  return (pluginId, args) => {
    if (args.length === 0 || !isRecord(args[0])) return args;
    const payload = args[0] as { pluginId?: string; set?: unknown };
    const normalized: Record<string, unknown> = {
      ...payload,
      pluginId: payload.pluginId ?? pluginId,
    };
    if (validateSet && payload.set !== undefined) {
      normalized.set = validatePluginMetadata(payload.set);
    }
    return [normalized, ...args.slice(1)];
  };
}

const CALL_NORMALIZERS: ReadonlyMap<string, ArgNormalizer> = new Map([
  ["threads.spawn", normalizeThreadOriginCall],
  ["threads.fork", normalizeThreadOriginCall],
  ["threads.getPluginMetadata", createMetadataNormalizer(false)],
  ["threads.experimental_listPluginMetadata", createMetadataNormalizer(false)],
  ["threads.updatePluginMetadata", createMetadataNormalizer(true)],
]);

function flattenStubTree(root: unknown, target: Map<string, StubFn>): void {
  const pending: Array<{ prefix: string; node: unknown }> = [
    { prefix: "", node: root },
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (typeof current.node === "function") {
      target.set(current.prefix, current.node as StubFn);
      continue;
    }
    if (!isRecord(current.node)) continue;
    for (const [key, child] of Object.entries(current.node)) {
      const path = current.prefix === "" ? key : `${current.prefix}.${key}`;
      pending.push({ prefix: path, node: child });
    }
  }
}

/**
 * Create a proxy-backed fake `RoomSdk` that mirrors server-side plugin
 * argument attribution and records all accepted invocations for assertions.
 */
export function createFakeSdk(options: {
  pluginId: string;
  overrides?: FakeSdkOverrides;
}): { sdk: RoomSdk; harness: FakeSdkHarness } {
  const recordedCalls: FakeSdkCall[] = [];
  const stubTable = new Map<string, StubFn>();
  const proxyCache = new Map<string, unknown>();

  flattenStubTree(options.overrides ?? {}, stubTable);

  function dispatch(path: string, rawArgs: unknown[]): unknown {
    const normalizer = CALL_NORMALIZERS.get(path);
    let finalArgs = rawArgs;
    if (normalizer !== undefined) {
      try {
        finalArgs = normalizer(options.pluginId, rawArgs);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    recordedCalls.push({ path, args: finalArgs });
    const implementation = stubTable.get(path);
    if (implementation === undefined) {
      throw new Error(
        `bb.sdk.${path} is not stubbed — pass an implementation via ` +
          `createFakePluginHost({ sdk: { ... } }) or harness.sdk.stub("${path}", fn)`,
      );
    }
    return implementation(...finalArgs);
  }

  function proxyFor(path: string): unknown {
    const existing = proxyCache.get(path);
    if (existing !== undefined) return existing;
    const target = function sdkProxyMethod() {};
    const created = new Proxy(target, {
      get(_fn, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return proxyFor(path === "" ? prop : `${path}.${prop}`);
      },
      apply(_fn, _thisArg, args: unknown[]) {
        return dispatch(path, args);
      },
    });
    proxyCache.set(path, created);
    return created;
  }

  const harness: FakeSdkHarness = {
    calls: recordedCalls,
    callsTo(path) {
      const matched: unknown[][] = [];
      for (const entry of recordedCalls) {
        if (entry.path === path) matched.push(entry.args);
      }
      return matched;
    },
    stub(path, implementation) {
      stubTable.set(path, implementation as StubFn);
    },
  };

  return { sdk: proxyFor("") as RoomSdk, harness };
}
