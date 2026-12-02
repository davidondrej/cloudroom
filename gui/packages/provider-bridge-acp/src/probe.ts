import { z } from "zod";
import { AGY_NO_AUTO_UPDATE } from "@cloudroom/process-utils/antigravity-status";
import { withoutBridgeRuntimeEnv } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  AcpAgentExitedError,
  createAcpAgentConnection,
  requestAcpInitialize,
} from "./bridge/agent-connection.js";

const PROBE_TIMEOUT_MS = 10_000;

export interface AcpAgentProbeRequest {
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
}

export type AcpAgentProbe =
  | {
      reachable: true;
      fork: boolean;
    }
  | { reachable: false; reason: string };

function describe(error: unknown): string {
  if (error instanceof AcpAgentExitedError) {
    return `the agent exited before it answered initialize: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function probeAcpAgent(
  request: AcpAgentProbeRequest,
): Promise<AcpAgentProbe> {
  const timeoutMs = request.timeoutMs ?? PROBE_TIMEOUT_MS;
  let connection: ReturnType<typeof createAcpAgentConnection> | undefined;
  try {
    connection = createAcpAgentConnection({
      command: request.command,
      args: [...request.args],
      cwd: request.cwd,
      env: withoutBridgeRuntimeEnv({ ...process.env, ...(request.env ?? {}) }),
      recordThreadId: null,
      onNotification: () => {},
      onRequest: (_method, _params, responder) => {
        responder.error(-32601, "bb is probing this agent's capabilities");
      },
      onExit: () => {},
    });
  } catch (error) {
    return { reachable: false, reason: describe(error) };
  }

  const connected = connection;
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(
      () =>
        reject(
          new Error(
            `the agent did not answer initialize within ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    ).unref?.();
  });

  try {
    const result = await Promise.race([
      requestAcpInitialize(connected, {
        parameterizedModelPicker: false,
        fsAccess: true,
      }),
      timeout,
    ]);
    return {
      reachable: true,
      fork: result.agentCapabilities?.sessionCapabilities?.fork != null,
    };
  } catch (error) {
    return { reachable: false, reason: describe(error) };
  } finally {
    connected.kill();
  }
}

export const acpAgentProbeSchema: z.ZodType<AcpAgentProbe> = z.union([
  z.object({ reachable: z.literal(true), fork: z.boolean() }),
  z.object({ reachable: z.literal(false), reason: z.string() }),
]);

/** One "/" command an ACP agent advertises in `available_commands_update`. */
export interface AcpAgentCommand {
  name: string;
  description: string | null;
  argumentHint: string | null;
}

const POST_NEW_COMMANDS_WAIT_MS = 1_500;

/** An ACP agent's own "/" commands (docs/scopes/skills.md): it advertises them in `available_commands_update` right
 *  after `session/new`, with no prompt, so no turn runs. Empty when it says nothing within the wait or can't start. */
export async function listAcpAgentCommands(
  request: AcpAgentProbeRequest,
): Promise<AcpAgentCommand[]> {
  const timeoutMs = request.timeoutMs ?? PROBE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let advertised: (commands: unknown) => void = () => {};
  let settled = false;
  const resolveCommands = (value: unknown) => {
    if (settled) return;
    settled = true;
    advertised(value);
  };
  const commands = new Promise<unknown>((resolve) => {
    advertised = resolve;
  });
  let connection: ReturnType<typeof createAcpAgentConnection>;
  try {
    connection = createAcpAgentConnection({
      command: request.command,
      args: [...request.args],
      cwd: request.cwd,
      env: withoutBridgeRuntimeEnv({
        ...process.env,
        ...AGY_NO_AUTO_UPDATE,
        ...(request.env ?? {}),
      }),
      recordThreadId: null,
      onNotification: (method, params) => {
        const update = (params as { update?: { sessionUpdate?: unknown; availableCommands?: unknown } } | null)?.update;
        if (method === "session/update" && update?.sessionUpdate === "available_commands_update") {
          resolveCommands(update.availableCommands);
        }
      },
      onRequest: (_method, _params, responder) => {
        responder.error(-32601, "Cloudroom is reading this agent's commands");
      },
      onExit: () => resolveCommands([]),
    });
  } catch {
    return [];
  }
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let postNewTimer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    hardTimer = setTimeout(() => {
      resolveCommands([]);
      reject(new Error("ACP command probe timed out"));
    }, timeoutMs);
    hardTimer.unref?.();
  });
  // Avoid unhandled rejection if the probe finishes before hardTimer fires.
  void timedOut.catch(() => {});
  try {
    await Promise.race([
      (async () => {
        await requestAcpInitialize(connection, { parameterizedModelPicker: false, fsAccess: false });
        await connection.request({
          method: "session/new",
          params: { cwd: request.cwd, mcpServers: [] },
          resultSchema: z.unknown(),
        });
      })(),
      timedOut,
    ]);
    if (!settled) {
      const waitMs = Math.max(0, Math.min(POST_NEW_COMMANDS_WAIT_MS, deadline - Date.now()));
      postNewTimer = setTimeout(() => resolveCommands([]), waitMs);
      postNewTimer.unref?.();
    }
    const list = await commands;
    return (Array.isArray(list) ? list : []).flatMap((entry) => {
      const command = entry as { name?: unknown; description?: unknown; input?: { hint?: unknown } | null };
      return typeof command.name === "string" && command.name
        ? [{
            name: command.name,
            description: typeof command.description === "string" && command.description ? command.description : null,
            argumentHint: typeof command.input?.hint === "string" && command.input.hint ? command.input.hint : null,
          }]
        : [];
    });
  } catch {
    return [];
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(postNewTimer);
    void connection.kill();
  }
}
