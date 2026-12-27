import type { z } from "zod";
import {
  initializeParamsSchema,
  modelListParamsSchema,
  providerInstallationRunParamsSchema,
  providerInstallationStatusParamsSchema,
  providerMaintenanceParamsSchema,
  skillsConfigureParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";

const PI_METHOD_SCHEMAS = {
  initialize: initializeParamsSchema,
  "model/list": modelListParamsSchema,
  "provider/health": providerMaintenanceParamsSchema,
  "provider/usage": providerMaintenanceParamsSchema,
  "provider/installation/status": providerInstallationStatusParamsSchema,
  "provider/installation/run": providerInstallationRunParamsSchema,
  "thread/start": threadStartParamsSchema,
  "thread/resume": threadResumeParamsSchema,
  "thread/fork": threadForkParamsSchema,
  "turn/start": turnStartParamsSchema,
  "turn/steer": turnSteerParamsSchema,
  "thread/stop": threadStopParamsSchema,
  "thread/discard": threadDiscardParamsSchema,
  "skills/configure": skillsConfigureParamsSchema,
} as const;

type PiMethodName = keyof typeof PI_METHOD_SCHEMAS;

export type PiBridgeCommand = {
  [M in PiMethodName]: {
    method: M;
    params: z.infer<(typeof PI_METHOD_SCHEMAS)[M]>;
  };
}[PiMethodName];

export type PiBridgeRequest = PiBridgeCommand & { id: string | number };

export type DecodedPiBridgeInput =
  | { kind: "request"; request: PiBridgeRequest }
  | { kind: "unknown-method"; id: string | number; method: string }
  | {
      kind: "invalid-params";
      id: string | number;
      method: string;
      issues: string;
    }
  | { kind: "ignored" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is string | number {
  return (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isPiMethod(method: string): method is PiMethodName {
  return Object.prototype.hasOwnProperty.call(PI_METHOD_SCHEMAS, method);
}

function describeValidationError(issues: readonly z.ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = ["params", ...issue.path].join(".");
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function parseStopRequestedThreadId(raw: unknown): string | null {
  if (!isRecord(raw) || raw["method"] !== "thread/stopRequested") return null;
  const params = raw["params"];
  if (!isRecord(params) || typeof params["threadId"] !== "string") return null;
  return params["threadId"];
}

export function decodePiBridgeRequest(raw: unknown): DecodedPiBridgeInput {
  if (!isRecord(raw)) return { kind: "ignored" };
  const id = raw["id"];
  const method = raw["method"];
  if (raw["jsonrpc"] !== "2.0" || !isRpcId(id) || typeof method !== "string") {
    return { kind: "ignored" };
  }
  if (!isPiMethod(method)) {
    return { kind: "unknown-method", id, method };
  }

  const schema = PI_METHOD_SCHEMAS[method];
  const candidate = raw["params"] === undefined ? {} : raw["params"];
  const result = schema.safeParse(candidate);
  if (!result.success) {
    return {
      kind: "invalid-params",
      id,
      method,
      issues: describeValidationError(result.error.issues),
    };
  }

  return {
    kind: "request",
    request: {
      id,
      method,
      params: result.data,
    } as PiBridgeRequest,
  };
}
