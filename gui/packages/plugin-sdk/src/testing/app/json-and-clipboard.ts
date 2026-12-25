import type {
  ExperimentalClipboardContent,
  JsonValue,
  PluginBrowserRoomSdk,
} from "@cloudroom/plugin-sdk";
import type { PluginSdkTestFakes, SdkCall, TestClipboard } from "./types.js";

let installedClipboardWriter: TestClipboard | null = null;

export function captureClipboardWrites(
  writer: TestClipboard | undefined,
): ExperimentalClipboardContent[] {
  const recorded: ExperimentalClipboardContent[] = [];
  installedClipboardWriter = (content) => {
    recorded.push({ ...content });
    return writer?.(content) ?? Promise.resolve(true);
  };
  return recorded;
}

export function writeTestClipboard(
  content: ExperimentalClipboardContent,
): Promise<boolean> {
  return installedClipboardWriter?.(content) ?? Promise.resolve(true);
}

function assertStrictJsonNode(
  node: unknown,
  path: string,
  label: string,
  omitUndefinedFields: boolean,
  activePath: Set<object>,
): void {
  if (node === null || typeof node === "string" || typeof node === "boolean") {
    return;
  }
  if (typeof node === "number") {
    if (!Number.isFinite(node)) {
      throw new Error(`${label} at ${path} contains a non-finite number`);
    }
    return;
  }
  if (typeof node !== "object") {
    throw new Error(`${label} at ${path} is not a JSON value`);
  }
  if (activePath.has(node)) {
    throw new Error(`${label} at ${path} is cyclic`);
  }
  activePath.add(node);
  try {
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        assertStrictJsonNode(
          node[index],
          `${path}[${index}]`,
          label,
          omitUndefinedFields,
          activePath,
        );
      }
      return;
    }
    const proto = Object.getPrototypeOf(node) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`${label} at ${path} must be a plain JSON object`);
    }
    if (Reflect.ownKeys(node).some((key) => typeof key === "symbol")) {
      throw new Error(`${label} at ${path} contains a symbol key`);
    }
    for (const [key, child] of Object.entries(node)) {
      if (omitUndefinedFields && child === undefined) continue;
      assertStrictJsonNode(
        child,
        `${path}.${key}`,
        label,
        omitUndefinedFields,
        activePath,
      );
    }
  } finally {
    activePath.delete(node);
  }
}

export function strictJsonRoundTrip(
  value: unknown,
  label: string,
  omitUndefinedFields = false,
): JsonValue {
  assertStrictJsonNode(value, "$", label, omitUndefinedFields, new Set());
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function buildSdkProxyNode(
  backing: unknown,
  dotPath: string,
  recordedCalls: SdkCall[],
): unknown {
  const placeholder = function sdkFakeMethod() {};
  return new Proxy(placeholder, {
    apply(_fn, _thisArg, args: unknown[]) {
      recordedCalls.push({ method: dotPath, args });
      if (typeof backing !== "function") {
        throw new Error(
          `no sdk fake for "${dotPath}" — add it to renderSlot options.sdk`,
        );
      }
      return (backing as (...params: unknown[]) => unknown)(...args);
    },
    get(_fn, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      const nextBacking =
        backing !== null &&
        typeof backing === "object" &&
        !Array.isArray(backing)
          ? (backing as Record<string, unknown>)[prop]
          : undefined;
      return buildSdkProxyNode(
        nextBacking,
        dotPath === "" ? prop : `${dotPath}.${prop}`,
        recordedCalls,
      );
    },
  });
}

export function createBrowserSdkFake(
  fakes: PluginSdkTestFakes,
  recordedCalls: SdkCall[],
): PluginBrowserRoomSdk {
  return buildSdkProxyNode(fakes, "", recordedCalls) as PluginBrowserRoomSdk;
}
