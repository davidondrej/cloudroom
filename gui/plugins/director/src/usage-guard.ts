import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const usageGuardModeSchema = z.enum(["auto", "80", "90", "off"]);
export type UsageGuardMode = z.infer<typeof usageGuardModeSchema>;

export interface UsageGuardEntry {
  percent: number;
  cap: number;
  resetsAt: number | null;
  updatedAt: number;
  switchAccount?: boolean;
}
export type UsageGuardMap = Record<string, UsageGuardEntry>;
export interface GuardWindow {
  label?: string | null;
  usedPercent: number;
  resetsAt: number | null;
  model?: string | null;
}
export interface GuardAccount {
  id: string;
  inUse: boolean;
  plan: string | null;
  authenticated: boolean;
  limitedUntil: number | null;
  windows: readonly GuardWindow[];
}

export const GUARDED_PROVIDERS = ["claude-code", "codex", "acp-antigravity"] as const;
const GUARDED_SET = new Set<string>(GUARDED_PROVIDERS);
const PROVIDER_LABELS: Record<string, string> = { "claude-code": "Claude", codex: "Codex", "acp-antigravity": "Antigravity", uncensored: "Uncensored" };
const USAGE_MAX_AGE_MS = 15 * 60_000;
const FALLBACK_CACHE_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 5_000;
const fallbackCache = new Map<string, { at: number; value: { plan: string | null; windows: GuardWindow[] } | null }>();

const accountsListSchema = z.array(
  z.object({
    id: z.string(),
    plan: z.string().nullable().optional(),
    inUse: z.boolean().optional(),
    limitedUntil: z.number().nullable().optional(),
    needsSignIn: z.boolean().optional(),
    signedOut: z.boolean().optional(),
    localSignedOut: z.boolean().optional(),
    windows: z
      .array(z.object({ label: z.string().nullable().optional(), usedPercent: z.number(), resetsAt: z.number().nullable(), model: z.string().nullable().optional() }))
      .optional(),
  }),
);
const usageSnapshotSchema = z.object({
  machines: z.array(
    z.object({
      primary: z.boolean().optional(),
      providers: z.array(
        z.object({
          providerId: z.string(),
          accountId: z.string().optional(),
          usage: z
            .object({
              status: z.string(),
              planLabel: z.string().nullable().optional(),
              windows: z
                .array(z.object({ label: z.string().nullable().optional(), usedPercent: z.number(), resetsAt: z.string().nullable(), model: z.string().nullable().optional() }))
                .optional(),
            })
            .nullable()
            .optional(),
        }),
      ),
    }),
  ),
});

export const providerLabel = (providerId: string): string => PROVIDER_LABELS[providerId] ?? providerId;
export const formatGuardPause = (providerId: string, entry: UsageGuardEntry, verb: "Paused" | "Skipped" = "Paused"): string =>
  entry.switchAccount
    ? `${verb} · ${providerLabel(providerId)} at 100% — switch accounts`
    : `${verb} · ${providerLabel(providerId)} at ${entry.percent}% (${entry.cap}% cap)`;

/** A model-specific window (such as Claude's 7d Fable bar) applies only to matching models; provider-wide windows apply to all. */
export function windowAppliesToModel(w: Pick<GuardWindow, "model">, model?: string | null): boolean {
  if (!w.model) return true;
  if (!model) return false;
  return model.toLowerCase().includes(w.model.toLowerCase());
}

/** High-tier ($100–$200) plans cap at 90%; $20, Free, Team/Business, and unknown plans cap at 80%. */
export function capForPlan(providerId: string, plan: string | null | undefined, mode: UsageGuardMode | "100"): number | null {
  if (mode === "off") return null;
  if (mode === "100") return 100;
  if (mode === "80") return 80;
  if (mode === "90") return 90;
  const p = plan?.trim() ?? "";
  if (providerId === "claude-code" && /\b(max|ultra)\b|max_(5|20)x/iu.test(p)) return 90;
  if (providerId === "codex" && /\bpro\b|prolite/iu.test(p)) return 90;
  if (providerId === "acp-antigravity" && /\bultra\b/iu.test(p)) return 90;
  return 80;
}

function peakUsage(
  account: GuardAccount,
  cap: number,
  now: number,
  model?: string | null,
): { percent: number; resetsAt: number | null } {
  let percent = 0;
  let resetsAt: number | null = null;
  const note = (used: number, reset: number | null) => {
    if (used > percent) percent = used;
    if (used >= cap && reset !== null && reset > now && (resetsAt === null || reset > resetsAt)) resetsAt = reset;
  };
  if (account.limitedUntil !== null && account.limitedUntil > now) note(100, account.limitedUntil);
  for (const w of account.windows) {
    if (!windowAppliesToModel(w, model)) continue;
    if (w.resetsAt === null || w.resetsAt > now) note(w.usedPercent, w.resetsAt);
  }
  return { percent, resetsAt };
}

/** Blocks autonomous work at/above cap unless a 2nd authenticated account has headroom (still pauses at 100% to prompt a switch). */
export function evaluateProviderGuard(
  providerId: string,
  accounts: readonly GuardAccount[],
  mode: UsageGuardMode | "100",
  now = Date.now(),
  model?: string | null,
): UsageGuardEntry | null {
  if (mode === "off" || !GUARDED_SET.has(providerId) || accounts.length === 0) return null;
  const active = accounts.find((a) => a.inUse) ?? accounts[0]!;
  const cap = capForPlan(providerId, active.plan, mode);
  if (cap === null) return null;
  const peak = peakUsage(active, cap, now, model);
  if (peak.percent < cap) return null;
  const hasBackup = accounts.some((other) => {
    if (other === active || !other.authenticated) return false;
    const otherCap = capForPlan(providerId, other.plan, mode) ?? cap;
    return peakUsage(other, otherCap, now, model).percent < otherCap;
  });
  if (hasBackup && peak.percent < 100) return null;
  const resetsAt = hasBackup ? peakUsage(active, 100, now, model).resetsAt : peak.resetsAt;
  return {
    percent: Math.min(100, Math.round(peak.percent)),
    cap,
    resetsAt,
    updatedAt: now,
    ...(hasBackup ? { switchAccount: true } : {}),
  };
}

/** Build a UsageGuardMap synced to Cloud cron: provider-wide keys plus `${providerId}:${modelFamily}` for model-specific windows. */
export function buildUsageGuardSnapshot(
  accountsByProvider: ReadonlyMap<string, readonly GuardAccount[]>,
  mode: UsageGuardMode,
  now = Date.now(),
): UsageGuardMap {
  if (mode === "off") return {};
  const blocked: UsageGuardMap = {};
  for (const [providerId, accounts] of accountsByProvider) {
    const providerEntry = evaluateProviderGuard(providerId, accounts, mode, now);
    if (providerEntry !== null) blocked[providerId] = providerEntry;
    // Record model-scoped caps (e.g. `claude-code:fable`) so Cloud cron can fail over from Fable to Opus when the Mac is closed.
    const active = accounts.find((a) => a.inUse) ?? accounts[0];
    const families = new Set(
      (active?.windows ?? [])
        .map((w) => w.model?.trim().toLowerCase())
        .filter((m): m is string => Boolean(m)),
    );
    for (const family of families) {
      const modelEntry = evaluateProviderGuard(providerId, accounts, mode, now, family);
      if (modelEntry !== null && (providerEntry === null || modelEntry.percent > providerEntry.percent)) {
        blocked[`${providerId}:${family}`] = modelEntry;
      }
    }
  }
  return blocked;
}

const parseIsoMs = (v: string | null | undefined): number | null => {
  const ms = v ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

async function readNativeUsage(room: RoomPluginApi, needed: readonly string[]) {
  const out = new Map<string, { plan: string | null; windows: GuardWindow[] }>();
  if (needed.length === 0) return out;
  try {
    const snap = await room.sdk.plugins.callRpc({
      pluginId: "provider-usage",
      method: "getUsage",
      input: { force: false, machineIds: null, providerId: null, maxAgeMs: USAGE_MAX_AGE_MS },
      outputSchema: usageSnapshotSchema,
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    const primary = snap.machines.find((m) => m.primary) ?? snap.machines[0];
    for (const providerId of needed) {
      const hit = primary?.providers.find(
        (p) => p.providerId === providerId && (!p.accountId || p.accountId === "local") && p.usage?.status === "ok",
      );
      if (hit?.usage?.status === "ok") {
        out.set(providerId, {
          plan: hit.usage.planLabel ?? null,
          windows: (hit.usage.windows ?? []).map((w) => ({
            label: w.label ?? null,
            usedPercent: w.usedPercent,
            resetsAt: parseIsoMs(w.resetsAt),
            model: w.model ?? null,
          })),
        });
      }
    }
    return out;
  } catch {}
  await Promise.all(
    needed.map(async (providerId) => {
      const now = Date.now();
      const cached = fallbackCache.get(providerId);
      if (cached && now - cached.at < FALLBACK_CACHE_MS) {
        if (cached.value) out.set(providerId, cached.value);
        return;
      }
      const usage = await Promise.race([
        room.sdk.system.usageLimits({ providerId }).then((r) => r?.[providerId] ?? null, () => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), RPC_TIMEOUT_MS)),
      ]);
      const value =
        usage?.status === "ok"
          ? {
              plan: usage.planLabel ?? null,
              windows: usage.windows.map((w) => ({
                label: typeof (w as { label?: unknown }).label === "string" ? (w as { label: string }).label : null,
                usedPercent: w.usedPercent,
                resetsAt: parseIsoMs(w.resetsAt),
                model: typeof (w as { model?: unknown }).model === "string" ? (w as { model?: string }).model : null,
              })),
            }
          : null;
      fallbackCache.set(providerId, { at: now, value });
      if (value) out.set(providerId, value);
    }),
  );
  return out;
}

/** Reads cached plan + per-window usage for `providers` with zero extra network polling. */
export async function readProviderAccounts(
  room: RoomPluginApi,
  providers: readonly string[],
): Promise<Map<string, GuardAccount[]>> {
  const targets = [...new Set(providers)].filter((id) => GUARDED_SET.has(id));
  const resolved = new Map<string, GuardAccount[]>();
  if (targets.length === 0) return resolved;

  const accountsPlugin = (await room.sdk.plugins.experimental_discoverRpc({ method: "accounts.list" }).catch(() => [])).find(
    (source) => source.method === "accounts.list",
  );
  const byProvider = new Map<string, GuardAccount[]>();
  if (accountsPlugin) {
    await Promise.all(
      targets.map(async (providerId) => {
        const list = await room.sdk.plugins
          .callRpc({
            pluginId: accountsPlugin.pluginId,
            method: "accounts.list",
            input: { provider: providerId },
            outputSchema: accountsListSchema,
            signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
          })
          .catch(() => null);
        if (!list) return;
        byProvider.set(
          providerId,
          list.map((r) => ({
            id: r.id,
            inUse: r.inUse === true,
            plan: r.plan ?? null,
            authenticated: !r.signedOut && !r.localSignedOut && !r.needsSignIn,
            limitedUntil: r.limitedUntil ?? null,
            windows: (r.windows ?? []).map((w) => ({
              label: w.label ?? null,
              usedPercent: w.usedPercent,
              resetsAt: w.resetsAt,
              model: w.model ?? null,
            })),
          })),
        );
      }),
    );
  }

  const needNative = targets.filter((id) => {
    const list = byProvider.get(id);
    const local = list?.find((a) => a.id === "local");
    return !list?.length || Boolean(local && (local.plan === null || local.windows.length === 0));
  });
  const nativeByProvider = await readNativeUsage(room, needNative);

  for (const providerId of targets) {
    const native = nativeByProvider.get(providerId);
    let accounts = byProvider.get(providerId) ?? [];
    if (accounts.length === 0 && native) {
      accounts = [{ id: "local", inUse: true, plan: native.plan, authenticated: true, limitedUntil: null, windows: native.windows }];
    } else if (native) {
      accounts = accounts.map((a) =>
        a.id === "local" ? { ...a, plan: a.plan ?? native.plan, windows: a.windows.length ? a.windows : native.windows } : a,
      );
    }
    if (accounts.length > 0) resolved.set(providerId, accounts);
  }
  return resolved;
}

/** Checks cached plan + usage across `providers` with zero extra network polling. */
export async function readBlockedProviders(
  room: RoomPluginApi,
  providers: readonly string[],
  mode: UsageGuardMode,
  now = Date.now(),
): Promise<UsageGuardMap> {
  if (mode === "off") return {};
  const accountsByProvider = await readProviderAccounts(room, providers);
  return buildUsageGuardSnapshot(accountsByProvider, mode, now);
}
