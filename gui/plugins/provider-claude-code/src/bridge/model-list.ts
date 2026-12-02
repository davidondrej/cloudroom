import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  experimental_compareVersions as compareVersions,
  experimental_readCliVersion as readCliVersion,
  type AvailableModel,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  query,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_CODE_ACTIVE_CATALOG } from "../model-catalog.js";
import {
  applyClaudeEffortSettings,
  buildClaudeCodeModels,
  type ClaudeEffortSettings,
} from "../model-list.js";
import { translateMissingClaudeCliError } from "./missing-cli-error.js";
import { claudeSpawnOptions } from "./sdk-session.js";
import { resolveClaudeCodeExecutable } from "./session-options.js";

function buildModelProbeOptions(env: NodeJS.ProcessEnv): Options {
  const pathToClaudeCodeExecutable = resolveClaudeCodeExecutable({ env });
  return {
    cwd: process.cwd(),
    maxTurns: 0,
    persistSession: false,
    allowDangerouslySkipPermissions: true,
    permissionMode: "bypassPermissions",
    settingSources: [],
    ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
    ...claudeSpawnOptions({
      onStderr: () => undefined,
      record: false,
      threadId: () => null,
    }),
  };
}

async function readClaudeEffortSettings(
  env: NodeJS.ProcessEnv,
): Promise<ClaudeEffortSettings> {
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  try {
    return JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) ?? {};
  } catch {
    return {};
  }
}

export async function listClaudeCodeBridgeModels(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
}> {
  let session: ReturnType<typeof query>;
  try {
    session = query({
      prompt: ".",
      options: buildModelProbeOptions(env),
    });
  } catch (error) {
    throw translateMissingClaudeCliError(error);
  }

  try {
    const initialization = await session.initializationResult();
    return applyClaudeEffortSettings(
      buildClaudeCodeModels(initialization.models),
      await readClaudeEffortSettings(env),
      initialization.models,
    );
  } catch (error) {
    throw translateMissingClaudeCliError(error);
  } finally {
    session.close();
  }
}

// Executables already new enough for a minimum. A failed check isn't kept, so an update unblocks the next turn.
const newEnoughClaudeClis = new Set<string>();

/** Why this computer's Claude Code is too old for `model`, or null. Only Local threads run here, and a
 *  model stays listed because Cloud picks from this list too (#2235). Unknown version: null. */
export async function claudeModelCliVersionError(
  model: string | undefined,
  executable: string | undefined,
): Promise<string | null> {
  const entry = CLAUDE_CODE_ACTIVE_CATALOG.find((e) => e.model === model);
  const minimum = entry?.minimumCliVersion;
  if (!entry || !minimum || !executable) return null;
  const key = `${executable}\n${minimum}`;
  if (newEnoughClaudeClis.has(key)) return null;
  const version = await readCliVersion(executable);
  if (version === null || compareVersions(version, minimum) >= 0) {
    if (version !== null) newEnoughClaudeClis.add(key);
    return null;
  }
  return `${entry.displayName} needs Claude Code ${minimum} or newer; this computer has ${version}. Update Claude Code, or run this thread in Cloud.`;
}

interface ClaudeCodeBridgeModelListMemoOptions {
  list?: () => ReturnType<typeof listClaudeCodeBridgeModels>;
  now?: () => number;
  ttlMs: number;
}

export function createClaudeCodeBridgeModelListMemo({
  list = listClaudeCodeBridgeModels,
  now = Date.now,
  ttlMs,
}: ClaudeCodeBridgeModelListMemoOptions): () => ReturnType<
  typeof listClaudeCodeBridgeModels
> {
  type Catalog = Awaited<ReturnType<typeof listClaudeCodeBridgeModels>>;
  let settled: { catalog: Catalog; expiresAt: number } | null = null;
  let pending: Promise<Catalog> | null = null;
  return () => {
    if (settled !== null && settled.expiresAt > now()) {
      return Promise.resolve(settled.catalog);
    }
    settled = null;
    if (pending !== null) {
      return pending;
    }
    const probe = list()
      .then((catalog) => {
        settled = { catalog, expiresAt: now() + ttlMs };
        return catalog;
      })
      .finally(() => {
        if (pending === probe) {
          pending = null;
        }
      });
    pending = probe;
    return probe;
  };
}

/** A session that never gets a message, so no turn runs: it only answers control requests. */
async function withClaudeProbe<T>(
  cwd: string | null,
  read: (session: ReturnType<typeof query>) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const stop = new AbortController();
  async function* idle(): AsyncGenerator<SDKUserMessage> {
    await new Promise((resolve) => stop.signal.addEventListener("abort", resolve));
  }
  let session: ReturnType<typeof query>;
  try {
    session = query({
      prompt: idle(),
      options: {
        ...buildModelProbeOptions(env),
        cwd: cwd ?? homedir(),
        permissionMode: "dontAsk",
        allowDangerouslySkipPermissions: false,
        // Never load repo .claude settings, hooks, or .mcp.json in a background probe (session-options.ts).
        settingSources: ["user"],
        settings: { disableAllHooks: true },
      },
    });
  } catch (error) {
    throw translateMissingClaudeCliError(error);
  }
  try {
    return await read(session);
  } catch (error) {
    throw translateMissingClaudeCliError(error);
  } finally {
    stop.abort();
    session.close();
  }
}

/** Every "/" command with its description and argument hint, before the first turn (docs/scopes/skills.md). */
export function listClaudeNativeCommands(cwd: string | null) {
  return withClaudeProbe(cwd, async (session) => ({
    commands: (await session.initializationResult()).commands.map(
      ({ name, description, argumentHint }) => ({
        name,
        description: description || null,
        argumentHint: argumentHint || null,
      }),
    ),
  }));
}

const MCP_SETTLE_MS = 10_000;

/** Live MCP status for `/mcp`. Servers connect after start, so it waits up to 10 s for "pending" ones. Configs stay out: they can hold keys. */
export function listClaudeMcpServers(cwd: string | null) {
  return withClaudeProbe(cwd, async (session) => {
    await session.initializationResult();
    const until = Date.now() + MCP_SETTLE_MS;
    let servers = await session.mcpServerStatus();
    while (servers.some((server) => server.status === "pending") && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      servers = await session.mcpServerStatus();
    }
    return {
      servers: servers.map((server) => ({
        name: server.name,
        status: server.status,
        toolCount: server.tools ? server.tools.length : null,
        error: server.error?.slice(0, 500) ?? null,
      })),
    };
  });
}
