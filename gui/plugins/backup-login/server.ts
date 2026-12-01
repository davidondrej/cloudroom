import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_CONFIG,
  PROVIDERS,
  STATE_CHANGED,
  backupLoginRpcContract,
  configSchema,
  providerSchema,
  switchRecordSchema,
  type BackupLoginConfig,
  type BackupLoginState,
  type Provider,
  type SwitchRecord,
} from "./src/contract.js";
import {
  accountLabel,
  accountListSchema,
  atLimit,
  extractTurnModel,
  hasExhaustedWindow,
  isConfirmedPlanLimit,
  pickBackupAccount,
  randomDelayMs,
  type AccountEntry,
} from "./src/policy.js";

const ACCOUNTS_PLUGIN = "accounts";
const CONFIG_KEY = "config:v1";
const HISTORY_KEY = "history:v1";
const COOLDOWNS_KEY = "cooldowns:v1";

const DEFAULT_MIN_DELAY_MS = 15_000;
const DEFAULT_MAX_DELAY_MS = 45_000;
const DEFAULT_COOLDOWN_MS = 10 * 60_000;
const MAX_HISTORY = 10;

export { backupLoginRpcContract };

export interface BackupLoginOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  cooldownMs?: number;
  now?: () => number;
  rand?: () => number;
}

interface PendingBatch {
  hasCloud: boolean;
  hasLocal: boolean;
  confirmedPlanLimit: boolean;
  models: Set<string>;
  modelLookups: Promise<void>[];
  configVersion: number;
  initialSnapshot: Promise<string | null>;
  timer: ReturnType<typeof setTimeout> | null;
}

function loadConfig(raw: unknown): BackupLoginConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    return { ...DEFAULT_CONFIG, providers: { ...DEFAULT_CONFIG.providers } };
  }
  return normalizeConfig(parsed.data);
}

function normalizeConfig(config: BackupLoginConfig): BackupLoginConfig {
  if (config.riskAccepted) return config;
  return {
    riskAccepted: false,
    providers: {
      "claude-code": false,
      codex: false,
      "acp-cursor": false,
      "acp-antigravity": false,
    },
  };
}

function loadHistory(raw: unknown): SwitchRecord[] {
  const parsed = z.array(switchRecordSchema).safeParse(raw);
  return parsed.success ? parsed.data.slice(0, MAX_HISTORY) : [];
}

function loadCooldowns(raw: unknown): Map<Provider, number> {
  const parsed = z.record(z.string(), z.number()).safeParse(raw);
  const map = new Map<Provider, number>();
  if (!parsed.success) return map;
  for (const provider of PROVIDERS) {
    const ts = parsed.data[provider];
    if (typeof ts === "number" && Number.isFinite(ts)) map.set(provider, ts);
  }
  return map;
}

export function createBackupLoginPlugin(options: BackupLoginOptions = {}) {
  const minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const now = options.now ?? Date.now;
  const rand = options.rand ?? Math.random;

  return async function backupLoginPlugin(room: RoomPluginApi): Promise<void> {
    let config = loadConfig(await room.storage.kv.get<unknown>(CONFIG_KEY));
    let history = loadHistory(await room.storage.kv.get<unknown>(HISTORY_KEY));
    const lastSwitchAt = loadCooldowns(
      await room.storage.kv.get<unknown>(COOLDOWNS_KEY),
    );
    let configVersion = 0;
    let disposed = false;

    const pending = new Map<Provider, PendingBatch>();
    const switching = new Set<Provider>();

    const currentState = (): BackupLoginState => ({
      config,
      history,
    });

    const isAuthorized = (provider: Provider, version: number): boolean =>
      !disposed &&
      configVersion === version &&
      config.riskAccepted &&
      config.providers[provider];

    const clearPending = (provider?: Provider): void => {
      if (provider !== undefined) {
        const batch = pending.get(provider);
        if (batch?.timer) clearTimeout(batch.timer);
        pending.delete(provider);
        return;
      }
      for (const batch of pending.values()) {
        if (batch.timer) clearTimeout(batch.timer);
      }
      pending.clear();
    };

    room.onDispose(() => {
      disposed = true;
      clearPending();
    });

    const saveCooldown = async (provider: Provider, ts: number): Promise<void> => {
      lastSwitchAt.set(provider, ts);
      if (disposed) return;
      const record: Record<string, number> = {};
      for (const [key, value] of lastSwitchAt.entries()) record[key] = value;
      await room.storage.kv.set(COOLDOWNS_KEY, record).catch(() => {});
    };

    const listAccounts = async (
      provider: Provider,
    ): Promise<AccountEntry[] | null> => {
      try {
        const raw: unknown = await room.sdk.plugins.callRpc({
          pluginId: ACCOUNTS_PLUGIN,
          method: "accounts.list",
          input: { provider },
          outputSchema: accountListSchema,
          signal: AbortSignal.timeout(10_000),
        });
        const parsed = accountListSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      } catch (error) {
        if (!disposed) {
          const message = error instanceof Error ? error.message : String(error);
          room.log.warn(
            `Backup Login: could not read ${provider} accounts: ${message}`,
          );
        }
        return null;
      }
    };

    const readTurnModel = async (
      threadId: string,
      requestId: string,
    ): Promise<string | null> => {
      try {
        const events = await room.sdk.threads.events.list({
          threadId,
          types: ["client/turn/requested"],
          order: "desc",
          limit: "5",
          signal: AbortSignal.timeout(5_000),
        });
        return extractTurnModel(events, requestId);
      } catch {
        return null;
      }
    };

    const inCooldown = (provider: Provider): boolean => {
      const last = lastSwitchAt.get(provider);
      return last !== undefined && now() - last < cooldownMs;
    };

    const executeSwitch = async (
      provider: Provider,
      batch: PendingBatch,
    ): Promise<void> => {
      pending.delete(provider);
      if (!isAuthorized(provider, batch.configVersion)) return;
      if (switching.has(provider) || inCooldown(provider)) return;

      switching.add(provider);
      try {
        // Require a successful initial snapshot so manual-switch protection cannot be bypassed.
        const [initialInUseId] = await Promise.all([
          batch.initialSnapshot,
          Promise.all(batch.modelLookups),
        ]);
        if (initialInUseId === null) return;
        if (!isAuthorized(provider, batch.configVersion)) return;

        const accounts = await listAccounts(provider);
        if (!isAuthorized(provider, batch.configVersion)) return;
        if (!accounts || accounts.length < 2) return;

        const current = accounts.find((account) => account.inUse);
        if (!current) return;

        // Abort if the user already switched manually while waiting.
        if (current.id !== initialInUseId) return;

        const ts = now();
        // Abort if the active account is not actually limited (reset or remote host login).
        if (!atLimit(current, batch.models, ts)) return;
        // For ambiguous 429s with no provider plan-limit signal, require a 100% usage window.
        if (
          !batch.confirmedPlanLimit &&
          !hasExhaustedWindow(current, batch.models, ts)
        ) {
          return;
        }

        const pick = pickBackupAccount(accounts, {
          models: batch.models,
          hasLocal: batch.hasLocal,
          hasCloud: batch.hasCloud,
          now: ts,
        });
        if (!pick) {
          room.log.info(
            `Backup Login: no available backup account for ${provider}; stopping.`,
          );
          return;
        }

        // Final consent check right before switching.
        if (!isAuthorized(provider, batch.configVersion)) return;

        // Omit threadId so Accounts resumes waiting Local threads with their original requestIds
        // and never overrides an explicit user Stop.
        await room.sdk.plugins.callRpc({
          pluginId: ACCOUNTS_PLUGIN,
          method: "accounts.use",
          input: {
            provider,
            id: pick.to.id,
            cloud: batch.hasCloud,
          },
          outputSchema: z.null(),
          signal: AbortSignal.timeout(30_000),
        });

        const completedAt = now();
        await saveCooldown(provider, completedAt);
        const record: SwitchRecord = {
          at: completedAt,
          provider,
          from: accountLabel(pick.from),
          to: accountLabel(pick.to),
        };
        history = [record, ...history].slice(0, MAX_HISTORY);
        if (!disposed) {
          await room.storage.kv.set(HISTORY_KEY, history);
          room.realtime.publish(STATE_CHANGED, {});
          room.log.info(
            `Backup Login: moved ${provider} from ${record.from} to ${record.to}.`,
          );
        }
      } catch (error) {
        await saveCooldown(provider, now());
        if (!disposed) {
          const message = error instanceof Error ? error.message : String(error);
          room.log.warn(
            `Backup Login: switch failed for ${provider}: ${message}`,
          );
        }
      } finally {
        switching.delete(provider);
      }
    };

    room.events.on("turn.failed", async (event) => {
      if (disposed || event.errorInfo?.category !== "rate-limit") return;
      if (!config.riskAccepted) return;

      const versionAtEvent = configVersion;
      const thread = await room.sdk.threads
        .get({ threadId: event.threadId })
        .catch(() => null);
      if (disposed || !thread) return;

      const parsedProvider = providerSchema.safeParse(thread.providerId);
      if (!parsedProvider.success) return;
      const provider = parsedProvider.data;

      if (!isAuthorized(provider, versionAtEvent)) return;
      // Cloud Antigravity keeps its own login and is not switched by Accounts.
      if (provider === "acp-antigravity" && thread.executionTarget === "cloud") {
        return;
      }
      if (switching.has(provider) || inCooldown(provider)) return;

      const isCloud = thread.executionTarget === "cloud";
      const confirmed = isConfirmedPlanLimit(event);

      const attachModelLookup = (batch: PendingBatch): void => {
        const lookup = readTurnModel(event.threadId, event.requestId).then(
          (model) => {
            if (model) batch.models.add(model);
          },
        );
        batch.modelLookups.push(lookup);
      };

      // Coalesce concurrent limit hits for the same provider into one pending switch.
      const existing = pending.get(provider);
      if (existing) {
        existing.hasCloud ||= isCloud;
        existing.hasLocal ||= !isCloud;
        existing.confirmedPlanLimit ||= confirmed;
        attachModelLookup(existing);
        return;
      }

      const initialSnapshot = listAccounts(provider).then(
        (accounts) => accounts?.find((account) => account.inUse)?.id ?? null,
      );

      const batch: PendingBatch = {
        hasCloud: isCloud,
        hasLocal: !isCloud,
        confirmedPlanLimit: confirmed,
        models: new Set<string>(),
        modelLookups: [],
        configVersion: versionAtEvent,
        initialSnapshot,
        timer: null,
      };
      attachModelLookup(batch);
      pending.set(provider, batch);

      const delay = randomDelayMs(minDelayMs, maxDelayMs, rand);
      const timer = setTimeout(() => {
        void executeSwitch(provider, batch);
      }, delay);
      timer.unref?.();
      batch.timer = timer;
    });

    room.rpc.register(backupLoginRpcContract, {
      getState: () => currentState(),
      setConfig: async (input) => {
        const prev = config;
        const next = normalizeConfig(input);
        const optedOut =
          (prev.riskAccepted && !next.riskAccepted) ||
          PROVIDERS.some(
            (provider) => prev.providers[provider] && !next.providers[provider],
          );
        if (optedOut) configVersion += 1;
        config = next;
        await room.storage.kv.set(CONFIG_KEY, config);
        for (const provider of pending.keys()) {
          if (!config.riskAccepted || !config.providers[provider]) {
            clearPending(provider);
          }
        }
        room.realtime.publish(STATE_CHANGED, {});
        return currentState();
      },
      clearHistory: async () => {
        history = [];
        await room.storage.kv.set(HISTORY_KEY, history);
        room.realtime.publish(STATE_CHANGED, {});
        return currentState();
      },
    });
  };
}

export default createBackupLoginPlugin();
