import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_CONFIG,
  PERCENT_MAX,
  PERCENT_MIN,
  TOKENS_MIN,
  autoCompactConfigSchema,
  evaluateAutoCompact,
  formatRuleSummary,
  formatTokens,
  normalizeConfig,
  overrideKey,
  parsePercentInput,
  parseTokenInput,
  replaceOverride,
  resolveClaudeAutoCompactWindow,
  resolveCompactRule,
  type AutoCompactConfig,
  type AutoCompactOverride,
  type CompactRule,
} from "./src/config.js";

const STORAGE_KEY = "config";
export const CONFIG_CHANGED_CHANNEL = "config.changed";
const MAX_FAILURES = 2;
const MAX_TRACKED_THREADS = 2_000;
/** Wait past push-notifications' 2s coalesce window and Cloud Core's post-idle usage flush. */
const DEFAULT_IDLE_DELAY_MS = 3_500;

export const autoCompactRpcContract = defineRpcContract({
  getView: {
    input: z.object({}).strict(),
    output: z.object({
      config: autoCompactConfigSchema,
      providers: z.array(z.object({ id: z.string(), displayName: z.string(), supportsCompact: z.boolean() })),
    }),
  },
  listModels: {
    input: z.object({ providerId: z.string().min(1) }).strict(),
    output: z.object({ models: z.array(z.object({ id: z.string(), displayName: z.string() })) }),
  },
  saveConfig: {
    input: autoCompactConfigSchema,
    output: z.object({ config: autoCompactConfigSchema }),
  },
});

interface ThreadState {
  attentionAt: number;
  pending: boolean;
  wasRead: boolean;
  failures: number;
  stalled: boolean;
  pendingRule: CompactRule | null;
}

const idleState = (attentionAt: number, failures: number, stalled = false): ThreadState => ({
  attentionAt,
  pending: false,
  wasRead: false,
  failures,
  stalled,
  pendingRule: null,
});

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function isUnsupportedCompactError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return (
    code === "cloudroom_unsupported" ||
    /does not support (?:manual )?(?:context )?compaction|cloud compaction is not enabled|cloudroom_unsupported/i.test(
      errorMessage(error),
    )
  );
}

function isEligibleThread(
  t: {
    status: string;
    archivedAt: number | null;
    deletedAt: number | null;
    parentThreadId: string | null;
    originPluginId: string | null;
    visibility: string;
    queuedMessageCount?: number;
    activeBackgroundAgentCount?: number;
    activeBackgroundCommandCount?: number;
    activeWorkflowCount?: number;
  },
  checkBusy: boolean,
): boolean {
  if (
    t.status !== "idle" ||
    t.archivedAt !== null ||
    t.deletedAt !== null ||
    t.parentThreadId !== null ||
    t.originPluginId === "director" ||
    t.visibility === "hidden"
  ) {
    return false;
  }
  return (
    !checkBusy ||
    ((t.queuedMessageCount ?? 0) === 0 &&
      (t.activeBackgroundAgentCount ?? 0) === 0 &&
      (t.activeBackgroundCommandCount ?? 0) === 0 &&
      (t.activeWorkflowCount ?? 0) === 0)
  );
}

function parseFlags(args: readonly string[], names: readonly string[]): { ok: true; values: Record<string, string | undefined> } | { ok: false; error: string } {
  const values: Record<string, string | undefined> = {};
  for (const name of names) {
    const idx = args.indexOf(name);
    if (idx === -1) continue;
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("--")) return { ok: false, error: `${name} requires a value.` };
    values[name] = next.trim();
  }
  return { ok: true, values };
}

export function createAutoCompactPlugin(options: { idleDelayMs?: number } = {}) {
  const idleDelayMs = options.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS;

  return async function plugin(room: RoomPluginApi) {
    let config = DEFAULT_CONFIG;
    try {
      const stored = await room.storage.kv.get<unknown>(STORAGE_KEY);
      if (stored !== null && stored !== undefined) {
        const parsed = autoCompactConfigSchema.safeParse(stored);
        if (parsed.success) config = normalizeConfig(parsed.data);
        else room.log.warn("Saved auto-compact settings could not be parsed; using defaults.");
      }
    } catch (error) {
      room.log.warn(`Could not read auto-compact settings: ${errorMessage(error)}`);
    }

    const states = new Map<string, ThreadState>();
    const lastClaudeWindow = new Map<string, string>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const inFlight = new Set<string>();
    const unsupported = new Set<string>();

    function noteClaudeWindow(threadId: string, key: string): boolean {
      if (lastClaudeWindow.get(threadId) === key) return false;
      lastClaudeWindow.delete(threadId);
      lastClaudeWindow.set(threadId, key);
      if (lastClaudeWindow.size > MAX_TRACKED_THREADS) {
        const oldest = lastClaudeWindow.keys().next().value;
        if (oldest !== undefined) lastClaudeWindow.delete(oldest);
      }
      return true;
    }

    function cancelTimer(threadId: string): void {
      const timer = timers.get(threadId);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(threadId);
      }
    }

    function setState(threadId: string, next: ThreadState): void {
      states.delete(threadId);
      states.set(threadId, next);
      if (states.size > MAX_TRACKED_THREADS) {
        const oldest = states.keys().next().value;
        if (oldest !== undefined) states.delete(oldest);
      }
    }

    async function saveConfig(next: AutoCompactConfig): Promise<AutoCompactConfig> {
      const normalized = normalizeConfig(autoCompactConfigSchema.parse(next));
      await room.storage.kv.set(STORAGE_KEY, normalized);
      config = normalized;
      for (const [id, entry] of states) {
        if (entry.failures > 0 || entry.stalled) states.set(id, { ...entry, failures: 0, stalled: false });
      }
      room.realtime.publish(CONFIG_CHANGED_CHANNEL, { config: normalized });
      return normalized;
    }

    async function evaluateAndCompact(threadId: string): Promise<void> {
      if (!config.enabled || inFlight.has(threadId)) return;
      inFlight.add(threadId);
      try {
        const live = await room.sdk.threads.get({ threadId }).catch(() => null);
        if (!live || !isEligibleThread(live, true)) return;

        const prev = states.get(live.id);
        const failures = prev?.failures ?? 0;
        const capKey = `${live.executionTarget ?? "local"}:${live.providerId}`;
        if (prev?.pending || prev?.attentionAt === live.latestAttentionAt || failures >= MAX_FAILURES || unsupported.has(capKey)) {
          return;
        }

        let model: string | null = null;
        if (config.overrides.some((o) => o.providerId === live.providerId && o.model !== null)) {
          const exec = await room.sdk.threads.defaultExecutionOptions({ threadId: live.id }).catch(() => null);
          model = exec?.model ?? null;
          if (model === null) return; // Fail closed when per-model overrides exist.
        }

        const rule = resolveCompactRule(config, live.providerId, model);
        if (!rule || (rule.percent === null && rule.maxTokens === null)) return;

        const { usage } = await room.sdk.threads.context({ threadId: live.id }).catch(() => ({ usage: null }));
        const decision = evaluateAutoCompact(rule, usage);
        if (!decision.trigger || prev?.stalled) {
          setState(live.id, idleState(live.latestAttentionAt, failures, Boolean(decision.trigger && prev?.stalled)));
          return;
        }

        setState(live.id, {
          attentionAt: live.latestAttentionAt,
          pending: true,
          wasRead: (live.lastReadAt ?? 0) >= live.latestAttentionAt,
          failures,
          stalled: false,
          pendingRule: rule,
        });
        try {
          await room.sdk.threads.compact({ threadId: live.id });
          room.log.info(`Auto-compacted ${live.id} (${live.providerId}${model ? `/${model}` : ""}, ${decision.reason})`);
        } catch (error) {
          if (isUnsupportedCompactError(error)) unsupported.add(capKey);
          room.log.debug(`Auto-compact skipped for ${live.id}: ${errorMessage(error)}`);
          setState(live.id, idleState(live.latestAttentionAt, failures + 1));
        }
      } finally {
        inFlight.delete(threadId);
      }
    }

    room.events.on("thread.idle", async ({ thread, notify }) => {
      if (notify === false || !isEligibleThread(thread, false)) return;

      const prev = states.get(thread.id);
      if (prev?.pending) {
        cancelTimer(thread.id);
        const compacted = thread.latestAttentionAt > prev.attentionAt;
        if (compacted && prev.wasRead) await room.sdk.threads.markRead({ threadId: thread.id }).catch(() => {});
        let stalled = false;
        if (compacted && prev.pendingRule) {
          const { usage } = await room.sdk.threads.context({ threadId: thread.id }).catch(() => ({ usage: null }));
          stalled = evaluateAutoCompact(prev.pendingRule, usage).trigger;
        }
        setState(thread.id, idleState(thread.latestAttentionAt, compacted ? 0 : prev.failures, stalled));
        return;
      }

      if (!config.enabled || prev?.attentionAt === thread.latestAttentionAt || (prev?.failures ?? 0) >= MAX_FAILURES) return;

      cancelTimer(thread.id);
      if (idleDelayMs <= 0) {
        await evaluateAndCompact(thread.id);
        return;
      }
      const timer = setTimeout(() => {
        timers.delete(thread.id);
        void evaluateAndCompact(thread.id);
      }, idleDelayMs);
      timer.unref?.();
      timers.set(thread.id, timer);
    });

    const dropThread = ({ thread }: { thread: { id: string } }) => {
      cancelTimer(thread.id);
      states.delete(thread.id);
      lastClaudeWindow.delete(thread.id);
    };
    room.events.on("thread.active", ({ thread }) => cancelTimer(thread.id));
    room.events.on("thread.archived", dropThread);
    room.events.on("thread.deleted", dropThread);
    room.events.on("thread.failed", ({ thread }) => {
      cancelTimer(thread.id);
      const prev = states.get(thread.id);
      if (prev?.pending) setState(thread.id, idleState(thread.latestAttentionAt, prev.failures + 1));
    });

    // When Auto-compact is on for Claude Code, raise/sync Claude's own 400k window to match.
    room.providers.experimental_contributeEnv("claude-code", async (ctx) => {
      if (!ctx.threadId) return [];
      if (!config.enabled) {
        if (lastClaudeWindow.delete(ctx.threadId)) {
          room.log.info(`Claude auto-compact window for ${ctx.threadId}: cleared (Auto-compact off)`);
        }
        return [];
      }
      const thread = await room.sdk.threads.get({ threadId: ctx.threadId }).catch(() => null);
      if (thread && (thread.parentThreadId !== null || thread.originPluginId === "director")) {
        lastClaudeWindow.delete(ctx.threadId);
        return [];
      }
      let model = ctx.model ?? null;
      if (model === null) {
        const exec = await room.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId }).catch(() => null);
        model = exec?.model ?? null;
        if (model === null && config.overrides.some((o) => o.providerId === "claude-code" && o.model !== null)) {
          if (noteClaudeWindow(ctx.threadId, "missing-model")) {
            room.log.warn(`Claude auto-compact window skipped for ${ctx.threadId}: thread model unavailable`);
          }
          return [];
        }
      }
      const window = resolveClaudeAutoCompactWindow(config, model);
      if (noteClaudeWindow(ctx.threadId, `${model ?? ""}:${window ?? "default"}`)) {
        room.log.info(
          `Claude auto-compact window for ${ctx.threadId} (${model ?? "default model"}): ${
            window === null ? "Claude default (disabled by rule)" : `${formatTokens(window)} (${window})`
          }`,
        );
      }
      return window === null
        ? []
        : [{ name: "CLAUDE_CODE_AUTO_COMPACT_WINDOW", value: String(window), reason: "Cloudroom Auto-compact limit" }];
    });

    room.rpc.register(autoCompactRpcContract, {
      async getView() {
        const [exec, sys] = await Promise.all([
          room.sdk.system.executionOptions({ signal: AbortSignal.timeout(10_000) }).catch(() => null),
          room.sdk.system.config({ signal: AbortSignal.timeout(10_000) }).catch(() => null),
        ]);
        const hidden = new Set(sys?.generalSettings.hiddenProviderIds ?? []);
        const providers = (exec?.providers ?? [])
          .filter((p) => p.id !== "cloudroom-agent" && p.id !== "uncensored" && !hidden.has(p.id))
          .map((p) => ({ id: p.id, displayName: p.displayName, supportsCompact: p.capabilities.supportsManualCompaction === true }));
        return { config, providers };
      },
      async listModels({ providerId }) {
        const result = await room.sdk.system.executionOptions({ providerId, signal: AbortSignal.timeout(15_000) }).catch(() => null);
        const seen = new Set<string>();
        const models = (result?.models ?? []).flatMap((m) =>
          seen.has(m.model) ? [] : (seen.add(m.model), [{ id: m.model, displayName: m.displayName }]),
        );
        return { models };
      },
      async saveConfig(next) {
        return { config: await saveConfig(next) };
      },
    });

    room.cli.register({
      name: "auto-compact",
      summary: "Configure automatic context compaction between turns",
      commands: [
        { name: "status", summary: "Show current auto-compact settings", usage: "room-cli auto-compact status [--json]" },
        { name: "on", summary: "Enable auto-compact", usage: "room-cli auto-compact on" },
        { name: "off", summary: "Disable auto-compact", usage: "room-cli auto-compact off" },
        { name: "set", summary: "Update default or override thresholds", usage: "room-cli auto-compact set [--percent 75|off] [--tokens 200k|off] [--provider ID] [--model ID] [--disable]" },
        { name: "remove", summary: "Remove a harness or model override", usage: "room-cli auto-compact remove --provider ID [--model ID]" },
      ],
      async run(argv) {
        const [command, ...args] = argv;
        const json = args.includes("--json");
        const reply = (saved: AutoCompactConfig, text: string) => ({
          exitCode: 0,
          stdout: json ? `${JSON.stringify(saved, null, 2)}\n` : `${text}\n`,
        });
        const fail = (stderr: string) => ({ exitCode: 2, stderr: `${stderr}\n` });

        if (!command || command === "status") {
          return reply(
            config,
            [
              `Auto-compact: ${config.enabled ? "on" : "off"}`,
              `Default: ${formatRuleSummary(config)}`,
              ...config.overrides.map((o) => `Override (${o.model ? `${o.providerId} / ${o.model}` : o.providerId}): ${formatRuleSummary(o)}`),
            ].join("\n"),
          );
        }
        if (command === "on" || command === "off") {
          const saved = await saveConfig({ ...config, enabled: command === "on" });
          return reply(saved, `Auto-compact is now ${saved.enabled ? "on" : "off"}.`);
        }

        const parsed = parseFlags(args, ["--provider", "--model", "--percent", "--tokens"]);
        if (!parsed.ok) return fail(parsed.error);
        const providerId = parsed.values["--provider"] || null;
        const model = parsed.values["--model"] || null;

        if (command === "remove") {
          if (!providerId) return fail("Usage: room-cli auto-compact remove --provider ID [--model ID]");
          const saved = await saveConfig({ ...config, overrides: replaceOverride(config.overrides, providerId, model, null) });
          return reply(saved, `Removed override (${providerId}${model ? ` / ${model}` : ""}).`);
        }
        if (command !== "set") return fail("Usage: room-cli auto-compact <status|on|off|set|remove> [options]");
        if (model && !providerId) return fail("--model requires --provider.");

        const rawPercent = parsed.values["--percent"];
        const rawTokens = parsed.values["--tokens"];
        const disable = args.includes("--disable");
        if (rawPercent === undefined && rawTokens === undefined && !disable) {
          return fail("Provide at least one of --percent, --tokens, or --disable.");
        }
        if (disable && !providerId) {
          return fail("--disable requires --provider (use `room-cli auto-compact off` to turn off globally).");
        }

        const percent = rawPercent !== undefined ? parsePercentInput(rawPercent) : undefined;
        if (rawPercent !== undefined && percent === undefined) {
          return fail(`Invalid --percent: use an integer from ${PERCENT_MIN} to ${PERCENT_MAX}, or "off".`);
        }
        const maxTokens = rawTokens !== undefined ? parseTokenInput(rawTokens) : undefined;
        if (rawTokens !== undefined && maxTokens === undefined) {
          return fail(`Invalid --tokens: use a value like 200k or 1m (${formatTokens(TOKENS_MIN)}–10M), or "off".`);
        }

        if (!providerId) {
          const saved = await saveConfig({
            ...config,
            ...(percent !== undefined ? { percent } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          });
          return reply(saved, `Default updated: ${formatRuleSummary(saved)}.`);
        }

        const existing = config.overrides.find((o) => overrideKey(o.providerId, o.model) === overrideKey(providerId, model));
        const entry: AutoCompactOverride = {
          providerId,
          model,
          disabled: disable,
          percent: disable ? null : (percent !== undefined ? percent : (existing?.percent ?? config.percent ?? DEFAULT_CONFIG.percent)),
          maxTokens: disable ? null : (maxTokens !== undefined ? maxTokens : (existing?.maxTokens ?? null)),
        };
        const saved = await saveConfig({ ...config, overrides: replaceOverride(config.overrides, providerId, model, entry) });
        return reply(saved, `Override saved (${providerId}${model ? ` / ${model}` : ""}): ${formatRuleSummary(entry)}.`);
      },
    });
  };
}

export default createAutoCompactPlugin();
