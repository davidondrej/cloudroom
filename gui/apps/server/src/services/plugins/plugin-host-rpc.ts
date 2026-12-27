import { randomUUID } from "node:crypto";
import { listPublicHosts } from "@cloudroom/db";
import type { JsonValue } from "@cloudroom/domain";
import type {
  PluginRpcContract,
  StandardSchemaV1,
  StandardSchemaV1Result,
} from "@cloudroom/plugin-sdk";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import { resolveHostEnvironment } from "../hosts/host-environment.js";
import { callHostOnlineRpc } from "../hosts/online-rpc.js";
import { errorMessage } from "../lib/error-log-fields.js";
import type { PluginHostArtifactSnapshot } from "./plugin-service-internal.js";

const TRANSPORT_GRACE_MS = 6_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

async function validateSchemaPayload(
  schema: StandardSchemaV1,
  payload: unknown,
  direction: "input" | "output",
): Promise<unknown> {
  let outcome: StandardSchemaV1Result<unknown>;
  try {
    outcome = await schema["~standard"].validate(payload);
  } catch (err) {
    throw new Error(
      `host rpc ${direction} validator failed: ${errorMessage(err)}`,
    );
  }
  if (outcome.issues !== undefined) {
    const summary = outcome.issues.map((item) => item.message).join("; ");
    throw new Error(`host rpc ${direction} validation failed: ${summary}`);
  }
  return outcome.value;
}

function serializeAndBoundJson(value: unknown, description: string): JsonValue {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    encoded = undefined;
  }
  if (encoded === undefined) {
    throw new Error(`${description} is not JSON-serializable`);
  }
  if (Buffer.byteLength(encoded) > MAX_PAYLOAD_BYTES) {
    throw new Error(`${description} exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return JSON.parse(encoded) as JsonValue;
}

function createCancelError(): Error {
  const err = new Error("Host plugin call was cancelled");
  err.name = "AbortError";
  return err;
}

function isTransportDrop(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.body.code === "host_unavailable" ||
      err.body.code === "command_timeout")
  );
}

function awaitWithCancelSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  sendCancel: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let cancelled = false;

    const complete = (action: () => void): void => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", handleAbort);
      action();
    };

    const handleAbort = (): void => {
      cancelled = true;
      sendCancel();
    };

    signal.addEventListener("abort", handleAbort, { once: true });
    if (signal.aborted) handleAbort();

    pending.then(
      (value) =>
        complete(() =>
          cancelled ? reject(createCancelError()) : resolve(value),
        ),
      (err) =>
        complete(() =>
          reject(
            cancelled && !isTransportDrop(err) ? createCancelError() : err,
          ),
        ),
    );
  });
}

export async function callPluginHostRpc(
  deps: WorkSessionDeps,
  args: {
    pluginId: string;
    contract: PluginRpcContract;
    method: string;
    input: unknown;
    hostId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    artifact: PluginHostArtifactSnapshot;
  },
): Promise<unknown> {
  const endpoint = args.contract[args.method];
  if (endpoint === undefined) {
    throw new Error(`unknown host rpc method "${args.method}"`);
  }
  if (args.signal?.aborted) {
    throw createCancelError();
  }

  const validatedInput = await validateSchemaPayload(
    endpoint.input,
    args.input,
    "input",
  );
  const encodedInput = serializeAndBoundJson(
    validatedInput,
    `host rpc input for ${args.method}`,
  );
  const callId = randomUUID();
  const timeoutMs = args.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const contributedEnv = await resolveHostEnvironment(deps, {
    hostId: args.hostId,
    projectId: null,
  });

  const inflight = callHostOnlineRpc(deps, {
    hostId: args.hostId,
    timeoutMs: timeoutMs + TRANSPORT_GRACE_MS,
    command: {
      type: "plugin.host.call",
      contributedEnv,
      pluginId: args.pluginId,
      generation: args.artifact.generation,
      artifact: {
        digest: args.artifact.digest,
        byteLength: args.artifact.byteLength,
      },
      callId,
      method: args.method,
      input: encodedInput,
      timeoutMs,
    },
  });

  const response =
    args.signal === undefined
      ? await inflight
      : await awaitWithCancelSignal(inflight, args.signal, () => {
          void callHostOnlineRpc(deps, {
            hostId: args.hostId,
            timeoutMs: TRANSPORT_GRACE_MS,
            command: {
              type: "plugin.host.cancel",
              pluginId: args.pluginId,
              generation: args.artifact.generation,
              callId,
            },
          }).catch(() => undefined);
        });

  return validateSchemaPayload(endpoint.output, response.output, "output");
}

export async function disposePluginHostWorkers(
  deps: WorkSessionDeps,
  args: { pluginId: string; generation: string },
): Promise<void> {
  const connectedHosts = listPublicHosts(deps.db).filter((host) =>
    deps.hub.hasDaemonForHost(host.id),
  );
  await Promise.allSettled(
    connectedHosts.map((host) =>
      callHostOnlineRpc(deps, {
        hostId: host.id,
        timeoutMs: TRANSPORT_GRACE_MS,
        command: {
          type: "plugin.host.dispose",
          pluginId: args.pluginId,
          generation: args.generation,
        },
      }),
    ),
  );
}
