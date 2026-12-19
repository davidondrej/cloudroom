import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const cheapScanPlanSchema = z
  .object({
    providerId: z.enum(["claude-code", "codex"]),
    label: z.string().min(1),
  })
  .strict();

export type CheapScanPlan = z.output<typeof cheapScanPlanSchema>;

const USAGE_MAX_AGE_MS = 15 * 60_000;
const FALLBACK_CACHE_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 2_500;
const fallbackCache = new Map<string, { at: number; plan: string | null }>();

const accountsListSchema = z.array(
  z.object({
    id: z.string(),
    plan: z.string().nullable().optional(),
    inUse: z.boolean().optional(),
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
            })
            .nullable()
            .optional(),
        }),
      ),
    }),
  ),
});

/** Detects $20 plans (Claude Pro and Codex Plus). Returns null for higher, team, or unknown plans. */
export function detectCheapScanPlan(
  providerId: "claude-code" | "codex",
  plan: string | null | undefined,
): CheapScanPlan | null {
  const raw = plan?.trim() ?? "";
  if (!raw) return null;
  if (providerId === "claude-code") {
    if (/\b(max|ultra|team|enterprise)\b|max_(5|20)x/iu.test(raw)) return null;
    if (/\bpro\b|claude_pro/iu.test(raw)) {
      return { providerId: "claude-code", label: "Claude Pro" };
    }
    return null;
  }
  if (/\b(pro|prolite|team|business|enterprise)\b/iu.test(raw)) return null;
  if (/\bplus\b|chatgpt_plus/iu.test(raw)) {
    return { providerId: "codex", label: "Codex Plus" };
  }
  return null;
}

type PlanSdk = Pick<RoomPluginApi["sdk"], "cloudroom" | "system"> &
  Partial<Pick<RoomPluginApi["sdk"], "plugins">>;

const isConnected = (auth: { state: string } | null) =>
  auth?.state === "connected" || auth?.state === "limited";

/** Reads the active plan for the provider a scan would run on, without triggering extra network polls. */
export async function readCheapScanPlan(sdk: PlanSdk): Promise<CheapScanPlan | null> {
  const [claude, codex] = await Promise.all([
    sdk.cloudroom.claudeAuth().catch(() => null),
    sdk.cloudroom.codexAuth().catch(() => null),
  ]);
  const providerId: "claude-code" | "codex" | null =
    isConnected(claude) ? "claude-code" : isConnected(codex) ? "codex" : null;
  if (!providerId) return null;

  let plan: string | null = null;

  if (sdk.plugins) {
    const accountsSource = (
      await sdk.plugins.experimental_discoverRpc({ method: "accounts.list" }).catch(() => [])
    ).find((source) => source.method === "accounts.list");

    if (accountsSource) {
      const accounts = await sdk.plugins
        .callRpc({
          pluginId: accountsSource.pluginId,
          method: "accounts.list",
          input: { provider: providerId },
          outputSchema: accountsListSchema,
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        })
        .catch(() => null);
      const active = accounts?.find((entry) => entry.inUse) ?? accounts?.[0];
      plan = active?.plan ?? null;
    }

    if (!plan) {
      const snap = await sdk.plugins
        .callRpc({
          pluginId: "provider-usage",
          method: "getUsage",
          input: { force: false, machineIds: null, providerId: null, maxAgeMs: USAGE_MAX_AGE_MS },
          outputSchema: usageSnapshotSchema,
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        })
        .catch(() => null);
      const primary = snap?.machines.find((machine) => machine.primary) ?? snap?.machines[0];
      const hit = primary?.providers.find(
        (entry) =>
          entry.providerId === providerId &&
          (!entry.accountId || entry.accountId === "local") &&
          entry.usage?.status === "ok",
      );
      plan = hit?.usage?.planLabel ?? null;
    }
  }

  if (!plan) {
    const now = Date.now();
    const cached = fallbackCache.get(providerId);
    if (cached && now - cached.at < FALLBACK_CACHE_MS) {
      plan = cached.plan;
    } else {
      const usage = await Promise.race([
        sdk.system.usageLimits({ providerId }).then((res) => res?.[providerId] ?? null, () => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), RPC_TIMEOUT_MS)),
      ]);
      plan = usage?.status === "ok" ? (usage.planLabel ?? null) : null;
      fallbackCache.set(providerId, { at: now, plan });
    }
  }

  return detectCheapScanPlan(providerId, plan);
}
