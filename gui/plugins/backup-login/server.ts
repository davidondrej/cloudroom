import {
  defineRpcContract,
  type PluginTurnFailedEvent,
  type RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";

const ACCOUNTS_PLUGIN = "accounts";
const CONFIG_KEY = "config:v1";
const COOLDOWNS_KEY = "cooldowns:v1";
const MIN_DELAY_MS = 15_000;
const MAX_DELAY_MS = 45_000;
const COOLDOWN_MS = 10 * 60_000;

export const PROVIDERS = [
  "claude-code",
  "codex",
  "acp-cursor",
  "acp-antigravity",
] as const;

const providerSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof providerSchema>;
// Grok Build runs on Cursor's accounts (the Accounts plugin).
const accountsOf = (agent: string | undefined) =>
  providerSchema.safeParse(agent === "acp-grok" ? "acp-cursor" : agent);

const configSchema = z
  .object({
    riskAccepted: z.boolean(),
    providers: z.array(providerSchema),
  })
  .strict();
type Config = z.infer<typeof configSchema>;

const accountSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  email: z.string().nullish(),
  inUse: z.boolean(),
  needsSignIn: z.boolean().optional(),
  signedOut: z.boolean().optional(),
  localSignedOut: z.boolean().optional(),
  limitedUntil: z.number().nullish(),
  windows: z.array(
    z.object({
      usedPercent: z.number(),
      resetsAt: z.number().nullish(),
      model: z.string().nullish(),
    }),
  ),
});
const accountListSchema = z.array(accountSchema);
type Account = z.infer<typeof accountSchema>;

export const backupLoginRpcContract = defineRpcContract({
  getConfig: { input: z.null(), output: configSchema },
  setConfig: { input: configSchema, output: configSchema },
});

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
  lookups: Promise<void>[];
  version: number;
  initialInUse: Promise<string | null>;
  timer: ReturnType<typeof setTimeout>;
}

const normalize = (raw: unknown): Config => {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.riskAccepted) {
    return { riskAccepted: false, providers: [] };
  }
  return { riskAccepted: true, providers: [...new Set(parsed.data.providers)] };
};

const hasExhaustedWindow = (
  account: Account,
  models: ReadonlySet<string>,
  now: number,
): boolean =>
  account.windows.some((w) => {
    if (w.usedPercent < 100 || (w.resetsAt != null && w.resetsAt <= now)) {
      return false;
    }
    if (!w.model) return true;
    const family = w.model.toLowerCase();
    for (const m of models) if (m.toLowerCase().includes(family)) return true;
    return false;
  });

const atLimit = (a: Account, models: ReadonlySet<string>, now: number) =>
  (a.limitedUntil ?? 0) > now || hasExhaustedWindow(a, models, now);

const isConfirmedLimit = (e: PluginTurnFailedEvent): boolean =>
  e.errorInfo?.providerCode === "cloud_plan_limit" ||
  e.rateLimits?.status === "blocked" ||
  (e.rateLimits?.windows.some((w) => w.status === "blocked") ?? false);

const pickBackup = (
  accounts: readonly Account[],
  batch: Pick<PendingBatch, "models" | "hasLocal" | "hasCloud">,
  now: number,
): Account | null => {
  const current = accounts.find((a) => a.inUse);
  if (!current) return null;
  return (
    accounts.find(
      (a) =>
        a.id !== current.id &&
        !a.needsSignIn &&
        !(batch.hasLocal && a.localSignedOut) &&
        !(batch.hasCloud && a.signedOut) &&
        (a.id !== "local" || Boolean(a.email)) &&
        !atLimit(a, batch.models, now),
    ) ?? null
  );
};

const extractModel = (
  rows: readonly { type?: unknown; data?: unknown }[],
  requestId: string,
): string | null => {
  const reqs = rows.filter((r) => r.type === "client/turn/requested");
  const pick =
    reqs.find((r) => (r.data as { requestId?: unknown })?.requestId === requestId) ??
    reqs[0];
  const data = pick?.data as
    | { execution?: { model?: unknown }; request?: { params?: { model?: unknown } } }
    | undefined;
  const model = data?.execution?.model ?? data?.request?.params?.model;
  return typeof model === "string" && model.trim() ? model.trim() : null;
};

export function createBackupLoginPlugin(options: BackupLoginOptions = {}) {
  const minDelayMs = options.minDelayMs ?? MIN_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? MAX_DELAY_MS;
  const cooldownMs = options.cooldownMs ?? COOLDOWN_MS;
  const now = options.now ?? Date.now;
  const rand = options.rand ?? Math.random;

  return async function backupLoginPlugin(room: RoomPluginApi): Promise<void> {
    let config = normalize(await room.storage.kv.get<unknown>(CONFIG_KEY));
    const savedCooldowns = z
      .record(z.string(), z.number())
      .safeParse(await room.storage.kv.get<unknown>(COOLDOWNS_KEY));
    const cooldowns = new Map<Provider, number>(
      savedCooldowns.success
        ? PROVIDERS.flatMap((p) => {
            const ts = savedCooldowns.data[p];
            return typeof ts === "number" && Number.isFinite(ts) ? [[p, ts]] : [];
          })
        : [],
    );

    let version = 0;
    let disposed = false;
    const pending = new Map<Provider, PendingBatch>();
    const switching = new Set<Provider>();

    const allowed = (p: Provider, v: number) =>
      !disposed && version === v && config.riskAccepted && config.providers.includes(p);

    const onCooldown = (p: Provider) => {
      const last = cooldowns.get(p);
      return last !== undefined && now() - last < cooldownMs;
    };

    const recordCooldown = async (p: Provider, ts: number) => {
      cooldowns.set(p, ts);
      if (!disposed) {
        await room.storage.kv
          .set(COOLDOWNS_KEY, Object.fromEntries(cooldowns))
          .catch(() => {});
      }
    };

    const listAccounts = (provider: Provider): Promise<Account[] | null> =>
      room.sdk.plugins
        .callRpc({
          pluginId: ACCOUNTS_PLUGIN,
          method: "accounts.list",
          input: { provider },
          outputSchema: accountListSchema,
          signal: AbortSignal.timeout(10_000),
        })
        .then((raw) => accountListSchema.safeParse(raw).data ?? null)
        .catch(() => null);

    const readModel = (threadId: string, requestId: string) =>
      room.sdk.threads.events
        .list({
          threadId,
          types: ["client/turn/requested"],
          order: "desc",
          limit: "5",
          signal: AbortSignal.timeout(5_000),
        })
        .then((rows) => extractModel(rows, requestId))
        .catch(() => null);

    room.onDispose(() => {
      disposed = true;
      for (const batch of pending.values()) clearTimeout(batch.timer);
      pending.clear();
    });

    const runSwitch = async (provider: Provider, batch: PendingBatch) => {
      pending.delete(provider);
      if (!allowed(provider, batch.version) || switching.has(provider) || onCooldown(provider)) {
        return;
      }
      switching.add(provider);
      try {
        const [initialId] = await Promise.all([batch.initialInUse, Promise.all(batch.lookups)]);
        if (!initialId || !allowed(provider, batch.version)) return;

        const accounts = await listAccounts(provider);
        if (!accounts || accounts.length < 2 || !allowed(provider, batch.version)) return;

        const current = accounts.find((a) => a.inUse);
        const ts = now();
        if (!current || current.id !== initialId || !atLimit(current, batch.models, ts)) return;
        if (!batch.confirmedPlanLimit && !hasExhaustedWindow(current, batch.models, ts)) return;

        const next = pickBackup(accounts, batch, ts);
        if (!next || !allowed(provider, batch.version)) return;

        // Omit threadId so Accounts resumes Local threads with original requestIds and respects Stop.
        await room.sdk.plugins.callRpc({
          pluginId: ACCOUNTS_PLUGIN,
          method: "accounts.use",
          input: { provider, id: next.id, cloud: batch.hasCloud },
          outputSchema: z.null(),
          signal: AbortSignal.timeout(30_000),
        });
        await recordCooldown(provider, now());
        room.log.info(
          `Backup Login: moved ${provider} from ${current.name ?? current.email ?? current.id} to ${next.name ?? next.email ?? next.id}.`,
        );
      } catch (error) {
        await recordCooldown(provider, now());
        if (!disposed) {
          room.log.warn(
            `Backup Login: switch failed for ${provider}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        switching.delete(provider);
      }
    };

    room.events.on("turn.failed", async (event) => {
      if (disposed || event.errorInfo?.category !== "rate-limit" || !config.riskAccepted) return;
      const v = version;
      const thread = await room.sdk.threads.get({ threadId: event.threadId }).catch(() => null);
      const parsed = accountsOf(thread?.providerId);
      if (!thread || !parsed.success) return;
      const provider = parsed.data;
      if (!allowed(provider, v) || switching.has(provider) || onCooldown(provider)) return;
      if (provider === "acp-antigravity" && thread.executionTarget === "cloud") return;

      const isCloud = thread.executionTarget === "cloud";
      const confirmed = isConfirmedLimit(event);
      const existing = pending.get(provider);
      if (existing) {
        existing.hasCloud ||= isCloud;
        existing.hasLocal ||= !isCloud;
        existing.confirmedPlanLimit ||= confirmed;
        existing.lookups.push(
          readModel(event.threadId, event.requestId).then((m) => {
            if (m) existing.models.add(m);
          }),
        );
        return;
      }

      const delay = Math.round(
        minDelayMs + Math.min(1, Math.max(0, rand())) * Math.max(0, maxDelayMs - minDelayMs),
      );
      const batch: PendingBatch = {
        hasCloud: isCloud,
        hasLocal: !isCloud,
        confirmedPlanLimit: confirmed,
        models: new Set<string>(),
        lookups: [],
        version: v,
        initialInUse: listAccounts(provider).then((list) => list?.find((a) => a.inUse)?.id ?? null),
        timer: setTimeout(() => void runSwitch(provider, batch), delay),
      };
      batch.timer.unref?.();
      batch.lookups.push(
        readModel(event.threadId, event.requestId).then((m) => {
          if (m) batch.models.add(m);
        }),
      );
      pending.set(provider, batch);
    });

    room.rpc.register(backupLoginRpcContract, {
      getConfig: () => config,
      setConfig: async (input) => {
        const next = normalize(input);
        const optedOut =
          (config.riskAccepted && !next.riskAccepted) ||
          config.providers.some((p) => !next.providers.includes(p));
        if (optedOut) version += 1;
        config = next;
        await room.storage.kv.set(CONFIG_KEY, config);
        for (const [p, batch] of pending) {
          if (!config.riskAccepted || !config.providers.includes(p)) {
            clearTimeout(batch.timer);
            pending.delete(p);
          }
        }
        return config;
      },
    });
  };
}

export default createBackupLoginPlugin();
