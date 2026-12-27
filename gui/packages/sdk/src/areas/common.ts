import type {
  SystemExecutionOptionsQuery,
  SystemExecutionOptionsResponse,
} from "@cloudroom/server-contract";
import type { RoomSdkTransport } from "../http.js";

export interface CreateSdkAreaArgs {
  transport: RoomSdkTransport;
}

export function withSignal(signal: AbortSignal | undefined): [] | [{ init: { signal: AbortSignal } }] {
  return signal === undefined ? [] : [{ init: { signal } }];
}

export function boolStr(value: boolean | undefined): "true" | "false" | undefined {
  return value === undefined ? undefined : value ? "true" : "false";
}

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

export async function fetchValidated<T>(
  transport: RoomSdkTransport,
  path: string,
  schema: { parse(val: unknown): T },
  init?: RequestInit,
): Promise<T> {
  const base = transport.baseUrl.replace(/\/$/u, "");
  const res = await transport.resolve(transport.fetch(`${base}${path}`, init));
  return schema.parse(await res.json());
}

export function jsonPostInit(method: "POST" | "PUT", body: unknown, signal?: AbortSignal): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  };
}

export async function fetchExecutionOptions(
  transport: RoomSdkTransport,
  input: SystemExecutionOptionsQuery & { signal?: AbortSignal },
): Promise<SystemExecutionOptionsResponse> {
  return transport.readJson(
    transport.api.v1.system["execution-options"].$get(
      {
        query: {
          environmentId: input.environmentId,
          hostId: input.hostId,
          providerId: input.providerId,
          projectId: input.projectId,
        },
      },
      ...withSignal(input.signal),
    ),
  );
}
