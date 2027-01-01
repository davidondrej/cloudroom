import type { ThreadContextWindowUsage } from "@cloudroom/server-contract";

const COMPACT_NUMBER = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 0,
});

export function calculateContextWindowUsagePercent(
  usage: ThreadContextWindowUsage,
): number {
  if (usage.modelContextWindow <= 0) return 0;
  const clamped = Math.min(
    1,
    Math.max(0, usage.usedTokens / usage.modelContextWindow),
  );
  return Math.round(clamped * 100);
}

export function formatCompactTokenCount(tokens: number): string {
  return COMPACT_NUMBER.format(Math.max(0, Math.round(tokens))).toLowerCase();
}

/** Tokens the last turn added. Zero right after a compaction. */
export function lastTurnContextTokens(usage: ThreadContextWindowUsage): number {
  const samples = usage.history;
  if (!samples || samples.length === 0) return 0;
  const newest = samples[samples.length - 1] ?? 0;
  const prior = samples[samples.length - 2] ?? 0;
  return Math.max(0, newest - prior);
}

/**
 * Turns left before the context fills or auto-compacts, at the pace since the
 * last compaction. Null until two turns show a pace.
 */
export function estimateContextTurnsLeft(
  usage: ThreadContextWindowUsage,
): number | null {
  const samples = usage.history;
  if (!samples || samples.length < 2) return null;

  let baselineIdx = 0;
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i] ?? 0) < (samples[i - 1] ?? 0)) baselineIdx = i;
  }
  const spanTurns = samples.length - 1 - baselineIdx;
  if (spanTurns < 1) return null;

  const delta = (samples[samples.length - 1] ?? 0) - (samples[baselineIdx] ?? 0);
  const tokensPerTurn = delta / spanTurns;
  if (tokensPerTurn <= 0) return null;

  const ceiling = usage.snapshot?.autoCompactAtTokens ?? usage.modelContextWindow;
  return Math.max(0, Math.floor((ceiling - usage.usedTokens) / tokensPerTurn));
}
