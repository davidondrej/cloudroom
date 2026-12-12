import type { ModelInfo } from "@cloudroom/domain";

export type ModelPricing = NonNullable<ModelInfo["creditsPer1M"]>;

export const formatCredits = (credits: number) =>
  `${Math.round(credits).toLocaleString("en-US")} cr`;

export function formatCents(credits: number): string {
  const cents = credits / 10;
  if (cents >= 100) return `$${(cents / 100).toFixed(2)}`;
  return Number.isInteger(cents) ? `${cents}` : cents.toFixed(1);
}

function roundTurnCredits(value: number): number {
  if (value < 1.5) return 1;
  if (value < 9) return Math.round(value);
  if (value < 20) return Math.round(value / 2) * 2;
  return Math.round(value / 5) * 5;
}

/** Rough typical coding turn (~1.8k–5.4k new input, ~0.75k–2.25k output, ~5k–15k cached input). */
export function typicalTurnEstimate(pricing: ModelPricing): {
  credits: string;
  cost: string;
} {
  const rawLow =
    pricing.input * 0.0018 +
    pricing.output * 0.00075 +
    (pricing.cachedInput ?? 0) * 0.005;
  const low = roundTurnCredits(rawLow);
  const rawHigh = rawLow * 3;
  const high = Math.max(
    low + 1,
    rawLow < 1
      ? Math.round(rawLow * 2.5)
      : rawLow < 1.5
        ? Math.round(rawLow * 2.7)
        : roundTurnCredits(rawHigh),
  );
  const cost =
    high >= 1_000
      ? `$${(low / 1_000).toFixed(2)}–$${(high / 1_000).toFixed(2)}`
      : `${formatCents(low)}–${formatCents(high)}¢`;
  return {
    credits: `~${low.toLocaleString("en-US")}–${high.toLocaleString("en-US")} cr`,
    cost,
  };
}

/** Compact inline label for picker rows: `222/833 cr/1M`. */
export function formatInlinePrice(pricing: ModelPricing): string {
  const format = (value: number) =>
    Math.round(value).toLocaleString("en-US");
  return `${format(pricing.input)}/${format(pricing.output)} cr/1M`;
}
