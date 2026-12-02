import type { ReasoningLevel } from "@cloudroom/domain";
import { execPortableFile } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AcpDialect, AcpSessionOpening } from "./dialect.js";

const DEFAULT_PORT = 18789;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function gatewayTarget(
  env: Record<string, string | undefined>,
): Promise<{ port: number; remote: boolean }> {
  const home =
    env.OPENCLAW_STATE_DIR ?? join(env.HOME ?? homedir(), ".openclaw");
  const text = await readFile(
    env.OPENCLAW_CONFIG_PATH ?? join(home, "openclaw.json"),
    "utf8",
  ).catch(() => "{}");
  let gateway: Record<string, unknown> = {};
  try {
    gateway = record(record(JSON.parse(text)).gateway);
  } catch {
    gateway = {};
  }
  const port = Number(
    env.OPENCLAW_GATEWAY_PORT ?? gateway.port ?? DEFAULT_PORT,
  );
  return {
    port: Number.isInteger(port) ? port : DEFAULT_PORT,
    remote: gateway.mode === "remote",
  };
}

function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function ensureGateway(
  command: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const { port, remote } = await gatewayTarget(env);
  if (remote || (await reachable(port))) return;
  await execPortableFile(command, ["gateway", "start"], {
    env,
    timeoutMs: 60_000,
  }).catch(() => undefined);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await reachable(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    "OpenClaw's Gateway isn't running and could not be started. Run `openclaw gateway start`, or set it up with `openclaw onboard --install-daemon`.",
  );
}

async function call(
  opening: AcpSessionOpening,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const output = await execPortableFile(
    opening.command,
    ["gateway", "call", method, "--json", "--params", JSON.stringify(params)],
    { env: opening.env, timeoutMs: 60_000, maxBuffer: 4 * 1024 * 1024 },
  ).catch((error: { stdout?: string; stderr?: string; message: string }) => ({
    stdout: error.stdout ?? "",
    stderr: error.stderr || error.message,
  }));
  try {
    return record(JSON.parse(output.stdout));
  } catch {
    // Older CLIs print a refused call on stderr instead of as JSON.
    const message = output.stderr.trim() || `no answer to ${method}`;
    return { ok: false, error: { message } };
  }
}

function failure(result: Record<string, unknown>): string | undefined {
  if (result.ok === true) return undefined;
  const message = record(result.error).message;
  return typeof message === "string" ? message : "unknown error";
}

// Gateways before 2026.8.1 can't take a session's folder or access level. Without them the thread would run in
// OpenClaw's own folder with OpenClaw's own access, so there is no retry (#3193).
function tooOld(error: string): string | undefined {
  return /unexpected property '(cwd|permissionMode)'/.test(error)
    ? "OpenClaw's Gateway is too old to open a session in your project. On the computer that runs it, update OpenClaw with `openclaw update`, then run `openclaw gateway restart`."
    : undefined;
}

// The Gateway's own refusal of a field: its schema's, or its check of the value. Node's error for a CLI that exits
// without an answer echoes the call's params, which name every field, so it is never one.
function refuses(error: string | undefined, field: string): boolean {
  return new RegExp(
    `unexpected property '${field}'|invalid ${field}\\b|${field} "[^"]*" is not supported`,
  ).test(error ?? "");
}

function thinkingLevel(level: ReasoningLevel): string {
  return level === "none" ? "off" : level;
}

async function patch(
  opening: AcpSessionOpening,
  key: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const error = failure(
    await call(opening, "sessions.patch", { key, ...fields }),
  );
  if (error) {
    throw new Error(
      tooOld(error) ?? `OpenClaw could not update the session: ${error}`,
    );
  }
}

async function openSession(opening: AcpSessionOpening): Promise<string> {
  const permissionMode = opening.fullAccess ? "full" : "guarded";
  if (opening.resumeId !== undefined) {
    await patch(opening, opening.resumeId, {
      permissionMode,
      ...(opening.model === undefined ? {} : { model: opening.model }),
    });
    return opening.resumeId;
  }
  const key = `agent:main:cloudroom-${randomUUID()}`;
  const params: Record<string, unknown> = {
    key,
    cwd: opening.cwd,
    permissionMode,
    displayName: "Cloudroom",
    ...(opening.model === undefined ? {} : { model: opening.model }),
    ...(opening.reasoningLevel === undefined
      ? {}
      : { thinkingLevel: thinkingLevel(opening.reasoningLevel) }),
  };
  let result = await call(opening, "sessions.create", params);
  // Gateways before 2026.9.1 refuse displayName, only a title; a model without this effort keeps OpenClaw's default.
  // The schema refuses displayName first, so a later refusal of thinkingLevel still gets its own retry.
  for (const field of ["displayName", "thinkingLevel"]) {
    if (refuses(failure(result), field)) {
      delete params[field];
      result = await call(opening, "sessions.create", params);
    }
  }
  const error = failure(result);
  if (error) {
    throw new Error(
      tooOld(error) ?? `OpenClaw could not start the session: ${error}`,
    );
  }
  const resolved = record(result.resolved);
  if (resolved.modelProvider === "claude-cli") {
    await call(opening, "sessions.delete", { key });
    throw new Error(
      `OpenClaw's model claude-cli/${String(resolved.model)} uses a Claude plan, which Cloudroom can't use with OpenClaw. Pick another model.`,
    );
  }
  if (opening.model === undefined && typeof resolved.model === "string") {
    await patch(opening, key, {
      model: `${String(resolved.modelProvider)}/${resolved.model}`,
    });
  }
  return key;
}

export const OPENCLAW_ACP_DIALECT: AcpDialect = {
  id: "openclaw",
  prepareLaunch: ensureGateway,
  openSession,
  sessionMcpServers: false,
  hidesModel: (id) => id.startsWith("claude-cli/"),
  emptyTurnError:
    "OpenClaw ended the turn without replying. Its model may have no login: check `openclaw models status`. Claude plans can't be used through Cloudroom.",
};
