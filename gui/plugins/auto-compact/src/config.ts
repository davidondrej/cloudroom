import { z } from "zod";

export const PERCENT_MIN = 30;
export const PERCENT_MAX = 95;
export const PERCENT_PRESETS = [60, 75, 85] as const;
export const TOKENS_MIN = 50_000;
export const TOKENS_MAX = 10_000_000;
export const CLAUDE_AUTO_COMPACT_BUFFER = 33_000;
export const CLAUDE_AUTO_COMPACT_MIN_WINDOW = 100_000;
const CLAUDE_200K_MODEL = /^claude-(?:(?:opus|sonnet)-4(?:-[0-6]|-\d{8}|$)|haiku-4(?:[-.]|$)|.*-3-)/u;

const percentSchema = z.number().int().min(PERCENT_MIN).max(PERCENT_MAX);
const maxTokensSchema = z.number().int().min(TOKENS_MIN).max(TOKENS_MAX);

export const overrideEntrySchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1).nullable(),
    disabled: z.boolean(),
    percent: percentSchema.nullable(),
    maxTokens: maxTokensSchema.nullable(),
  })
  .strict();

export type AutoCompactOverride = z.infer<typeof overrideEntrySchema>;

export const autoCompactConfigSchema = z
  .object({
    enabled: z.boolean(),
    percent: percentSchema.nullable(),
    maxTokens: maxTokensSchema.nullable(),
    overrides: z.array(overrideEntrySchema),
  })
  .strict();

export type AutoCompactConfig = z.infer<typeof autoCompactConfigSchema>;
export interface CompactRule {
  percent: number | null;
  maxTokens: number | null;
}

export const DEFAULT_CONFIG: AutoCompactConfig = {
  enabled: false,
  percent: 75,
  maxTokens: null,
  overrides: [],
};

export const overrideKey = (providerId: string, model: string | null): string =>
  `${providerId}\0${model ?? ""}`;

export function normalizeConfig(config: AutoCompactConfig): AutoCompactConfig {
  const deduped = new Map<string, AutoCompactOverride>();
  for (const e of config.overrides) {
    deduped.set(overrideKey(e.providerId, e.model), {
      ...e,
      percent: e.disabled ? null : e.percent,
      maxTokens: e.disabled ? null : e.maxTokens,
    });
  }
  const overrides = [...deduped.values()].sort(
    (a, b) =>
      a.providerId.localeCompare(b.providerId) ||
      (a.model === null ? -1 : b.model === null ? 1 : a.model.localeCompare(b.model)),
  );
  return { enabled: config.enabled, percent: config.percent, maxTokens: config.maxTokens, overrides };
}

export function replaceOverride(
  overrides: readonly AutoCompactOverride[],
  providerId: string,
  model: string | null,
  entry: AutoCompactOverride | null,
): AutoCompactOverride[] {
  const key = overrideKey(providerId, model);
  const rest = overrides.filter((o) => overrideKey(o.providerId, o.model) !== key);
  return entry ? [...rest, entry] : rest;
}

/** Precedence: model override -> harness override -> global default. */
export function resolveCompactRule(
  config: AutoCompactConfig,
  providerId: string,
  model: string | null,
): CompactRule | null {
  if (!config.enabled) return null;
  const match =
    (model !== null ? config.overrides.find((e) => e.providerId === providerId && e.model === model) : undefined) ??
    config.overrides.find((e) => e.providerId === providerId && e.model === null);
  if (match) return match.disabled ? null : { percent: match.percent, maxTokens: match.maxTokens };
  return { percent: config.percent, maxTokens: config.maxTokens };
}

export function evaluateAutoCompact(
  rule: CompactRule | null,
  usage: { usedTokens: number; modelContextWindow: number } | null | undefined,
): { trigger: false } | { trigger: true; reason: string } {
  if (!rule || !usage || !Number.isFinite(usage.usedTokens) || usage.usedTokens <= 0) {
    return { trigger: false };
  }
  const win = usage.modelContextWindow;
  if (rule.percent !== null && Number.isFinite(win) && win > 0 && usage.usedTokens * 100 >= rule.percent * win) {
    return { trigger: true, reason: `${Math.floor((usage.usedTokens * 100) / win)}% >= ${rule.percent}%` };
  }
  if (rule.maxTokens !== null && usage.usedTokens >= rule.maxTokens) {
    return { trigger: true, reason: `${formatTokens(usage.usedTokens)} >= ${formatTokens(rule.maxTokens)}` };
  }
  return { trigger: false };
}

/**
 * Target `CLAUDE_CODE_AUTO_COMPACT_WINDOW` when Cloudroom's Auto-compact owns
 * this Claude Code model, or null to leave Claude Code's own default untouched.
 */
export function resolveClaudeAutoCompactWindow(
  config: AutoCompactConfig,
  model: string | null,
): number | null {
  const rule = resolveCompactRule(config, "claude-code", model);
  if (!rule || (rule.percent === null && rule.maxTokens === null)) return null;
  const modelWindow =
    model && !model.endsWith("[1m]") && CLAUDE_200K_MODEL.test(model) ? 200_000 : 1_000_000;
  const pctTokens = rule.percent !== null ? Math.round((rule.percent / 100) * modelWindow) : null;
  const limit =
    pctTokens !== null && rule.maxTokens !== null
      ? Math.min(pctTokens, rule.maxTokens)
      : (pctTokens ?? rule.maxTokens);
  if (limit === null) return null;
  return Math.min(modelWindow, Math.max(CLAUDE_AUTO_COMPACT_MIN_WINDOW, limit + CLAUDE_AUTO_COMPACT_BUFFER));
}

/** Parses "75", "75%", or ""/"off" -> null. Returns undefined when invalid. */
export function parsePercentInput(raw: string): number | null | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/%$/u, "");
  if (cleaned === "" || cleaned === "none" || cleaned === "off") return null;
  const parsed = Number(cleaned);
  return Number.isInteger(parsed) && parsed >= PERCENT_MIN && parsed <= PERCENT_MAX ? parsed : undefined;
}

/** Parses "200k", "1.5m", "250000", or ""/"off" -> null. Returns undefined when invalid. */
export function parseTokenInput(raw: string): number | null | undefined {
  const cleaned = raw.trim().toLowerCase().replace(/[,_\s]+/g, "");
  if (cleaned === "" || cleaned === "none" || cleaned === "off") return null;
  const match = /^(\d+(?:\.\d+)?)([km])?$/u.exec(cleaned);
  if (!match) return undefined;
  const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  const tokens = Math.round(Number(match[1]) * mult);
  return Number.isFinite(tokens) && tokens >= TOKENS_MIN && tokens <= TOKENS_MAX ? tokens : undefined;
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`;
  return String(tokens);
}

export function formatRuleSummary(rule: {
  disabled?: boolean;
  percent: number | null;
  maxTokens: number | null;
}): string {
  if (rule.disabled) return "Off";
  const parts = [
    rule.percent !== null ? `${rule.percent}%` : null,
    rule.maxTokens !== null ? `${formatTokens(rule.maxTokens)} tokens` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" or ") : "No limit";
}
