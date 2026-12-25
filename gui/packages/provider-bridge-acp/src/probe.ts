import { withoutBridgeRuntimeEnv } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import {
  AcpAgentExitedError,
  createAcpAgentConnection,
  requestAcpInitialize,
} from "./bridge/agent-connection.js";

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export interface AcpAgentProbeRequest {
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
}

export type AcpAgentProbe =
  | { reachable: true; fork: boolean }
  | { reachable: false; reason: string };

export const acpAgentProbeSchema: z.ZodType<AcpAgentProbe> = z.union([
  z.object({ reachable: z.literal(true), fork: z.boolean() }),
  z.object({ reachable: z.literal(false), reason: z.string() }),
]);

function formatProbeFailure(err: unknown): string {
  if (err instanceof AcpAgentExitedError) {
    return `the agent exited before it answered initialize: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export async function probeAcpAgent(
  request: AcpAgentProbeRequest,
): Promise<AcpAgentProbe> {
  const budgetMs = request.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let conn: ReturnType<typeof createAcpAgentConnection>;
  try {
    conn = createAcpAgentConnection({
      command: request.command,
      args: [...request.args],
      cwd: request.cwd,
      env: withoutBridgeRuntimeEnv({ ...process.env, ...request.env }),
      recordThreadId: null,
      onNotification: () => undefined,
      onRequest: (_method, _params, responder) => {
        responder.error(
          -32601,
          "Cloudroom is probing this agent's capabilities",
        );
      },
      onExit: () => undefined,
    });
  } catch (err) {
    return { reachable: false, reason: formatProbeFailure(err) };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(`the agent did not answer initialize within ${budgetMs}ms`),
      );
    }, budgetMs);
    timer.unref?.();
  });

  try {
    const init = await Promise.race([
      requestAcpInitialize(conn, {
        parameterizedModelPicker: false,
        fsAccess: true,
      }),
      deadline,
    ]);
    const forkSupported =
      init.agentCapabilities?.sessionCapabilities?.fork != null;
    return { reachable: true, fork: forkSupported };
  } catch (err) {
    return { reachable: false, reason: formatProbeFailure(err) };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    conn.kill();
  }
}
