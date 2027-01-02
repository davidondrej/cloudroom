import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  PLUGIN_CLI_OUTPUT_MAX_BYTES,
  type RoomPluginApi,
  type PluginCliContext,
  type PluginCliOutputLimitError,
  type PluginCliResult,
} from "@cloudroom/plugin-sdk";
import { looksLikePath, permissionModeRank } from "@cloudroom/domain";
import { z } from "zod";
import type { AutomationService } from "./service.js";
import { newCopySettings, type CloudLoopRow, type LoopTemplate } from "../templates.js";
import { firstRun, readyAgents, templateAgents } from "../lib/template-agents.js";
import { forgetCloud } from "./paused.js";
import { bundledTemplatesCatalog, type TemplatesCatalogReader } from "./templates-catalog.js";
import type {
  AgentEnvironment,
  AgentExecutionUpdate,
  AutomationReadProblem,
  AutomationReadResult,
  AutomationResponse,
  AutomationRunResponse,
  AutomationScriptInterpreter,
  CreateAutomationInput,
  LoopAgentInput,
  LoopPriority,
  PermissionMode,
  ReasoningLevel,
  ResolvedCreateAutomationInput,
  ReviewItem,
  ServiceTier,
  TrackScan,
  UpdateAutomationInput,
} from "./rpc-types.js";
import {
  offeredModelsRead,
  providerRoutingForEnvironment,
  resolvePermissionMode,
  type OfferedModelsRead,
} from "./provider-permissions.js";
import {
  AUTOMATION_SCRIPT_TIMEOUT_DEFAULT_MS,
  AUTOMATION_SCRIPT_TIMEOUT_MAX_MS,
  DEFAULT_LOOP_PRIORITY,
  INTERVAL_SECONDS_MAX,
  INTERVAL_SECONDS_MIN,
  MAX_LOOP_AGENTS,
  automationScriptInterpreterSchema,
  permissionModeSchema,
  reasoningLevelSchema,
  serviceTierSchema,
} from "./rpc-types.js";
import { interpreterForPath } from "./script-files.js";
import { AUTOMATION_SCRIPT_FILE_MAX_LENGTH, MY_TIME } from "./limits.js";
import { signedOut } from "./run.js";
import { matchesAutomationStatusFilters } from "../lib/format-schedule.js";

const DURATION_PATTERN =
  /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/iu;
// PowerShell reads an unquoted 1d or 30s as a number, so the CLI gets 1 or 30 (#3207).
const BARE_NUMBER = /^\d+(\.\d+)?$/u;
const noUnit = (value: string, fix: string) =>
  `${value} has no unit. PowerShell turns an unquoted 1d into 1 and 30s into 30, so use hours or minutes: ${fix}.`;
const hostListSchema = z.array(
  z
    .object({
      id: z.string().optional(),
      status: z.string().optional(),
      connected: z.boolean().optional(),
    })
    .passthrough(),
);

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
  /** Every value of a flag given more than once, like --agent; `flags` keeps the last. */
  lists: Map<string, string[]>;
}

// Pure on/off flags that never consume the following token as a value (#392).
// Flags with optional values (like `--if-changed [branch]`) stay out of this set.
const BOOLEAN_FLAGS = new Set([
  "active",
  "all",
  "allow-mac",
  "this-computer",
  "backoff",
  "cloud",
  "disabled",
  "json",
  "local",
  "new-thread",
  "no-allow-mac",
  "no-backoff",
  "no-if-changed",
  "no-pin-model",
  "no-script",
  "no-single-pin",
  "pin-model",
  "same-thread",
  "single-pin",
  "undo",
  "webhook",
  "yes",
]);

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  const set = (name: string, value: string) => {
    flags.set(name, value);
    lists.set(name, [...(lists.get(name) ?? []), value]);
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg.startsWith("--")) {
      const [rawName, inlineValue] = arg.slice(2).split(/=(.*)/s, 2);
      if (!rawName) throw new Error(`Invalid flag ${arg}`);
      if (inlineValue !== undefined) {
        set(rawName, inlineValue);
        continue;
      }
      if (BOOLEAN_FLAGS.has(rawName)) {
        flags.set(rawName, true);
        continue;
      }
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        set(rawName, next);
        index += 1;
      } else {
        flags.set(rawName, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags, lists };
}

function flag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (value === undefined || value === true) return undefined;
  return value;
}

function boolFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.has(name);
}

function requireFlag(args: ParsedArgs, name: string): string {
  const value = flag(args, name);
  if (!value) throw new Error(`Missing required option --${name} <value>.`);
  return value;
}

function optionalFlag(args: ParsedArgs, name: string): string | undefined {
  return args.flags.has(name) ? requireFlag(args, name) : undefined;
}

function onOffFlag(args: ParsedArgs, name: string): boolean | undefined {
  const value = optionalFlag(args, name);
  if (value !== undefined && value !== "on" && value !== "off") throw new Error(`Use --${name} on or off.`);
  return value && value === "on";
}

function optionalJson(args: ParsedArgs, value: unknown): string | null {
  return boolFlag(args, "json") ? `${JSON.stringify(value, null, 2)}\n` : null;
}

function parseRunAt(value: string): number {
  const runAt = Date.parse(value);
  if (!Number.isFinite(runAt)) {
    throw new Error("--at must be a valid date/time, preferably ISO 8601.");
  }
  if (runAt <= Date.now()) throw new Error("--at must be in the future.");
  return runAt;
}

function parseDurationSeconds(value: string, flagName: string): number {
  const trimmed = value.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(
      BARE_NUMBER.test(trimmed)
        ? `${flagName} ${noUnit(trimmed, flagName === "--every" ? "--every 5s" : `${flagName} 24h`)}`
        : flagName === "--every"
          ? "--every must be a duration like 5s, 30s, 5m, or 2h."
          : `${flagName} must be a duration like 5m, 2h, or 24h.`,
    );
  }
  const amount = Number.parseInt(match[1] ?? "", 10);
  if (amount <= 0) throw new Error(`${flagName} must be greater than zero.`);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = unit.startsWith("s")
    ? 1
    : unit.startsWith("m")
      ? 60
      : unit.startsWith("h")
        ? 3_600
        : 86_400;
  return amount * multiplier;
}

function parseDurationMs(value: string, flagName: string): number {
  return parseDurationSeconds(value, flagName) * 1_000;
}

function parseRunIn(value: string): number {
  return Date.now() + parseDurationSeconds(value, "--in") * 1_000;
}

function parseEverySeconds(value: string): number {
  const seconds = parseDurationSeconds(value, "--every");
  if (seconds < INTERVAL_SECONDS_MIN || seconds > INTERVAL_SECONDS_MAX) {
    throw new Error(
      `--every must be between ${INTERVAL_SECONDS_MIN}s and 24h (e.g. 5s, 30s, 5m).`,
    );
  }
  return seconds;
}

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const DEFAULT_BACKOFF_MAX_MS = 24 * 60 * 60_000;

function formatDurationShort(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.round(ms / 60_000)}m`;
}

function parseLoopControls(args: ParsedArgs): {
  ifChanged?: { branch?: string } | null;
  backoff?: { maxMs: number } | null;
  pinModel?: boolean;
  singlePin?: boolean;
  /** --fallback on|off: whether this loop falls back at its agent's plan limit (docs/scopes/loop-fallback.md). */
  fallback?: boolean;
} {
  const fallback = onOffFlag(args, "fallback");
  // --pin-model keeps the exact model; --no-pin-model follows its family's newest again (ADR 20261214-222358).
  if (boolFlag(args, "pin-model") && boolFlag(args, "no-pin-model")) throw new Error("Use --pin-model or --no-pin-model, not both.");
  const pinModel = boolFlag(args, "pin-model") ? true : boolFlag(args, "no-pin-model") ? false : undefined;
  // --single-pin keeps at most one pinned thread per fresh-thread loop by unpinning earlier pinned runs.
  if (boolFlag(args, "single-pin") && boolFlag(args, "no-single-pin")) throw new Error("Use --single-pin or --no-single-pin, not both.");
  const singlePin = boolFlag(args, "single-pin") ? true : boolFlag(args, "no-single-pin") ? false : undefined;
  const hasIfChanged = args.flags.has("if-changed");
  const hasNoIfChanged = boolFlag(args, "no-if-changed");
  if (hasIfChanged && hasNoIfChanged) {
    throw new Error("Use --if-changed or --no-if-changed, not both.");
  }
  let ifChanged: { branch?: string } | null | undefined;
  if (hasNoIfChanged) {
    ifChanged = null;
  } else if (hasIfChanged) {
    const raw = args.flags.get("if-changed");
    if (typeof raw === "string" && raw.trim()) {
      const branch = raw.trim();
      if (
        !BRANCH_RE.test(branch) ||
        branch.startsWith("-") ||
        branch.includes("..") ||
        branch.endsWith("/") ||
        branch.endsWith(".lock")
      ) {
        throw new Error("Invalid branch name for --if-changed.");
      }
      ifChanged = { branch };
    } else {
      ifChanged = {};
    }
  }
  const hasBackoff = args.flags.has("backoff");
  const hasNoBackoff = boolFlag(args, "no-backoff");
  const rawMax = optionalFlag(args, "max-interval");
  if (hasNoBackoff && (hasBackoff || rawMax !== undefined)) {
    throw new Error("Use --backoff/--max-interval or --no-backoff, not both.");
  }
  let backoff: { maxMs: number } | null | undefined;
  if (hasNoBackoff) {
    backoff = null;
  } else if (hasBackoff || rawMax !== undefined) {
    backoff = {
      maxMs: rawMax !== undefined ? parseDurationMs(rawMax, "--max-interval") : DEFAULT_BACKOFF_MAX_MS,
    };
  }
  return {
    ...(ifChanged !== undefined ? { ifChanged } : {}),
    ...(backoff !== undefined ? { backoff } : {}),
    ...(pinModel !== undefined ? { pinModel } : {}),
    ...(singlePin !== undefined ? { singlePin } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
  };
}

function cloudControls(args: ParsedArgs): {
  if_changed?: string | boolean | null;
  backoff?: boolean | null;
  max_interval?: string;
  pin_model?: boolean;
  single_pin?: boolean;
  fallback?: boolean;
} {
  const { ifChanged, backoff, pinModel, singlePin, fallback } = parseLoopControls(args);
  const rawMax = optionalFlag(args, "max-interval");
  return {
    ...(fallback !== undefined ? { fallback } : {}),
    ...(pinModel !== undefined ? { pin_model: pinModel } : {}),
    ...(singlePin !== undefined ? { single_pin: singlePin } : {}),
    ...(ifChanged !== undefined
      ? { if_changed: ifChanged === null ? null : (ifChanged.branch ?? true) }
      : {}),
    ...(backoff !== undefined ? { backoff: backoff === null ? null : true } : {}),
    ...(rawMax !== undefined ? { max_interval: rawMax } : {}),
  };
}

/** `saved`: the schedule of the loop being updated, which keeps what the flags leave out. */
function buildTrigger(
  args: ParsedArgs,
  saved?: { cron: string; timezone: string },
): CreateAutomationInput["trigger"] {
  const timezone = flag(args, "timezone");
  // --timezone alone keeps a saved schedule's hours.
  const alone =
    timezone !== undefined &&
    !["every", "at", "in", "webhook"].some((name) => args.flags.has(name));
  const cron = flag(args, "cron") ?? (alone ? saved?.cron : undefined);
  const every = flag(args, "every");
  const at = flag(args, "at");
  const runIn = flag(args, "in");
  const webhook = boolFlag(args, "webhook");
  const triggerFlags = [
    cron !== undefined,
    every !== undefined,
    at !== undefined,
    runIn !== undefined,
    webhook,
  ].filter(Boolean).length;
  if (triggerFlags !== 1) {
    throw new Error(
      "Provide exactly one trigger flag: --cron, --every, --at, --in, or --webhook.",
    );
  }
  if (cron !== undefined) {
    return {
      triggerType: "schedule",
      cron,
      timezone: timezone ?? saved?.timezone ?? MY_TIME,
    };
  }
  if (timezone !== undefined) {
    throw new Error("--timezone is only used with --cron.");
  }
  if (webhook) return { triggerType: "webhook" };
  if (every !== undefined) {
    return { triggerType: "interval", intervalSeconds: parseEverySeconds(every) };
  }
  if (at !== undefined) return { triggerType: "once", runAt: parseRunAt(at) };
  if (runIn !== undefined)
    return { triggerType: "once", runAt: parseRunIn(runIn) };
  throw new Error(
    "Provide exactly one trigger flag: --cron, --every, --at, --in, or --webhook.",
  );
}

function parsePermissionMode(
  value: string | undefined,
): PermissionMode | undefined {
  if (value === undefined) return undefined;
  const parsed = permissionModeSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    "Invalid --permission-mode. Expected accept-edits, auto, or full.",
  );
}

function parseReasoningLevel(value: string): ReasoningLevel {
  const parsed = reasoningLevelSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    "Invalid --reasoning. Expected none, low, medium, high, xhigh, ultracode, max, ultra, or persistent.",
  );
}

/** `--agent PROVIDER,MODEL[,REASONING]`, repeatable: a loop's agents, which take turns, one per run, in this order.
 *  Undefined without it. */
function parseAgents(args: ParsedArgs): LoopAgentInput[] | undefined {
  if (!args.flags.has("agent")) return undefined;
  const values = args.lists.get("agent") ?? [];
  if (values.length === 0) throw new Error("Missing value for --agent: use PROVIDER,MODEL[,REASONING].");
  if (["provider", "model", "reasoning", "service-tier"].some((name) => args.flags.has(name)))
    throw new Error("Use --agent or --provider/--model/--reasoning/--service-tier, not both.");
  if (values.length > MAX_LOOP_AGENTS) throw new Error(`A loop takes at most ${MAX_LOOP_AGENTS} agents.`);
  return values.map((value) => {
    const [providerId, model, reasoning, ...extra] = value.split(",").map((part) => part.trim());
    if (!providerId || !model || extra.length > 0)
      throw new Error(`Invalid --agent ${value}: use PROVIDER,MODEL[,REASONING], like claude-code,claude-fable-5-2,xhigh.`);
    return { providerId, model, ...(reasoning ? { reasoningLevel: parseReasoningLevel(reasoning) } : {}) };
  });
}

function parsePriority(args: ParsedArgs): { priority?: LoopPriority } {
  if (!args.flags.has("priority")) return {};
  const value = /^p?([1-4])$/iu.exec(requireFlag(args, "priority"))?.[1];
  if (!value) throw new Error("Invalid --priority. Expected 1, 2, 3, or 4.");
  return { priority: Number(value) as LoopPriority };
}

function parseLimit(args: ParsedArgs, fallback: number): number {
  const text = flag(args, "limit");
  if (text === undefined) return fallback;
  const limit = Number.parseInt(text, 10);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error("--limit must be a positive integer.");
  }
  return limit;
}

/** Every Local and Cloud loop, for a template's other copies, like the Templates tab: a list that can't be read
 *  (signed out, offline) counts as empty. */
async function allLoops(
  room: Pick<RoomPluginApi, "sdk">,
  service: Pick<AutomationService, "overview">,
): Promise<{ local: AutomationReadResult[]; cloud: CloudLoopRow[] }> {
  const [local, cloud] = await Promise.all([
    Promise.resolve().then(() => service.overview())
      .then(overview => overview.automations.map(entry => entry.automation), () => []),
    Promise.resolve().then(() => room.sdk.cloudroom.automations({ action: "list" }))
      .then(result => result.automations ?? [], () => []),
  ]);
  return { local, cloud };
}

/** `create --template ID`: the template fills every setting the flags leave out, like the Templates tab: a Cloud loop
 *  on paid plans (Local by default on Free so scheduled runs don't burn the 10/month Cloud cap), and the template's
 *  first connected agent for that destination. A Local loop's environment and model read come back,
 *  so creating it resolves the one and its model check reuses the other (#3907). */
async function applyTemplate(
  room: Pick<RoomPluginApi, "sdk">,
  service: Pick<AutomationService, "overview">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "threadId">,
  ceiling: PermissionMode | undefined,
  catalog: TemplatesCatalogReader,
): Promise<
  | { environment: AgentEnvironment; models: OfferedModelsRead | null; permissionCeiling: PermissionMode }
  | undefined
> {
  if (!args.flags.has("template")) return undefined;
  const id = requireFlag(args, "template");
  const { templates } = (await catalog.get({ refresh: true })).catalog;
  const template = templates.find((candidate) => candidate.id === id);
  if (!template) {
    throw new Error(`Unknown template '${id}'. Run room-cli loop templates.`);
  }
  if (args.flags.has("cloud") && args.flags.has("local")) {
    throw new Error("Use --cloud or --local, not both.");
  }
  if (template.localOnly && args.flags.has("cloud")) {
    throw new Error(`${template.name} runs only on the Mac: Cloud threads can't see the project's threads. Use --local.`);
  }
  const explicitTarget = args.flags.has("cloud") || args.flags.has("local");
  const freeDefaultLocal =
    !explicitTarget &&
    !template.localOnly &&
    (await room.sdk.cloudroom.status().catch(() => null))?.plan === "free";
  const local = args.flags.has("local") || template.localOnly === true || freeDefaultLocal;
  if (local) args.flags.set("local", true);
  else args.flags.set("cloud", true);
  const projectId = requireFlag(args, "project");
  const callerPickedAgent = ["agent", "provider", "model", "reasoning", "service-tier"].some((name) =>
    args.flags.has(name),
  );
  // Only the template's own model falls back; a Local loop's reads the models where its threads start (#3907).
  const environment = local
    ? await buildAgentEnvironment(room, args, ctx)
    : undefined;
  const read = environment && offeredModelsRead(room, environment, projectId);
  const models =
    args.flags.has("model") || args.flags.has("agent")
      ? null
      : environment
        ? read
        : (providerId: string) =>
            room.sdk.providers.models({ providerId, projectId });
  const [ready, defaults] = await Promise.all([
    readyAgents(room.sdk, !local, environment && providerRoutingForEnvironment(environment)),
    room.sdk.projects.defaultExecutionOptions({ projectId }),
  ]);
  const provider = flag(args, "provider");
  const explicit = parseAgents(args);
  for (const id of explicit?.map(a => a.providerId) ?? (provider ? [provider] : [])) {
    if (!ready.has(id)) throw new Error(`Connect ${id} ${local ? "on this computer" : "in Cloud"} before enabling this loop.`);
  }
  if (args.flags.has("model") && !provider && !ready.has(template.providerId))
    throw new Error("Specify --provider with --model when the template’s agent is disconnected.");
  const agent = explicit || (provider && args.flags.has("model"))
    ? template
    : await templateAgents(template, provider ? new Set([provider]) : ready, defaults, models ?? undefined);
  const turns = agent.agents;
  const mode = defaults?.permissionMode ?? "full";
  const nonCron = ["every", "at", "in", "webhook"].some((name) =>
    args.flags.has(name),
  );
  const scheduled = nonCron || args.flags.has("cron");
  const sameThread =
    boolFlag(args, "same-thread") ||
    (args.flags.has("thread") &&
      !boolFlag(args, "new-thread") &&
      (args.flags.has("at") || args.flags.has("in")));
  if (!callerPickedAgent && turns) {
    const specs = turns.map((a) =>
      [a.providerId, a.model, a.reasoningLevel].filter(Boolean).join(","),
    );
    args.lists.set("agent", specs);
    args.flags.set("agent", specs[specs.length - 1]!);
  }
  // The schedule and priority of the template's other copies, where they differ from the template's (newCopySettings).
  const copied = newCopySettings(template, {
    ...(scheduled && args.flags.has("priority") ? { local: [], cloud: [] } : await allLoops(room, service)),
    timezone: flag(args, "timezone") ?? MY_TIME,
  });
  const filled: Record<string, string | true> = {
    name: template.name,
    prompt: template.prompt,
    ...(args.flags.has("agent")
      ? {}
      : {
          provider: agent.providerId,
          model: agent.model,
          reasoning: agent.reasoningLevel,
        }),
    priority: String(copied.priority),
    ...(!local && template.secrets !== undefined && !sameThread
      ? { secrets: template.secrets.length ? template.secrets.join(",") : "none" }
      : {}),
    ...(scheduled ? {} : { cron: copied.cron, timezone: copied.timezone }),
    ...(template.ifChanged !== undefined && !args.flags.has("no-if-changed") && !sameThread && !nonCron
      ? { "if-changed": template.ifChanged }
      : {}),
    ...(template.backoff && !args.flags.has("no-backoff") && !sameThread && !nonCron
      ? {
          backoff: true,
          ...(template.maxInterval ? { "max-interval": template.maxInterval } : {}),
        }
      : {}),
  };
  for (const [name, value] of Object.entries(filled)) {
    if (!args.flags.has(name)) args.flags.set(name, value);
  }
  // An inherited default limits the choice. Only a user's explicit flag requires an exact match.
  const permissionCeiling = ceiling && permissionModeRank(ceiling) < permissionModeRank(mode) ? ceiling : mode;
  return environment && { environment, models: read ?? null, permissionCeiling };
}

function printTemplates(templates: readonly LoopTemplate[]): string {
  return table(
    ["ID", "P", "Schedule", "Agent", "Name"],
    templates.map((template) => [
      template.id,
      `P${template.priority}`,
      template.cron,
      `${template.providerId} · ${template.model} · ${template.reasoningLevel}`,
      template.name,
    ]),
  );
}

function parseServiceTier(value: string): ServiceTier | null {
  if (value === "none") return null;
  const parsed = serviceTierSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error("Invalid --service-tier. Expected default, fast, or none.");
}

const AGENT_TARGET_FLAG_NAMES = [
  "target-thread",
  "environment",
  "new-environment",
] as const;

function validateAgentTargetOptions(args: ParsedArgs): void {
  const providedTargetOptions = AGENT_TARGET_FLAG_NAMES.filter((name) =>
    args.flags.has(name),
  );
  for (const name of providedTargetOptions) {
    if (!flag(args, name)) {
      throw new Error(`Missing required option --${name} <value>.`);
    }
  }
  if (providedTargetOptions.length > 1) {
    throw new Error(
      "Cannot combine target options: --target-thread, --environment, and --new-environment.",
    );
  }
  if (args.flags.has("base-branch") && !args.flags.has("new-environment")) {
    throw new Error("--base-branch requires --new-environment worktree.");
  }
}

function parseScriptInterpreter(
  value: string | undefined,
): AutomationScriptInterpreter | undefined {
  if (value === undefined) return undefined;
  const parsed = automationScriptInterpreterSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(
    "Invalid --interpreter. Expected bash, sh, node, or python3.",
  );
}

/** A duration like 30s or 15m; a plain number stays milliseconds (#4325). Under a second means a lost unit, like
 *  PowerShell passing an unquoted 30s as 30, so it fails instead of timing out at once. */
function parseTimeoutMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const plainMs = /^(\d+)(?:\s*ms)?$/iu.exec(trimmed)?.[1];
  if (plainMs === undefined && !DURATION_PATTERN.test(trimmed)) {
    throw new Error(
      "--timeout must be a duration like 30s or 5m, or milliseconds like 5000.",
    );
  }
  const ms =
    plainMs !== undefined
      ? Number(plainMs)
      : parseDurationMs(trimmed, "--timeout");
  if (ms < 1_000) {
    throw new Error(
      `--timeout ${trimmed} is under a second. PowerShell turns an unquoted 30s into 30, so use minutes or quote it: --timeout 5m.`,
    );
  }
  if (ms > AUTOMATION_SCRIPT_TIMEOUT_MAX_MS)
    throw new Error(
      `--timeout must be at most ${formatDurationShort(AUTOMATION_SCRIPT_TIMEOUT_MAX_MS)}.`,
    );
  return ms;
}

function parseScriptEnv(
  value: string | undefined,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new Error("--env-json must be a JSON object of string values.");
  }
  const parsed = z.record(z.string(), z.string()).safeParse(decoded);
  if (!parsed.success) {
    throw new Error("--env-json must be a JSON object of string values.");
  }
  return parsed.data;
}

// A path or new worktree lives on one machine: --host, else the calling thread's, else the only connected one.
// Never the host list's first entry, which bound a path to the wrong machine (#1757).
async function resolveEnvironmentHostId(
  room: Pick<RoomPluginApi, "sdk">,
  ctx: Pick<PluginCliContext, "threadId">,
  override: string | undefined,
): Promise<string> {
  const hostId =
    override !== undefined
      ? await resolveScriptFileHostId(room, ctx, override)
      : ctx.threadId !== undefined
        ? await threadHostId(room, ctx.threadId)
        : undefined;
  if (hostId !== undefined) return hostId;
  const hosts = hostListSchema.parse(await room.sdk.hosts.list());
  const connected = hosts.filter(
    (host) => host.connected === true || host.status === "connected",
  );
  const candidates = connected.length > 0 ? connected : hosts;
  if (candidates.length > 1) {
    throw new Error(
      "More than one machine is connected, so pick the loop's: run this from a thread on it or pass --host <name-or-id>.",
    );
  }
  if (!candidates[0]?.id) throw new Error("No connected host is available.");
  return candidates[0].id;
}

async function buildAgentEnvironment(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "threadId">,
): Promise<AgentEnvironment> {
  const environment = flag(args, "environment")?.trim();
  const newEnvironment = flag(args, "new-environment")?.trim();
  const baseBranch = flag(args, "base-branch")?.trim();
  if (environment && newEnvironment) {
    throw new Error("Cannot combine --environment with --new-environment.");
  }
  if (newEnvironment) {
    if (newEnvironment !== "worktree") {
      throw new Error(
        `Unknown environment kind '${newEnvironment}'. Supported: worktree.`,
      );
    }
    return {
      type: "host",
      hostId: await resolveEnvironmentHostId(room, ctx, flag(args, "host")),
      workspace: {
        type: "managed-worktree",
        baseBranch: baseBranch
          ? { kind: "named", name: baseBranch }
          : { kind: "default" },
      },
    };
  }
  if (!environment) return { type: "project-default" };
  if (looksLikePath(environment)) {
    return {
      type: "host",
      hostId: await resolveEnvironmentHostId(room, ctx, flag(args, "host")),
      workspace: { type: "unmanaged", path: environment },
    };
  }
  return { type: "reuse", environmentId: environment };
}

const scriptFileHostListSchema = z.array(
  z.object({ id: z.string().min(1), name: z.string().min(1) }).passthrough(),
);
const threadEnvironmentHostSchema = z
  .object({
    environment: z
      .object({ hostId: z.string().min(1), path: z.string().nullish() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

async function resolveScriptFileHostId(
  room: Pick<RoomPluginApi, "sdk">,
  ctx: Pick<PluginCliContext, "threadId">,
  override: string | undefined,
): Promise<string | undefined> {
  if (override !== undefined) {
    const query = override.trim();
    if (query.length === 0) throw new Error("--host requires a name or id.");
    const hosts = scriptFileHostListSchema.parse(await room.sdk.hosts.list());
    const idMatch = hosts.find((host) => host.id === query);
    if (idMatch) return idMatch.id;
    const nameMatches = hosts.filter(
      (host) => host.name.toLocaleLowerCase() === query.toLocaleLowerCase(),
    );
    if (nameMatches.length === 1) return nameMatches[0]!.id;
    if (nameMatches.length > 1) {
      throw new Error(
        `Host name "${query}" is ambiguous; pass one of these ids: ${nameMatches
          .map((host) => host.id)
          .join(", ")}`,
      );
    }
    throw new Error(
      `Unknown host "${query}"; run \`room-cli machine list\` to list hosts.`,
    );
  }
  if (ctx.threadId === undefined) return undefined;
  // A Cloud thread running `room-cli mac run` has no machine here: read on this one, as outside a thread (#3504).
  return threadHostId(room, ctx.threadId);
}

async function threadHostId(
  room: Pick<RoomPluginApi, "sdk">,
  threadId: string,
): Promise<string | undefined> {
  const thread = threadEnvironmentHostSchema.parse(
    await room.sdk.threads.get({ threadId, include: "environment" }),
  );
  return thread.environment?.hostId;
}

const MODE_LABELS: Record<PermissionMode, string> = {
  "accept-edits": "Manual",
  auto: "Auto",
  full: "Full Access",
};

/** The mode a thread's next turn runs at; null when it can't be read. */
async function threadPermissionMode(
  room: Pick<RoomPluginApi, "sdk">,
  threadId: string,
): Promise<PermissionMode | null> {
  const own = await room.sdk.threads
    .defaultExecutionOptions({ threadId })
    .catch(() => null);
  return own?.permissionMode ?? null;
}

/** A thread below Full Access can't make, change, run, pause, resume or delete a Local loop with more power than itself (#2093, #5096).
 *  Undefined means no limit: the user, the app, or a Full Access thread. A thread we can't read counts as Manual. */
async function callerCeiling(
  room: Pick<RoomPluginApi, "sdk">,
  ctx: Pick<PluginCliContext, "threadId">,
): Promise<PermissionMode | undefined> {
  if (ctx.threadId === undefined) return undefined;
  const mode =
    (await threadPermissionMode(room, ctx.threadId)) ?? "accept-edits";
  return mode === "full" ? undefined : mode;
}

type LoopPower = {
  mode?: "agent" | "script";
  permissionMode?: PermissionMode;
  targetThreadId?: string;
};

/** A script runs outside the thread's sandbox; a same-thread loop runs at its target thread's mode, and at its own
 *  once it leaves that thread. */
async function refuseBroaderLoop(
  room: Pick<RoomPluginApi, "sdk">,
  ceiling: PermissionMode | undefined,
  ...loops: Array<LoopPower | undefined>
): Promise<void> {
  if (ceiling === undefined) return;
  for (const loop of loops) {
    if (loop === undefined) continue;
    let power =
      loop.mode === "script" ? null : (loop.permissionMode ?? ceiling);
    if (power !== null && loop.targetThreadId !== undefined) {
      const target =
        (await threadPermissionMode(room, loop.targetThreadId)) ?? "full";
      if (permissionModeRank(target) > permissionModeRank(power))
        power = target;
    }
    if (
      power !== null &&
      permissionModeRank(power) <= permissionModeRank(ceiling)
    )
      continue;
    throw new Error(
      `This thread runs in ${MODE_LABELS[ceiling]}, so it can't make, change, run, pause, resume or delete this loop: ${power === null ? "its script would run outside this thread's sandbox" : `it runs in ${MODE_LABELS[power]}`}. Ask the user to do it, or to switch this thread to Full Access.`,
    );
  }
}

/** Refuses a caller below Full Access a saved loop broader than itself, or one we can't read. */
async function refuseBroaderSavedLoop(
  room: Pick<RoomPluginApi, "sdk">,
  service: Pick<AutomationService, "get">,
  ceiling: PermissionMode | undefined,
  args: ParsedArgs,
): Promise<void> {
  const automationId = args.positionals[0];
  if (ceiling === undefined || automationId === undefined) return;
  const found = await service.get({
    projectId: requireFlag(args, "project"),
    automationId,
  });
  if (!("execution" in found)) {
    throw new Error(
      `This thread runs in ${MODE_LABELS[ceiling]}, and Cloudroom can't read loop ${automationId}, so it can't change, run, pause, resume or delete it. Ask the user to.`,
    );
  }
  await refuseBroaderLoop(room, ceiling, found.execution);
}

// Agents copy the short Claude ID from their system prompt (claude-opus-5-5),
// which silently picks the 200K model. Keep the caller's exact 1M variant, but
// only for Claude Code: any other provider rejects `[1m]` on every run (#3479).
async function preferCallerModel(
  room: Pick<RoomPluginApi, "sdk">,
  ctx: Pick<PluginCliContext, "threadId">,
  model: string,
  providerId: () => string | undefined,
): Promise<string> {
  if (ctx.threadId === undefined) return model;
  try {
    const own = await room.sdk.threads.defaultExecutionOptions({
      threadId: ctx.threadId,
    });
    return own?.model === `${model}[1m]` && providerId() === "claude-code"
      ? own.model
      : model;
  } catch {
    return model;
  }
}

type ScriptFileSource = {
  path: string;
  hostId: string | undefined;
  content: string;
};

async function loadScriptFileSource(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "cwd" | "threadId">,
): Promise<ScriptFileSource | undefined> {
  const scriptFile = flag(args, "script-file");
  const hostOverride = flag(args, "host");
  if (scriptFile === undefined) {
    if (hostOverride !== undefined) {
      throw new Error("--host requires --script-file.");
    }
    return undefined;
  }
  return readCliTextFile(room, ctx, "--script-file", scriptFile, hostOverride);
}

async function readCliTextFile(
  room: Pick<RoomPluginApi, "sdk">,
  ctx: Pick<PluginCliContext, "cwd" | "threadId">,
  flagName: string,
  file: string,
  hostOverride: string | undefined,
): Promise<ScriptFileSource & { sizeBytes: number }> {
  let path: string;
  if (isAbsolute(file)) {
    path = file;
  } else {
    if (ctx.cwd === undefined || !isAbsolute(ctx.cwd)) {
      throw new Error(
        `Relative ${flagName} paths need the invoking CLI cwd; pass an absolute path.`,
      );
    }
    path = resolve(ctx.cwd, file);
  }
  let hostId: string | undefined;
  let rootPath: string | undefined;
  // A Manual or Auto thread reads only inside its own folder, on its own machine (#2096).
  const ceiling = await callerCeiling(room, ctx);
  if (ceiling === undefined) {
    hostId = await resolveScriptFileHostId(room, ctx, hostOverride);
  } else {
    const own = threadEnvironmentHostSchema.parse(
      await room.sdk.threads.get({ threadId: ctx.threadId!, include: "environment" }),
    ).environment;
    const asked = hostOverride === undefined || !own ? undefined : await resolveScriptFileHostId(room, ctx, hostOverride);
    if (!own?.path || (asked !== undefined && asked !== own.hostId)) {
      throw new Error(
        `This thread runs in ${MODE_LABELS[ceiling]}, so ${flagName} must be a file in its own folder on its own machine. Ask the user to read it, or to switch this thread to Full Access.`,
      );
    }
    hostId = own.hostId;
    // The daemon refuses a symlinked root, so pass the real folder. Only this computer's path can be resolved here:
    // another machine gets the stored path, and its daemon refuses a symlinked one.
    const local = (await room.sdk.system.config().catch(() => null))?.primaryHostId === own.hostId;
    rootPath = local ? await realpath(own.path).catch(() => own.path!) : own.path;
  }
  // Every caller reads before it writes, so a failed or timed-out read never saved anything (#1653).
  const read = await room.sdk.files
    .read({ ...(hostId !== undefined ? { hostId } : {}), path, ...(rootPath !== undefined ? { rootPath } : {}) })
    .catch((error: unknown) => {
      throw new Error(
        `Could not read ${flagName} on ${hostId === undefined ? "this Cloudroom's machine" : `host ${hostId}`}, so nothing was saved and a retry is safe: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  if (read.contentEncoding !== "utf8") {
    throw new Error(`${flagName} is not UTF-8 text: ${path}`);
  }
  return { path, hostId, content: read.content, sizeBytes: read.sizeBytes };
}

// Multiline prompts survive Windows' room-cli.cmd only through a file (#974).
async function applyPromptFile(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "cwd" | "threadId">,
): Promise<void> {
  if (!args.flags.has("prompt-file")) return;
  if (args.flags.has("prompt")) {
    throw new Error("Choose only one of --prompt and --prompt-file.");
  }
  const file = requireFlag(args, "prompt-file");
  const { content, sizeBytes } = await readCliTextFile(room, ctx, "--prompt-file", file, undefined);
  if (sizeBytes > 1024 * 1024) throw new Error("--prompt-file is larger than 1 MB.");
  args.flags.set("prompt", content.replace(/^\uFEFF/u, ""));
}

type BuiltExecution = {
  execution: ResolvedCreateAutomationInput["execution"];
  scriptSource?: ScriptFileSource;
};

type ScriptExecution = Extract<
  AutomationResponse["execution"],
  { mode: "script" }
>;

async function buildExecution(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "cwd" | "threadId">,
  current?: ScriptExecution,
  ceiling?: PermissionMode,
  resolved?: AgentEnvironment,
): Promise<BuiltExecution> {
  const prompt = flag(args, "prompt");
  const script = optionalFlag(args, "script");
  const scriptFile = optionalFlag(args, "script-file");
  const hasAgent = prompt !== undefined;
  const hasScript = script !== undefined || scriptFile !== undefined;
  if (hasAgent && hasScript) {
    throw new Error(
      "Provide either agent flags (--prompt) or script flags (--script/--script-file), not both.",
    );
  }
  if (
    hasAgent &&
    (args.flags.has("interpreter") ||
      args.flags.has("timeout") ||
      args.flags.has("env-json"))
  ) {
    throw new Error(
      "Agent loops do not accept --interpreter, --timeout, or --env-json.",
    );
  }
  if (!hasAgent && !hasScript && current === undefined) {
    throw new Error(
      "Provide an execution mode: agent (--prompt --provider --model) or script (--script-file <path> or --script <inline>).",
    );
  }
  if (hasAgent) {
    const agents = parseAgents(args);
    const provider = agents?.[0]?.providerId ?? flag(args, "provider");
    const model = agents?.[0]?.model ?? flag(args, "model");
    if (!provider || !model) {
      throw new Error(
        "Agent loops require --provider and --model (or --agent) alongside --prompt.",
      );
    }
    validateAgentTargetOptions(args);
    const environment =
      resolved ?? (await buildAgentEnvironment(room, args, ctx));
    const targetThreadId = flag(args, "target-thread");
    const reasoning = flag(args, "reasoning");
    const serviceTier = flag(args, "service-tier");
    const parsedServiceTier =
      serviceTier === undefined ? undefined : parseServiceTier(serviceTier);
    const controls = parseLoopControls(args);
    return {
      execution: {
        mode: "agent",
        prompt,
        providerId: provider,
        model: agents
          ? model
          : await preferCallerModel(room, ctx, model, () => provider),
        reasoningLevel:
          agents?.[0]?.reasoningLevel ??
          (reasoning === undefined ? "medium" : parseReasoningLevel(reasoning)),
        ...(agents && agents.length > 1 ? { agents } : {}),
        ...(parsedServiceTier === null || parsedServiceTier === undefined
          ? {}
          : { serviceTier: parsedServiceTier }),
        permissionMode: await resolvePermissionMode(
          room,
          provider,
          parsePermissionMode(flag(args, "permission-mode")),
          providerRoutingForEnvironment(environment),
          ceiling,
        ),
        environment,
        ...(targetThreadId ? { targetThreadId } : {}),
        ...(controls.pinModel ? { pinModel: true as const } : {}),
        ...(controls.singlePin ? { singlePin: true as const } : {}),
        ...(controls.fallback === false ? { fallback: false as const } : {}),
        ...(controls.ifChanged ? { ifChanged: controls.ifChanged } : {}),
        ...(controls.backoff ? { backoff: controls.backoff } : {}),
      },
    };
  }
  if (
    args.flags.has("agent") ||
    args.flags.has("provider") ||
    args.flags.has("model") ||
    args.flags.has("reasoning") ||
    args.flags.has("service-tier") ||
    args.flags.has("permission-mode") ||
    args.flags.has("target-thread") ||
    args.flags.has("environment") ||
    args.flags.has("new-environment") ||
    args.flags.has("base-branch") ||
    args.flags.has("if-changed") ||
    args.flags.has("no-if-changed") ||
    args.flags.has("backoff") ||
    args.flags.has("max-interval") ||
    args.flags.has("no-backoff") ||
    args.flags.has("pin-model") ||
    args.flags.has("single-pin") ||
    args.flags.has("no-single-pin") ||
    args.flags.has("fallback")
  ) {
    throw new Error("Script loops do not accept agent execution flags.");
  }
  if (script !== undefined && scriptFile !== undefined) {
    throw new Error("Provide exactly one of --script or --script-file.");
  }
  const explicitInterpreter = parseScriptInterpreter(
    optionalFlag(args, "interpreter"),
  );
  const timeoutMs = parseTimeoutMs(optionalFlag(args, "timeout"));
  const env = parseScriptEnv(optionalFlag(args, "env-json")) ?? current?.env;
  const scriptSource = await loadScriptFileSource(room, args, ctx);
  const content = scriptSource ? scriptSource.content : script;
  if (
    (content === undefined && current === undefined) ||
    (content !== undefined && content.length === 0)
  ) {
    throw new Error("Missing script content.");
  }
  const interpreter =
    explicitInterpreter ??
    current?.interpreter ??
    (scriptSource ? interpreterForPath(scriptSource.path) : undefined);
  return {
    execution: {
      mode: "script",
      ...(content !== undefined
        ? {
            script: content,
            // Only the extension is read back; keep the path's tail within the server's limit (#5447).
            ...(scriptSource ? { scriptFile: scriptSource.path.slice(-AUTOMATION_SCRIPT_FILE_MAX_LENGTH) } : {}),
          }
        : current?.scriptFile !== undefined
          ? { scriptFile: current.scriptFile }
          : {}),
      ...(interpreter ? { interpreter } : {}),
      timeoutMs:
        timeoutMs ?? current?.timeoutMs ?? AUTOMATION_SCRIPT_TIMEOUT_DEFAULT_MS,
      ...(env ? { env } : {}),
    },
    ...(scriptSource ? { scriptSource } : {}),
  };
}

const SCRIPT_EXECUTION_FLAG_NAMES = [
  "script",
  "script-file",
  "interpreter",
  "timeout",
  "env-json",
] as const;

async function buildAgentExecutionUpdate(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "threadId">,
  savedProviderId: () => string | undefined,
): Promise<AgentExecutionUpdate | undefined> {
  const agentOptionNames = [
    "prompt",
    "agent",
    "provider",
    "model",
    "reasoning",
    "service-tier",
    "permission-mode",
    "target-thread",
    "environment",
    "new-environment",
    "base-branch",
    "if-changed",
    "no-if-changed",
    "backoff",
    "max-interval",
    "no-backoff",
    "pin-model",
    "no-pin-model",
    "single-pin",
    "no-single-pin",
    "fallback",
  ] as const;
  if (!agentOptionNames.some((name) => args.flags.has(name))) return undefined;

  validateAgentTargetOptions(args);
  const update: AgentExecutionUpdate = {};
  const controls = parseLoopControls(args);
  if (controls.ifChanged !== undefined) update.ifChanged = controls.ifChanged;
  if (controls.backoff !== undefined) update.backoff = controls.backoff;
  if (controls.pinModel !== undefined) update.pinModel = controls.pinModel;
  if (controls.singlePin !== undefined) update.singlePin = controls.singlePin;
  if (controls.fallback !== undefined) update.fallback = controls.fallback;
  const agents = parseAgents(args);
  if (agents) update.agents = agents;
  if (args.flags.has("prompt")) update.prompt = requireFlag(args, "prompt");
  if (args.flags.has("provider")) {
    update.providerId = requireFlag(args, "provider");
  }
  if (args.flags.has("model")) {
    update.model = await preferCallerModel(
      room,
      ctx,
      requireFlag(args, "model"),
      () => update.providerId ?? savedProviderId(),
    );
  }
  if (args.flags.has("reasoning")) {
    update.reasoningLevel = parseReasoningLevel(requireFlag(args, "reasoning"));
  }
  if (args.flags.has("service-tier")) {
    update.serviceTier = parseServiceTier(requireFlag(args, "service-tier"));
  }
  if (args.flags.has("permission-mode")) {
    update.permissionMode = parsePermissionMode(
      requireFlag(args, "permission-mode"),
    );
  }
  if (args.flags.has("target-thread")) {
    update.target = {
      type: "target-thread",
      threadId: requireFlag(args, "target-thread"),
    };
  } else if (
    args.flags.has("environment") ||
    args.flags.has("new-environment")
  ) {
    update.target = {
      type: "environment",
      environment: await buildAgentEnvironment(room, args, ctx),
    };
  }
  return update;
}

async function buildUpdateRequest(
  room: Pick<RoomPluginApi, "sdk">,
  service: Pick<AutomationService, "list">,
  args: ParsedArgs,
  ctx: Pick<PluginCliContext, "cwd" | "threadId">,
): Promise<{
  request: UpdateAutomationInput;
  scriptSource?: ScriptFileSource;
}> {
  const projectId = requireFlag(args, "project");
  const automationId = args.positionals[0];
  if (!automationId) throw new Error("Missing automationId.");
  const request: UpdateAutomationInput = { projectId, automationId };
  const name = flag(args, "name");
  if (name !== undefined) request.name = name;
  Object.assign(request, parsePriority(args));
  if (
    flag(args, "cron") !== undefined ||
    flag(args, "every") !== undefined ||
    flag(args, "timezone") !== undefined ||
    flag(args, "at") !== undefined ||
    flag(args, "in") !== undefined
  ) {
    const loop = service
      .list({ projectId })
      .find(({ id }) => id === automationId);
    const saved = loop && "trigger" in loop ? loop : undefined;
    request.trigger = buildTrigger(
      args,
      saved?.trigger.triggerType === "schedule"
        ? {
            cron: saved.trigger.cron,
            timezone: saved.myTime ? MY_TIME : saved.trigger.timezone,
          }
        : undefined,
    );
  }
  let scriptSource: ScriptFileSource | undefined;
  const hasScriptFlag = SCRIPT_EXECUTION_FLAG_NAMES.some((name) =>
    args.flags.has(name),
  );
  const hasAgentExecution =
    args.flags.has("prompt") &&
    args.flags.has("provider") &&
    args.flags.has("model");
  const current =
    hasScriptFlag || hasAgentExecution
      ? service.list({ projectId }).find(({ id }) => id === automationId)
      : undefined;
  if ((hasScriptFlag || hasAgentExecution) && current === undefined) {
    throw new Error("Loop not found");
  }
  const currentExecution =
    current !== undefined && "execution" in current
      ? current.execution
      : undefined;
  if (
    hasScriptFlag ||
    (hasAgentExecution && currentExecution?.mode !== "agent")
  ) {
    const built = await buildExecution(
      room,
      args,
      ctx,
      currentExecution?.mode === "script" ? currentExecution : undefined,
    );
    request.execution = built.execution;
    scriptSource = built.scriptSource;
  } else {
    const agentUpdate = await buildAgentExecutionUpdate(room, args, ctx, () => {
      const saved = service
        .list({ projectId })
        .find(({ id }) => id === automationId);
      return saved && "execution" in saved && saved.execution.mode === "agent"
        ? saved.execution.providerId
        : undefined;
    });
    if (agentUpdate !== undefined) {
      request.agent = agentUpdate;
    }
  }
  if (
    request.name === undefined &&
    request.priority === undefined &&
    request.trigger === undefined &&
    request.execution === undefined &&
    request.agent === undefined
  ) {
    throw new Error(
      "No changes requested. Provide --name, --priority, schedule flags, or agent or script execution flags.",
    );
  }
  return { request, ...(scriptSource ? { scriptSource } : {}) };
}

function formatTimestamp(value: number | null): string {
  return value === null ? "-" : new Date(value).toLocaleString();
}

function formatIntervalShort(seconds: number): string {
  if (seconds % 3_600 === 0) return `every ${seconds / 3_600}h`;
  if (seconds % 60 === 0) return `every ${seconds / 60}m`;
  return `every ${seconds}s`;
}

const cronText = (
  { cron, timezone }: { cron: string | null; timezone: string },
  mine?: boolean,
) => `${cron} (${mine ? `my time, ${timezone}` : timezone})`;

function formatAutomationTrigger(automation: AutomationResponse): string {
  if (automation.trigger.triggerType === "webhook") return "on webhook";
  if (automation.trigger.triggerType === "once") {
    return `once at ${formatTimestamp(automation.trigger.runAt)}`;
  }
  if (automation.trigger.triggerType === "interval") {
    return formatIntervalShort(automation.trigger.intervalSeconds);
  }
  return cronText(automation.trigger, automation.myTime);
}

type PrintableAutomation =
  | AutomationResponse
  | Extract<AutomationReadProblem, { problem: "missing-agent-prompt" }>;

function formatNextRun({ trigger, nextRunAt }: PrintableAutomation): string {
  if (trigger.triggerType !== "schedule" || nextRunAt === null) {
    return formatTimestamp(nextRunAt);
  }
  try {
    return new Date(nextRunAt).toLocaleString(undefined, {
      timeZone: trigger.timezone,
      timeZoneName: "short",
    });
  } catch (error) {
    // A stored timezone this runtime doesn't support mustn't break the whole list.
    if (!(error instanceof RangeError)) throw error;
    return formatTimestamp(nextRunAt);
  }
}

function printAutomation(
  automation: PrintableAutomation,
  status?: string,
): string {
  const lines = [
    "",
    `  ID:        ${automation.id}`,
    `  Name:      ${automation.name}`,
    ...(status === undefined ? [] : [`  Status:    ${status}`]),
    `  Enabled:   ${automation.enabled ? "yes" : "no"}`,
    `  Priority:  P${automation.priority}`,
    `  Mode:      ${automation.execution.mode}`,
    `  Schedule:  ${formatAutomationTrigger(automation)}`,
    `  Next run:  ${formatNextRun(automation)}`,
    ...(automation.waitingReason
      ? [`  Waiting:   ${automation.waitingReason}`]
      : []),
    `  Last run:  ${formatTimestamp(automation.lastRunAt)}`,
    `  Runs:      ${automation.runCount}`,
    `  Origin:    ${automation.origin}`,
  ];
  if (automation.execution.mode === "script") {
    const scriptSummary =
      automation.execution.script !== undefined
        ? `stored (${automation.execution.script.split(/\r?\n/u).length} lines)`
        : "stored";
    lines.push(
      `  Script:    ${scriptSummary}`,
      `  Interpreter: ${automation.execution.interpreter ?? "default"}`,
      `  Timeout:   ${automation.execution.timeoutMs} ms`,
      `  Env:       ${Object.keys(automation.execution.env ?? {}).join(", ") || "-"}`,
    );
  }
  if (automation.execution.mode === "agent" && automation.execution.agents) {
    lines.push(
      `  Agents:    ${automation.execution.agents.map((agent) => `${agent.providerId} · ${agent.model}${agent.reasoningLevel ? ` · ${agent.reasoningLevel}` : ""}`).join("  ⇄  ")} (take turns, one per run)`,
    );
  }
  if (automation.execution.mode === "agent") {
    lines.push(
      `  Provider:  ${automation.execution.providerId}`,
      `  Model:     ${automation.execution.model}${automation.execution.pinModel ? " (pinned)" : ""}`,
      `  Reasoning: ${automation.execution.reasoningLevel}`,
      `  Tier:      ${automation.execution.serviceTier ?? "-"}`,
      automation.execution.targetThreadId !== undefined
        ? "  Permission: set on the target thread"
        : `  Permission: ${automation.execution.permissionMode}`,
      `  Target:    ${automation.execution.targetThreadId ?? "new thread each run"}`,
    );
    if (automation.execution.singlePin) lines.push("  Single pin: latest run only (--single-pin)");
    if (automation.execution.fallback === false) lines.push("  At a limit: waits (--fallback off)");
    if (automation.execution.ifChanged) {
      lines.push(
        `  If changed: ${automation.execution.ifChanged.branch ?? "default branch"}`,
      );
    }
    if (automation.execution.backoff) {
      lines.push(
        `  Backoff:   up to ${formatDurationShort(automation.execution.backoff.maxMs)}${automation.execution.backoff.streak ? ` (quiet streak: ${automation.execution.backoff.streak})` : ""}`,
      );
    }
  }
  if (automation.lastError) lines.push(`  Error:     ${automation.lastError}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

function refreshScriptFileCommand(
  automation: AutomationResponse,
  source: ScriptFileSource,
): string {
  if (automation.execution.mode !== "script") return "";
  const argv = [
    "room-cli",
    "loop",
    "update",
    automation.id,
    "--project",
    automation.projectId,
    "--script-file",
    source.path,
  ];
  if (source.hostId !== undefined) argv.push("--host", source.hostId);
  if (automation.execution.interpreter !== undefined) {
    argv.push("--interpreter", automation.execution.interpreter);
  }
  return argv.map(shellQuote).join(" ");
}

function printScriptFileSnapshotNote(
  automation: AutomationResponse,
  source: ScriptFileSource | undefined,
): string {
  if (source === undefined || automation.execution.mode !== "script") {
    return "";
  }
  return [
    `Copied ${source.path}${source.hostId !== undefined ? ` (host ${source.hostId})` : ""} into this loop.`,
    "The loop runs this stored snapshot.",
    "Edits to the source file do not apply until you run:",
    `  ${refreshScriptFileCommand(automation, source)}`,
    "",
  ].join("\n");
}

function table(head: string[], rows: string[][]): string {
  const widths = head.map((label, index) =>
    Math.max(label.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const format = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  return ["", format(head), ...rows.map(format), ""].join("\n") + "\n";
}

function printAutomationProblem(automation: AutomationReadProblem): string {
  if (automation.problem === "missing-agent-prompt") {
    return printAutomation(automation, "Prompt required");
  }
  return (
    [
      "",
      `  ID:        ${automation.id}`,
      `  Name:      ${automation.name}`,
      "  Status:    Invalid data",
      "",
    ].join("\n") + "\n"
  );
}

function printAutomationTable(automations: AutomationReadResult[]): string {
  return table(
    ["ID", "Name", "P", "Status", "On", "Schedule", "Next run", "Runs", "Origin"],
    automations.map((automation) =>
      "problem" in automation
        ? automation.problem === "missing-agent-prompt"
          ? [
              automation.id,
              automation.name,
              `P${automation.priority}`,
              "Prompt required",
              automation.enabled ? "yes" : "no",
              formatAutomationTrigger(automation),
              formatNextRun(automation),
              String(automation.runCount),
              automation.origin,
            ]
          : [
              automation.id,
              automation.name,
              "-",
              "Invalid data",
              "-",
              "-",
              "-",
              "-",
              "-",
            ]
        : [
            automation.id,
            automation.name,
            `P${automation.priority}`,
            automation.waitingReason
              ? `Waiting: ${automation.waitingReason}`
              : "-",
            automation.enabled ? "yes" : "no",
            formatAutomationTrigger(automation),
            formatNextRun(automation),
            String(automation.runCount),
            automation.origin,
          ],
    ),
  );
}

function printRunTable(runs: AutomationRunResponse[]): string {
  return table(
    ["ID", "Status", "Started", "Thread/Exit", "Detail"],
    runs.map((run) => [
      run.id,
      run.status,
      formatTimestamp(run.startedAt),
      run.threadId ?? (run.exitCode === null ? "-" : `exit ${run.exitCode}`),
      run.skipReason ?? run.error ?? "-",
    ]),
  );
}

function helpText(): string {
  return `Loop commands (room-cli automation is the same command)

room-cli loop list --project <id> [--active] [--limit <count>] [--offset <n>]   Also lists the Cloud loops whose thread is in that project; --active leaves out paused and finished ones
room-cli loop create --project <id> --name <name> (--cron <expr> [--timezone <tz>] | --every <duration> | --at <datetime> | --in <duration> | --webhook) (--prompt <text> (--provider <id> --model <model> [--reasoning <level>] | --agent <provider,model[,level]>...) [--pin-model] [--single-pin] [--service-tier default|fast] [--permission-mode accept-edits|auto|full] | --script <inline> | --script-file <path> [--host <name-or-id>]) [--priority 1-4]
room-cli wake <when> "<prompt>"            Not a loop: a timer or reminder that wakes this thread once, in 5m/2h/24h or at a time (see room-cli wake --help)
room-cli loop create --template <id> --project <id> [--cloud|--local] [any flag above]   Uses a connected agent. Scheduled templates run immediately, then on schedule.
room-cli loop templates                    Ready-made loops, with their priority, schedule, and agent
room-cli loop show <loopId> --project <id>
room-cli loop update <loopId> --project <id> [--name <name>] [--priority 1-4] [schedule flags] [--prompt <text>] [--provider <id>] [--model <model>] [--reasoning <level>] [--agent <provider,model[,level]>...] [--pin-model|--no-pin-model] [--single-pin|--no-single-pin] [--fallback on|off] [--service-tier default|fast|none] [--permission-mode accept-edits|auto|full] [--target-thread <id> | --environment <id-or-path> | --new-environment worktree] [--script <inline> | --script-file <path>] [--interpreter <name>] [--timeout <duration>] [--env-json <json>] (omitted settings are kept; switching between agent and script replaces them)
room-cli loop pause <loopId> --project <id>
room-cli loop resume <loopId> --project <id>
room-cli loop run <loopId> --project <id> [--idempotency-key <key>]
room-cli loop runs <loopId> --project <id> [--limit <count>] [--output <runId>]
room-cli loop delete <loopId> --project <id> --yes
room-cli loop hook <loopId> --project <id>   Replace a webhook loop's secret URL
room-cli loop review [--all]                List what loops did in the last 7 days (threads they started, script output, failures)
room-cli loop review mark <itemId...> [--undo]
room-cli loop report --outcome done|acted|needs-you|failed --confidence high|medium|low --reason TEXT [--action TEXT]... [--next 15m|24h]   Inside a loop run: record what it did and why (optional --next overrides only the next run on scheduled loops)
room-cli loop scan-progress --data JSON   Inside a Workflow or Cyber scan: save its progress for the progress card
room-cli loop settings [--stop-at-limit on|off] [--fallback on|off] [--agent <provider,model[,level]>...] [--refusal-fallback off|uncensored|gemini]   At its agent's plan limit, a loop runs on the first connected, free one of these agents until the reset, or waits with --fallback off (both on by default); --refusal-fallback opts into rerunning on a Jev-confirmed soft refusal (off by default)

--prompt-file <path> reads --prompt from a UTF-8 file on create and update. Use it for multiline prompts on Windows.
A path --environment or --new-environment worktree runs on the calling thread's machine; --host <name-or-id> picks another.
Without --timezone, a new --cron loop runs on your time zone (room-cli settings general timeZone) and moves with it.
--timezone Europe/Warsaw keeps a loop there; on update, --timezone mine makes it follow you.
Priority is P1 (essential) to P4 (niche); loops start at P3, or at their template's or its other copies'.
Cloud loops run on Cloudroom's servers, even while this Mac is off: every minute with a script, else at most every
15 minutes. A --cron run starts a fresh Cloud thread in its own sandbox from that thread's project and agent;
--same-thread re-prompts the thread instead.
A one-time --at/--in run re-prompts the thread; --new-thread gives it a fresh one.
A fresh-thread Cloud loop runs the agent --provider, --model, and --reasoning pick; update changes it. A loop runs the newest model of its family (Astra, Opus, Neon) its harness lists, and --model takes the family name alone (astra); --pin-model keeps the exact one. Repeat --agent (2-8 times) instead for agents that take turns, one per run in order; one that can't run is skipped for the next, and one --agent ends the turns.
A --script/--script-file runs first (60 s), in the loop's own sandbox with fresh threads, else in the thread's:
no output skips the run (exit 0 or 1; other exit codes fail it, 3 in a row pause it), output is added to the prompt.
A --webhook loop, Local or Cloud, runs when its secret URL gets a POST: create prints the URL once, and each run gets
the requests that arrived as data. Cloud runs start within seconds; this Mac checks for Local ones about once a minute,
and they wait while it is off. A Local webhook loop made here starts paused: a person turns it on in Loops.
A URL takes up to 64 KB a request, but a Cloud run reads only up to its first 16 KB, less with a long prompt: send bigger reports as a link or in parts.
room-cli loop create --cloud --project <id> --name <name> --prompt <text> (--cron <expr> [--timezone <tz>] | --at <datetime> | --in <duration> | --webhook) [--new-thread | --same-thread] [--script <inline> | --script-file <path>] [--if-changed [branch]] [--backoff [--max-interval 24h]] [--single-pin] [--provider <id>] [--model <model>] [--reasoning <level>] [--agent <provider,model[,level]>...] [--pin-model] [--priority 1-4] [--secrets <KEY,.env|none|all>] [--allow-mac | --no-allow-mac]
room-cli loop create --cloud --project <id> --name <name> --cron <expr> [--timezone <tz>] --script-file <path> --jev <questions.json> (--act-file <path> | --act <inline>) [--secrets ...] [--allow-mac | --no-allow-mac]
A Jev loop runs no agent (paid plans; a few Cloud Credits per thousand items). Its script prints items, one per line,
JSON objects best. Jev, a fast decision model, answers the --jev questions for each item: {"id": {"type": "noul" |
"choice" | "score", "instructions": "...", "criteria": ...}}. The --act script then gets a JSON file path as $1:
[{"item": ..., "answers": {"id": {"noul": 0.94} | {"choice": "x", "probabilities": {...}} | {"score": 1.2, ...}}}],
and acts in code; each line it prints is saved as an action of the run. Up to 50 items a run, 60 s per script. Make
both scripts safe to run twice: print only items not yet handled. loop update takes --jev, --act and --act-file too.
--secrets picks the only API keys (Settings → Cloud environment) a fresh-thread Cloud loop's runs and script get, plus
.env for the project's .env files: pick just what it needs, like --secrets SENTRY_TOKEN,.env, or none. Without it, all.
Mac access (room-cli mac) is separate: pass --allow-mac or --no-allow-mac (defaults to off when secrets are picked, on
when all). Changing --secrets does not change Mac access. A Cloud thread without Mac access can't enable it on a loop.
A loop uses one computer for them, the one it was made on. --this-computer moves it to this one.
A Cloud loop belongs to its project: it saves the project's GitHub repo, .env files and agent, and needs no thread.
Use --thread <cloudThreadId> --same-thread instead for a loop that re-prompts one Cloud thread.
room-cli loop list --cloud [--thread <cloudThreadId>] [--active]   All Cloud loops, in every project
room-cli loop show|pause|resume|run|hook <cloudLoopId> [--cloud]   Full UUID or unique 8+ char prefix
room-cli loop runs <cloudLoopId> [--limit <count>]   What each run did, from its loop report
room-cli loop update <cloudLoopId> [--name <name>] [--priority 1-4] [--prompt <text>] [schedule flags] [--script <inline> | --script-file <path> | --no-script] [--if-changed [branch] | --no-if-changed] [--backoff [--max-interval 24h] | --no-backoff] [--provider <id>] [--model <model>] [--reasoning <level>] [--agent <provider,model[,level]>...] [--pin-model|--no-pin-model] [--fallback on|off] [--secrets <KEY,.env|none|all>] [--allow-mac | --no-allow-mac] [--this-computer]
  (--target-thread, --environment, and --new-environment are Local only: a Cloud loop can't move)
room-cli loop delete <cloudLoopId> --yes
`;
}

// Cloud automations (ADR 0212) live on the website, so the Mac can be off. Their IDs are UUIDs; local ones start with auto_.
const CLOUD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const CLOUD_ID_PREFIX = /^[0-9a-f]{8}(?:-[0-9a-f]+)*-?$/i;
const CLOUD_ID_COMMANDS = new Set(["show", "update", "pause", "resume", "run", "hook", "delete", "runs"]);
type Cloud = Pick<RoomPluginApi, "sdk">["sdk"]["cloudroom"];
type CloudAutomation = NonNullable<Awaited<ReturnType<Cloud["automations"]>>["automation"]>;

function isCloudCommand(args: ParsedArgs): boolean {
  const first = args.positionals[0] ?? "";
  const cloud =
    boolFlag(args, "cloud") ||
    CLOUD_ID.test(first) ||
    (CLOUD_ID_COMMANDS.has(args.command) && CLOUD_ID_PREFIX.test(first));
  // Never a Local loop that quietly drops them.
  if (!cloud && JEV_FLAGS.some((name) => args.flags.has(name))) throw new Error("Jev loops are Cloud loops. Add --cloud, or give a Cloud loop's ID.");
  return cloud;
}
const JEV_FLAGS = ["jev", "act", "act-file"];

/** `update`: what the flags leave out stays as saved on the website. */
function cloudSchedule(args: ParsedArgs, update = false): { cron?: string | null; timezone?: string; run_at?: string | null } | null {
  if (args.flags.has("every")) {
    throw new Error("--every is only supported on Local loops for now. Use --cron for Cloud loops.");
  }
  const timezone = flag(args, "timezone");
  if (!["cron", "at", "in"].some((name) => args.flags.has(name))) return update && timezone !== undefined ? { timezone } : null;
  const trigger = buildTrigger(args);
  if (trigger.triggerType === "webhook") throw new Error("A webhook loop has no schedule.");
  if (trigger.triggerType === "interval") {
    throw new Error("--every is only supported on Local loops for now. Use --cron for Cloud loops.");
  }
  return trigger.triggerType === "schedule"
    ? { cron: trigger.cron, ...(update && timezone === undefined ? {} : { timezone: trigger.timezone }), run_at: null }
    : { cron: null, run_at: new Date(trigger.runAt).toISOString() };
}

type CloudLoopRun = NonNullable<Awaited<ReturnType<Cloud["automations"]>>["history"]>[number];

function printCloudRuns(runs: CloudLoopRun[]): string {
  return table(
    ["Started", "Outcome", "Thread", "Reason"],
    runs.map((run) => [
      formatTimestamp(Date.parse(run.started_at)),
      run.outcome === null
        ? run.ended_at === null
          ? "running or unreported"
          : "-"
        : `${run.outcome}${run.confidence ? ` (${run.confidence})` : ""}`,
      run.thread_id ?? "-",
      `${run.reason ?? "-"}${run.actions?.length ? ` [${run.actions.join("; ")}]` : ""}`,
    ]),
  );
}

const cloudAgentText = (agent: NonNullable<CloudAutomation["agent"]>) => `${agent.provider} · ${agent.model ?? "default model"}${agent.reasoning ? ` · ${agent.reasoning}` : ""}`;

function printCloudAutomation(a: CloudAutomation): string {
  const webhook = !a.cron && !a.run_at;
  const schedule = a.cron ? cronText(a, a.my_time) : webhook ? "on webhook" : `once at ${a.run_at}`;
  const state = !a.enabled ? "paused" : webhook ? (a.next_run_at ? "running its webhooks" : "waiting for a webhook") : `next run ${a.next_run_at ?? "within a minute"}`;
  const mode = a.jev_action ? "Jev decides, no agent · script + action script" : `${a.new_thread ? "new thread per run" : "re-prompts"}${a.script ? " · script" : ""}`;
  const agent = a.agents?.length ? `\n  Agents (take turns, next: run ${a.runs % a.agents.length + 1}): ${a.agents.map(cloudAgentText).join("  ⇄  ")}` : a.jev_action ? "" : a.agent ? `\n  Agent: ${cloudAgentText(a.agent)}` : "";
  const secrets = a.new_thread && a.secrets !== undefined ? `\n  Secrets: ${a.secrets === null ? "all API keys and .env files" : a.secrets.join(", ") || "none"}` : "";
  const mac = a.new_thread && typeof a.allow_mac === "boolean" ? `\n  Mac access: ${a.environment_id ? "off (named environment)" : a.allow_mac ? `allowed${a.computer?.name ? ` on ${a.computer.name}` : ""}` : "off"}` : "";
  const env = a.environment_id ? `\n  Environment: ${a.environment_id}` : "";
  const controls = [
    ...(a.if_changed ? [`if-changed: ${a.if_changed === true ? "default branch" : a.if_changed}`] : []),
    ...(a.backoff ? [`backoff: up to ${formatDurationShort(a.backoff.max_ms)}${a.backoff.streak ? ` (streak ${a.backoff.streak})` : ""}`] : []),
    ...(a.pin_model ? ["pinned model"] : []),
    ...(a.single_pin ? ["single pin"] : []),
    ...(a.fallback?.off ? ["fallback off"] : []),
  ];
  const controlLine = controls.length ? `\n  Controls: ${controls.join(" · ")}` : "";
  return `${a.id}  ${a.name}  P${a.priority ?? DEFAULT_LOOP_PRIORITY}\n  ${a.thread_id.startsWith("proj_") ? "Project" : "Cloud thread"} ${a.thread_id} · ${mode} · ${schedule} · ${state} · ${a.runs} runs${agent}${secrets}${mac}${env}${controlLine}${a.last_error ? `\n  Last error: ${a.last_error}` : ""}\n${a.url ? webhookNote(a.url) : ""}`;
}

// Slow but healthy website answers keep their loops, and with a page's 2 s sign-in check it stays well under Connect's 30 s.
const CLOUD_LIST_TIMEOUT_MS = 20_000;

async function projectCloudAutomations(
  room: Pick<RoomPluginApi, "sdk">,
  projectId: string,
  wakes: boolean,
  strict = false,
  signal?: AbortSignal,
  active = false,
): Promise<CloudAutomation[]> {
  const { automations: all = [] } = await room.sdk.cloudroom.automations({
    action: "list",
  });
  // loop list already answered without Cloud loops, so a late answer starts no thread lookups.
  signal?.throwIfAborted();
  // --active drops paused and finished loops first, so their threads aren't looked up and can't fail a page (#3644).
  const automations = all.filter((a) => (a.kind === "wake") === wakes && (!active || a.enabled));
  // A project loop's home is its project, the website's isProjectHome: another project's is no thread to look up (#3644).
  const threadIds = [
    ...new Set(
      automations
        .filter(
          (a) =>
            a.thread_id !== projectId &&
            !/^proj_[a-z0-9]{4,40}$/.test(a.thread_id),
        )
        .map((a) => a.thread_id),
    ),
  ];
  const projects = new Map(await Promise.all(threadIds.map(async (threadId) => {
    const thread = await room.sdk.threads.get({ threadId }).catch((error: unknown) => {
      // A thread this computer doesn't know isn't in the project. Paged and JSON lists fail on any other error.
      if (strict && (error as { status?: unknown } | null)?.status !== 404) throw error;
      return null;
    });
    return [threadId, thread && "projectId" in thread ? thread.projectId : null] as const;
  })));
  return automations.filter((a) => a.thread_id === projectId || projects.get(a.thread_id) === projectId);
}

/** `loop list --project`: Local loops, newest first, then the project's Cloud loops. --limit and --offset page through
 *  them, and a page too big for one CLI reply fails with the biggest --limit that fits at that offset (#2857).
 *  --active keeps, before paging, only the loops the Loops panel shows as active (#3644): on, or a one-time loop running
 *  now (a Local one turns off as its run starts; a Cloud one stays on until it ends), or one that can't be read and
 *  needs fixing. Finished wakes drop out. */
async function runListCommand(
  room: Pick<RoomPluginApi, "sdk">,
  service: Pick<AutomationService, "list">,
  args: ParsedArgs,
  jsonError: boolean,
  wakes: boolean,
): Promise<PluginCliResult> {
  const projectId = requireFlag(args, "project");
  const active = boolFlag(args, "active");
  const json = boolFlag(args, "json");
  const offset = Number(flag(args, "offset") ?? 0);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("--offset must be 0 or a positive integer.");
  }
  const end = offset + parseLimit(args, Infinity);
  const result = service
    .list({ projectId, wakes })
    .filter(
      (loop) =>
        !active ||
        "problem" in loop ||
        matchesAutomationStatusFilters(loop, ["active"]),
    );
  const paged = args.flags.has("limit") || args.flags.has("offset");
  const strict = paged || json;
  const needsCloud = end > result.length;
  // Local loops come first, so a page filled by them needs no Cloud list or thread lookups (#3644).
  let cloud: { automations: CloudAutomation[]; error: string } = {
    automations: [],
    error: "",
  };
  if (needsCloud) {
    // Connect drops an answer after 30 s, so a stalled website must not hide the Local loops behind a 504 (#3506).
    // A late lookup ends at the server's own website limit; its answer is dropped.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new AbortController();
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(
          `the Cloud loop lookup took over ${CLOUD_LIST_TIMEOUT_MS / 1000} seconds`,
        );
        timeout.abort(error);
        reject(error);
      }, CLOUD_LIST_TIMEOUT_MS);
    });
    cloud = await Promise.race([
      projectCloudAutomations(room, projectId, wakes, strict, timeout.signal, active),
      late,
    ])
      .then(
        (automations) => ({ automations, error: "" }),
        (error: unknown) => ({
          automations: [],
          error: `Cloud loops unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
        }),
      )
      .finally(() => clearTimeout(timer));
  }
  // Same shape as the host's own output-limit error, which picks JSON only for a literal --json.
  const fail = (error: { code: string; message: string }): PluginCliResult =>
    jsonError ? { exitCode: 1, stdout: JSON.stringify({ error }) } : { exitCode: 1, stderr: error.message };
  // A partial JSON list or page looks complete to scripts. Signed out, the Local list is complete.
  if (cloud.error && needsCloud && strict && !(await signedOut(room.sdk))) {
    return fail({
      code: "cloud_loops_unavailable",
      message: paged ? `${cloud.error.trim()}. Retry this page.` : "Cloud loops unavailable. Retry the list.",
    });
  }
  const render = (stop: number): PluginCliResult => {
    const local = result.slice(offset, stop);
    const cloudPage = cloud.automations.slice(Math.max(0, offset - result.length), Math.max(0, stop - result.length));
    const text =
      (local.length === 0 ? "" : printAutomationTable(local)) +
      (cloudPage.length === 0 ? "" : `Cloud ${wakes ? "wake events" : "loops"}\n${cloudPage.map(printCloudAutomation).join("")}`);
    return {
      exitCode: 0,
      stdout:
        optionalJson(args, [...local, ...cloudPage.map((automation) => ({ ...automation, cloud: true }))]) ??
        (text || `No ${cloud.error ? "Local " : ""}${wakes ? "wake events waiting" : "loops found"}\n`),
      ...(cloud.error ? { stderr: cloud.error } : {}),
    };
  };
  // Counted like the host's output limit: stdout plus stderr, in UTF-8 bytes.
  const sizes = (page: PluginCliResult): [number, number] => [Buffer.byteLength(page.stdout ?? ""), Buffer.byteLength(page.stderr ?? "")];
  const fits = (page: PluginCliResult) => sizes(page)[0] + sizes(page)[1] <= PLUGIN_CLI_OUTPUT_MAX_BYTES;
  const page = render(end);
  // Even an empty page is too big (a huge Cloud warning): the host's own error says so.
  if (fits(page) || !fits(render(offset))) return page;
  let fit = 0;
  let over = Math.min(end, result.length + cloud.automations.length) - offset;
  while (over - fit > 1) {
    const mid = Math.floor((fit + over) / 2);
    if (fits(render(offset + mid))) fit = mid;
    else over = mid;
  }
  const [stdoutBytes, stderrBytes] = sizes(page);
  const totalBytes = stdoutBytes + stderrBytes;
  const big = result[offset] ?? cloud.automations[offset - result.length]!;
  const next =
    fit > 0
      ? `Page it: room-cli ${wakes ? "wake" : "loop"} list --project ${projectId}${active && !wakes ? " --active" : ""}${json ? " --json" : ""} --limit ${fit} --offset ${offset}, then go on from --offset ${offset + fit}.`
      : `Loop ${big.id} alone is too big for one page. Read it with room-cli loop show ${big.id}${offset < result.length ? ` --project ${projectId}` : ""}, then go on from --offset ${offset + 1}.`;
  const error: PluginCliOutputLimitError = {
    code: "plugin_cli_output_too_large",
    message: `The loop list is ${totalBytes} bytes, over the ${PLUGIN_CLI_OUTPUT_MAX_BYTES}-byte CLI limit. ${next}`,
    maxBytes: PLUGIN_CLI_OUTPUT_MAX_BYTES,
    stdoutBytes,
    stderrBytes,
    totalBytes,
  };
  return fail(error);
}

/** The agent a fresh-thread cloud loop runs, when --provider, --model, or --reasoning picks one, or the agents that take
 *  turns, from --agent. */
function cloudAgent(args: ParsedArgs): { harness?: string; model?: string; reasoning?: string; agents?: { harness: string; model: string; reasoning?: string }[] } {
  const agents = parseAgents(args);
  if (agents) return { agents: agents.map((agent) => ({ harness: agent.providerId, model: agent.model, ...(agent.reasoningLevel ? { reasoning: agent.reasoningLevel } : {}) })) };
  const harness = flag(args, "provider"), model = flag(args, "model"), reasoning = flag(args, "reasoning");
  return { ...(harness ? { harness } : {}), ...(model ? { model } : {}), ...(reasoning ? { reasoning: parseReasoningLevel(reasoning) } : {}) };
}

/** The API keys and .env files a fresh-thread cloud loop's runs get (ADR 0342): names and .env, none, or all. */
function cloudSecrets(args: ParsedArgs): { secrets?: string[] | null } {
  const value = flag(args, "secrets");
  if (value === undefined) return {};
  return { secrets: value === "all" ? null : value === "none" ? [] : value.split(",").map((name) => name.trim()).filter(Boolean) };
}

/** Whether a fresh-thread cloud loop's runs may use `room-cli mac` (--allow-mac / --no-allow-mac), decoupled from --secrets,
 *  and on which computer (--this-computer). */
function cloudAllowMac(args: ParsedArgs): { allow_mac?: boolean; computer?: "this" } {
  const allow = boolFlag(args, "allow-mac"), deny = boolFlag(args, "no-allow-mac");
  if (allow && deny) throw new Error("Use --allow-mac or --no-allow-mac, not both.");
  return { ...(allow || deny ? { allow_mac: allow } : {}), ...(boolFlag(args, "this-computer") ? { computer: "this" as const } : {}) };
}

/** Optional named Cloud environment override for a Cloud loop (--env <envId|auto>). */
function cloudEnv(args: ParsedArgs): { environment_id?: string | null } {
  const value = flag(args, "env");
  if (value === undefined) return {};
  return { environment_id: value === "auto" || value === "default" || value === "none" ? null : value };
}

/** A webhook loop's URL, printed only when it is created or replaced. */
function webhookNote(url: string): string {
  return `\n  Webhook URL: ${url}\n  POST anything to it to run the loop; the request reaches the agent as data. This URL is shown only now:\n  \`room-cli loop hook ID\` replaces it. Keep it secret: anyone with it can start this loop.\n`;
}

/** A Jev loop's questions and action script (docs/scopes/loops.md, Jev loops): --jev is a JSON file of Jev's questions,
 *  saved as the loop's prompt, and --act or --act-file the script that gets Jev's answers. Both files are read on this Mac. */
async function cloudJev(room: Pick<RoomPluginApi, "sdk">, args: ParsedArgs, ctx: PluginCliContext, created: boolean): Promise<{ prompt?: string; jev_action?: string }> {
  const questions = optionalFlag(args, "jev"), inline = optionalFlag(args, "act"), file = optionalFlag(args, "act-file");
  if (inline !== undefined && file !== undefined) throw new Error("Use --act or --act-file, not both.");
  if (questions !== undefined && flag(args, "prompt") !== undefined) throw new Error("A Jev loop's questions are its prompt. Use --jev or --prompt, not both.");
  const acts = inline !== undefined || file !== undefined;
  if (created && (questions !== undefined) !== acts) throw new Error("A Jev loop needs both --jev <questions.json> and --act-file <path> (or --act <inline>).");
  if (created && acts && !args.flags.has("script") && !args.flags.has("script-file")) throw new Error("A Jev loop needs a --script or --script-file that prints its items, one per line.");
  return {
    ...(questions === undefined ? {} : { prompt: (await readCliTextFile(room, ctx, "--jev", questions, undefined)).content.replace(/^\uFEFF/u, "") }),
    ...(inline !== undefined ? { jev_action: inline } : file !== undefined ? { jev_action: (await readCliTextFile(room, ctx, "--act-file", file, undefined)).content } : {}),
  };
}

/** The script a cloud automation runs first, from --script or a --script-file read on this Mac; null for --no-script. */
async function cloudScript(room: Pick<RoomPluginApi, "sdk">, args: ParsedArgs, ctx: PluginCliContext): Promise<{ script?: string | null }> {
  const inline = flag(args, "script");
  if ([inline !== undefined, args.flags.has("script-file"), boolFlag(args, "no-script")].filter(Boolean).length > 1) throw new Error("Use one of --script, --script-file, or --no-script.");
  if (boolFlag(args, "no-script")) return { script: null };
  if (inline !== undefined) return { script: inline };
  const file = await loadScriptFileSource(room, args, ctx);
  return file ? { script: file.content } : {};
}

async function runCloudCommand(room: Pick<RoomPluginApi, "sdk">, args: ParsedArgs, ctx: PluginCliContext, wakes: boolean): Promise<PluginCliResult> {
  const cloud = room.sdk.cloudroom;
  const id = args.positionals[0];
  const one = async (request: Parameters<Cloud["automations"]>[0], verb: string) => {
    const { automation } = await cloud.automations(request);
    if (!automation) throw new Error("The website returned no loop.");
    // Never restart a duplicate returned by the website (#703).
    if (request.action === "create" && args.flags.has("template") && automation.enabled &&
        request.cron && !request.webhook && !("existing" in automation))
      await firstRun(cloud.automations({ action: "run", id: automation.id }));
    if (request.action === "run" && "resumed" in automation && automation.resumed === true)
      verb = `resumed and ${verb}`;
    const said = "existing" in automation ? "already exists with this name, prompt and schedule; unchanged" : verb;
    return { exitCode: 0, stdout: optionalJson(args, automation) ?? `Cloud loop ${said}\n${printCloudAutomation(automation)}` };
  };
  const resolveId = async (existing?: CloudAutomation[]): Promise<string> => {
    if (!id) throw new Error("Missing cloud loop ID.");
    if (CLOUD_ID.test(id)) return id;
    if (!CLOUD_ID_PREFIX.test(id)) {
      throw new Error(`No Cloud loop matches ${id}. Run room-cli loop list --cloud.`);
    }
    const list = existing ?? (await cloud.automations({ action: "list" })).automations ?? [];
    const prefix = id.toLowerCase();
    const matches = list.filter((a) => a.id.toLowerCase().startsWith(prefix));
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new Error(
        `Multiple Cloud loops match ${id} (${matches.map((m) => m.id).join(", ")}). Give more characters or run room-cli loop list --cloud.`,
      );
    }
    throw new Error(`No Cloud loop matches ${id}. Run room-cli loop list --cloud.`);
  };
  if (args.command === "list") {
    const { automations: all = [] } = await cloud.automations({
      action: "list",
      ...(flag(args, "thread") ? { thread: flag(args, "thread")! } : {}),
    });
    const automations = all.filter((a) => (a.kind === "wake") === wakes && (!boolFlag(args, "active") || a.enabled));
    return { exitCode: 0, stdout: optionalJson(args, automations) ?? (automations.length ? automations.map(printCloudAutomation).join("") : `No cloud ${wakes ? "wake events waiting" : "loops found"}\n`) };
  }
  if (args.command === "show") {
    if (!id) throw new Error("Missing cloud loop ID.");
    if (!CLOUD_ID.test(id) && !CLOUD_ID_PREFIX.test(id)) {
      throw new Error(`No Cloud loop matches ${id}. Run room-cli loop list --cloud.`);
    }
    const { automations = [] } = await cloud.automations({ action: "list" });
    const resolvedId = await resolveId(automations);
    const found = automations.find((a) => a.id.toLowerCase() === resolvedId.toLowerCase());
    if (!found) throw new Error(`Cloud loop ${resolvedId} not found.`);
    return { exitCode: 0, stdout: optionalJson(args, found) ?? printCloudAutomation(found) };
  }
  if (args.command === "create") {
    const target = AGENT_TARGET_FLAG_NAMES.find((name) => args.flags.has(name));
    if (target) throw new Error(`--${target} is for Local loops. Use --thread <cloudThreadId> --same-thread or --project <id> instead.`);
    // A fresh-thread loop belongs to its project (ADR 20261101-004659); --thread is for a loop that re-prompts that thread.
    const project = flag(args, "project");
    const thread = flag(args, "thread") ?? (project ? undefined : ctx.threadId);
    if (!thread && !project) throw new Error("Missing required option --project <id>.");
    const schedule = boolFlag(args, "webhook") && buildTrigger(args).triggerType === "webhook" ? { webhook: true as const } : cloudSchedule(args);
    if (!schedule) throw new Error("Provide exactly one trigger flag: --cron, --at, --in, or --webhook.");
    const jev = await cloudJev(room, args, ctx, true);
    return one({ action: "create", ...(args.flags.has("template") ? { experimental_template: true } : {}), ...(thread ? { thread } : { project }), name: requireFlag(args, "name"), prompt: jev.prompt ?? requireFlag(args, "prompt"), ...(jev.jev_action === undefined ? {} : { jev_action: jev.jev_action }), ...schedule, enabled: !boolFlag(args, "disabled"),
      ...(boolFlag(args, "new-thread") ? { new_thread: true } : boolFlag(args, "same-thread") ? { new_thread: false } : {}), ...await cloudScript(room, args, ctx), ...cloudAgent(args), ...parsePriority(args), ...cloudSecrets(args), ...cloudAllowMac(args), ...cloudEnv(args), ...cloudControls(args) }, "created");
  }
  if (args.command === "update") {
    // A Cloud loop can't move to another thread or environment (#2361): refuse before any request, never claim it moved.
    const target = AGENT_TARGET_FLAG_NAMES.find((name) => args.flags.has(name));
    if (target) throw new Error(`--${target} is for Local loops: a Cloud loop can't move. Create a new Cloud loop with --thread <cloudThreadId> --same-thread or --project <id> instead.`);
    // Nor can it switch between re-prompting a thread and fresh threads (#3392): refuse, never report success.
    const mode = ["same-thread", "new-thread"].find((name) => args.flags.has(name));
    if (mode) throw new Error(`--${mode} works only with create: a Cloud loop's thread mode can't change after it's made. "room-cli loop create --cloud ... --${mode}" makes a new loop with that mode.`);
    const resolvedId = await resolveId();
    const agentFields = cloudAgent(args);
    const switchThread =
      !("agents" in agentFields) &&
      ("harness" in agentFields || "model" in agentFields || "reasoning" in agentFields)
        ? { switch_thread: true }
        : {};
    const fields = { ...(flag(args, "name") ? { name: flag(args, "name") } : {}), ...(flag(args, "prompt") ? { prompt: flag(args, "prompt") } : {}), ...await cloudJev(room, args, ctx, false), ...cloudSchedule(args, true), ...await cloudScript(room, args, ctx), ...agentFields, ...switchThread, ...parsePriority(args), ...cloudSecrets(args), ...cloudAllowMac(args), ...cloudEnv(args), ...cloudControls(args) };
    return one({ action: "update", id: resolvedId, ...fields }, "updated");
  }
  if (args.command === "pause" || args.command === "resume") return one({ action: "update", id: await resolveId(), enabled: args.command === "resume" }, args.command === "pause" ? "paused" : "resumed");
  if (args.command === "run") return one({ action: "run", id: await resolveId() }, "will run within a minute");
  if (args.command === "hook") {
    const resolvedId = await resolveId();
    const { url } = await cloud.automations({ action: "hook", id: resolvedId });
    if (!url) throw new Error("The website returned no webhook URL.");
    return { exitCode: 0, stdout: optionalJson(args, { id: resolvedId, url }) ?? `New URL for cloud loop ${resolvedId}; the old one no longer works.\n${webhookNote(url)}` };
  }
  if (args.command === "delete") {
    if (!boolFlag(args, "yes")) throw new Error("Deletion requires --yes when run through the plugin CLI.");
    const resolvedId = await resolveId();
    await cloud.automations({ action: "delete", id: resolvedId, ...(wakes ? { kind: "wake" } : {}) });
    return { exitCode: 0, stdout: optionalJson(args, { ok: true, id: resolvedId }) ?? `${resolvedId} deleted\n` };
  }
  if (args.command === "runs") {
    const { history = [] } = await cloud.automations({ action: "history", id: await resolveId(), limit: Math.min(parseLimit(args, 20), 100) });
    return { exitCode: 0, stdout: optionalJson(args, history) ?? (history.length ? printCloudRuns(history) : "No runs recorded yet\n") };
  }
  throw new Error(`Unknown loop command: ${args.command}`);
}

/** The account's settings for loops at plan limits (ADR 0292, docs/scopes/loop-fallback.md) and opt-in soft-refusal fallback (ADR 20261217-090337). */
async function runSettingsCommand(room: Pick<RoomPluginApi, "sdk">, args: ParsedArgs): Promise<PluginCliResult> {
  const stop = onOffFlag(args, "stop-at-limit"), on = onOffFlag(args, "fallback"), list = cloudAgent(args).agents;
  const refusalValue = optionalFlag(args, "refusal-fallback");
  if (refusalValue !== undefined && refusalValue !== "off" && refusalValue !== "uncensored" && refusalValue !== "gemini") {
    throw new Error("Use --refusal-fallback off, uncensored, or gemini.");
  }
  const { stop_at_limit, fallback, agents = [], refusal_fallback: refusalFallback = "off" } = await room.sdk.cloudroom.automations({
    action: "settings",
    ...(stop === undefined ? {} : { stop_at_limit: stop }),
    ...(on === undefined ? {} : { fallback: on }),
    ...(list ? { agents: list } : {}),
    ...(refusalValue ? { refusal_fallback: refusalValue } : {}),
  });
  return {
    exitCode: 0,
    stdout:
      optionalJson(args, { stop_at_limit, fallback, agents, refusal_fallback: refusalFallback }) ??
      `Stop at plan limit: ${stop_at_limit === false ? "off" : "on"}\n  On: Cloud loops wait while their agent is at its plan limit or would spend extra credits.\nFallback at a limit: ${fallback === false ? "off" : "on"}\n  On: the first of these that is connected and free runs a loop until its own agent's limit resets.\n${agents.map((agent, index) => `  ${index + 1}. ${cloudAgentText(agent)}\n`).join("")}Switch provider on soft refusal: ${refusalFallback}\n  Off by default. Set to uncensored or gemini to automatically rerun loops on a Jev-confirmed soft refusal.\n`,
  };
}

function printReview(items: readonly ReviewItem[]): string {
  if (items.length === 0) return "Nothing to review\n";
  return table(
    ["When", "Status", "Loop", "Title", "Item"],
    items.map((item) => [
      formatTimestamp(item.at),
      item.reviewedAt === null ? item.status : `${item.status} (reviewed)`,
      `${item.loop.name}${item.loop.cloud ? " (cloud)" : ""}`,
      item.title.length > 60 ? `${item.title.slice(0, 59)}…` : item.title,
      item.id,
    ]),
  );
}

async function runReviewCommand(
  service: AutomationService,
  args: ParsedArgs,
): Promise<PluginCliResult> {
  const [subcommand, ...itemIds] = args.positionals;
  if (subcommand === "mark") {
    if (itemIds.length === 0) throw new Error("Give one or more review item IDs.");
    const reviewed = !boolFlag(args, "undo");
    service.markReviewed({ itemIds, reviewed });
    return {
      exitCode: 0,
      stdout:
        optionalJson(args, { ok: true, itemIds, reviewed }) ??
        `${reviewed ? "Marked" : "Unmarked"} ${itemIds.length} reviewed\n`,
    };
  }
  if (subcommand !== undefined) throw new Error(`Unknown review command '${subcommand}'.`);
  const review = await service.review();
  const items = boolFlag(args, "all")
    ? review.items
    : review.items.filter((item) => item.reviewedAt === null);
  return {
    exitCode: 0,
    stdout: optionalJson(args, { toReview: review.toReview, items }) ?? printReview(items),
  };
}

const scanProgressSchema = z
  .object({
    // "done": the report is posted; the progress card stays Done in later turns (#4220).
    stage: z.enum(["finding", "reading", "patterns", "done"]),
    chats: z.number().int().nonnegative(),
    days: z.array(z.number().int().nonnegative()).max(91),
    read: z.array(z.number().int().nonnegative()).max(91),
    readers: z.number().int().nonnegative(),
    readersDone: z.number().int().nonnegative(),
    secrets: z.number().int().nonnegative(),
    critical: z.number().int().nonnegative(),
    computerChecks: z.boolean(),
  })
  .partial()
  .strict();

/** Which scan a thread runs: the Cyber scan sets `kind` on the shared scan metadata. */
const scanKind = (scan: unknown) =>
  scan !== null && typeof scan === "object" && (scan as { kind?: unknown }).kind === "cyber" ? "cyber" : "workflow";

/** `room-cli loop scan-progress --data JSON`: the Workflow scan skill saves its progress on its own thread for the progress card. */
async function runScanProgressCommand(
  room: Pick<RoomPluginApi, "sdk">,
  args: ParsedArgs,
  ctx: PluginCliContext,
  trackScan: TrackScan,
): Promise<PluginCliResult> {
  if (!ctx.threadId) throw new Error("Run room-cli loop scan-progress from inside a scan thread.");
  const update = scanProgressSchema.parse(JSON.parse(requireFlag(args, "data")));
  const metadata = await room.sdk.threads.getPluginMetadata({ threadId: ctx.threadId });
  const current = metadata.workflowScan;
  if (current === null || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("This thread is not a scan.");
  }
  const next = { ...current, ...update };
  await room.sdk.threads.updatePluginMetadata({
    threadId: ctx.threadId,
    set: { workflowScan: next },
  });
  // Each new stage counts once: how far scans get, and how big they are.
  if ((update.stage === "reading" || update.stage === "patterns") && update.stage !== current.stage) {
    const count = (value: unknown) => (typeof value === "number" ? value : null);
    trackScan(update.stage, { chats: count(next.chats), readers: count(next.readers), readers_done: count(next.readersDone), kind: scanKind(next) });
  }
  // `maxReaders`: the Free cap scans_start saved, which readers.py enforces (#2645); null when uncapped.
  // `readersReason`: why that cap is 0, "region" or "quota" (#3208); null otherwise.
  const { maxReaders: saved, readersReason: reason } = current as { maxReaders?: unknown; readersReason?: unknown };
  const maxReaders = typeof saved === "number" ? saved : null, readersReason = typeof reason === "string" ? reason : null;
  return { exitCode: 0, stdout: optionalJson(args, { saved: true, maxReaders, readersReason }) ?? "Scan progress saved\n" };
}

/** `room-cli loop report` (ADR 0298). Each `--action` counts, so the raw arguments are read for them. */
async function runReportCommand(
  service: AutomationService,
  argv: string[],
  args: ParsedArgs,
  ctx: PluginCliContext,
): Promise<PluginCliResult> {
  if (!ctx.threadId) throw new Error("Run room-cli loop report from inside a loop run's thread.");
  const actions = argv.flatMap((arg, index) => (arg === "--action" && argv[index + 1] !== undefined ? [argv[index + 1]!] : []));
  const nextFlag = optionalFlag(args, "next");
  const nextMs = nextFlag !== undefined ? parseDurationMs(nextFlag, "--next") : undefined;
  const result = await service.report({
    threadId: ctx.threadId,
    outcome: requireFlag(args, "outcome"),
    confidence: requireFlag(args, "confidence"),
    reason: requireFlag(args, "reason"),
    actions,
    ...(nextMs !== undefined ? { nextMs } : {}),
  });
  return {
    exitCode: 0,
    stdout:
      optionalJson(args, result) ??
      `Loop run reported${result.nextRunAt ? ` (next run: ${formatTimestamp(result.nextRunAt)})` : ""}\n`,
  };
}

const WAKE_USAGE =
  'room-cli wake <when> "<prompt>"   Wake this thread once with a prompt: a timer or a reminder.\n  <when> is a delay like 5m, 2h, 24h, or a time like 2026-12-01T09:00. It fires within about a minute of then.\nroom-cli wake list          The wake events still waiting in this thread\'s project, or --project <id>\nroom-cli wake cancel <id>   Cancel one\n';

/** `wake 2m "text"` as the `create` it stands for: a one-time re-prompt of the calling thread, on its own agent.
 *  The words after the time are the prompt as typed, so a prompt may hold `--flags`. `wake list` and `wake cancel ID`
 *  stand for `list --active` and `delete ID`, in the calling thread's project. */
async function wakeAsLoop(
  room: Pick<RoomPluginApi, "sdk">,
  argv: string[],
  ctx: PluginCliContext,
): Promise<string[]> {
  if (argv[0] === "list" || argv[0] === "cancel") {
    const args = argv.slice(1);
    if (!args.some((word) => word.startsWith("--project"))) {
      if (!ctx.threadId) throw new Error("Outside a thread, pass --project <id>.");
      args.push(`--project=${(await room.sdk.threads.get({ threadId: ctx.threadId })).projectId}`);
    }
    return argv[0] === "list" ? ["list", "--active", ...args] : ["delete", "--yes", ...args];
  }
  const [when, ...words] = argv.filter((word) => word !== "--json");
  const prompt = words.join(" ").trim();
  if (!when || when.startsWith("-") || !prompt) throw new Error(`Usage: ${WAKE_USAGE}`);
  if (BARE_NUMBER.test(when))
    throw new Error(
      `room-cli wake ${noUnit(when, 'room-cli wake 24h "<prompt>"')}`,
    );
  // One line, so a multiline prompt keeps one row in `loop list`.
  const name = prompt.replace(/\s+/g, " ");
  if (!ctx.threadId) {
    throw new Error("room-cli wake wakes the thread it runs in. Outside a thread, use room-cli loop create.");
  }
  const [thread, own] = await Promise.all([
    room.sdk.threads.get({ threadId: ctx.threadId }),
    room.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId }),
  ]);
  if (!own?.model) throw new Error("Couldn't read this thread's agent. Use room-cli loop create instead.");
  // `--flag=value` keeps a value that starts with `--` a value.
  return [
    "create",
    `--project=${thread.projectId}`,
    `--name=Wake: ${name.length > 50 ? `${name.slice(0, 49)}…` : name}`,
    `--${DURATION_PATTERN.test(when) ? "in" : "at"}=${when}`,
    `--prompt=${prompt}`,
    `--provider=${thread.providerId}`,
    `--model=${own.model}`,
    ...(own.reasoningLevel ? [`--reasoning=${own.reasoningLevel}`] : []),
    `--target-thread=${ctx.threadId}`,
    ...(argv.includes("--json") ? ["--json"] : []),
  ];
}

export function registerAutomationCli(args: {
  bb: Pick<RoomPluginApi, "cli" | "sdk">;
  service: AutomationService;
  trackScan?: TrackScan;
  catalog?: TemplatesCatalogReader;
}): void {
  const { bb, service, trackScan = () => {}, catalog = bundledTemplatesCatalog } = args;
  bb.cli.register({
    name: "loop",
    summary: "Create and manage loops: scheduled agent and script runs, Local and Cloud (`room-cli automation` works too)",
    commands: [
      {
        name: "list",
        summary: "List a project's Local and Cloud loops",
        usage:
          "room-cli loop list --project <id> [--active] [--limit <count>] [--offset <n>] [--json]",
      },
      {
        name: "create",
        summary: "Create a loop, or add one from a template",
        usage:
          "room-cli loop create --project <id> --name <name> [schedule flags] [mode flags] [--priority 1-4] | room-cli loop create --template <id> --project <id> [--local]",
      },
      {
        // A plugin has one top-level command, so the CLI sends `room-cli wake` here.
        name: "wake",
        summary: "Wake this thread once with a prompt: a timer or a reminder, not a loop",
        usage: WAKE_USAGE.trimEnd(),
      },
      {
        name: "templates",
        summary: "List ready-made loops",
        usage: "room-cli loop templates [--json]",
      },
      {
        name: "show",
        summary: "Show loop details",
        usage: "room-cli loop show <loopId> --project <id> [--json]",
      },
      {
        name: "update",
        summary: "Update loop configuration",
        usage:
          "room-cli loop update <loopId> --project <id> [--priority 1-4] [flags] [--target-thread <id> | --environment <id-or-path> | --new-environment worktree] (omitted settings are kept)",
      },
      {
        name: "pause",
        summary: "Pause a loop",
        usage: "room-cli loop pause <loopId> --project <id> [--json]",
      },
      {
        name: "resume",
        summary: "Resume a loop",
        usage: "room-cli loop resume <loopId> --project <id> [--json]",
      },
      {
        name: "run",
        summary: "Run a loop now",
        usage:
          "room-cli loop run <loopId> --project <id> [--idempotency-key <key>] [--json]",
      },
      {
        name: "hook",
        summary: "Replace a webhook loop's secret URL",
        usage: "room-cli loop hook <loopId> --project <id> [--json]",
      },
      {
        name: "runs",
        summary: "List loop runs",
        usage:
          "room-cli loop runs <loopId> --project <id> [--limit <count>] [--output <runId>] [--json]",
      },
      {
        name: "review",
        summary: "List what loops did on their own, and mark items reviewed",
        usage:
          "room-cli loop review [--all] [--json] | room-cli loop review mark <itemId...> [--undo]",
      },
      {
        name: "report",
        summary: "Inside a loop run: record what it did, why, and how sure it was",
        usage:
          'room-cli loop report --outcome done|acted|needs-you|failed --confidence high|medium|low --reason "..." [--action "..."]... [--next 15m|24h]',
      },
      {
        name: "scan-progress",
        summary: "Inside a Workflow or Cyber scan: save its progress for the progress card",
        usage: "room-cli loop scan-progress --data '{\"stage\":\"reading\",\"readersDone\":3}'",
      },
      {
        name: "delete",
        summary: "Delete a loop",
        usage:
          "room-cli loop delete <loopId> --project <id> --yes [--json]",
      },
      {
        name: "settings",
        summary: "Read or set whether loops stop at plan limits, their fallback agents, and opt-in soft-refusal fallback",
        usage: "room-cli loop settings [--stop-at-limit on|off] [--fallback on|off] [--agent <provider,model[,level]>...] [--refusal-fallback off|uncensored|gemini] [--json]",
      },
    ],
    async run(given: string[], ctx: PluginCliContext): Promise<PluginCliResult> {
      try {
        const wake = given[0] === "wake";
        if (wake && (given.length === 1 || given[1] === "--help" || given[1] === "-h")) {
          return { exitCode: 0, stdout: WAKE_USAGE };
        }
        const argv = wake ? await wakeAsLoop(bb, given.slice(1), ctx) : given;
        const parsed = parseArgs(argv);
        const command = parsed.command;
        if (command === "help" || command === "--help" || command === "-h") {
          return { exitCode: 0, stdout: helpText() };
        }
        if (command === "templates") {
          const { templates } = (await catalog.get({ refresh: true })).catalog;
          return { exitCode: 0, stdout: optionalJson(parsed, templates) ?? printTemplates(templates) };
        }
        if (command === "settings") return await runSettingsCommand(bb, parsed);
        if (command === "update" && boolFlag(parsed, "webhook")) {
          throw new Error("--webhook works only with loop create.");
        }
        if (command === "create" || command === "update") {
          await applyPromptFile(bb, parsed, ctx);
        }
        const savedLimited = ["update", "run", "pause", "resume", "hook", "delete"];
        const ceiling =
          command === "create" || savedLimited.includes(command)
            ? await callerCeiling(bb, ctx)
            : undefined;
        const fromTemplate =
          command === "create"
            ? await applyTemplate(bb, service, parsed, ctx, ceiling, catalog)
            : undefined;
        // A loop made in a Workflow scan's thread is what the scan is for. Tracking never fails the command.
        const trackScanLoop = async (cloud: boolean) => {
          if (command !== "create" || !ctx.threadId) return;
          try {
            const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: ctx.threadId });
            if (metadata.workflowScan) trackScan("loop_created", { cloud, kind: scanKind(metadata.workflowScan) });
          } catch {
            // No metadata, no event.
          }
        };
        // A report finds its thread's run, Local or Cloud, so --cloud changes nothing (#3566).
        if (command === "report")
          return await runReportCommand(service, argv, parsed, ctx);
        if (isCloudCommand(parsed)) {
          // An agent that fixed a loop here clears it from the sidebar's paused label too.
          const result = await runCloudCommand(bb, parsed, ctx, wake).finally(forgetCloud);
          await trackScanLoop(true);
          return result;
        }
        if ((command === "create" || command === "update") && parsed.flags.has("thread")) {
          throw new Error("--thread is for Cloud loops. Use --target-thread <id> for a Local loop.");
        }
        // Anyone with a webhook URL runs its loop, so `hook` counts as a run.
        if (savedLimited.includes(command)) {
          await refuseBroaderSavedLoop(bb, service, ceiling, parsed);
        }
        if (command === "review") return await runReviewCommand(service, parsed);
        if (command === "scan-progress") return await runScanProgressCommand(bb, parsed, ctx, trackScan);
        if (command === "list") return await runListCommand(bb, service, parsed, argv.includes("--json"), wake);
        if (command === "create") {
          const projectId = requireFlag(parsed, "project");
          const { execution, scriptSource } = await buildExecution(
            bb,
            parsed,
            ctx,
            undefined,
            fromTemplate?.permissionCeiling ?? ceiling,
            fromTemplate?.environment,
          );
          await refuseBroaderLoop(bb, ceiling, execution);
          // A Manual loop waits for approvals at every run, so a thread gets one only when it asks for it. A
          // same-thread loop runs at its thread's mode instead.
          if (
            ceiling !== undefined &&
            execution.mode === "agent" &&
            execution.permissionMode === "accept-edits" &&
            execution.targetThreadId === undefined &&
            !parsed.flags.has("permission-mode")
          ) {
            throw new Error(
              `This thread runs in ${MODE_LABELS[ceiling]}, so a loop it makes would run in Manual and wait for approvals. Ask the user to create it in the Loops panel, or switch this thread to ${ceiling === "auto" ? "Full Access" : "Auto or Full Access"}.`,
            );
          }
          const trigger = buildTrigger(parsed);
          // A missing ROOM_THREAD_ID doesn't prove a person ran this, so every Local webhook loop the CLI makes starts
          // paused, and a person turns it on in the Loops panel (ADR 0262).
          const webhook = trigger.triggerType === "webhook";
          const request: ResolvedCreateAutomationInput = {
            projectId,
            name: requireFlag(parsed, "name"),
            enabled: !boolFlag(parsed, "disabled") && !webhook,
            trigger,
            execution,
            origin: ctx.threadId ? "agent" : "human",
            ...(ctx.threadId ? { createdByThreadId: ctx.threadId } : {}),
            ...parsePriority(parsed),
          };
          const created = await service.create(request, fromTemplate?.models);
          if (fromTemplate && created.enabled && trigger.triggerType === "schedule")
            await firstRun(service.run({ projectId, automationId: created.id }));
          await trackScanLoop(false);
          const json = optionalJson(parsed, created);
          const paused =
            webhook && !boolFlag(parsed, "disabled")
              ? "  It starts paused: a person turns it on in the Loops panel.\n"
              : "";
          return {
            exitCode: 0,
            stdout:
              json ??
              (wake
                ? `Wake event set: ${created.id}\nIt wakes this thread at ${formatTimestamp(created.nextRunAt)}. Cancel it: room-cli wake cancel ${created.id}\n`
                : `Loop created: ${created.id}\n${printAutomation(created)}${created.webhookUrl ? webhookNote(created.webhookUrl) : ""}${paused}${printScriptFileSnapshotNote(created, scriptSource)}`),
          };
        }
        if (command === "show") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          const found = await service.get({
            projectId: requireFlag(parsed, "project"),
            automationId,
          });
          const json = optionalJson(parsed, found);
          return {
            exitCode: 0,
            stdout:
              json ??
              ("problem" in found
                ? printAutomationProblem(found)
                : printAutomation(found)),
          };
        }
        if (command === "update") {
          const { request, scriptSource } = await buildUpdateRequest(
            bb,
            service,
            parsed,
            ctx,
          );
          const target = request.agent?.target;
          await refuseBroaderLoop(
            bb,
            ceiling,
            request.execution,
            request.agent && {
              permissionMode: request.agent.permissionMode,
              ...(target?.type === "target-thread"
                ? { targetThreadId: target.threadId }
                : {}),
            },
          );
          const updated = await service.update(request);
          const json = optionalJson(parsed, updated);
          return {
            exitCode: 0,
            stdout:
              json ??
              `Loop ${updated.id} updated\n${printAutomation(updated)}${printScriptFileSnapshotNote(updated, scriptSource)}`,
          };
        }
        if (command === "pause" || command === "resume") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          const input = {
            projectId: requireFlag(parsed, "project"),
            automationId,
          };
          // Anyone with a Local webhook loop's URL can prompt an agent on this Mac, so a person turns it on (ADR 0260).
          if (command === "resume") {
            const found = await service.get(input);
            if ("trigger" in found && found.trigger.triggerType === "webhook") {
              throw new Error(
                "A person must turn on a Local webhook loop in the Loops panel. Ask the user to.",
              );
            }
          }
          const updated =
            command === "pause" ? service.pause(input) : await service.resume(input);
          const json = optionalJson(parsed, updated);
          return {
            exitCode: 0,
            stdout:
              json ??
              `Loop ${updated.id} ${command === "pause" ? "paused" : "resumed"}\n`,
          };
        }
        if (command === "run") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          const result = await service.run({
            projectId: requireFlag(parsed, "project"),
            automationId,
            ...(flag(parsed, "idempotency-key")
              ? { idempotencyKey: flag(parsed, "idempotency-key") }
              : {}),
          });
          const json = optionalJson(parsed, result);
          const threadLine = result.run.threadId
            ? `Thread: ${result.run.threadId}\n`
            : "";
          return {
            exitCode: 0,
            stdout: json ?? `Run started: ${result.run.id}\n${threadLine}`,
          };
        }
        if (command === "hook") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          const updated = await service.newWebhookUrl({
            projectId: requireFlag(parsed, "project"),
            automationId,
          });
          const json = optionalJson(parsed, updated);
          return {
            exitCode: 0,
            stdout:
              json ??
              `New URL for loop ${updated.id}; the old one no longer works.\n${webhookNote(updated.webhookUrl!)}`,
          };
        }
        if (command === "runs") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          const result = service.runs({
            projectId: requireFlag(parsed, "project"),
            automationId,
            limit: parseLimit(parsed, 50),
          });
          const outputRunId = flag(parsed, "output");
          if (outputRunId) {
            const run = result.runs.find(
              (candidate) => candidate.id === outputRunId,
            );
            if (!run)
              throw new Error(
                `Run ${outputRunId} not found in returned runs. Increase --limit if it is older.`,
              );
            const json = optionalJson(parsed, run);
            return { exitCode: 0, stdout: json ?? `${run.output ?? ""}\n` };
          }
          const json = optionalJson(parsed, result);
          return {
            exitCode: 0,
            stdout:
              json ??
              (result.runs.length === 0
                ? "No runs found\n"
                : printRunTable(result.runs)),
          };
        }
        if (command === "delete") {
          const automationId = parsed.positionals[0];
          if (!automationId) throw new Error("Missing automationId.");
          if (!boolFlag(parsed, "yes")) {
            throw new Error(
              "Deletion requires --yes when run through the plugin CLI.",
            );
          }
          await service.delete({
            projectId: requireFlag(parsed, "project"),
            automationId,
            wake,
          });
          const value = { ok: true, id: automationId };
          const json = optionalJson(parsed, value);
          return {
            exitCode: 0,
            stdout: json ?? `${automationId} deleted\n`,
          };
        }
        throw new Error(
          `Unknown loop command '${command}'.\n\n${helpText()}`,
        );
      } catch (error) {
        return {
          exitCode: 1,
          stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        };
      }
    },
  });
}
