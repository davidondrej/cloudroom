import { z } from "zod";
import { jsonValueSchema } from "@cloudroom/domain";
import type { PluginHttpAuthMode } from "../../backend-contract.js";
import type { JsonValue } from "../../json-value.js";
import type {
  ExperimentalPluginRpcHandlerContext,
  PluginRpcError,
  PluginRpcMethodContract,
  PluginRpcValidationIssue,
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StandardSchemaV1Result,
} from "../../rpc-contract.js";
import {
  isNonNullObject,
  isRecordObject,
  isStandardSchema,
  RPC_METHOD_PATTERN,
} from "./primitives.js";

const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

const NULL_BODY_STATUS_CODES = new Set([101, 204, 205, 304]);
const PUBLISHED_RPC_SCHEMA_MAX_BYTES = 128 * 1024;

const rpcDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .optional()
  .transform((v) => v ?? null);

const rpcPublicationOptionsSchema = z
  .object({
    experimental_discoverable: z.boolean().default(false),
    experimental_description: rpcDescriptionSchema,
  })
  .strict();

export function readRpcPublicationOptions(value: unknown) {
  return rpcPublicationOptionsSchema.parse(value ?? {});
}

function assertLocalSchemaRefsOnly(node: JsonValue): void {
  if (!isNonNullObject(node)) return;
  if (Array.isArray(node)) {
    for (const entry of node) assertLocalSchemaRefsOnly(entry);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (
      (k === "$ref" || k === "$dynamicRef") &&
      typeof v === "string" &&
      !v.startsWith("#")
    ) {
      throw new Error("published RPC schemas must use local references");
    }
    assertLocalSchemaRefsOnly(v);
  }
}

function exportPublishedRpcSchema(
  schema: StandardSchemaV1,
  direction: "input" | "output",
) {
  const exporter = schema["~standard"].jsonSchema;
  if (exporter === undefined || typeof exporter[direction] !== "function") {
    throw new Error(
      "discoverable RPC requires Standard JSON Schema export support",
    );
  }
  const encoded = JSON.stringify(
    exporter[direction]({ target: "draft-2020-12" }),
  );
  if (
    encoded === undefined ||
    new TextEncoder().encode(encoded).byteLength >
      PUBLISHED_RPC_SCHEMA_MAX_BYTES
  ) {
    throw new Error("published RPC schema must be JSON and at most 128 KiB");
  }
  const parsed = z
    .record(z.string(), jsonValueSchema)
    .parse(JSON.parse(encoded));
  assertLocalSchemaRefsOnly(parsed);
  return parsed;
}

export function publishRpcMethod(
  method: string,
  contract: PluginRpcMethodContract,
  options: ReturnType<typeof readRpcPublicationOptions>,
) {
  if (!options.experimental_discoverable) return null;
  try {
    return {
      method,
      registrationDescription: options.experimental_description,
      methodDescription: contract.experimental_description ?? null,
      inputSchema: exportPublishedRpcSchema(contract.input, "input"),
      outputSchema: exportPublishedRpcSchema(contract.output, "output"),
    };
  } catch (err) {
    throw new Error(
      `rpc method "${method}" cannot be published: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseRpcMethodContract(
  method: string,
  value: unknown,
): PluginRpcMethodContract {
  if (!isRecordObject(value)) {
    throw new Error(
      `rpc method "${method}" contract must provide input and output Standard Schemas`,
    );
  }
  const input = Reflect.get(value, "input");
  const output = Reflect.get(value, "output");
  if (!isStandardSchema(input)) {
    throw new Error(
      `rpc method "${method}" input must be a Standard Schema v1 validator`,
    );
  }
  if (!isStandardSchema(output)) {
    throw new Error(
      `rpc method "${method}" output must be a Standard Schema v1 validator`,
    );
  }
  const description = rpcDescriptionSchema.parse(
    Reflect.get(value, "experimental_description"),
  );
  return description === null
    ? { input, output }
    : { input, output, experimental_description: description };
}

type RpcRegistrationRecord = {
  publication: ReturnType<typeof publishRpcMethod>;
  inputSchema: StandardSchemaV1;
  outputSchema: StandardSchemaV1;
  handler: (
    input: unknown,
    context: ExperimentalPluginRpcHandlerContext,
  ) => unknown;
};

export function normalizeRpcRegistration(
  contract: unknown,
  handlers: unknown,
  registered: ReadonlyMap<string, unknown>,
  options: unknown,
): Array<[string, RpcRegistrationRecord]> {
  if (!isRecordObject(contract)) {
    throw new Error("rpc.register contract must be an object");
  }
  if (!isRecordObject(handlers)) {
    throw new Error("rpc.register handlers must be an object");
  }

  const pubOptions = readRpcPublicationOptions(options);
  const entries = Object.entries(contract);
  const declaredNames = new Set(entries.map(([k]) => k));
  for (const handlerName of Object.keys(handlers)) {
    if (!declaredNames.has(handlerName)) {
      throw new Error(
        `rpc handler "${handlerName}" has no matching contract method`,
      );
    }
  }

  const prepared: Array<[string, RpcRegistrationRecord]> = [];
  for (const [name, rawContract] of entries) {
    if (!RPC_METHOD_PATTERN.test(name)) {
      throw new Error(
        `invalid rpc method name "${name}" — use dot-separated segments with letters, digits, "-" and "_"`,
      );
    }
    const methodContract = parseRpcMethodContract(name, rawContract);
    const handler = Reflect.get(handlers, name);
    if (typeof handler !== "function") {
      throw new Error(`rpc method "${name}" must provide a handler function`);
    }
    if (registered.has(name)) {
      throw new Error(`rpc method "${name}" is already registered`);
    }
    prepared.push([
      name,
      {
        publication: publishRpcMethod(name, methodContract, pubOptions),
        inputSchema: methodContract.input,
        outputSchema: methodContract.output,
        handler: handler as RpcRegistrationRecord["handler"],
      },
    ]);
  }
  return prepared;
}

function toRpcIssuePath(
  path: StandardSchemaV1Issue["path"],
): Array<string | number> | undefined {
  if (path === undefined) return undefined;
  const list = Array.isArray(path) ? path : [path];
  if (list.length === 0) return undefined;
  return list.map((seg) => {
    const key = isNonNullObject(seg) ? Reflect.get(seg, "key") : seg;
    return typeof key === "number" ? key : String(key);
  });
}

export async function validateRpcValue(
  schema: StandardSchemaV1,
  value: unknown,
  phase: "input" | "output",
  fail: (error: PluginRpcError) => never,
): Promise<unknown> {
  const errorCode = phase === "input" ? "invalid_input" : "invalid_output";
  let outcome: StandardSchemaV1Result<unknown>;
  try {
    outcome = await schema["~standard"].validate(value);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return fail({
      code: errorCode,
      message: `rpc ${phase} validator failed: ${detail}`,
      issues: [{ message: detail }],
    });
  }
  if (outcome.issues !== undefined) {
    const issues: PluginRpcValidationIssue[] = outcome.issues.map((item) => {
      const normalizedPath = toRpcIssuePath(item.path);
      return normalizedPath === undefined
        ? { message: item.message }
        : { message: item.message, path: normalizedPath };
    });
    return fail({
      code: errorCode,
      message: `rpc ${phase} validation failed`,
      issues,
    });
  }
  return outcome.value;
}

export function normalizeRpcJsonResult(
  value: unknown,
  fail: (error: PluginRpcError) => never,
): JsonValue {
  const active = new Set<object>();

  function copyJson(node: unknown, pathText: string): JsonValue {
    if (
      node === null ||
      typeof node === "string" ||
      typeof node === "boolean"
    ) {
      return node;
    }
    if (typeof node === "number") {
      if (!Number.isFinite(node)) {
        return fail({
          code: "non_json_result",
          message: `rpc result at ${pathText} contains a non-finite number`,
        });
      }
      return node;
    }
    if (typeof node !== "object") {
      return fail({
        code: "non_json_result",
        message: `rpc result at ${pathText} is not a JSON value (${typeof node})`,
      });
    }
    if (active.has(node)) {
      return fail({
        code: "non_json_result",
        message: `rpc result at ${pathText} is cyclic`,
      });
    }
    active.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item, idx) => copyJson(item, `${pathText}[${idx}]`));
      }
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) {
        return fail({
          code: "non_json_result",
          message: `rpc result at ${pathText} must be a plain JSON object`,
        });
      }
      if (Reflect.ownKeys(node).some((k) => typeof k === "symbol")) {
        return fail({
          code: "non_json_result",
          message: `rpc result at ${pathText} contains a symbol key`,
        });
      }
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [
          k,
          copyJson(v, `${pathText}.${k}`),
        ]),
      ) as Record<string, JsonValue>;
    } finally {
      active.delete(node);
    }
  }

  return copyJson(value, "$result");
}

function checkAuthMode(
  rawAuth: PluginHttpAuthMode | undefined,
  subject: string,
): PluginHttpAuthMode {
  const auth = rawAuth ?? "local";
  if (auth !== "local" && auth !== "token" && auth !== "none") {
    throw new Error(
      `invalid auth mode "${String(auth)}" for ${subject} — use "local", "token", or "none"`,
    );
  }
  return auth;
}

export function normalizeHttpRouteRegistration(
  method: string,
  path: string,
  handler: unknown,
  opts: { auth?: PluginHttpAuthMode } | undefined,
  existingRoutes: readonly { method: string; path: string }[],
): { method: string; path: string; auth: PluginHttpAuthMode } {
  const upperMethod = String(method).toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(upperMethod)) {
    throw new Error(
      `invalid http method "${String(method)}" — use one of: ${[...ALLOWED_HTTP_METHODS].join(", ")}`,
    );
  }
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new Error(
      `http route path must be a string starting with "/", got ${JSON.stringify(path)}`,
    );
  }
  if (typeof handler !== "function") {
    throw new Error(
      `http route handler for ${upperMethod} ${path} must be a function`,
    );
  }
  const auth = checkAuthMode(opts?.auth, `${upperMethod} ${path}`);
  if (existingRoutes.some((r) => r.method === upperMethod && r.path === path)) {
    throw new Error(`http route ${upperMethod} ${path} is already registered`);
  }
  return { method: upperMethod, path, auth };
}

export function normalizeWebSocketRouteRegistration(
  path: string,
  handler: unknown,
  opts: { auth?: PluginHttpAuthMode } | undefined,
  existingRoutes: readonly { path: string }[],
): { path: string; auth: PluginHttpAuthMode } {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new Error(
      `websocket route path must be a string starting with "/", got ${JSON.stringify(path)}`,
    );
  }
  if (typeof handler !== "function") {
    throw new Error(`websocket route handler for ${path} must be a function`);
  }
  const auth = checkAuthMode(opts?.auth, `websocket ${path}`);
  if (existingRoutes.some((r) => r.path === path)) {
    throw new Error(`websocket route ${path} is already registered`);
  }
  return { path, auth };
}

function isForeignResponse(value: unknown): value is Response {
  if (!isNonNullObject(value)) return false;
  const resp = value as Partial<Response>;
  return (
    typeof resp.status === "number" &&
    isNonNullObject(resp.headers) &&
    typeof resp.arrayBuffer === "function" &&
    typeof resp.clone === "function"
  );
}

function wrapForeignBody(response: Response): ReadableStream<Uint8Array> {
  const body = response.body;
  if (
    !isNonNullObject(body) ||
    typeof (body as ReadableStream).getReader !== "function"
  ) {
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(await response.arrayBuffer()));
        controller.close();
      },
    });
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

/** Re-wraps cross-realm Response objects into this realm's native Response (#1661). */
export function adoptHttpRouteResponse(value: unknown): Response {
  if (value instanceof Response) return value;
  if (!isForeignResponse(value)) {
    throw new Error("http route handler must return a Response");
  }
  const init: ResponseInit = {
    status: value.status,
    statusText: typeof value.statusText === "string" ? value.statusText : "",
    headers: new Headers(value.headers),
  };
  if (NULL_BODY_STATUS_CODES.has(value.status) || value.body === null) {
    return new Response(null, init);
  }
  return new Response(wrapForeignBody(value), init);
}

export function normalizeRealtimePayload(
  channel: string,
  payload: unknown,
): unknown {
  if (typeof channel !== "string" || channel.length === 0) {
    throw new Error("realtime channel must be a non-empty string");
  }
  if (payload === undefined) return null;
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    encoded = undefined;
  }
  if (encoded === undefined) {
    throw new Error(
      `realtime payload for channel "${channel}" is not JSON-serializable`,
    );
  }
  return JSON.parse(encoded);
}
