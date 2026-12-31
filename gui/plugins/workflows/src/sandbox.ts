import { parse, type Expression, type Node, type Program } from "acorn";
import { simple as walkAst } from "acorn-walk";
import Ajv from "ajv";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import quickjsVariant from "@jitl/quickjs-singlefile-cjs-release-sync";
import {
  coerceJsonValue,
  type AgentCallOptions,
  type JsonObject,
  type JsonValue,
  type ParsedScript,
  type WorkflowBudgetSnapshot,
  type WorkflowPhaseSpec,
} from "./contract.js";

const ajv = new Ajv({ allErrors: true, strict: false });
const quickJsReady = newQuickJSWASMModuleFromVariant(quickjsVariant);

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_SCHEMA_DEPTH = 32;
const MAX_SCHEMA_NODES = 4_096;
const MAX_SCHEMA_PROPERTIES = 256;
const MAX_SCHEMA_ENUM = 256;

const FORBIDDEN_IDS = new Set(["eval", "Function", "Date", "process", "require", "global", "window", "fetch"]);
const ALLOWED_AGENT_OPTS = new Set([
  "label",
  "title",
  "provider",
  "model",
  "reasoningLevel",
  "permissionMode",
  "outputSchema",
  "schema",
  "phase",
]);

const ALLOWED_SCHEMA_KEYWORDS = new Set([
  "$comment",
  "additionalProperties",
  "const",
  "default",
  "deprecated",
  "description",
  "enum",
  "examples",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "items",
  "maxItems",
  "maxLength",
  "maxProperties",
  "maximum",
  "minItems",
  "minLength",
  "minProperties",
  "minimum",
  "multipleOf",
  "nullable",
  "properties",
  "readOnly",
  "required",
  "title",
  "type",
  "writeOnly",
]);

const UNSAFE_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "$dynamicRef",
  "$recursiveRef",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "dependencies",
  "dependentSchemas",
  "format",
  "pattern",
  "patternProperties",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
  "uniqueItems",
]);

function evalLiteral(expr: Expression, where: string): JsonValue {
  if (expr.type === "Literal") {
    const v = expr.value;
    if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      return v;
    }
    throw new Error(`${where} must be a JSON literal`);
  }
  if (expr.type === "UnaryExpression" && expr.operator === "-" && expr.argument.type === "Literal" && typeof expr.argument.value === "number") {
    return -expr.argument.value;
  }
  if (expr.type === "ArrayExpression") {
    return expr.elements.map((el, i) => {
      if (!el || el.type === "SpreadElement") throw new Error(`${where}[${i}] must be a literal`);
      return evalLiteral(el, `${where}[${i}]`);
    });
  }
  if (expr.type === "ObjectExpression") {
    const obj: JsonObject = {};
    for (const prop of expr.properties) {
      if (prop.type !== "Property" || prop.computed || prop.kind !== "init" || prop.method) {
        throw new Error(`${where} must use plain literal properties`);
      }
      const key = prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "Literal" ? String(prop.key.value) : null;
      if (!key || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new Error(`${where} has invalid property key`);
      }
      obj[key] = evalLiteral(prop.value as Expression, `${where}.${key}`);
    }
    return obj;
  }
  throw new Error(`${where} must be a static literal`);
}

function inspectSchemaLimits(node: unknown, depth: number, counter: { nodes: number }): void {
  if (depth > MAX_SCHEMA_DEPTH) throw new Error(`JSON schema exceeds maximum depth of ${MAX_SCHEMA_DEPTH}`);
  counter.nodes += 1;
  if (counter.nodes > MAX_SCHEMA_NODES) throw new Error(`JSON schema exceeds maximum node limit of ${MAX_SCHEMA_NODES}`);
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const el of node) inspectSchemaLimits(el, depth + 1, counter);
    return;
  }

  const obj = node as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    if (UNSAFE_SCHEMA_KEYWORDS.has(key)) {
      throw new Error(`Unsupported JSON schema keyword "${key}"`);
    }
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      throw new Error(`Unknown JSON schema keyword "${key}"`);
    }
    if (key === "enum" && Array.isArray(val) && val.length > MAX_SCHEMA_ENUM) {
      throw new Error(`JSON schema enum exceeds limit of ${MAX_SCHEMA_ENUM} values`);
    }
    if (key === "properties") {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error("JSON schema properties must be an object");
      }
      const entries = Object.entries(val as Record<string, unknown>);
      if (entries.length > MAX_SCHEMA_PROPERTIES) {
        throw new Error(`JSON schema properties exceed limit of ${MAX_SCHEMA_PROPERTIES}`);
      }
      for (const [, propSchema] of entries) {
        inspectSchemaLimits(propSchema, depth + 1, counter);
      }
      continue;
    }
    if (key === "items" || key === "additionalProperties") {
      if (val && typeof val === "object") inspectSchemaLimits(val, depth + 1, counter);
    }
  }
}

export function validateJsonSchema(schema: JsonObject): void {
  const bytes = Buffer.byteLength(JSON.stringify(schema), "utf8");
  if (bytes > MAX_SCHEMA_BYTES) {
    throw new Error(`JSON schema exceeds maximum size of ${MAX_SCHEMA_BYTES} bytes`);
  }
  inspectSchemaLimits(schema, 0, { nodes: 0 });
  try {
    ajv.compile(schema);
  } catch (err) {
    throw new Error(`Invalid outputSchema: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function checkAgainstSchema(schema: JsonObject, value: JsonValue): { ok: true } | { ok: false; error: string } {
  validateJsonSchema(schema);
  const fn = ajv.compile(schema);
  if (fn(value)) return { ok: true };
  return { ok: false, error: ajv.errorsText(fn.errors) };
}

export function parseWorkflowScript(source: string): ParsedScript {
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error("Workflow script exceeds 512 KB limit");
  }
  const ast = parse(source, {
    ecmaVersion: 2022,
    sourceType: "module",
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
  }) as Program;
  const first = ast.body[0];
  if (
    !first ||
    first.type !== "ExportNamedDeclaration" ||
    first.declaration?.type !== "VariableDeclaration" ||
    first.declaration.kind !== "const" ||
    first.declaration.declarations.length !== 1 ||
    first.declaration.declarations[0]!.id.type !== "Identifier" ||
    first.declaration.declarations[0]!.id.name !== "meta" ||
    !first.declaration.declarations[0]!.init
  ) {
    throw new Error("Workflow script must begin with `export const meta = { name, description, phases }`");
  }

  const rawMeta = evalLiteral(first.declaration.declarations[0]!.init, "meta");
  if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
    throw new Error("meta must be an object literal");
  }
  const name = typeof rawMeta.name === "string" && rawMeta.name.trim() ? rawMeta.name.trim() : null;
  if (!name) throw new Error("meta.name must be a non-empty string");
  const description = typeof rawMeta.description === "string" ? rawMeta.description : "";

  const phases: WorkflowPhaseSpec[] = [];
  if (rawMeta.phases !== undefined) {
    if (!Array.isArray(rawMeta.phases)) throw new Error("meta.phases must be an array");
    for (const p of rawMeta.phases) {
      if (typeof p === "string" && p.trim()) phases.push({ title: p.trim() });
      else if (p && typeof p === "object" && !Array.isArray(p) && typeof p.title === "string" && p.title.trim()) {
        phases.push({ title: p.title.trim(), ...(typeof p.detail === "string" ? { detail: p.detail } : {}) });
      } else {
        throw new Error("Each entry in meta.phases must be a non-empty string or { title, detail? }");
      }
    }
  }

  let argsSchema: JsonObject | undefined;
  if (rawMeta.argsSchema !== undefined) {
    if (!rawMeta.argsSchema || typeof rawMeta.argsSchema !== "object" || Array.isArray(rawMeta.argsSchema)) {
      throw new Error("meta.argsSchema must be a JSON Schema object");
    }
    validateJsonSchema(rawMeta.argsSchema);
    argsSchema = rawMeta.argsSchema;
  }

  let resultSchema: JsonObject | undefined;
  if (rawMeta.resultSchema !== undefined) {
    if (!rawMeta.resultSchema || typeof rawMeta.resultSchema !== "object" || Array.isArray(rawMeta.resultSchema)) {
      throw new Error("meta.resultSchema must be a JSON Schema object");
    }
    validateJsonSchema(rawMeta.resultSchema);
    resultSchema = rawMeta.resultSchema;
  }

  for (const stmt of ast.body.slice(1)) {
    if (stmt.type === "ImportDeclaration" || stmt.type.startsWith("Export")) {
      throw new Error("Workflow scripts may not contain imports or exports after `export const meta`");
    }
  }

  walkAst(ast as unknown as Node, {
    Identifier(node: Node & { name?: string }) {
      if (node.name && FORBIDDEN_IDS.has(node.name)) {
        throw new Error(`Forbidden identifier "${node.name}" in workflow script`);
      }
    },
    ImportExpression() {
      throw new Error("Dynamic import() is not allowed in workflow scripts");
    },
    CallExpression(node) {
      const callee = node.callee;
      const arg1 = node.arguments[1];
      if (callee.type === "Identifier" && callee.name === "agent" && arg1?.type === "ObjectExpression") {
        for (const prop of arg1.properties) {
          if (prop.type === "Property" && prop.key.type === "Identifier" && !ALLOWED_AGENT_OPTS.has(prop.key.name)) {
            throw new Error(`Unsupported agent() option "${prop.key.name}"`);
          }
        }
      }
    },
  });

  const body = source.slice(first.end).trim();
  return {
    meta: {
      name,
      description,
      phases,
      ...(argsSchema ? { argsSchema } : {}),
      ...(resultSchema ? { resultSchema } : {}),
    },
    body,
  };
}

const SANDBOX_PREAMBLE = `
(() => {
  const deny = (what) => () => { throw new Error(what + " is disabled in workflows"); };
  for (const ctor of [(() => {}).constructor, (async () => {}).constructor, (function* () {}).constructor, (async function* () {}).constructor]) {
    Object.defineProperty(ctor.prototype, "constructor", { value: deny("Dynamic code"), configurable: false, writable: false });
  }
  Object.defineProperty(globalThis, "eval", { value: undefined, configurable: false, writable: false });
  Object.defineProperty(globalThis, "Function", { value: undefined, configurable: false, writable: false });
  Object.defineProperty(globalThis, "Date", { value: undefined, configurable: false, writable: false });
  Object.defineProperty(Math, "random", { value: deny("Math.random"), configurable: false, writable: false });
  Object.freeze(Math);
  Object.freeze(JSON);

  const parallel = async (tasks) => {
    if (!Array.isArray(tasks)) throw new TypeError("parallel() requires an array of functions");
    if (tasks.length > 4096) throw new RangeError("parallel() limit is 4096");
    for (const fn of tasks) {
      if (typeof fn !== "function") throw new TypeError("parallel() entries must be functions");
    }
    return Promise.all(tasks.map(async (fn) => {
      try { return await fn(); } catch { return null; }
    }));
  };

  const pipeline = async (items, ...stages) => {
    if (!Array.isArray(items)) throw new TypeError("pipeline() requires an array");
    if (items.length > 4096) throw new RangeError("pipeline() limit is 4096");
    for (const stage of stages) {
      if (typeof stage !== "function") throw new TypeError("pipeline() stages must be functions");
    }
    return Promise.all(items.map(async (orig, idx) => {
      let cur = orig;
      for (const stage of stages) {
        if (cur === null) return null;
        try { cur = await stage(cur, orig, idx); } catch { return null; }
      }
      return cur;
    }));
  };

  Object.defineProperties(globalThis, {
    parallel: { value: Object.freeze(parallel), configurable: false, writable: false },
    pipeline: { value: Object.freeze(pipeline), configurable: false, writable: false },
  });
})();
`;

export interface SandboxCapabilities {
  agent: (prompt: string, options: AgentCallOptions, signal: AbortSignal) => Promise<JsonValue>;
  phase: (title: string) => void;
  log?: (message: string) => void;
  budget: (live: { activeAgents: number; queuedAgents: number }) => WorkflowBudgetSnapshot;
  workflow?: (ref: JsonValue, args: JsonValue, signal: AbortSignal) => Promise<JsonValue>;
}

export async function runInSandbox(input: {
  body: string;
  args: JsonValue;
  capabilities: SandboxCapabilities;
  signal: AbortSignal;
  maxConcurrentAgents: number;
  nestingDepth?: number;
  maxMemoryBytes?: number;
  syncStepTimeoutMs?: number;
}): Promise<JsonValue> {
  if (input.signal.aborted) throw new Error("Workflow cancelled");
  const depth = input.nestingDepth ?? 0;

  // Child controller ensures any unawaited host calls are cancelled and drained BEFORE QuickJS is disposed.
  const runAc = new AbortController();
  const forwardAbort = () => runAc.abort(input.signal.reason ?? new Error("Workflow cancelled"));
  input.signal.addEventListener("abort", forwardAbort, { once: true });

  const QuickJS = await quickJsReady;
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(input.maxMemoryBytes ?? 32 * 1024 * 1024);
  rt.setMaxStackSize(512 * 1024);

  let stepDeadline = Number.POSITIVE_INFINITY;
  const stepMs = input.syncStepTimeoutMs ?? 5_000;
  rt.setInterruptHandler(() => runAc.signal.aborted || Date.now() > stepDeadline);

  const vm = rt.newContext();
  let vmDisposed = false;
  const pending = new Set<Promise<void>>();
  const deferreds = new Set<{ alive: boolean; dispose: () => void }>();
  let inFlight = 0;
  const waitQueue: Array<() => void> = [];

  const acquireSlot = async (): Promise<boolean> => {
    if (runAc.signal.aborted) return false;
    if (inFlight < input.maxConcurrentAgents) {
      inFlight += 1;
      return true;
    }
    await new Promise<void>((resolve) => {
      const wake = () => {
        runAc.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = waitQueue.indexOf(wake);
        if (idx >= 0) waitQueue.splice(idx, 1);
        resolve();
      };
      waitQueue.push(wake);
      runAc.signal.addEventListener("abort", onAbort, { once: true });
    });
    if (runAc.signal.aborted) return false;
    inFlight += 1;
    return true;
  };
  const releaseSlot = () => {
    inFlight = Math.max(0, inFlight - 1);
    waitQueue.shift()?.();
  };

  const toVmHandle = (val: JsonValue) => {
    const res = vm.evalCode(`(${JSON.stringify(val)})`);
    if (res.error) {
      const msg = vm.dump(res.error);
      res.error.dispose();
      throw new Error(String(msg));
    }
    return res.value;
  };

  const drainJobs = () => {
    if (vmDisposed || runAc.signal.aborted) return;
    stepDeadline = Date.now() + stepMs;
    try {
      while (true) {
        const res = rt.executePendingJobs(64);
        if (res.error) {
          const msg = vm.dump(res.error);
          res.error.dispose();
          throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
        }
        if (res.value === 0) break;
      }
    } finally {
      stepDeadline = Number.POSITIVE_INFINITY;
    }
  };

  try {
    const evalChecked = (code: string) => {
      stepDeadline = Date.now() + stepMs;
      try {
        const res = vm.evalCode(code);
        if (res.error) {
          const msg = vm.dump(res.error);
          res.error.dispose();
          throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
        }
        return res.value;
      } finally {
        stepDeadline = Number.POSITIVE_INFINITY;
      }
    };

    evalChecked(SANDBOX_PREAMBLE).dispose();

    const argsHandle = toVmHandle(input.args);
    vm.setProp(vm.global, "args", argsHandle);
    argsHandle.dispose();

    const phaseFn = vm.newFunction("phase", (titleHandle) => {
      const title = vm.dump(titleHandle);
      if (typeof title !== "string" || !title.trim()) throw new TypeError("phase() requires a non-empty string");
      input.capabilities.phase(title.trim());
    });
    vm.setProp(vm.global, "phase", phaseFn);
    phaseFn.dispose();

    const logFn = vm.newFunction("log", (...handles) => {
      const parts = handles.map((h) => {
        const v = vm.dump(h);
        return typeof v === "string" ? v : JSON.stringify(v);
      });
      input.capabilities.log?.(parts.join(" ").slice(0, 4_096));
    });
    vm.setProp(vm.global, "log", logFn);
    logFn.dispose();

    const budgetFn = vm.newFunction("budget", () =>
      toVmHandle(input.capabilities.budget({ activeAgents: inFlight, queuedAgents: waitQueue.length }) as unknown as JsonValue),
    );
    vm.setProp(vm.global, "budget", budgetFn);
    budgetFn.dispose();

    const agentFn = vm.newFunction("agent", (promptHandle, optsHandle) => {
      const prompt = vm.dump(promptHandle);
      if (typeof prompt !== "string" || !prompt.trim()) {
        throw new TypeError("agent() requires a non-empty prompt string");
      }
      const rawOpts = optsHandle ? vm.dump(optsHandle) : {};
      const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as AgentCallOptions;
      for (const key of Object.keys(opts)) {
        if (!ALLOWED_AGENT_OPTS.has(key)) throw new TypeError(`Unsupported agent() option "${key}"`);
      }
      const normalizedOpts: AgentCallOptions = {
        ...opts,
        label: opts.label ?? opts.title,
        outputSchema: opts.outputSchema ?? opts.schema,
      };
      if (normalizedOpts.outputSchema) validateJsonSchema(normalizedOpts.outputSchema);

      const deferred = vm.newPromise();
      deferreds.add(deferred);
      const job = (async () => {
        const acquired = await acquireSlot();
        if (!acquired) return;
        if (runAc.signal.aborted) {
          releaseSlot();
          return;
        }
        try {
          const value = await input.capabilities.agent(prompt, normalizedOpts, runAc.signal);
          if (vmDisposed || runAc.signal.aborted) return;
          const h = toVmHandle(coerceJsonValue(value, "agent result"));
          deferred.resolve(h);
          h.dispose();
        } catch (err) {
          if (vmDisposed || runAc.signal.aborted) return;
          const errHandle = vm.newError(err instanceof Error ? err.message : String(err));
          deferred.reject(errHandle);
          errHandle.dispose();
        } finally {
          releaseSlot();
          if (!vmDisposed && !runAc.signal.aborted) {
            try {
              drainJobs();
            } catch {}
          }
        }
      })();
      pending.add(job);
      void job.finally(() => pending.delete(job));
      return deferred.handle;
    });
    vm.setProp(vm.global, "agent", agentFn);
    agentFn.dispose();

    const workflowFn = vm.newFunction("workflow", (refHandle, childArgsHandle) => {
      if (depth >= 1) {
        throw new Error("Nested workflow depth limit exceeded: workflows may invoke one child level only");
      }
      const ref = coerceJsonValue(vm.dump(refHandle), "workflow ref");
      const childArgs = childArgsHandle ? coerceJsonValue(vm.dump(childArgsHandle), "workflow args") : null;
      const deferred = vm.newPromise();
      deferreds.add(deferred);
      const job = (async () => {
        try {
          if (!input.capabilities.workflow) throw new Error("Nested workflows are not enabled in this context");
          const val = await input.capabilities.workflow(ref, childArgs, runAc.signal);
          if (vmDisposed || runAc.signal.aborted) return;
          const h = toVmHandle(coerceJsonValue(val, "nested workflow result"));
          deferred.resolve(h);
          h.dispose();
        } catch (err) {
          if (vmDisposed || runAc.signal.aborted) return;
          const errHandle = vm.newError(err instanceof Error ? err.message : String(err));
          deferred.reject(errHandle);
          errHandle.dispose();
        } finally {
          if (!vmDisposed && !runAc.signal.aborted) {
            try {
              drainJobs();
            } catch {}
          }
        }
      })();
      pending.add(job);
      void job.finally(() => pending.delete(job));
      return deferred.handle;
    });
    vm.setProp(vm.global, "workflow", workflowFn);
    workflowFn.dispose();

    const wrapped = `(async () => {\n${input.body}\n})()`;
    const rootPromise = evalChecked(wrapped);
    drainJobs();

    const outcome: { done: { ok: true; value: JsonValue } | { ok: false; error: string } | null } = { done: null };
    const capture = vm.newFunction("__capture", (okHandle, payloadHandle) => {
      const ok = Boolean(vm.dump(okHandle));
      const payload = vm.dump(payloadHandle);
      if (ok) {
        outcome.done = { ok: true, value: coerceJsonValue(payload, "workflow return value") };
      } else {
        const msg =
          payload && typeof payload === "object" && "message" in payload
            ? String((payload as { message: unknown }).message)
            : String(payload);
        outcome.done = { ok: false, error: msg };
      }
    });
    vm.setProp(vm.global, "__capture", capture);
    vm.setProp(vm.global, "__rootPromise", rootPromise);
    capture.dispose();
    rootPromise.dispose();

    evalChecked(`__rootPromise.then((v) => __capture(true, v), (e) => __capture(false, e))`).dispose();
    drainJobs();

    while (outcome.done === null) {
      if (runAc.signal.aborted) throw new Error("Workflow cancelled");
      if (pending.size === 0) {
        drainJobs();
        if (outcome.done === null) throw new Error("Workflow promise never settled");
        break;
      }
      await Promise.race([
        ...pending,
        new Promise<void>((resolve) => runAc.signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      if (runAc.signal.aborted) throw new Error("Workflow cancelled");
      drainJobs();
    }

    if (!outcome.done.ok) throw new Error(outcome.done.error);
    return outcome.done.value;
  } finally {
    // Cancel any unawaited background agent/workflow calls and wait for them to stop touching VM handles.
    runAc.abort(new Error("Workflow finished"));
    input.signal.removeEventListener("abort", forwardAbort);
    if (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
    for (const d of deferreds) {
      if (d.alive) d.dispose();
    }
    deferreds.clear();
    vmDisposed = true;
    vm.dispose();
    rt.dispose();
  }
}
