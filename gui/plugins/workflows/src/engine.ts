import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  canonicalJson,
  DEFAULT_SETTINGS,
  MAX_REPAIR_ATTEMPTS,
  RESULT_PROTOCOL_VERSION,
  truncateUtf8,
  WORKER_PROMPT_VERSION,
  WORKFLOW_CALL_CACHE_VERSION,
  WORKFLOW_REALTIME_CHANNEL,
  workflowSettingsSchema,
  type AgentCallOptions,
  type JsonObject,
  type JsonValue,
  type WorkflowCallView,
  type WorkflowRunView,
  type WorkflowSettings,
} from "./contract.js";
import { checkAgainstSchema, parseWorkflowScript, runInSandbox } from "./sandbox.js";
import { V175_RUN_REASON, type CallRow, type RunRow, type WorkflowStore } from "./store.js";

const MAX_NOTIFICATION_ATTEMPTS = 5;
const WORKFLOW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const VALID_REASONING = new Set(["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra", "persistent"]);
const VALID_PERMISSIONS = new Set(["accept-edits", "auto", "full"]);

type ReasoningEnum = "none" | "low" | "medium" | "high" | "xhigh" | "ultracode" | "max" | "ultra" | "persistent";
type PermissionEnum = "accept-edits" | "auto" | "full";

export interface SourceInput {
  script?: string;
  source?: string;
  scriptPath?: string;
  scriptPathBase?: string;
  name?: string;
}

interface PendingWorker {
  callId: string;
  runId: string;
  outputSchema: JsonObject | null;
  submittedStructured?: JsonValue;
  resolve: (value: JsonValue) => void;
  reject: (err: Error) => void;
}

const sha256Hex = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");

export function computeWorkflowCallCacheKey(input: {
  previousCacheKey: string | null;
  prompt: string;
  selection: {
    providerId: string;
    model: string;
    reasoningLevel: string;
    permissionMode: string;
  };
  outputSchema: JsonObject | null;
}): string {
  const payload: JsonObject = {
    version: WORKFLOW_CALL_CACHE_VERSION,
    previousCacheKey: input.previousCacheKey,
    prompt: input.prompt,
    selection: {
      providerId: input.selection.providerId,
      model: input.selection.model,
      reasoningLevel: input.selection.reasoningLevel,
      permissionMode: input.selection.permissionMode,
    },
    outputSchema: input.outputSchema,
    executionSemantics: {
      workerPromptVersion: WORKER_PROMPT_VERSION,
      resultProtocolVersion: RESULT_PROTOCOL_VERSION,
      maxRepairAttempts: MAX_REPAIR_ATTEMPTS,
    },
  };
  return sha256Hex(canonicalJson(payload));
}

function resolveInside(paths: path.PlatformPath, root: string, target: string): string {
  const base = paths.resolve(root);
  const full = paths.resolve(base, target);
  if (full !== base && !full.startsWith(`${base}${paths.sep}`)) {
    throw new Error("Workflow script path must stay inside the workspace root");
  }
  return full;
}

function parseRunSettings(raw: string): WorkflowSettings {
  try {
    const parsed = workflowSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function parseCallOptions(raw: string): AgentCallOptions {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as AgentCallOptions) : {};
  } catch {
    return {};
  }
}

function normalizePermission(raw: string): PermissionEnum | undefined {
  if (raw === "workspace-write" || raw === "readonly") return "accept-edits";
  if (raw === "full-access") return "full";
  return VALID_PERMISSIONS.has(raw) ? (raw as PermissionEnum) : undefined;
}

function normalizeReasoning(raw: string): ReasoningEnum | undefined {
  return VALID_REASONING.has(raw) ? (raw as ReasoningEnum) : undefined;
}

function formatStructuredPrompt(prompt: string, schema: JsonObject): string {
  return (
    `${prompt}\n\n` +
    `Use \`room_workflow_result\` to return your final response in the requested structured format. ` +
    `Call it exactly once with \`{"value": ...}\` satisfying this JSON Schema:\n` +
    `${JSON.stringify(schema, null, 2)}\n` +
    `If validation fails, fix the value and retry (at most ${MAX_REPAIR_ATTEMPTS} corrective turns).`
  );
}

export function buildRunView(run: RunRow, calls: readonly CallRow[]): WorkflowRunView {
  let description = "";
  let declaredPhases: Array<{ title: string; detail?: string }> = [];
  try {
    const parsed = parseWorkflowScript(run.source);
    description = parsed.meta.description;
    declaredPhases = [...parsed.meta.phases];
  } catch {}

  const toCallView = (c: CallRow): WorkflowCallView => {
    const opts = parseCallOptions(c.options_json);
    const label = (opts.label || opts.title || c.prompt.trim().split("\n")[0] || `Call #${c.call_index + 1}`).slice(0, 80);
    return {
      id: c.id,
      index: c.call_index,
      label,
      phase: opts.phase ?? null,
      status: c.status,
      provider: c.resolved_provider,
      model: c.resolved_model,
      reasoningLevel: c.resolved_reasoning_level,
      cached: c.replayed_from_call_id !== null,
      childThreadId: c.child_thread_id,
      providerRetryAttempts: c.provider_retry_attempts,
      repairAttempts: c.repair_attempts,
      error: c.error,
      createdAt: c.created_at,
      startedAt: c.started_at,
      finishedAt: c.finished_at,
    };
  };

  const phaseBuckets = new Map<string, { title: string; detail: string | null; calls: WorkflowCallView[] }>();
  for (const p of declaredPhases) {
    phaseBuckets.set(p.title, { title: p.title, detail: p.detail ?? null, calls: [] });
  }
  const unphasedCalls: WorkflowCallView[] = [];

  for (const row of calls) {
    const cv = toCallView(row);
    if (cv.phase) {
      const bucket = phaseBuckets.get(cv.phase) ?? { title: cv.phase, detail: null, calls: [] };
      bucket.calls.push(cv);
      phaseBuckets.set(cv.phase, bucket);
    } else {
      unphasedCalls.push(cv);
    }
  }

  return {
    id: run.id,
    name: run.name,
    description,
    status: run.status,
    currentPhase: run.phase,
    phases: [...phaseBuckets.values()],
    unphasedCalls,
    resultAvailable: run.result_json !== null,
    error: run.error,
    createdAt: run.created_at,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
  };
}

export class WorkflowEngine {
  #api: RoomPluginApi;
  #store: WorkflowStore;
  #settings: WorkflowSettings;
  #controllers = new Map<string, AbortController>();
  #workersByThread = new Map<string, PendingWorker>();
  #wakeQueue: (() => void) | null = null;

  constructor(api: RoomPluginApi, store: WorkflowStore, initialSettings: WorkflowSettings) {
    this.#api = api;
    this.#store = store;
    this.#settings = initialSettings;
  }

  updateSettings(next: WorkflowSettings): void {
    this.#settings = next;
    this.#poke();
  }

  get settings(): WorkflowSettings {
    return this.#settings;
  }

  #poke(): void {
    this.#wakeQueue?.();
    this.#wakeQueue = null;
  }

  #signalOrigin(originThreadId: string, runId: string): void {
    this.#api.realtime.publish(WORKFLOW_REALTIME_CHANNEL, { threadId: originThreadId, runId, at: Date.now() });
  }

  async resolveSource(input: SourceInput, originThreadId: string): Promise<{ source: string; name: string }> {
    const provided = [input.script !== undefined, input.source !== undefined, input.scriptPath !== undefined, input.name !== undefined].filter(Boolean);
    if (provided.length !== 1) {
      throw new Error("Provide exactly one of script, source, scriptPath, or name");
    }
    let raw: string;
    if (input.script !== undefined || input.source !== undefined) {
      raw = (input.script ?? input.source)!;
    } else {
      const thread = await this.#api.sdk.threads.get({ threadId: originThreadId });
      if (!thread.environmentId) throw new Error("Origin thread has no workspace environment");
      const env = await this.#api.sdk.environments.get({ environmentId: thread.environmentId });
      if (!env.path) throw new Error("Origin environment has no workspace path");

      const paths = path.win32.isAbsolute(env.path) && !path.posix.isAbsolute(env.path) ? path.win32 : path.posix;
      const candidates: string[] = [];
      if (input.name !== undefined) {
        const trimmed = input.name.trim();
        const slug = trimmed.endsWith(".js") ? trimmed.slice(0, -3) : trimmed;
        if (!WORKFLOW_NAME_RE.test(slug) || slug.includes("..")) {
          throw new Error(`Invalid workflow name "${input.name}"`);
        }
        candidates.push(
          paths.join(".cloudroom", "workflows", `${slug}.js`),
          paths.join(".bb", "workflows", `${slug}.js`),
        );
      } else {
        candidates.push(input.scriptPath!);
      }

      const envPath = env.path;
      const base = input.scriptPathBase && input.scriptPath ? input.scriptPathBase : envPath;
      // Pass verified rootPath so the host daemon enforces symlink confinement.
      const primaryHostId = (await this.#api.sdk.system?.config?.().catch(() => null))?.primaryHostId ?? null;
      const rootPath = primaryHostId === env.hostId ? await realpath(envPath).catch(() => envPath) : envPath;
      let read: Awaited<ReturnType<RoomPluginApi["sdk"]["files"]["read"]>> | null = null;
      let lastReadError: unknown = null;
      for (const rel of candidates) {
        const resolved = resolveInside(paths, envPath, paths.resolve(base, rel));
        try {
          read = await this.#api.sdk.files.read({
            path: resolved,
            rootPath,
            ...(env.hostId ? { hostId: env.hostId } : {}),
          });
          break;
        } catch (err) {
          lastReadError = err;
        }
      }
      if (!read) throw lastReadError;
      if (read.contentEncoding !== "utf8") throw new Error("Workflow script must be UTF-8 text");
      raw = read.content;
    }

    const parsed = parseWorkflowScript(raw);
    return { source: raw, name: parsed.meta.name };
  }

  validate(source: string) {
    const parsed = parseWorkflowScript(source);
    return { valid: true, meta: parsed.meta };
  }

  async start(input: {
    projectId: string;
    originThreadId: string;
    source: string;
    args: JsonValue;
    resumedFromRunId: string | null;
  }): Promise<RunRow> {
    const parsed = parseWorkflowScript(input.source);
    if (parsed.meta.argsSchema) {
      const check = checkAgainstSchema(parsed.meta.argsSchema, input.args);
      if (!check.ok) throw new Error(`Workflow args failed meta.argsSchema: ${check.error}`);
    }

    const origin = await this.#api.sdk.threads.get({ threadId: input.originThreadId });
    if (!origin.environmentId) throw new Error("Workflows require a thread with an active environment");
    const execDefaults =
      (await this.#api.sdk.threads.defaultExecutionOptions?.({ threadId: input.originThreadId }).catch(() => null)) ?? null;

    if (input.resumedFromRunId) {
      const prior = this.#store.getRun(input.resumedFromRunId);
      if (!prior) throw new Error(`Prior workflow run "${input.resumedFromRunId}" not found`);
      if (prior.replay_safety_version < 2) throw new Error(V175_RUN_REASON);
      if (prior.status === "queued" || prior.status === "running") {
        throw new Error("Can only resume from a completed, failed, or cancelled run");
      }
      if (prior.project_id !== input.projectId || prior.environment_id !== origin.environmentId) {
        throw new Error("Prior run must belong to the same project and environment");
      }
    }

    const run = this.#store.insertRun({
      projectId: input.projectId,
      originThreadId: input.originThreadId,
      environmentId: origin.environmentId,
      originProvider: origin.providerId ?? "claude-code",
      originModel: execDefaults?.model ?? "",
      originReasoningLevel: execDefaults?.reasoningLevel ?? "medium",
      originPermissionMode: execDefaults?.permissionMode ?? "full",
      name: parsed.meta.name,
      source: input.source,
      sourceHash: sha256Hex(input.source),
      argsJson: canonicalJson(input.args),
      resumedFromRunId: input.resumedFromRunId,
      settings: this.#settings,
    });
    this.#signalOrigin(run.origin_thread_id, run.id);
    this.#poke();
    return run;
  }

  getRun(runId: string): RunRow | null {
    return this.#store.getRun(runId);
  }

  getRunView(runId: string): WorkflowRunView | null {
    const run = this.#store.getRun(runId);
    return run ? buildRunView(run, this.#store.listCalls(run.id)) : null;
  }

  getLatestViewForThread(threadId: string): WorkflowRunView | null {
    const run = this.#store.getLatestForOrigin(threadId);
    return run ? buildRunView(run, this.#store.listCalls(run.id)) : null;
  }

  listActiveViewsForThread(threadId: string): WorkflowRunView[] {
    return this.#store.listActiveForOrigin(threadId).map((r) => buildRunView(r, this.#store.listCalls(r.id)));
  }

  listRuns(projectId: string, limit = 20): RunRow[] {
    return this.#store.listRuns(projectId, limit);
  }

  listCalls(runId: string): CallRow[] {
    return this.#store.listCalls(runId);
  }

  countCalls(runId: string): number {
    return this.#store.countCalls(runId);
  }

  listCallsPage(runId: string, cursor: number, limit: number): CallRow[] {
    return this.#store.listCallsPage(runId, cursor, limit);
  }

  async stop(runId: string): Promise<{ stopped: boolean; run: RunRow | null }> {
    const run = this.#store.getRun(runId);
    if (!run) return { stopped: false, run: null };
    if (run.status !== "queued" && run.status !== "running") return { stopped: false, run };

    this.#controllers.get(runId)?.abort(new Error("Workflow stopped by user"));
    const updated = this.#store.finishRun(runId, "cancelled", null, "Stopped by user");
    for (const call of this.#store.listCalls(runId)) {
      if (call.status === "queued" || call.status === "running") {
        this.#store.settleCall(call.id, "cancelled", null, "Stopped by user");
        if (call.child_thread_id) {
          this.#workersByThread.get(call.child_thread_id)?.reject(new Error("Workflow cancelled"));
          this.#workersByThread.delete(call.child_thread_id);
          await this.#api.sdk.threads.stop({ threadId: call.child_thread_id }).catch(() => {});
        }
      }
    }
    this.#signalOrigin(run.origin_thread_id, run.id);
    return { stopped: true, run: updated };
  }

  submitStructuredResult(threadId: string, value: JsonValue): { ok: true } | { ok: false; error: string } {
    const worker = this.#workersByThread.get(threadId);
    if (!worker || !worker.outputSchema) {
      return { ok: false, error: "This thread is not expecting a structured workflow result" };
    }
    const checked = checkAgainstSchema(worker.outputSchema, value);
    if (!checked.ok) return { ok: false, error: `Result failed schema validation: ${checked.error}` };
    worker.submittedStructured = value;
    return { ok: true };
  }

  agentConfigForThread(threadId: string): {
    terminal: boolean;
    outputSchema: JsonObject | null;
    instructions: string | null;
  } | null {
    const worker = this.#workersByThread.get(threadId);
    if (worker) {
      return {
        terminal: false,
        outputSchema: worker.outputSchema,
        instructions: worker.outputSchema
          ? `You are a Cloudroom workflow worker. Return your final structured output by calling room_workflow_result once with {"value": ...} matching this JSON Schema:\n${JSON.stringify(worker.outputSchema, null, 2)}`
          : "You are a Cloudroom workflow worker. Follow the prompt precisely; your final assistant reply is the return value.",
      };
    }
    const row = this.#store.getCallByThread(threadId);
    if (row) return { terminal: true, outputSchema: null, instructions: null };
    return null;
  }

  onThreadIdle(threadId: string, lastAssistantText: string | null): void {
    const worker = this.#workersByThread.get(threadId);
    if (!worker) return;
    if (worker.outputSchema) {
      if (worker.submittedStructured !== undefined) {
        this.#workersByThread.delete(threadId);
        this.#store.settleCall(worker.callId, "succeeded", JSON.stringify(worker.submittedStructured), null);
        worker.resolve(worker.submittedStructured);
        return;
      }
      const attempts = this.#store.incrementRepair(worker.callId);
      if (attempts <= MAX_REPAIR_ATTEMPTS) {
        void this.#api.sdk.threads
          .send({
            threadId,
            mode: "steer-if-active",
            input: [
              {
                type: "text",
                text: `You must call \`room_workflow_result\` with \`{"value": ...}\` matching:\n${JSON.stringify(worker.outputSchema, null, 2)}`,
                mentions: [],
              },
            ],
          })
          .catch((err) => {
            this.#workersByThread.delete(threadId);
            const msg = err instanceof Error ? err.message : String(err);
            this.#store.settleCall(worker.callId, "failed", null, msg);
            worker.reject(new Error(msg));
          });
        return;
      }
      this.#workersByThread.delete(threadId);
      const errMsg = "Worker finished without calling room_workflow_result";
      this.#store.settleCall(worker.callId, "failed", null, errMsg);
      worker.reject(new Error(errMsg));
      return;
    }

    this.#workersByThread.delete(threadId);
    const text = lastAssistantText ?? "";
    this.#store.settleCall(worker.callId, "succeeded", JSON.stringify(text), null);
    worker.resolve(text);
  }

  onThreadFailed(threadId: string, error: string): void {
    if (this.#failWorker(threadId, error)) {
      // Stop also cancels provider retries that could restart the worker after its call ended.
      void this.#api.sdk.threads.stop({ threadId }).catch(() => {});
    }
  }

  #failWorker(threadId: string, error: string): boolean {
    const worker = this.#workersByThread.get(threadId);
    if (!worker) return false;
    this.#workersByThread.delete(threadId);
    this.#store.settleCall(worker.callId, "failed", null, error);
    worker.reject(new Error(error));
    return true;
  }

  onThreadDeleted(threadId: string): void {
    this.#failWorker(threadId, "Worker thread was deleted");
  }

  async #stopV175Workers(signal: AbortSignal): Promise<void> {
    for (const call of this.#store.listV175WorkersToStop()) {
      if (signal.aborted) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        this.#api.sdk.threads.stop({ threadId: call.child_thread_id }).then(
          () => true,
          (err: unknown) => (err as { code?: unknown } | null)?.code === "thread_not_found",
        ),
        new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), 5_000))),
      ]).finally(() => clearTimeout(timer));
      if (stopped && !signal.aborted) this.#store.clearCallThread(call.id);
    }
  }

  async runWorkerLoop(signal: AbortSignal): Promise<void> {
    try {
      const { orphanedThreadIds } = this.#store.recoverInterruptedRuns();
      for (const tid of orphanedThreadIds) {
        await this.#api.sdk.threads.stop({ threadId: tid }).catch(() => {});
      }
      // In the background: slow stops must not hold up runs or reload. Unstopped ids retry next start.
      void this.#stopV175Workers(signal).catch((err) => this.#api.log.warn(`Stopping v175 workers failed: ${String(err)}`));
    } catch (err) {
      this.#api.log.warn(`Workflow startup recovery warning: ${err instanceof Error ? err.message : String(err)}`);
    }

    const activePromises = new Set<Promise<void>>();

    while (!signal.aborted) {
      try {
        this.#store.pruneExpired(this.#settings.retentionDays);
      } catch (err) {
        this.#api.log.warn(`Workflow retention cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Retry pending completion notifications for terminal runs
      try {
        for (const pending of this.#store.listPendingNotifications(MAX_NOTIFICATION_ATTEMPTS)) {
          if (signal.aborted) break;
          await this.#notifyOrigin(pending, parseRunSettings(pending.settings_json).maxNotificationBytes);
        }
      } catch (err) {
        this.#api.log.warn(`Workflow notification retry sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      while (!signal.aborted) {
        const claimed = this.#store.claimNextQueued(this.#settings.maxActiveRuns);
        if (!claimed) break;
        const job = this.#executeRun(claimed, signal).finally(() => {
          activePromises.delete(job);
          this.#poke();
        });
        activePromises.add(job);
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.#wakeQueue = null;
          resolve();
        }, 2_000);
        this.#wakeQueue = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            this.#wakeQueue = null;
            resolve();
          },
          { once: true },
        );
      });
    }

    for (const ac of this.#controllers.values()) ac.abort(new Error("Server stopping"));
    await Promise.allSettled(activePromises);
  }

  async #executeRun(run: RunRow, serviceSignal: AbortSignal): Promise<void> {
    const runSettings = parseRunSettings(run.settings_json);
    const ac = new AbortController();
    this.#controllers.set(run.id, ac);
    const onServiceAbort = () => ac.abort(new Error("Server stopping"));
    serviceSignal.addEventListener("abort", onServiceAbort, { once: true });
    const timeout = setTimeout(() => ac.abort(new Error("Workflow exceeded total run timeout")), runSettings.totalRunTimeoutMs);

    try {
      const parsed = parseWorkflowScript(run.source);
      const args = JSON.parse(run.args_json) as JsonValue;

      // Support replay from either resumed_from_run_id OR contiguous succeeded prefix after a restart requeue.
      const ownExisting = this.#store.listCalls(run.id);
      const isRequeued = ownExisting.length > 0;
      let priorCalls: CallRow[] = [];
      if (isRequeued) {
        let prefixLen = 0;
        for (const c of ownExisting) {
          if (c.call_index === prefixLen && c.status === "succeeded" && c.result_json !== null) {
            priorCalls.push(c);
            prefixLen += 1;
          } else {
            break;
          }
        }
        this.#store.deleteCallsFromIndex(run.id, prefixLen);
      } else if (run.resumed_from_run_id) {
        priorCalls = this.#store.listCalls(run.resumed_from_run_id);
      }

      let replayActive = priorCalls.length > 0;
      let callCounter = 0;
      let previousCacheKey: string | null = null;
      let currentPhase: string | null = null;

      const makeCapabilities = (depth: number) => ({
        phase: (title: string) => {
          currentPhase = title;
          this.#store.setPhase(run.id, title);
          this.#signalOrigin(run.origin_thread_id, run.id);
        },
        log: (msg: string) => {
          this.#api.log.info(`[workflow ${run.id}] ${msg}`);
        },
        budget: (live: { activeAgents: number; queuedAgents: number }) => ({
          agentCalls: callCounter,
          activeAgents: live.activeAgents,
          queuedAgents: live.queuedAgents,
          maxAgentCalls: runSettings.maxAgentCalls,
          maxConcurrentAgents: runSettings.maxConcurrentAgents,
          totalTokens: null as null,
        }),
        workflow: async (ref: JsonValue, childArgs: JsonValue, childSignal: AbortSignal): Promise<JsonValue> => {
          if (depth >= 1) {
            throw new Error("Nested workflow depth limit exceeded: workflows may invoke one child level only");
          }
          const srcInput: SourceInput =
            typeof ref === "string"
              ? { name: ref }
              : ref && typeof ref === "object" && !Array.isArray(ref)
                ? {
                    ...(typeof ref.name === "string" ? { name: ref.name } : {}),
                    ...(typeof ref.script === "string" ? { script: ref.script } : {}),
                    ...(typeof ref.scriptPath === "string" ? { scriptPath: ref.scriptPath } : {}),
                  }
                : (() => {
                    throw new Error("workflow() ref must be a workflow name or { name | script | scriptPath }");
                  })();
          const resolved = await this.resolveSource(srcInput, run.origin_thread_id);
          const childParsed = parseWorkflowScript(resolved.source);
          if (childParsed.meta.argsSchema) {
            const check = checkAgainstSchema(childParsed.meta.argsSchema, childArgs);
            if (!check.ok) throw new Error(`Nested workflow args failed schema: ${check.error}`);
          }
          const childVal = await runInSandbox({
            body: childParsed.body,
            args: childArgs,
            signal: childSignal,
            maxConcurrentAgents: runSettings.maxConcurrentAgents,
            nestingDepth: depth + 1,
            capabilities: makeCapabilities(depth + 1),
          });
          if (childParsed.meta.resultSchema) {
            const check = checkAgainstSchema(childParsed.meta.resultSchema, childVal);
            if (!check.ok) throw new Error(`Nested workflow result failed schema: ${check.error}`);
          }
          return childVal;
        },
        agent: async (prompt: string, opts: AgentCallOptions, agentSignal: AbortSignal): Promise<JsonValue> => {
          if (callCounter >= runSettings.maxAgentCalls) {
            throw new Error(`Exceeded maxAgentCalls (${runSettings.maxAgentCalls})`);
          }
          const idx = callCounter++;
          const provider = opts.provider ?? run.origin_provider;
          const model = opts.model ?? run.origin_model;
          const reasoningLevel = opts.reasoningLevel ?? run.origin_reasoning_level;
          const permissionMode = opts.permissionMode ?? run.origin_permission_mode;
          const outputSchema = opts.outputSchema ?? opts.schema ?? null;
          const effectiveLabel = opts.label ?? opts.title;
          const effectiveOpts: AgentCallOptions = {
            ...opts,
            ...(effectiveLabel ? { label: effectiveLabel } : {}),
            ...(outputSchema ? { outputSchema } : {}),
            ...(currentPhase && !opts.phase ? { phase: currentPhase } : {}),
          };
          const optionsJson = canonicalJson(effectiveOpts as unknown as JsonValue);
          const cacheKey = computeWorkflowCallCacheKey({
            previousCacheKey,
            prompt,
            selection: { providerId: provider, model, reasoningLevel, permissionMode },
            outputSchema,
          });
          previousCacheKey = cacheKey;

          const priorMatch = replayActive ? priorCalls[idx] : undefined;
          if (priorMatch && priorMatch.status === "succeeded" && priorMatch.cache_key === cacheKey && priorMatch.result_json !== null) {
            if (!isRequeued) {
              this.#store.insertCall({
                runId: run.id,
                callIndex: idx,
                cacheKey,
                prompt,
                optionsJson,
                provider,
                model,
                reasoningLevel,
                permissionMode,
                status: "succeeded",
                resultJson: priorMatch.result_json,
                replayedFromCallId: priorMatch.id,
                replaySource: "resume",
              });
            }
            this.#signalOrigin(run.origin_thread_id, run.id);
            return JSON.parse(priorMatch.result_json) as JsonValue;
          }
          if (replayActive && isRequeued) {
            this.#store.deleteCallsFromIndex(run.id, idx);
          }
          replayActive = false;

          const call = this.#store.insertCall({
            runId: run.id,
            callIndex: idx,
            cacheKey,
            prompt,
            optionsJson,
            provider,
            model,
            reasoningLevel,
            permissionMode,
            status: "queued",
          });
          this.#signalOrigin(run.origin_thread_id, run.id);

          const spawnReasoning = normalizeReasoning(reasoningLevel);
          const spawnPermission = normalizePermission(permissionMode);
          const workerPrompt = outputSchema ? formatStructuredPrompt(prompt, outputSchema) : prompt;

          const child = await this.#api.sdk.threads.spawn({
            projectId: run.project_id,
            parentThreadId: run.origin_thread_id,
            title: (effectiveLabel || `${run.name} #${idx + 1}`).slice(0, 100),
            visibility: "hidden",
            providerId: provider,
            ...(model ? { model } : {}),
            ...(spawnReasoning ? { reasoningLevel: spawnReasoning } : {}),
            ...(spawnPermission ? { permissionMode: spawnPermission } : {}),
            environment: { type: "reuse", environmentId: run.environment_id },
            prompt: workerPrompt,
          });
          this.#store.attachThread(call.id, child.id);
          this.#signalOrigin(run.origin_thread_id, run.id);

          return await new Promise<JsonValue>((resolve, reject) => {
            const onAbort = () => {
              this.#workersByThread.delete(child.id);
              this.#store.settleCall(call.id, "cancelled", null, "Workflow cancelled");
              void this.#api.sdk.threads.stop({ threadId: child.id }).catch(() => {});
              reject(new Error("Workflow cancelled"));
            };
            if (agentSignal.aborted) {
              onAbort();
              return;
            }
            agentSignal.addEventListener("abort", onAbort, { once: true });
            this.#workersByThread.set(child.id, {
              callId: call.id,
              runId: run.id,
              outputSchema,
              resolve: (val) => {
                agentSignal.removeEventListener("abort", onAbort);
                this.#signalOrigin(run.origin_thread_id, run.id);
                resolve(val);
              },
              reject: (err) => {
                agentSignal.removeEventListener("abort", onAbort);
                this.#signalOrigin(run.origin_thread_id, run.id);
                reject(err);
              },
            });
          });
        },
      });

      const result = await runInSandbox({
        body: parsed.body,
        args,
        signal: ac.signal,
        maxConcurrentAgents: runSettings.maxConcurrentAgents,
        nestingDepth: 0,
        capabilities: makeCapabilities(0),
      });

      if (parsed.meta.resultSchema) {
        const check = checkAgainstSchema(parsed.meta.resultSchema, result);
        if (!check.ok) throw new Error(`Workflow return value failed meta.resultSchema: ${check.error}`);
      }

      const finished = this.#store.finishRun(run.id, "succeeded", JSON.stringify(result), null);
      if (finished) await this.#notifyOrigin(finished, runSettings.maxNotificationBytes);
    } catch (err) {
      // If aborted due to server shutdown, leave run queued/running for startup recovery instead of failing it.
      if (serviceSignal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      const status = ac.signal.aborted && msg.includes("stopped") ? "cancelled" : "failed";
      const finished = this.#store.finishRun(run.id, status, null, msg);
      if (finished) await this.#notifyOrigin(finished, runSettings.maxNotificationBytes);
    } finally {
      clearTimeout(timeout);
      serviceSignal.removeEventListener("abort", onServiceAbort);
      this.#controllers.delete(run.id);
      this.#signalOrigin(run.origin_thread_id, run.id);
    }
  }

  async #notifyOrigin(run: RunRow, maxBytes: number): Promise<void> {
    if (run.notification_sent) return;
    const summary =
      run.status === "succeeded"
        ? `Workflow "${run.name}" (${run.id}) succeeded.\n\nResult:\n${run.result_json ?? "null"}`
        : `Workflow "${run.name}" (${run.id}) ${run.status}: ${run.error ?? "unknown error"}`;
    const body = truncateUtf8(summary, maxBytes);
    try {
      await this.#api.sdk.threads.send({
        threadId: run.origin_thread_id,
        mode: "steer-if-active",
        // v175 sent results agent-only; keep that for its migrated runs.
        input: [{ type: "text", text: body, mentions: [], ...(run.replay_safety_version < 2 ? { visibility: "agent-only" as const } : {}) }],
      });
      this.#store.markNotified(run.id, "delivered", null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#store.recordNotificationRetryFailure(run.id, msg, MAX_NOTIFICATION_ATTEMPTS);
    }
  }
}
