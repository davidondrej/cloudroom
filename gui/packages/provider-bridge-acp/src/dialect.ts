import type { ReasoningLevel } from "@cloudroom/domain";
import type { DeltaItemShape } from "@cloudroom/provider-bridge-protocol";
import { basename } from "node:path";
import { z } from "zod";
import {
  ANTIGRAVITY_EXECUTOR_ERROR_PREFIX,
  ANTIGRAVITY_VERIFY_NOTICE,
  antigravityExecutorError,
  antigravityManualPromptError,
  antigravityVerifyError,
  moveAntigravitySession,
  prepareAntigravityLaunch,
} from "./antigravity.js";
import type { AcpContextEstimateTuning } from "./context-estimate.js";
import {
  readCursorSessionContextUsage,
  type AcpContextUsageReading,
} from "./cursor-store-usage.js";
import {
  ANTIGRAVITY_ACP_MAINTENANCE,
  CURSOR_ACP_MAINTENANCE,
  GROK_ACP_MAINTENANCE,
  type AcpMaintenanceDialect,
} from "./bridge/provider-maintenance.js";
import { OPENCLAW_ACP_DIALECT } from "./openclaw.js";
import { DSH_DIALECT } from "./dsh.js";
import { delegationPresentation } from "./presentation.js";
import {
  commandRawOutputSchema,
  type AcpClassifiedToolCall,
  type AcpCommandResult,
} from "./tool-classification.js";
import {
  acpPromptResultSchema,
  acpStopReasonSchema,
  acpToolKindSchema,
  type AcpStopReason,
  type AcpToolCallUpdateEvent,
  type AcpToolKind,
} from "./wire.js";

export interface AcpToolIdentity {
  name?: string;
  kind?: AcpToolKind;
}

export interface AcpDelegationReport {
  toolCallId: string;
  childRef: string;
  label: string;
  detail?: string;
}

type AcpCompactionOutcome =
  | { status: "completed" }
  | { status: "skipped"; detail: string }
  | { status: "failed"; error: string };

export interface AcpSessionOpening {
  command: string;
  env: Record<string, string | undefined>;
  cwd: string;
  fullAccess: boolean;
  model?: string | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  resumeId?: string | undefined;
}

export interface AcpDialect {
  readonly id: string;
  prepareLaunch?(
    command: string,
    env: Record<string, string | undefined>,
  ): Promise<void>;
  // Prepare the saved folder and return any reason Manual must refuse prompts if the restore succeeds.
  prepareRestore?(
    sessionId: string,
    cwd: string,
    env: Record<string, string | undefined>,
  ): string | undefined;
  openSession?(opening: AcpSessionOpening): Promise<string>;
  sessionMcpServers?: false;
  hidesModel?(id: string): boolean;
  // Its model config option's id, set even when a new session lists no models (#3036).
  unlistedModelConfigId?: string;
  // The effort a new thread starts at when the model offers it, instead of the agent's own saved level.
  defaultReasoningLevel?: ReasoningLevel;
  // Args, from the launch's, that delete a session; model discovery's probe session would otherwise stay in the user's list.
  deleteSessionArgs?(
    launchArgs: readonly string[],
    sessionId: string,
  ): string[] | undefined;
  // Args, from the launch's, that print the model the agent runs when Cloudroom picks none, and how to read that
  // output. When model discovery finds no list, the picker names that model instead of "Agent default".
  defaultModelArgs?(launchArgs: readonly string[]): string[] | undefined;
  defaultModelName?(stdout: string): string | undefined;
  // What the picker says when listing its models runs out of time, e.g. how to keep its daemon running.
  modelListTimeoutError?: string;
  // How long listing its models may take, when it starts slower than most.
  modelListBudgetMs?: number;
  emptyTurnError?: string;
  toolIdentity?(event: AcpToolCallUpdateEvent): AcpToolIdentity | undefined;
  classifyToolCall?(
    event: AcpToolCallUpdateEvent,
  ): AcpClassifiedToolCall | undefined;
  commandResult?(event: AcpToolCallUpdateEvent): AcpCommandResult | undefined;
  normalizeCommandEvent?(event: AcpToolCallUpdateEvent): AcpToolCallUpdateEvent;
  handleClientRequest?(
    method: string,
    params: unknown,
  ): AcpClientRequestOutcome | undefined;
  // Reads the agent's own request to approve its plan. The answer is `{ outcome: "approved" | "cancelled" }`.
  planRequest?(
    method: string,
    params: unknown,
  ): { toolCallId: string; plan: string } | undefined;
  isNotice?(text: string): boolean;
  // Exact agent messages that mean the turn failed, mapped to a clearer error.
  errorMessages?: Readonly<Record<string, string>>;
  // Replies that mean the plan's limit stopped the turn, when one is the turn's whole output. It fails as a limit.
  limitNotices?: readonly string[];
  // When set, a held notice fails only if it is this whole error; `resetsInMs` is when the limit lifts, if it says.
  limitError?(reply: string): { resetsInMs: number | null } | undefined;
  // A held notice that is no limit: the turn fails with this error instead. `agent` is the agent's PID and HOME.
  noticeError?(notice: string, agent: { pid: number | undefined; home: string | undefined }): string | undefined;
  // False once a held reply can no longer become a limit notice, so it streams as it comes.
  mayBeLimitNotice?(reply: string, raw?: string): boolean;
  // A clearer error when the agent fails to start; `command` is the launched executable.
  startError?(message: string, command: string): string | undefined;
  // Hold a recognized diagnostic until the prompt settles. Only replace it on a matching RPC failure.
  failureNotice?(text: string, error?: {
    code: number | undefined;
    message: string;
    httpStatus: number | undefined;
  }): string | undefined;
  // Turns a final assistant message at `end_turn` into a turn failure, even after earlier tool calls.
  endTurnError?(reply: string): string | undefined;
  // A clearer error when a turn fails with an opaque JSON-RPC error response. `reply` is the agent's last message.
  formatTurnError?(message: string, reply?: string): string | undefined;
  // Switch model/reasoning in place via session/set_model without tearing down the session.
  switchesModelInPlace?: boolean;
  stopReasons?: Readonly<Record<string, AcpStopReason>>;
  steerMeta?: string;
  resumeSession?: boolean;
  systemPromptLimit?: number;
  // Instructions the agent needs about the thread's folder, sent with the first prompt.
  workspaceInstructions?(cwd: string): string;
  // Why no prompt may reach it outside Full access: it would first run the folder's own code, with no approval card.
  manualPromptError?(cwd: string): string | undefined;
  // Each message chunk repeats the whole message so far.
  cumulativeText?: boolean;
  // Cancelling leaves the agent unable to take the next prompt, so a steer waits for the turn to end.
  steerWaits?: boolean;
  // A cancel before a prompt's turn starts breaks the agent, so a steer cancels a prompt only once it shows output.
  // Before then the steer waits; a prompt that ends without output is followed by the steer.
  steerCancelWaitsForOutput?: boolean;
  // Its commands run in process groups of their own, so Stop kills every process it started.
  stopEndsCommands?: boolean;
  // It answers a prompt before sending the reply's last text; the turn stays open this long for it.
  lateTextMs?: number;
  isBusySession?(message: string): boolean;
  // Also retry transient busy rejections on session/prompt before any output arrives (e.g. omp post-cancel).
  retryBusyPrompt?: true;
  // It asks for approval before sending rawInput; a call titled just this has its command only in the streamed args.
  streamedArgsTitle?: string;
  // A command it names only in a Markdown title comes in code ticks, which its approval drops (#3094).
  commandTitleInCodeTicks?: true;
  // Part of its restore error when it can't reach its servers: the session is intact, so never start fresh.
  unreachableError?: string;
  // What to say when a saved chat can't open now but is intact, so it never starts fresh.
  restoreError?(message: string): string | undefined;
  maintenance?: AcpMaintenanceDialect;
  contextEstimate?: AcpContextEstimateTuning;
  readContextUsage?(args: {
    sessionId: string;
    model: string | undefined;
    env: Readonly<Record<string, string | undefined>>;
  }): AcpContextUsageReading | undefined;
}

export function acpPromptResultSchemaFor(dialect: AcpDialect) {
  const names = dialect.stopReasons;
  if (names === undefined) {
    return acpPromptResultSchema;
  }
  return acpPromptResultSchema.extend({
    stopReason: z.preprocess(
      (value) => (typeof value === "string" ? (names[value] ?? value) : value),
      acpStopReasonSchema,
    ),
  });
}

const agentMetaSchema = z.object({ _meta: z.record(z.string(), z.unknown()) });
const steeringMetaSchema = z.object({ steering: z.literal(true) });

export function acpJoinsSteering(
  dialect: AcpDialect,
  agentCapabilities: unknown,
): boolean {
  const capabilities = agentMetaSchema.safeParse(agentCapabilities);
  return (
    dialect.steerMeta !== undefined &&
    capabilities.success &&
    steeringMetaSchema.safeParse(capabilities.data._meta[dialect.steerMeta])
      .success
  );
}

export interface AcpClientRequestOutcome {
  result: Record<string, unknown>;
  delegation?: AcpDelegationReport;
}

export const GENERIC_ACP_DIALECT: AcpDialect = { id: "acp" };

const grokToolMetaSchema = z
  .object({
    "x.ai/tool": z
      .object({
        name: z.string().optional(),
        kind: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

function grokToolIdentity(
  event: AcpToolCallUpdateEvent,
): AcpToolIdentity | undefined {
  const meta = grokToolMetaSchema.safeParse(event["_meta"]);
  if (!meta.success) {
    return undefined;
  }
  const tool = meta.data["x.ai/tool"];
  const kind = acpToolKindSchema.safeParse(tool.kind);
  return {
    ...(tool.name !== undefined && tool.name.length > 0
      ? { name: tool.name }
      : {}),
    ...(kind.success ? { kind: kind.data } : {}),
  };
}

const GROK_SPAWN_SUBAGENT_TOOL = "spawn_subagent";
const grokSpawnSubagentInputSchema = z
  .object({
    description: z.string().optional(),
    prompt: z.string().optional(),
    subagent_type: z.string().optional(),
  })
  .passthrough();

function grokClassifyToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  if (grokToolIdentity(event)?.name !== GROK_SPAWN_SUBAGENT_TOOL) {
    return undefined;
  }
  const parsed = grokSpawnSubagentInputSchema.safeParse(event.rawInput);
  const input = parsed.success ? parsed.data : undefined;
  const label =
    input?.description ?? input?.prompt ?? event.title ?? "Subagent";
  const shape: DeltaItemShape = {
    type: "delegation",
    childRef: event.toolCallId,
    label,
    background: false,
  };
  return {
    item: shape,
    presentation: delegationPresentation({
      label,
      ...(input?.subagent_type === undefined
        ? {}
        : { detail: input.subagent_type }),
    }),
  };
}

const grokPlanSchema = z.object({
  toolCallId: z.string().min(1),
  planContent: z.string().nullish(),
});

/** Unanswered, the plan never reaches the user (#547). Its text starts with settings between `---` lines. */
function grokPlanRequest(method: string, params: unknown) {
  if (method !== "_x.ai/exit_plan_mode") return undefined;
  const { data } = grokPlanSchema.safeParse(params);
  return (
    data && {
      toolCallId: data.toolCallId,
      plan:
        data.planContent?.replace(/^---\n[^]*?\n---\s*/u, "").trim() ||
        "Grok sent no plan text.",
    }
  );
}

export const GROK_ACP_DIALECT: AcpDialect = {
  id: "grok",
  toolIdentity: grokToolIdentity,
  classifyToolCall: grokClassifyToolCall,
  planRequest: grokPlanRequest,
  switchesModelInPlace: true,
  restoreError: (message) =>
    message.includes("held_by_other_process")
      ? "This chat is open in another Grok window. Close it there, then send your message again."
      : undefined,
  deleteSessionArgs: (_launchArgs, id) => ["sessions", "delete", id],
  maintenance: GROK_ACP_MAINTENANCE,
};

const CURSOR_TASK_TOOL = "task";
const cursorTaskRawInputSchema = z
  .object({ _toolName: z.string().optional() })
  .passthrough();

const CURSOR_TASK_METHOD = "cursor/task";
const cursorTaskParamsSchema = z
  .object({
    toolCallId: z.string(),
    description: z.string().optional(),
    prompt: z.string().optional(),
    agentId: z.string().optional(),
    model: z.string().optional(),
  })
  .passthrough();

function cursorClassifyToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  const parsed = cursorTaskRawInputSchema.safeParse(event.rawInput);
  if (!parsed.success || parsed.data._toolName !== CURSOR_TASK_TOOL) {
    return undefined;
  }
  const label = event.title ?? "Subagent task";
  const shape: DeltaItemShape = {
    type: "delegation",
    childRef: event.toolCallId,
    label,
    background: false,
  };
  return {
    item: shape,
    presentation: delegationPresentation({ label }),
  };
}

function cursorHandleClientRequest(
  method: string,
  params: unknown,
): AcpClientRequestOutcome | undefined {
  if (method !== CURSOR_TASK_METHOD) {
    return undefined;
  }
  const parsed = cursorTaskParamsSchema.safeParse(params);
  if (!parsed.success) {
    return { result: {} };
  }
  const task = parsed.data;
  const label = task.description ?? task.prompt;
  if (label === undefined) {
    return { result: {} };
  }
  return {
    result: {},
    delegation: {
      toolCallId: task.toolCallId,
      childRef: task.agentId ?? task.toolCallId,
      label,
      ...(task.model === undefined ? {} : { detail: `model ${task.model}` }),
    },
  };
}

export const CURSOR_ACP_DIALECT: AcpDialect = {
  id: "cursor",
  // Grok Build 2.x can take over the `cursor-agent` command. It refuses Cursor's launch flags.
  startError: (message) =>
    message.includes("Usage: grok")
      ? "Cursor's CLI on this machine is now Grok Build. Switch this thread to Grok Build to carry on, or reinstall Cursor's CLI in Settings → Agents."
      : undefined,
  unreachableError: "Failed to initialize session services",
  commandTitleInCodeTicks: true,
  classifyToolCall: cursorClassifyToolCall,
  handleClientRequest: cursorHandleClientRequest,
  maintenance: CURSOR_ACP_MAINTENANCE,
  readContextUsage: readCursorSessionContextUsage,
  contextEstimate: {
    baseTokens: 19_000,
    charsPerToken: 3.4,
    defaultWindowTokens: 300_000,
  },
};

const ompBashRawInputSchema = z
  .object({
    command: z.string(),
    async: z.boolean().optional(),
  })
  .passthrough();

const ompBashRawOutputSchema = commandRawOutputSchema.extend({
  content: z.array(
    z
      .object({
        type: z.literal("text"),
        text: z.string(),
      })
      .passthrough(),
  ),
  details: z
    .object({
      exitCode: z.number().int().optional(),
      wallTimeMs: z.number().nonnegative().optional(),
      timedOut: z.boolean().optional(),
      signal: z.unknown().optional(),
      async: z.unknown().optional(),
    })
    .passthrough(),
});

function stripOmpTrailingNotice(text: string, notice: string): string {
  const suffix = `\n\n${notice}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

function ompCommandResult(
  event: AcpToolCallUpdateEvent,
): AcpCommandResult | undefined {
  if (event.kind !== "execute") {
    return undefined;
  }
  const parsedInput = ompBashRawInputSchema.safeParse(event.rawInput);
  const parsedOutput = ompBashRawOutputSchema.safeParse(event.rawOutput);
  if (
    !parsedInput.success ||
    parsedInput.data.command.trim().length === 0 ||
    !parsedOutput.success
  ) {
    return undefined;
  }
  const rawOutput = parsedOutput.data;
  const details = rawOutput.details;
  const hasGenericCommandResult =
    rawOutput.exitCode !== undefined ||
    rawOutput.exit_code !== undefined ||
    rawOutput.stdout !== undefined ||
    rawOutput.stderr !== undefined ||
    rawOutput.output_for_prompt !== undefined ||
    (rawOutput.signal !== undefined && rawOutput.signal !== null) ||
    rawOutput.timed_out === true;
  if (
    parsedInput.data.async === true ||
    details.async !== undefined ||
    hasGenericCommandResult
  ) {
    return undefined;
  }
  if (details.exitCode === undefined && details.wallTimeMs === undefined) {
    return undefined;
  }

  let output = rawOutput.content.map((block) => block.text).join("\n");
  if (details.exitCode !== undefined) {
    output = stripOmpTrailingNotice(
      output,
      `Command exited with code ${String(details.exitCode)}`,
    );
  }
  if (details.wallTimeMs !== undefined) {
    output = stripOmpTrailingNotice(
      output,
      `Wall time: ${(details.wallTimeMs / 1_000).toFixed(2)} seconds`,
    );
  }

  const isCompletedForegroundBash =
    event.status === "completed" &&
    details.timedOut !== true &&
    (details.signal === undefined || details.signal === null);
  const exitCode =
    details.exitCode ?? (isCompletedForegroundBash ? 0 : undefined);
  return {
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(output.length === 0 ? {} : { output }),
  };
}

const OMP_COMPACTION_FAILURE_PATTERN = /\bcompaction failed\b/i;
const OMP_COMPACTION_NOOP_PATTERN =
  /\b(?:nothing to compact|already compacted)\b/i;
const ANTIGRAVITY_COMPACTION_NOOP_PATTERN =
  /\b(?:nothing to compact|no (?:conversation |prior |previous )?history to compact|no messages to compact)\b/i;
const ANTIGRAVITY_COMPACTION_FAILURE_PATTERN =
  /\b(?:not compacted|compaction failed)\b/i;

export function compactionOutcomeForEndTurn(
  dialect: AcpDialect,
  agentMessage: string,
): AcpCompactionOutcome {
  const text = agentMessage.trim();
  if (dialect.id === "antigravity" && text.length > 0) {
    const rest = text.replace(/^\s*⚠?\s*/u, "");
    if (
      dialect.limitNotices?.some((notice) => rest.startsWith(notice)) ||
      dialect.endTurnError?.(text) !== undefined ||
      ANTIGRAVITY_COMPACTION_FAILURE_PATTERN.test(text)
    ) {
      return { status: "failed", error: text };
    }
    if (ANTIGRAVITY_COMPACTION_NOOP_PATTERN.test(text)) {
      return { status: "skipped", detail: text };
    }
    return { status: "completed" };
  }
  if (dialect.id !== "omp") {
    return { status: "completed" };
  }
  if (!OMP_COMPACTION_FAILURE_PATTERN.test(text)) {
    return { status: "completed" };
  }
  return OMP_COMPACTION_NOOP_PATTERN.test(text)
    ? { status: "skipped", detail: text }
    : { status: "failed", error: text };
}

// omp relays a provider's HTTP error as its whole reply, `429 <body>`, adds ` retry-after-ms=<ms>` when the provider
// said when to retry, and ends the turn normally (F#7460). The body must be the provider's JSON error, or omp's
// no-body text, or carry that hint, so a reply that only quotes a 429 still completes.
const OMP_LIMIT_ERROR_PATTERN = /^429 (.+?)(?: retry-after-ms=(\d+))?$/su;
const providerErrorBodySchema = z.object({ error: z.object({}).passthrough() });

function isProviderErrorBody(body: string): boolean {
  if (body === "status code (no body)") {
    return true;
  }
  try {
    return providerErrorBodySchema.safeParse(JSON.parse(body)).success;
  } catch {
    return false;
  }
}

// omp relays a Codex stream error the same way, as `Codex error event: <message> (code=<code>)`, plus the retry hint
// when Codex sent one (F#7528). Only the usage-limit code counts; `status` is a number or a word like `failed`.
const OMP_CODEX_LIMIT_ERROR_PATTERN =
  /^Codex (?:error event|response failed)(?:: [^\n]+)? \(code=usage_limit_reached(?:, status=[\w-]+)?\)(?: retry-after-ms=(\d+))?$/u;

function retryAfterMs(hint: string | undefined): number | null {
  const ms = Number(hint);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function ompLimitError(
  reply: string,
): { resetsInMs: number | null } | undefined {
  const codex = OMP_CODEX_LIMIT_ERROR_PATTERN.exec(reply.trim());
  if (codex !== null) {
    return { resetsInMs: retryAfterMs(codex[1]) };
  }
  const match = OMP_LIMIT_ERROR_PATTERN.exec(reply.trim());
  if (match === null) {
    return undefined;
  }
  const [, body = "", hint] = match;
  if (hint === undefined && !isProviderErrorBody(body)) {
    return undefined;
  }
  return { resetsInMs: retryAfterMs(hint) };
}

// omp's Codex limit error is one short line, so a reply that grows past one stops being held.
function ompMayBeLimitNotice(reply: string): boolean {
  const text = reply.trimEnd();
  return (
    !/^Codex (?:error event|response failed)/u.test(text) ||
    (text.length <= 500 && !text.includes("\n"))
  );
}

export const OMP_ACP_DIALECT: AcpDialect = {
  id: "omp",
  commandResult: ompCommandResult,
  limitNotices: ["429 ", "Codex error event", "Codex response failed"],
  limitError: ompLimitError,
  mayBeLimitNotice: ompMayBeLimitNotice,
  isBusySession: (message) =>
    /Agent is already processing|\bsession_busy\b/i.test(message),
  retryBusyPrompt: true,
};

const openCodeCommandRawOutputSchema = z
  .object({
    output: z.unknown().optional(),
    metadata: z
      .object({
        exit: z.number().int().nullable().optional(),
        output: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function normalizeOpenCodeCommandEvent(
  event: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const parsed = openCodeCommandRawOutputSchema.safeParse(event.rawOutput);
  if (!parsed.success) {
    return event;
  }
  const rawOutput = parsed.data;
  const output =
    typeof rawOutput.output === "string"
      ? rawOutput.output
      : rawOutput.metadata?.output;
  const hasSharedOutput =
    rawOutput["stdout"] !== undefined ||
    rawOutput["stderr"] !== undefined ||
    rawOutput["output_for_prompt"] !== undefined;
  const hasSharedExitCode =
    rawOutput["exitCode"] !== undefined || rawOutput["exit_code"] !== undefined;
  const exitCode = rawOutput.metadata?.exit ?? undefined;
  if (
    (output === undefined || hasSharedOutput) &&
    (exitCode === undefined || hasSharedExitCode)
  ) {
    return event;
  }
  return {
    ...event,
    rawOutput: {
      ...rawOutput,
      ...(output === undefined || hasSharedOutput ? {} : { stdout: output }),
      ...(exitCode === undefined || hasSharedExitCode ? {} : { exitCode }),
    },
  };
}

// Two OpenCode versions sharing one data folder fail on each other's SQLite schema (#858).
function openCodeStartError(
  message: string,
  command: string,
): string | undefined {
  const mismatch = /no such column: ?["'`]?[\w.]*["'`]?/u.exec(message)?.[0];
  return mismatch === undefined
    ? undefined
    : `OpenCode's data may have been written by another OpenCode version (${mismatch}). Update or reinstall OpenCode, or remove the older copy if you have two. Cloudroom started ${command}.\n\n${message}`;
}

export const OPENCODE_ACP_DIALECT: AcpDialect = {
  id: "opencode",
  // OpenCode and Kilo keep every session, and `-c` resumes the latest one (#1236). Swapping the `acp` subcommand
  // keeps a wrapper launch (`npx -y opencode-ai acp`, `node kilo.js acp`) on the same CLI.
  deleteSessionArgs: (launchArgs, sessionId) => {
    const acp = launchArgs.lastIndexOf("acp");
    return acp < 0
      ? undefined
      : [...launchArgs.slice(0, acp), "session", "delete", sessionId];
  },
  normalizeCommandEvent: normalizeOpenCodeCommandEvent,
  startError: openCodeStartError,
};

export const FX_ACP_DIALECT: AcpDialect = {
  id: "fx",
  isNotice: (text) =>
    text.startsWith("[context] ") ||
    text.startsWith("skill discovery warning: "),
  // fx reports every model API failure as just "HTTP error" and stop reason "refused".
  errorMessages: {
    "HTTP error":
      "fx's model request failed (HTTP error). On Claude Fable, a known fx bug breaks the session after a turn that read files, and every later message fails. Start a new thread, or use Claude Code for Fable.",
  },
  stopReasons: {
    refused: "refusal",
    max_output_tokens: "max_tokens",
    max_model_turns: "max_turn_requests",
  },
  steerMeta: "fx",
  resumeSession: true,
  systemPromptLimit: 64 * 1024,
  isBusySession: (message) => message.includes("Session is busy"),
};

// Kimi ends a turn whose model request failed with a plain end_turn and logs the reason only to itself (#1721).
export const KIMI_ACP_DIALECT: AcpDialect = {
  id: "kimi",
  emptyTurnError:
    "Kimi Code ended the turn without replying. Kimi does this when its model request fails, such as hitting a plan limit, a network error or a server error. The reason is in Kimi's session log, in the .kimi-code/sessions folder in your home folder.",
  streamedArgsTitle: "Bash",
  // A prompt cancelled before its turn launched is never answered and every later one fails as busy (2.9), or it
  // is dropped unseen (2.5) (#3843).
  steerCancelWaitsForOutput: true,
};

const DURATION_UNIT_MS = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
} as const;

// Every held agy notice is a limit; one ending "Resets in 93h21m5s." also says when it lifts, so provider-retry and
// Accounts wait until then instead of an hour (#3995).
function antigravityLimitError(reply: string): { resetsInMs: number | null } {
  const reset = /\bResets in ((?:\d+\s*[dhms]\s*)+?)\.?\s*$/u.exec(reply)?.[1];
  let ms = 0;
  for (const [, count, unit] of reset?.matchAll(/(\d+)\s*([dhms])/gu) ?? [])
    ms +=
      Number(count) * DURATION_UNIT_MS[unit as keyof typeof DURATION_UNIT_MS];
  return {
    resetsInMs: reset !== undefined && Number.isSafeInteger(ms) ? ms : null,
  };
}

const ANTIGRAVITY_CREDIT_NOTICE = "Your AI credits balance is too low to continue.";

// A signed-out `agy acp` answers session/new with "Authentication required", so the picker offers `agy acp --login`.
export const ANTIGRAVITY_ACP_DIALECT: AcpDialect = {
  id: "antigravity",
  maintenance: ANTIGRAVITY_ACP_MAINTENANCE,
  prepareLaunch: prepareAntigravityLaunch,
  prepareRestore: moveAntigravitySession,
  manualPromptError: antigravityManualPromptError,
  defaultReasoningLevel: "high",
  // agy 1.5.12 lists no models when its own model list failed to load, yet takes one a second later, effort included.
  unlistedModelConfigId: "model",
  // agy reports its quota and executor errors as plain replies ("⚠ Individual quota reached. …",
  // "⚠ agent executor error: …"), not ACP errors, so hold them at turn start and check `endTurnError` after tool calls.
  limitNotices: [
    "Individual quota reached",
    "Third-party quota reached",
    ANTIGRAVITY_CREDIT_NOTICE,
    ANTIGRAVITY_VERIFY_NOTICE,
    ANTIGRAVITY_EXECUTOR_ERROR_PREFIX,
  ],
  limitError: antigravityLimitError,
  // Only the notice alone is Google's check or executor failure: a reply that goes on after it streams as it comes.
  // Executor errors require the leading "⚠" just like Core's `antigravity::executor_error` and `endTurnError`.
  mayBeLimitNotice: (reply, raw) =>
    (!reply.startsWith(ANTIGRAVITY_CREDIT_NOTICE) || reply.trim() === ANTIGRAVITY_CREDIT_NOTICE) &&
    (!reply.startsWith(ANTIGRAVITY_VERIFY_NOTICE) || reply.trim() === ANTIGRAVITY_VERIFY_NOTICE) &&
    (!reply.startsWith(ANTIGRAVITY_EXECUTOR_ERROR_PREFIX) ||
      (!reply.trim().includes("\n") && (raw === undefined || /^\s*⚠/u.test(raw)))),
  noticeError: (notice, agent) => {
    const trimmed = notice.trim();
    if (trimmed === ANTIGRAVITY_VERIFY_NOTICE) return antigravityVerifyError(agent);
    if (trimmed.startsWith(ANTIGRAVITY_EXECUTOR_ERROR_PREFIX)) return trimmed;
    return undefined;
  },
  endTurnError: antigravityExecutorError,
};

// Agent Zero runs on its own server and reaches the thread's folder only through its `a0` bridge's host tools, which
// it uses only when told to (ADR 20261116-153548). Core sends Cloud threads the same words (runtime/agent_zero.rs).
export const AGENT_ZERO_ACP_DIALECT: AcpDialect = {
  id: "agent-zero",
  workspaceInstructions: (cwd) =>
    `You run through the A0 CLI. The user's project folder is ${cwd} on the A0 CLI host. Do all file work and run every command there, with code_execution_remote and text_editor_remote. Never use code_execution_tool or your own server's files for this project.`,
  cumulativeText: true,
  steerWaits: true,
  stopEndsCommands: true,
  lateTextMs: 500,
};

// Hermes keeps its default model in config.yaml, as `model: <name>` or under `model.default`. Swapping the `acp`
// subcommand keeps `--profile` on the same profile.
const MODEL_NAME_PATTERN = /^\S{1,200}$/;

function hermesStartError(message: string): string | undefined {
  // Hermes's gateway keeps why a model switch failed and sends only this code. For a model the session lists itself,
  // the reason is almost always its own "<provider> is not connected: no API key or login was found for it".
  // The bridge's list of every offered model is dropped: the model is on it.
  const unresolved = /^Model "([^"]+)" rejected:[^]*?\bmodel_resolution_failed\b/i.exec(message);
  if (unresolved) {
    const model = unresolved[1]!;
    const provider = /^([\w-]+):/.exec(model)?.[1];
    return `Hermes couldn't use ${model}. Its provider${provider ? ` (${provider})` : ""} probably has no API key or login in Hermes. Run '${provider ? `hermes auth add ${provider}` : "hermes model"}' in a terminal, then retry, or pick a model from a provider you're signed in to. (model_resolution_failed)`;
  }
  if (/^Model ".*" rejected:/i.test(message)) {
    return undefined;
  }
  if (/Gateway draining:\s*update_paused|\bupdate_paused\b/i.test(message)) {
    return `Hermes is updating its background gateway right now (${message}). Wait a few seconds and retry.`;
  }
  if (/\bmodel_resolution_failed\b/i.test(message)) {
    return `Hermes could not resolve the selected model (${message}). Check that its provider is configured and signed in in Hermes.`;
  }
  if (
    /No module named 'anthropic'|pm install --extra anthropic/i.test(message) ||
    (/lazy installs are disabled/i.test(message) && /anthropic/i.test(message))
  ) {
    return `Hermes needs its optional 'anthropic' Python extra for this provider. Run 'hermes pm install --extra anthropic' and retry. (${message})`;
  }
  if (
    /\b(?:invalid_grant|refresh token|token has been revoked)\b/i.test(message)
  ) {
    return `Hermes's provider OAuth login expired or was revoked. Run 'hermes model' to sign in again. (${message})`;
  }
  if (/\bstorage_unavailable\b/i.test(message)) {
    return `Hermes's local session database (state.db) is temporarily locked or unavailable. Wait a moment and retry. (${message})`;
  }
  return undefined;
}

// Hermes sends the explanation as an assistant message before a generic JSON-RPC failure.
// Only fixed copy can enter the error path. The message can include arbitrary provider or chat text.
const HERMES_TURN_FAILED = /\badmitted_turn_failed\b/i;
const hermesFailureNotice: AcpDialect["failureNotice"] = (text, error) => {
  if (error && (error.code !== -32603 || !HERMES_TURN_FAILED.test(error.message))) return undefined;
  const reply = text.trimStart();
  const status = error?.httpStatus;
  if (status === 401 || (status === undefined && /^.{1,100} rejected your (?:API key|sign-in), so the model can't be reached\./u.test(reply))) {
    return "Hermes's provider rejected your login. Run 'hermes model' to sign in again or update your API key.";
  }
  if (status === 402 || (status === undefined && reply.startsWith("Billing or credits exhausted:"))) {
    return "Hermes's provider reported a billing or credit limit. Check your provider balance or switch models.";
  }
  if (status !== undefined && status >= 500) {
    return "The Hermes model server failed to answer. Retry or check the server logs.";
  }
  if (reply.startsWith("The model server rejected this request as too large")) {
    return "The model server rejected the request as too large. Retry or check the server's context window.";
  }
  if (/^Model '[^'\n]+' isn't available on .+?\. Pick a different model/u.test(reply)) {
    return "This model is unavailable on your Hermes provider. Choose another model with 'hermes model'.";
  }
  if (/^.{1,100} rejected this request as malformed, so the model didn't answer\./u.test(reply)) {
    return "The model server rejected the request. Check 'hermes logs errors' for the cause or switch models.";
  }
  return undefined;
};

// Words Hermes puts in its last message when a turn fails (its agent/turn_failure_copy.py), and the reason we count.
// Cloud has the same list: FAILURE_REASONS in core/src/runtime/hermes.rs.
const HERMES_FAILURE_REASONS: ReadonlyArray<readonly [words: string, code: string]> = [
  ["so the model can't be reached", "login"],
  ["Billing or credits exhausted", "billing"],
  ["rate-limited every one of", "rate_limit"],
  ["is rate-limiting requests right now", "rate_limit"],
  ["reported it was overloaded on all", "overloaded"],
  ["returned a server error on all", "server_error"],
  ["didn't respond in time on any of", "timeout"],
  ["didn't answer after", "no_answer"],
  ["' isn't available on ", "model_unavailable"],
  ["rejected this request as malformed", "malformed_request"],
  ["rejected this request as too large", "context_too_large"],
  ["has grown too large to send", "context_too_large"],
  ["has grown too long for", "context_too_large"],
  ["is too long for", "context_too_large"],
  ["hit its output length limit", "output_limit"],
  ["safety filter refused this request", "safety_filter"],
  ["refused this request because of a policy", "account_policy"],
  ["doesn't serve requests from the region", "region_blocked"],
  ["blocked the request before it reached the model", "firewall"],
  ["sent back an empty or broken reply", "empty_reply"],
  ["rejected the request and retrying won't help", "request_rejected"],
  ["Hermes hit an internal error", "hermes_error"],
  ["Hermes hit repeated errors", "hermes_error"],
];

// A fixed code and the provider's HTTP status, for our stats. Never Hermes's own words: those are already in the chat.
function hermesFailureReason(reply: string): string {
  if (reply.trim() === "") return "no_message";
  const code = HERMES_FAILURE_REASONS.find(([words]) => reply.includes(words))?.[1] ?? "unrecognized";
  const status = /: HTTP (\d{3})/u.exec(reply)?.[1];
  return status ? `${code}, HTTP ${status}` : code;
}

function hermesTurnError(message: string, reply = ""): string | undefined {
  if (HERMES_TURN_FAILED.test(message)) {
    return `Hermes's gateway failed the turn (${message}: ${hermesFailureReason(reply)}). Run 'hermes logs errors' in a terminal to see why.`;
  }
  if (/Gateway draining:\s*update_paused|\bGateway draining\b/i.test(message)) {
    return `Hermes's gateway paused for an update (${message}). Wait a few seconds and send your message again.`;
  }
  if (/Gateway disconnected/i.test(message)) {
    return `Hermes's gateway disconnected mid-turn, so the outcome is unknown. Your session is kept — check the thread or retry. (${message})`;
  }
  if (/\bacp_content_invalid\b/i.test(message)) {
    return `Hermes rejected the prompt content (${message}), usually because an attachment format or size isn't supported by the active model.`;
  }
  if (/\bmodel_resolution_failed\b/i.test(message)) {
    return `Hermes could not resolve the selected model (${message}). Check that its provider is configured and signed in in Hermes.`;
  }
  return undefined;
}

export const HERMES_ACP_DIALECT: AcpDialect = {
  id: "hermes",
  defaultModelArgs: (launchArgs) => {
    const acp = launchArgs.lastIndexOf("acp");
    return acp < 0
      ? undefined
      : [...launchArgs.slice(0, acp), "config", "get", "model"];
  },
  defaultModelName: (stdout) => {
    const lines = stdout.trim().split(/\r?\n/);
    const name =
      lines.find((line) => line.startsWith("default: "))?.slice(9) ??
      (lines.length === 1 ? lines[0] : undefined);
    const trimmed = name?.trim().replace(/^(["'])(.*)\1$/, "$2");
    return trimmed !== undefined &&
      MODEL_NAME_PATTERN.test(trimmed) &&
      !["null", "~", "{}", "[]"].includes(trimmed)
      ? trimmed
      : undefined;
  },
  // `hermes acp` starts Hermes's gateway when it isn't running, and a gateway it started stops once idle (#3605).
  modelListTimeoutError:
    "Hermes's gateway may still be starting. Retry in a moment, or run `hermes gateway install` to keep it running.",
  // A first start took 25 s on a fast machine. Below the runtime's 90 s and the server's 100 s, so the text above shows.
  modelListBudgetMs: 80_000,
  isBusySession: (message) =>
    /Session is busy|Gateway draining:\s*update_paused/i.test(message),
  startError: hermesStartError,
  failureNotice: hermesFailureNotice,
  formatTurnError: hermesTurnError,
  switchesModelInPlace: true,
};

const DIALECTS_BY_ID: ReadonlyMap<string, AcpDialect> = new Map([
  [DSH_DIALECT.id, DSH_DIALECT],
  [CURSOR_ACP_DIALECT.id, CURSOR_ACP_DIALECT],
  [GROK_ACP_DIALECT.id, GROK_ACP_DIALECT],
  [FX_ACP_DIALECT.id, FX_ACP_DIALECT],
  [OMP_ACP_DIALECT.id, OMP_ACP_DIALECT],
  [OPENCODE_ACP_DIALECT.id, OPENCODE_ACP_DIALECT],
  [OPENCLAW_ACP_DIALECT.id, OPENCLAW_ACP_DIALECT],
  [KIMI_ACP_DIALECT.id, KIMI_ACP_DIALECT],
  [ANTIGRAVITY_ACP_DIALECT.id, ANTIGRAVITY_ACP_DIALECT],
  [AGENT_ZERO_ACP_DIALECT.id, AGENT_ZERO_ACP_DIALECT],
  [HERMES_ACP_DIALECT.id, HERMES_ACP_DIALECT],
]);

const DIALECT_IDS_BY_COMMAND: Readonly<Record<string, string>> = {
  "cursor-agent": CURSOR_ACP_DIALECT.id,
  grok: GROK_ACP_DIALECT.id,
  fx: FX_ACP_DIALECT.id,
  omp: OMP_ACP_DIALECT.id,
  opencode: OPENCODE_ACP_DIALECT.id,
  openclaw: OPENCLAW_ACP_DIALECT.id,
  kimi: KIMI_ACP_DIALECT.id,
  agy: ANTIGRAVITY_ACP_DIALECT.id,
  a0: AGENT_ZERO_ACP_DIALECT.id,
  hermes: HERMES_ACP_DIALECT.id,
  "hermes-acp": HERMES_ACP_DIALECT.id,
};

export function resolveAcpDialect(launch: {
  dialectId?: string | undefined;
  command: string;
}): AcpDialect {
  if (launch.dialectId !== undefined) {
    return DIALECTS_BY_ID.get(launch.dialectId) ?? GENERIC_ACP_DIALECT;
  }
  const byCommand = DIALECT_IDS_BY_COMMAND[basename(launch.command)];
  return byCommand === undefined
    ? GENERIC_ACP_DIALECT
    : (DIALECTS_BY_ID.get(byCommand) ?? GENERIC_ACP_DIALECT);
}
