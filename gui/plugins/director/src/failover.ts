// Pure failover policy for the Director's ordered agent stack (ADR 20261206-111342).
// Kept pure and synchronous (no I/O) so selection, deduplication, and cooldown math stay deterministic.
import { reasoningLevelSchema, serviceTierSchema } from "@cloudroom/domain";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const MAX_FALLBACKS = 4;
export const DEFAULT_LIMIT_COOLDOWN_MS = 15 * 60_000;
export const SWITCH_FAILURE_COOLDOWN_MS = 10 * 60_000;
const MAX_LIMITED_ENTRIES = 30;

export const agentSpecSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: reasoningLevelSchema,
  serviceTier: serviceTierSchema.optional(),
});
export type AgentSpec = z.infer<typeof agentSpecSchema>;

export const agentKey = (agent: Pick<AgentSpec, "providerId" | "model">): string =>
  `${agent.providerId}::${agent.model}`;

export const sameAgentCore = (a: AgentSpec, b: AgentSpec): boolean =>
  a.providerId === b.providerId && a.model === b.model && a.reasoningLevel === b.reasoningLevel;

export const sameAgentSpec = (a: AgentSpec | null | undefined, b: AgentSpec | null | undefined): boolean =>
  Boolean(a && b && sameAgentCore(a, b) && (a.serviceTier ?? undefined) === (b.serviceTier ?? undefined));

/** Ordered unique chain: primary at index 0, followed by up to MAX_FALLBACKS distinct backups. */
export function agentChain(primary: AgentSpec, fallbacks: readonly AgentSpec[] = []): AgentSpec[] {
  const seen = new Set<string>([agentKey(primary)]);
  const out: AgentSpec[] = [primary];
  for (const fb of fallbacks) {
    if (out.length >= 1 + MAX_FALLBACKS) break;
    const key = agentKey(fb);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fb);
  }
  return out;
}

export function pruneLimitedAgents(limited: Readonly<Record<string, number>>, now: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(limited)
      .filter(([, until]) => typeof until === "number" && Number.isFinite(until) && until > now)
      .sort(([, a], [, b]) => b - a)
      .slice(0, MAX_LIMITED_ENTRIES),
  );
}

/** Picks the highest-priority agent in `chain` that is not currently blocked. */
export function pickAvailableAgent(
  chain: readonly AgentSpec[],
  isBlocked: (agent: AgentSpec) => boolean,
): { agent: AgentSpec; index: number } | null {
  for (let index = 0; index < chain.length; index++) {
    const agent = chain[index]!;
    if (!isBlocked(agent)) return { agent, index };
  }
  return null;
}

export function isRateLimitErrorInfo(
  errorInfo: { category?: string | null; providerCode?: string | null } | null | undefined,
): boolean {
  return errorInfo?.category === "rate-limit" || errorInfo?.providerCode === "cloud_plan_limit";
}

export function isRateLimitFailure(event: Pick<PluginTurnFailedEvent, "errorInfo" | "rateLimits">): boolean {
  return (
    isRateLimitErrorInfo(event.errorInfo) ||
    event.rateLimits?.status === "blocked" ||
    (event.rateLimits?.windows.some((w) => w.status === "blocked") ?? false)
  );
}

/** When a limited agent can be tried again: its reported reset time if in the future, else a 15-minute cooldown. */
export function failureCooldownUntil(
  event: Pick<PluginTurnFailedEvent, "rateLimits">,
  now: number,
): number {
  const windows = event.rateLimits?.windows ?? [];
  const blocked = windows.filter((w) => w.status === "blocked");
  const source = blocked.length > 0 ? blocked : windows;
  let latest: number | null = null;
  for (const w of source) {
    if (w.resetsAtMs !== null && Number.isFinite(w.resetsAtMs) && w.resetsAtMs > now) {
      latest = latest === null ? w.resetsAtMs : Math.max(latest, w.resetsAtMs);
    }
  }
  return latest !== null ? latest + 15_000 : now + DEFAULT_LIMIT_COOLDOWN_MS;
}

/** Format `providerId:model[:effort]` specs for `room-cli director set fallbacks`. */
export function parseFallbackSpecs(
  raw: string,
  defaultEffort: AgentSpec["reasoningLevel"],
): AgentSpec[] | null {
  const trimmed = raw.trim();
  if (!trimmed || /^(none|clear|off)$/i.test(trimmed)) return [];
  const items = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (items.length > MAX_FALLBACKS) return null;
  const out: AgentSpec[] = [];
  for (const item of items) {
    const parts = item.split(":");
    if (parts.length < 2 || parts.length > 3) return null;
    const [providerId = "", model = "", rawEffort] = parts;
    const parsed = agentSpecSchema.safeParse({
      providerId: providerId.trim(),
      model: model.trim(),
      reasoningLevel: rawEffort ? rawEffort.trim() : defaultEffort,
    });
    if (!parsed.success) return null;
    out.push(parsed.data);
  }
  return out;
}
