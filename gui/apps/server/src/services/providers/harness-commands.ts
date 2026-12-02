// The harness's own "/" commands and MCP status (docs/scopes/skills.md, "Harness commands in the "/" menu").
// Local: the provider plugin asks the harness on the workspace host. Cloud: one read-only probe in the sandbox,
// which never wakes it. Codex reports no list, so its commands are hand-made here.
import { isAgentSlashCommand, type ProviderCommand } from "@cloudroom/server-contract";
import {
  experimental_nativeCommandsHostContract,
  type ExperimentalNativeMcpServer,
} from "@cloudroom/plugin-sdk/host";
import { getThread } from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import type { AppDeps, WorkSessionDeps } from "../../types.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { CloudThreadUnstarted } from "../cloudroom/git.js";
import { SandboxAsleep } from "../cloudroom/sandboxes.js";
import { resolveProjectCommandWorkspace } from "../projects/project-workspace.js";
import { callPluginHostRpc } from "../plugins/plugin-host-rpc.js";
import type { ProviderRegistration } from "./provider-registry.js";

export type HarnessMcpServer = ExperimentalNativeMcpServer;

const LIST_TTL_MS = 60_000;
const LIST_WAIT_MS = 5_000;
const MCP_TIMEOUT_MS = 25_000;

/** Codex built-ins that do agent work, each mapped to an app-server call in its bridge. */
const CODEX_COMMANDS: ProviderCommand[] = [
  { name: "review", source: "command", origin: "builtin", description: "Review the current changes", argumentHint: "[instructions]" },
  { name: "init", source: "command", origin: "builtin", description: "Create an AGENTS.md for this repo", argumentHint: null },
];

const PROBED = new Set(["claude-code", "pi"]);

/** `run` runs a script in a Cloud thread's sandbox checkout; it throws when the sandbox sleeps. */
export interface HarnessTarget {
  registration: ProviderRegistration;
  hostId: string;
  cwd: string | null;
  cloud: { threadId: string; run: (script: string) => Promise<Buffer> } | null;
}

const lists = new Map<string, { at: number; commands: ProviderCommand[]; read?: Promise<ProviderCommand[]> }>();

type ReportedCommand = { name: string; description?: unknown; argumentHint?: unknown; origin?: unknown };

/** Claude tags a user's or project's command with where it lives, like "Ship it (project)"; Pi says so itself. */
function toCommand(entry: ReportedCommand): ProviderCommand {
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const description = text(entry.description);
  const tag = /\s*\((user|project|plugin|bundled|managed)\)$/u.exec(description ?? "");
  const origin = entry.origin === "user" || entry.origin === "project" ? entry.origin : tag?.[1] === "user" || tag?.[1] === "project" ? tag[1] : "builtin";
  return {
    name: entry.name,
    source: "command",
    origin,
    description: tag ? description!.slice(0, tag.index) : description,
    argumentHint: text(entry.argumentHint),
  };
}

/** What the harness itself offers after "/", minus what Cloudroom owns or hides. Never throws; a slow or failed read answers with the last list. */
export async function listHarnessCommands(deps: WorkSessionDeps, target: HarnessTarget): Promise<ProviderCommand[]> {
  const providerId = target.registration.info.id;
  if (providerId === "codex") return CODEX_COMMANDS;
  // ACP agents advertise their commands after session/new; only on this computer, where the plugin can start them.
  const acp = target.registration.pluginId === "provider-acp";
  if (!PROBED.has(providerId) && !(acp && !target.cloud)) return [];
  const key = JSON.stringify([providerId, target.cloud?.threadId ?? target.hostId, target.cwd]);
  const cached = lists.get(key);
  if (cached?.read) return withinDeadline(cached.read, cached.commands);
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.commands;
  const last = cached?.commands ?? [];
  const read = (async () => {
    const reported = target.cloud
      ? parseCloudCommands(providerId, (await target.cloud.run(cloudCommandScript(providerId))).toString("utf8"))
      : await localCommands(deps, target);
    return reported.filter((command) => isAgentSlashCommand(command.name)).map(toCommand);
  })();
  lists.set(key, { at: Date.now(), commands: last, read });
  read.then(
    (commands) => lists.set(key, { at: Date.now(), commands }),
    (error: unknown) => {
      // A sleeping sandbox is asked again on the next "/".
      lists.set(key, { at: target.cloud ? 0 : Date.now(), commands: last });
      deps.logger.debug({ err: error, providerId }, "Harness commands unavailable");
    },
  );
  return withinDeadline(read, last);
}

async function withinDeadline(read: Promise<ProviderCommand[]>, last: ProviderCommand[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<ProviderCommand[]>((resolve) => { timer = setTimeout(() => resolve(last), LIST_WAIT_MS); })]);
  } catch {
    return last;
  } finally {
    clearTimeout(timer);
  }
}

async function callHarness(deps: WorkSessionDeps, target: HarnessTarget, method: "listNativeCommands" | "listMcpServers", timeoutMs: number) {
  const artifact = deps.pluginHostArtifacts.get(target.registration.pluginId);
  if (artifact === undefined) throw new Error(`Plugin "${target.registration.pluginId}" has no host entry`);
  return callPluginHostRpc(deps, {
    pluginId: target.registration.pluginId,
    contract: experimental_nativeCommandsHostContract,
    method,
    input: { providerId: target.registration.info.id, cwd: target.cwd },
    hostId: target.hostId,
    timeoutMs,
    artifact,
  });
}

async function localCommands(deps: WorkSessionDeps, target: HarnessTarget) {
  const answer = (await callHarness(deps, target, "listNativeCommands", 20_000)) as { commands: ReportedCommand[] };
  return answer.commands;
}

/** Live MCP servers for a thread, or null when the harness reports none (Pi). */
export async function listHarnessMcpServers(deps: WorkSessionDeps, target: HarnessTarget): Promise<HarnessMcpServer[] | null> {
  const providerId = target.registration.info.id;
  if (target.cloud) {
    if (providerId !== "claude-code" && providerId !== "codex") return null;
    return parseCloudMcp(providerId, (await target.cloud.run(cloudMcpScript(providerId))).toString("utf8"));
  }
  const answer = (await callHarness(deps, target, "listMcpServers", MCP_TIMEOUT_MS)) as { servers: HarnessMcpServer[] | null };
  return answer.servers;
}

// User settings only and no hooks (matching core/src/runtime/claude.rs): never run repo .claude settings on a probe.
const CLAUDE_PROBE = `claude -p --input-format stream-json --output-format stream-json --verbose --setting-sources user --settings '{"disableAllHooks":true}'`;
const controlRequest = (id: string, subtype: string) => JSON.stringify({ type: "control_request", request_id: id, request: { subtype } });
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Sends `lines` (after `pause` seconds for the later ones) and prints the first answer line with `id`. Stdin closes
 *  as soon as that answer arrives, so the harness exits at once; 25 s at most. Exits non-zero if no answer arrives. */
function probeScript(command: string, id: string, lines: string[], pause = 0): string {
  const [first = "", ...later] = lines.map(quote);
  const rest = later.length ? `; sleep ${pause}; printf '%s\\n' ${later.join(" ")}` : "";
  const idPattern = quote(`"(request_id|id)"[[:space:]]*:[[:space:]]*"${id}"`);
  return [
    `f=$(mktemp); i=0`,
    `(printf '%s\\n' ${first}${rest}; while [ ! -s "$f" ] && [ $i -lt 100 ]; do sleep 0.2; i=$((i+1)); done) | timeout 25 ${command} 2>/dev/null | grep -m1 -E ${idPattern} > "$f"`,
    `if [ -s "$f" ]; then cat "$f"; rm -f "$f"; else rm -f "$f"; exit 1; fi`,
  ].join("\n");
}

/** Claude answers `initialize` with every command, description and argument hint, and spends no turn. */
export function cloudCommandScript(providerId: string): string {
  return providerId === "claude-code"
    ? probeScript(CLAUDE_PROBE, "cr", [controlRequest("cr", "initialize")])
    : probeScript("pi --mode rpc --no-session", "cr", [JSON.stringify({ id: "cr", type: "get_commands" })]);
}

/** Claude's MCP servers connect after start, so the probe waits, then asks once. */
export function cloudMcpScript(providerId: string): string {
  if (providerId === "claude-code") {
    return probeScript(CLAUDE_PROBE, "cm", [controlRequest("ci", "initialize"), controlRequest("cm", "mcp_status")], 6);
  }
  // Codex's live status lists every tool schema (over 1 MB); its config list is small and says enough.
  return "out=$(timeout 20 codex mcp list --json 2>/dev/null) || exit 1\nprintf '%s' \"$out\" | tr -d '\\n'";
}

function jsonLine(output: string): Record<string, unknown> | null {
  const line = output.split("\n").find((entry) => entry.trim().startsWith("{"));
  if (!line) return null;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const recordAt = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((at, key) => (typeof at === "object" && at !== null ? (at as Record<string, unknown>)[key] : undefined), value);

const asArray = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null) : [];

/** Claude's `initialize` answer, or Pi's `get_commands`. Pi's skills already list from its skill folders. */
export function parseCloudCommands(providerId: string, output: string): ReportedCommand[] {
  const message = jsonLine(output);
  const entries = providerId === "claude-code" ? asArray(recordAt(message, "response", "response", "commands")) : asArray(recordAt(message, "data", "commands")).filter((entry) => entry.source !== "skill");
  return entries.flatMap((entry) =>
    typeof entry.name === "string" && entry.name
      ? [{ name: entry.name, description: entry.description, argumentHint: entry.argumentHint, origin: entry.source === "prompt" ? recordAt(entry, "sourceInfo", "scope") : undefined }]
      : [],
  );
}

const MCP_STATUSES = new Set(["connected", "needs-auth", "failed", "pending", "disabled"]);

export function parseCloudMcp(providerId: string, output: string): HarnessMcpServer[] {
  const message = jsonLine(output);
  if (providerId === "claude-code") {
    return asArray(recordAt(message, "response", "response", "mcpServers")).flatMap((server) =>
      typeof server.name === "string"
        ? [{
            name: server.name,
            status: (MCP_STATUSES.has(String(server.status)) ? server.status : "failed") as HarnessMcpServer["status"],
            toolCount: Array.isArray(server.tools) ? server.tools.length : null,
            error: typeof server.error === "string" ? server.error.slice(0, 500) : null,
          }]
        : [],
    );
  }
  let configured: unknown;
  try {
    configured = JSON.parse(output);
  } catch {
    configured = null;
  }
  return asArray(configured).flatMap((server) =>
    typeof server.name === "string"
      ? [{
          name: server.name,
          status: server.enabled === false ? "disabled" : server.auth_status === "not_logged_in" ? "needs-auth" : "configured",
          toolCount: null,
          error: null,
        }]
      : [],
  );
}

/** `/mcp` in a thread: its harness's MCP servers, live. A sleeping Cloud sandbox isn't woken: it says `asleep`. */
export async function threadMcpServers(
  deps: AppDeps,
  threadId: string,
): Promise<{ servers: HarnessMcpServer[] | null; asleep?: true; configured?: true }> {
  const thread = getThread(deps.db, threadId);
  if (!thread) throw new ApiError(404, "thread_not_found", "Thread not found");
  const registration = deps.providerRegistry.get(thread.providerId);
  if (!registration) return { servers: null };
  // ACP has no MCP status call, and Cloudroom does not inject Claude/Codex Mac MCP configs into ACP agents.
  if (registration.pluginId === "provider-acp") return { servers: null };
  if (isCloudThread(thread)) {
    try {
      // MCP status needs no checkout, so it still answers while the sandbox's workspace storage is unavailable.
      const run = (script: string) => cloudroom(deps).runInSandbox(threadId, script);
      const servers = await listHarnessMcpServers(deps, { registration, hostId: "", cwd: null, cloud: { threadId, run } });
      return thread.providerId === "codex" && servers !== null ? { servers, configured: true } : { servers };
    } catch (error) {
      if (error instanceof SandboxAsleep || error instanceof CloudThreadUnstarted) return { servers: [], asleep: true };
      throw error;
    }
  }
  const workspace = resolveProjectCommandWorkspace(deps, {
    projectId: thread.projectId,
    ...(thread.environmentId ? { environmentId: thread.environmentId } : {}),
  });
  return { servers: await listHarnessMcpServers(deps, { registration, ...workspace, cloud: null }) };
}
