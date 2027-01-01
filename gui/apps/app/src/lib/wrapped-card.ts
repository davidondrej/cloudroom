// Monthly & Yearly Wrapped (docs/scopes/wrapped.md): drawn on a canvas so the picture on screen is
// the exact picture that is saved, copied and shared. Fixed brand colors, like the onboarding screens.
// Monthly uses the 3-panel triptych; Yearly (Jan 1st) is a 5-slide cut-paper story: each slide is a background picture with the numbers drawn on it.

export interface WrappedTokens {
  written: number;
  read: number;
  cached: number;
}

export interface WrappedTopModel {
  name: string;
  share: number;
}

export interface WrappedMonthPoint {
  month: string;
  label: string;
  agents: number;
  commits: number;
  written: number;
}

export interface Wrapped {
  /** `2026-10` for a month, or `2026` for a full year. */
  month: string;
  agents: number;
  cloud: number;
  subagents: number;
  prompts: number;
  days: number[];
  hours: number;
  topModel: string | null;
  topModels?: WrappedTopModel[];
  topHarness: string | null;
  topSkill: string | null;
  peakHour: number | null;
  tokens?: WrappedTokens | null;
  commits?: number;
  monthly?: WrappedMonthPoint[];
  top: number | null;
}

export interface WrappedCardState {
  tokensMode?: number;
  tokensHoverProgress?: number;
  tokensFlash?: number;
  /** 0..4 for the Yearly story (4 = the final card with every number). */
  slide?: number;
  /** Which metric the Yearly X/Y chart plots (0 = default primary: commits if available, else output tokens/agents). */
  chartMode?: number;
  chartHover?: boolean;
  /** The cut-paper art behind the Yearly slide on screen. */
  paper?: CanvasImageSource;
}

export const YEARLY_SLIDE_COUNT = 5;
export const YEARLY_SUMMARY_SLIDE = YEARLY_SLIDE_COUNT - 1;

/** 16:9, so X shows the whole card. Drawn at twice this size. */
export const WRAPPED_CARD = { width: 1120, height: 630, scale: 2 };
/** 2:1, so X's summary_large_image link card never crops the top or bottom of the card. */
export const WRAPPED_OG = { width: 1260, height: 630 };
const LIME = "#BFFF00", CREAM = "#F7F1E1", INK = "#0a0a0a", GRAY = "#8f8f8f";
const SANS = '"Inter Variable", Inter, sans-serif', MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";
const PAD = 24, GAP = 26, PANEL_W = (WRAPPED_CARD.width - 2 * PAD - 2 * GAP) / 3, PANEL_H = WRAPPED_CARD.height - 2 * PAD;
const INNER = PANEL_W - 2 * PAD;
const COLUMNS = 6, CELL_GAP = 6;

const count = (value: number) => value.toLocaleString("en-US");
export const isWrappedYear = (period: string): boolean => /^\d{4}$/.test(period);

/** 4,846,000,000 → "4.8B", 186,200,000 → "186M". */
export function shortNumber(value: number): string {
  for (const [unit, size] of [["T", 1e12], ["B", 1e9], ["M", 1e6], ["K", 1e3]] as const) {
    if (value >= size * 0.9995) {
      const scaled = value / size;
      return `${+(scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1))}${unit}`;
    }
  }
  return count(Math.round(value));
}
function sharePct(part: number, total: number): string {
  const pct = total > 0 ? (part / total) * 100 : 0;
  return pct > 0 && pct < 0.1 ? "<0.1%" : pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}
function cacheRate(cached: number, inputTotal: number): string {
  const rate = Math.round((cached / inputTotal) * 100);
  if (cached > 0 && rate === 0) return "<1%";
  if (cached < inputTotal && rate === 100) return "99%";
  return `${rate}%`;
}

export interface WrappedTokenMode {
  label: string;
  value: string;
  detail: string;
}

/** Available click-to-switch token views for the monthly summary panel. */
export function wrappedTokenModes(tokens: WrappedTokens | null | undefined): WrappedTokenMode[] {
  if (!tokens) return [];
  const total = tokens.written + tokens.read + tokens.cached;
  if (total <= 0) return [];
  const modes: WrappedTokenMode[] = [
    {
      label: "TOKENS",
      value: shortNumber(total),
      detail: tokens.cached > 0
        ? `${shortNumber(tokens.written)} written · ${shortNumber(tokens.read)} read · ${shortNumber(tokens.cached)} cached`
        : `${shortNumber(tokens.written)} written · ${shortNumber(tokens.read)} read`,
    },
  ];
  if (tokens.written > 0) {
    modes.push({
      label: "WRITTEN",
      value: shortNumber(tokens.written),
      detail: `output tokens · ${sharePct(tokens.written, total)} of ${shortNumber(total)}`,
    });
  }
  const inputTotal = tokens.read + tokens.cached;
  if (tokens.cached > 0 && inputTotal > 0) {
    modes.push({
      label: "CACHE RATE",
      value: cacheRate(tokens.cached, inputTotal),
      detail: `${shortNumber(tokens.cached)} cached · ${shortNumber(tokens.read)} fresh read`,
    });
  }
  return modes;
}

export interface YearlyChartMode {
  id: "commits" | "written" | "agents";
  unit: string;
  total: number;
  format: (value: number) => string;
  values: { label: string; value: number }[];
}

/** Available monthly X/Y chart metrics for Yearly Wrapped (commits first when present, then written tokens, then agents). */
export function wrappedYearlyChartModes(wrapped: Wrapped): YearlyChartMode[] {
  const monthly = wrapped.monthly ?? [];
  if (monthly.length === 0) return [];
  const modes: YearlyChartMode[] = [];
  const totalCommits = monthly.reduce((sum, m) => sum + m.commits, 0);
  const totalWritten = monthly.reduce((sum, m) => sum + m.written, 0);
  const totalAgents = monthly.reduce((sum, m) => sum + m.agents, 0);
  if (totalCommits > 0) {
    modes.push({
      id: "commits",
      unit: totalCommits === 1 ? "commit" : "commits",
      total: totalCommits,
      format: (v) => (v >= 10_000 ? shortNumber(v) : count(v)),
      values: monthly.map((m) => ({ label: m.label, value: m.commits })),
    });
  }
  if (totalWritten > 0) {
    modes.push({
      id: "written",
      unit: "written",
      total: totalWritten,
      format: shortNumber,
      values: monthly.map((m) => ({ label: m.label, value: m.written })),
    });
  }
  if (totalAgents > 0) {
    modes.push({
      id: "agents",
      unit: totalAgents === 1 ? "agent" : "agents",
      total: totalAgents,
      format: (v) => (v >= 10_000 ? shortNumber(v) : count(v)),
      values: monthly.map((m) => ({ label: m.label, value: m.agents })),
    });
  }
  return modes;
}

function summaryRows(wrapped: Wrapped): [string, string][] {
  const rows: [string, string | null][] = [
    ["AGENTS", count(wrapped.agents)],
    ["TOP MODEL", wrapped.topModel],
    ["TOP HARNESS", wrapped.topHarness],
    ["TOP SKILL", wrapped.topSkill && `/${wrapped.topSkill}`],
    ["PEAK HOUR", wrapped.peakHour === null ? null : hourName(wrapped.peakHour)],
  ];
  return rows.filter((row): row is [string, string] => row[1] !== null);
}

/** Hit box of the interactive Tokens row in `WRAPPED_CARD` coordinates, or null when no tokens are shown. */
export function wrappedTokensHitRect(wrapped: Wrapped): { x: number; y: number; width: number; height: number } | null {
  if (isWrappedYear(wrapped.month)) return null;
  if (wrappedTokenModes(wrapped.tokens).length === 0) return null;
  const row = summaryRows(wrapped).length;
  const y = 103 + row * 51.3;
  return { x: PAD + 2 * (PANEL_W + GAP) + PAD, y: PAD + y - 24, width: INNER, height: 49 };
}

/** The chart card on the last Yearly slide. */
const CHART_CARD = { x: 606, y: 34, width: 480, height: 212 };
/** Hit box of that card, so users can click to cycle Commits / Output / Agents. */
export function wrappedYearlyChartHitRect(wrapped: Wrapped): { x: number; y: number; width: number; height: number } | null {
  return isWrappedYear(wrapped.month) && wrappedYearlyChartModes(wrapped).length > 1 ? CHART_CARD : null;
}

/** A day in the middle of `2026-10` (or mid-year for `2026`), in local time. */
export const wrappedMidMonth = (period: string) =>
  isWrappedYear(period)
    ? new Date(Number(period), 6, 1)
    : new Date(Number(period.slice(0, 4)), Number(period.slice(5)) - 1, 15);
export const wrappedMonthName = (period: string) =>
  isWrappedYear(period)
    ? period
    : wrappedMidMonth(period).toLocaleDateString("en-US", { month: "long" });
const hourName = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? "AM" : "PM"}`;

/** Days in a row with any activity, the longest run of the period. */
export function wrappedStreak(days: readonly number[]): number {
  let best = 0, run = 0;
  for (const day of days) { run = day > 0 ? run + 1 : 0; best = Math.max(best, run); }
  return best;
}

interface TextStyle { size: number; weight?: number; color: string; mono?: boolean; spacing?: number; right?: boolean; center?: boolean; fit?: number }

/** Draws one line on its baseline. `spacing` is in em. `fit` shrinks the text until it is at most that wide. */
function line(ctx: CanvasRenderingContext2D, value: string, x: number, y: number, style: TextStyle): void {
  let size = style.size;
  const set = () => {
    ctx.font = `${style.weight ?? 700} ${size}px ${style.mono ? MONO : SANS}`;
    ctx.letterSpacing = `${(style.spacing ?? 0) * size}px`;
  };
  set();
  const width = ctx.measureText(value).width;
  if (style.fit && width > style.fit) { size *= style.fit / width; set(); }
  ctx.fillStyle = style.color;
  ctx.textAlign = style.center ? "center" : style.right ? "right" : "left";
  // Letter spacing also trails the last letter, which would pull right-aligned text off its edge.
  ctx.fillText(value, style.right ? x + (style.spacing ?? 0) * size : style.center ? x + ((style.spacing ?? 0) * size) / 2 : x, y);
  ctx.textAlign = "left";
}

function wrap(ctx: CanvasRenderingContext2D, value: string, width: number): string[] {
  const lines: string[] = [];
  for (const word of value.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && ctx.measureText(`${last} ${word}`).width <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function drawStoryBars(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, total: number, filled: number, color: string): void {
  const bar = (width - (total - 1) * 4) / total;
  for (let step = 0; step < total; step += 1) {
    ctx.globalAlpha = step < filled ? 1 : 0.22;
    ctx.fillStyle = color;
    ctx.fillRect(x + step * (bar + 4), y, bar, 3);
  }
  ctx.globalAlpha = 1;
}

function drawWordmark(ctx: CanvasRenderingContext2D, cloud: CanvasImageSource, x: number, baselineY: number, rightX: number, ink = INK): void {
  ctx.fillStyle = LIME;
  ctx.fillRect(x, baselineY - 16, 20, 20);
  ctx.drawImage(cloud, x + 1, baselineY - 15, 18, 18);
  line(ctx, "cloudroom", x + 27, baselineY, { size: 16, weight: 650, color: ink, spacing: -0.03 });
  ctx.fillStyle = LIME;
  ctx.fillRect(x + 27 + ctx.measureText("cloudroom").width, baselineY - 3.5, 3.5, 3.5);
  line(ctx, "cloudroom.dev/wrapped", rightX, baselineY - 1, { size: 10.5, weight: 400, color: ink, mono: true, right: true });
}

function panel(ctx: CanvasRenderingContext2D, index: number, fill: string, ink: string, label: string, labelColor: string, draw: () => void): void {
  ctx.save();
  ctx.translate(PAD + index * (PANEL_W + GAP), PAD);
  ctx.beginPath();
  ctx.rect(0, 0, PANEL_W, PANEL_H);
  ctx.clip();
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, PANEL_W, PANEL_H);
  drawStoryBars(ctx, PAD, 20, INNER, 3, index + 1, ink);
  line(ctx, label, PAD, 52, { size: 11, weight: 500, color: labelColor, mono: true, spacing: 0.2 });
  draw();
  ctx.restore();
}

function yearlyTopModels(wrapped: Wrapped): WrappedTopModel[] {
  if (wrapped.topModels && wrapped.topModels.length > 0) return wrapped.topModels.slice(0, 3);
  return wrapped.topModel ? [{ name: wrapped.topModel, share: 100 }] : [];
}

/** The rank when the website knows it, else the cloud share, else prompts: words before, the big number, words after. */
function yearlyBrag(wrapped: Wrapped): [string, string, string] {
  const cloudShare = wrapped.agents > 0 ? Math.round((wrapped.cloud / wrapped.agents) * 100) : 0;
  if (wrapped.top !== null) return ["You're in the", `Top ${wrapped.top}%`, "of Cloudroom users"];
  if (cloudShare > 0) return ["Of your agents,", `${cloudShare}%`, "ran in the cloud"];
  return ["You sent", count(wrapped.prompts), "prompts"];
}

const PAPER = "#FFFEF6";
function measure(ctx: CanvasRenderingContext2D, value: string, size: number, weight: number, spacing: number): number {
  ctx.font = `${weight} ${size}px ${SANS}`;
  ctx.letterSpacing = `${spacing * size}px`;
  return ctx.measureText(value).width;
}
/** Canvas shadows ignore the canvas scale. */
function shadow(ctx: CanvasRenderingContext2D, color: string, blur: number, x: number, y: number): void {
  const { scale } = WRAPPED_CARD;
  ctx.shadowColor = color;
  ctx.shadowBlur = blur * scale;
  ctx.shadowOffsetX = x * scale;
  ctx.shadowOffsetY = y * scale;
}
const SHADE = "rgba(38,48,0,0.35)";
/** Draws with a soft paper shadow. */
function raised(ctx: CanvasRenderingContext2D, blur: number, down: number, draw: () => void): void {
  ctx.save();
  shadow(ctx, SHADE, blur, 0, down);
  draw();
  ctx.restore();
}

/** The mascot as a sticker standing on (x, y): a soft shadow, then a white rim from shadows all around it. */
function sticker(ctx: CanvasRenderingContext2D, cloud: CanvasImageSource, x: number, y: number, width: number): void {
  const k = width / 205, mascot = () => ctx.drawImage(cloud, -114 * k, -182 * k, 227 * k, 227 * k);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(0.02);
  shadow(ctx, "rgba(38,48,0,0.5)", 20 * k, 0, 9 * k);
  mascot();
  for (let turn = 0; turn < 32; turn += 1) {
    shadow(ctx, PAPER, 0, Math.cos((turn * Math.PI) / 16) * 8.4 * k, Math.sin((turn * Math.PI) / 16) * 8.4 * k);
    mascot();
  }
  ctx.restore();
}

/** A black strip centered on x, with one or more "number words" pairs. */
function plaque(ctx: CanvasRenderingContext2D, x: number, y: number, parts: [string, string][]): void {
  if (parts.length === 0) return;
  const widths = parts.map(([big, rest]) => [measure(ctx, big, 21, 800, -0.02) + 9, measure(ctx, rest, 16, 600, -0.01)] as const);
  const width = widths.reduce((sum, [a, b]) => sum + a + b, 36 + 24 * (parts.length - 1)), fit = Math.min(1, 720 / width);
  ctx.save();
  ctx.translate(x - (width * fit) / 2, y);
  ctx.scale(fit, fit);
  raised(ctx, 14, 6, () => { ctx.fillStyle = INK; ctx.fillRect(0, 0, width, 42); });
  let at = 18;
  parts.forEach(([big, rest], i) => {
    if (i > 0) { ctx.fillStyle = "#55554c"; ctx.fillRect(at - 13, 12, 1.5, 18); }
    line(ctx, big, at, 28.5, { size: 21, weight: 800, color: LIME, spacing: -0.02 });
    line(ctx, rest, at + widths[i]![0], 27.5, { size: 16, weight: 600, color: CREAM, spacing: -0.01 });
    at += widths[i]![0] + widths[i]![1] + 24;
  });
  ctx.restore();
}

function yearlyMark(ctx: CanvasRenderingContext2D, cloud: CanvasImageSource, right: number, y: number): void {
  const style = { size: 13, weight: 650, color: INK, spacing: -0.01 }, left = right - measure(ctx, "cloudroom.dev/wrapped", 13, 650, -0.01);
  line(ctx, "cloudroom.dev/wrapped", left, y, style);
  ctx.fillStyle = LIME;
  ctx.fillRect(left - 25, y - 14, 18, 18);
  ctx.drawImage(cloud, left - 24, y - 13, 16, 16);
}

/** "You started 24,453 agents in 2026." The last line starts after the comma, so the two never touch. */
function yearlyAgents(ctx: CanvasRenderingContext2D, wrapped: Wrapped, box: { size: number; fit: number; small: number; base: number; left?: number }): { left: number; right: number; top: number } {
  const label = count(wrapped.agents), full = measure(ctx, label, box.size, 850, -0.058);
  const size = box.size * Math.min(1, box.fit / full), wide = full * (size / box.size), left = box.left ?? 556 - wide / 2, top = box.base - size * 0.727;
  const small = { size: box.small, weight: 800, color: INK, spacing: -0.04 }, tail = `agents in ${wrapped.month}.`, comma = label.lastIndexOf(",");
  raised(ctx, 7, 3, () => {
    line(ctx, "You started", box.left === undefined ? Math.max(316, Math.min(left + 14, 332)) : left + 8, top - 20, small);
    line(ctx, label, left, box.base, { size, weight: 850, color: INK, spacing: -0.058 });
    const y = box.base + box.small * 1.33;
    if (comma >= 0) line(ctx, tail, left + measure(ctx, label.slice(0, comma + 1), size, 850, -0.058) + 18, y, small);
    else if (box.left === undefined) line(ctx, tail, 562, y, { ...small, center: true });
    else line(ctx, tail, left + 8, y, small);
  });
  return { left, right: left + wide, top };
}

function yearlyNote(wrapped: Wrapped): [string, string] {
  if (wrapped.subagents > 0) return [count(wrapped.subagents), wrapped.subagents === 1 ? "was started by another agent." : "were started by other agents."];
  if (wrapped.cloud > 0) return [count(wrapped.cloud), "ran in the cloud."];
  // Not the prompts: without a rank or cloud agents, the last slide already shows them.
  const active = wrapped.days.filter((day) => day > 0).length;
  return [count(active), active === 1 ? "active day." : "active days."];
}
const yearlyTokens = (wrapped: Wrapped) => wrapped.tokens ? wrapped.tokens.written + wrapped.tokens.read + wrapped.tokens.cached : 0;
const monthTitle = (label: string) => label[0] + label.slice(1).toLowerCase();

/** One month's bar standing on `base`: the best month is white or lime paper with a black edge. */
function yearlyBar(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, best: string | null, edge: number): void {
  ctx.fillStyle = best ?? INK;
  ctx.fillRect(x, y, width, height);
  if (!best) return;
  ctx.strokeStyle = INK;
  ctx.lineWidth = edge;
  ctx.strokeRect(x + edge / 2, y + edge / 2, width - edge, height - edge);
}

/** Draws one of the 5 slides of the Yearly story (David, 2027-01-01) on its cut-paper picture. */
function drawYearlyCard(ctx: CanvasRenderingContext2D, wrapped: Wrapped, cloud: CanvasImageSource, state?: WrappedCardState): void {
  const { width, height } = WRAPPED_CARD;
  const slide = Math.max(0, Math.min(YEARLY_SUMMARY_SLIDE, state?.slide ?? YEARLY_SUMMARY_SLIDE));
  if (state?.paper) ctx.drawImage(state.paper, 0, 0, width, height);
  const chartModes = wrappedYearlyChartModes(wrapped), chart = chartModes[(state?.chartMode ?? 0) % Math.max(1, chartModes.length)];
  const bars = chart?.values ?? [], most = Math.max(1, ...bars.map((bar) => bar.value)), best = bars.findLastIndex((bar) => bar.value === most);
  const models = yearlyTopModels(wrapped), streak = wrappedStreak(wrapped.days), tokens = yearlyTokens(wrapped);
  const days = streak === 1 ? "day in a row" : "days in a row", [time, timeUnit] = wrapped.hours > 0 ? [wrapped.hours, wrapped.hours === 1 ? "hour" : "hours"] : [wrapped.prompts, "prompts"];
  const [bragLead, bragBig, bragSmall] = yearlyBrag(wrapped);

  // Slide 0 — Agents
  if (slide === 0) {
    const { left, right, top } = yearlyAgents(ctx, wrapped, { size: 188, fit: 604, small: 42, base: 448 });
    sticker(ctx, cloud, Math.max(Math.max(316, Math.min(left + 14, 332)) + 350, right - 164), top + 1, 205);
    plaque(ctx, 560, 566, [yearlyNote(wrapped)]);
    return;
  }

  // Slide 1 — Months
  if (slide === 1) {
    const [lead, unit] = chart?.id === "commits" ? ["You shipped", `${chart.unit}.`] : chart?.id === "written" ? ["Your agents wrote", "tokens."] : ["You started", "agents."];
    const total = chart ? chart.format(chart.total) : count(wrapped.agents), small = { size: 42, weight: 800, color: INK, spacing: -0.04 };
    raised(ctx, 7, 3, () => {
      line(ctx, lead, 196, 136, small);
      line(ctx, total, 190, 222, { size: 96, weight: 850, color: INK, spacing: -0.058 });
      line(ctx, unit, 212 + measure(ctx, total, 96, 850, -0.058), 222, small);
    });
    const slot = Math.min(770 / 4, 730 / bars.length), start = 560 - (slot * bars.length) / 2, barW = Math.min(132, slot * 0.68), wide = barW > 80;
    bars.forEach((bar, i) => {
      // True to scale from zero, so a month with nothing has no bar. What doesn't fit inside a bar stands on top of it.
      const tall = (bar.value / most) * (wide ? 233 : 183), x = start + slot * (i + 0.5), top = 543 - tall, white = i === best;
      const named = tall > 40, inside = wide && tall > 90;
      if (bar.value > 0) {
        raised(ctx, 12, 5, () => yearlyBar(ctx, x - barW / 2, top, barW, tall, white ? PAPER : null, 7));
        line(ctx, chart!.format(bar.value), x, inside ? top + 44 : named ? top - 11 : top - 35, { size: wide ? 27 : 20, weight: 850, color: inside && !white ? LIME : INK, spacing: -0.04, center: true, fit: inside ? barW - 20 : slot - 6 });
      }
      line(ctx, monthTitle(bar.label), x, named ? 522 : top - 11, { size: wide ? 20 : 14, weight: 750, color: named && !white ? CREAM : INK, spacing: -0.01, center: true, fit: barW - 14 });
      if (white) sticker(ctx, cloud, x, inside ? top + 1 : top - 34, inside ? 108 : 84);
    });
    plaque(ctx, 560, 568, tokens > 0 ? [...(wrapped.tokens!.written > 0 ? [[shortNumber(wrapped.tokens!.written), "tokens written"] as [string, string]] : []), [shortNumber(tokens), "tokens in total"]] : [[count(wrapped.prompts), "prompts sent"]]);
    yearlyMark(ctx, cloud, 1092, 612);
    return;
  }

  // Slide 2 — Models, on a podium
  if (slide === 2) {
    raised(ctx, 7, 3, () => {
      line(ctx, models[0]?.name ?? `Your ${wrapped.month}`, 560, 118, { size: 60, weight: 850, color: INK, spacing: -0.052, center: true, fit: 600 });
      line(ctx, models[0] ? "led your year." : "in Cloudroom.", 560, 162, { size: 36, weight: 800, color: INK, spacing: -0.04, center: true });
    });
    models.forEach((model, i) => {
      const x = [560, 340, 780][i]!, top = [304, 350, 382][i]!;
      raised(ctx, 16, 6, () => yearlyBar(ctx, x - 109, top, 218, 543 - top, i === 0 ? null : PAPER, 7));
      line(ctx, `${model.share}%`, x, top + (i ? 74 : 86), { size: i ? 50 : 64, weight: 850, color: i ? INK : LIME, spacing: -0.055, center: true });
      line(ctx, model.name, x, top + (i ? 104 : 118), { size: 20, weight: 700, color: i ? INK : CREAM, spacing: -0.02, center: true, fit: 184 });
      sticker(ctx, cloud, x, top + 1, [140, 104, 92][i]!);
    });
    if (models[0]) {
      ctx.beginPath();
      [[554, 216], [550, 188], [564, 200], [574, 181], [584, 200], [598, 188], [594, 216]].forEach(([x, y]) => ctx.lineTo(x!, y!));
      ctx.closePath();
      ctx.fillStyle = LIME;
      ctx.fill();
      ctx.strokeStyle = INK;
      ctx.lineWidth = 4;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
    const specs: [string | null, string][] = [[wrapped.topHarness, "top harness"], [wrapped.topSkill && `/${wrapped.topSkill}`, "top skill"], [wrapped.peakHour === null ? null : hourName(wrapped.peakHour), "peak hour"]];
    plaque(ctx, 560, 568, specs.filter((spec): spec is [string, string] => Boolean(spec[0])));
    yearlyMark(ctx, cloud, 1092, 612);
    return;
  }

  // Slide 3 — Streak and rank
  if (slide === 3) {
    line(ctx, "You showed up", 338, 281, { size: 29, weight: 800, color: CREAM, spacing: -0.035, center: true });
    line(ctx, String(streak), 288, 414, { size: 164, weight: 850, color: LIME, spacing: -0.06, center: true, fit: 380 });
    line(ctx, `${days}.`, 288, 456, { size: 32, weight: 800, color: CREAM, spacing: -0.035, center: true });
    raised(ctx, 7, 3, () => {
      line(ctx, bragLead, 672, 296, { size: 29, weight: 800, color: INK, spacing: -0.035, fit: 176 });
      line(ctx, bragBig, 832, 412, { size: 116, weight: 850, color: INK, spacing: -0.06, center: true, fit: 440 });
      line(ctx, `${bragSmall}.`, 832, 466, { size: 28, weight: 800, color: INK, spacing: -0.035, center: true });
    });
    sticker(ctx, cloud, 921, 327, 122);
    plaque(ctx, 288, 540, [[count(time), `${timeUnit} in Cloudroom`]]);
    plaque(ctx, 832, 540, [[count(wrapped.agents), `agents in ${wrapped.month}`]]);
    yearlyMark(ctx, cloud, 1092, 612);
    return;
  }

  // Slide 4 — Every number on one card
  const { top } = yearlyAgents(ctx, wrapped, { size: 158, fit: 432, small: 34, base: 392, left: 32 });
  sticker(ctx, cloud, 372, top + 1, 150);
  plaque(ctx, 236, 568, [yearlyNote(wrapped)]);
  const card = (x: number, y: number, w: number, h: number, fill: string) => raised(ctx, 16, 6, () => { ctx.fillStyle = fill; ctx.fillRect(x, y, w, h); });
  const { x, y, width: cardW } = CHART_CARD, right = x + cardW;

  card(x, y, cardW, CHART_CARD.height, PAPER);
  if (chart) {
    const total = chart.format(chart.total), hover = state?.chartHover && chartModes.length > 1;
    line(ctx, total, x + 20, 80, { size: 38, weight: 850, color: INK, spacing: -0.05 });
    line(ctx, chart.id === "written" ? "tokens written" : chart.unit, x + 28 + measure(ctx, total, 38, 850, -0.05), 80, { size: 19, weight: 700, color: INK, spacing: -0.02 });
    if (hover || tokens > 0) line(ctx, hover ? "Click to switch ↻" : `${shortNumber(tokens)} tokens`, right - 20, 79, { size: 17, weight: 650, color: "#4f5a24", spacing: -0.01, right: true });
    const slot = (cardW - 40) / bars.length, barW = Math.min(82, slot * 0.72);
    bars.forEach((bar, i) => {
      const tall = (bar.value / most) * 88, center = x + 20 + slot * (i + 0.5);
      if (bar.value > 0) {
        yearlyBar(ctx, center - barW / 2, 216 - Math.max(4, tall), barW, Math.max(4, tall), i === best ? LIME : null, 3.5);
        line(ctx, chart.format(bar.value), center, 210 - Math.max(4, tall), { size: 14, weight: 800, color: INK, spacing: -0.02, center: true, fit: slot - 3 });
      }
      line(ctx, monthTitle(bar.label), center, 234, { size: 13, weight: 700, color: INK, center: true });
    });
  }

  card(x, 262, cardW, 158, PAPER);
  line(ctx, "Top models", x + 20, 291, { size: 17, weight: 800, color: INK, spacing: -0.02 });
  models.forEach((model, i) => {
    const rowY = 316 + i * 36, barW = (190 * model.share) / 100;
    line(ctx, model.name, x + 20, rowY + 5, { size: 18, weight: i ? 650 : 800, color: INK, spacing: -0.025, fit: 180 });
    ctx.fillStyle = "#E9E2CD";
    ctx.fillRect(x + 212, rowY - 7, 190, 13);
    yearlyBar(ctx, x + 212, rowY - 7, barW, 13, i ? null : LIME, 2.5);
    line(ctx, `${model.share}%`, right - 20, rowY + 5.5, { size: 18, weight: 800, color: INK, spacing: -0.02, right: true });
  });

  const stat = (left: number, w: number, big: string, small: string, dark = false) => {
    card(left, 436, w, 116, dark ? INK : PAPER);
    line(ctx, big, left + w / 2, 503, { size: 52, weight: 850, color: dark ? LIME : INK, spacing: -0.055, center: true, fit: w - 24 });
    line(ctx, small, left + w / 2, 530, { size: 15, weight: 700, color: dark ? CREAM : INK, spacing: -0.01, center: true });
  };
  stat(x, 122, String(streak), days);
  stat(x + 136, 122, count(time), timeUnit);
  stat(x + 272, 208, bragBig, bragSmall, true);
  yearlyMark(ctx, cloud, right, 594);
}

/** Draws the card for one month (triptych) or one slide of a full year. Load fonts and cloud image first. */
export function drawWrappedCard(
  canvas: HTMLCanvasElement,
  wrapped: Wrapped,
  cloud: CanvasImageSource,
  state?: WrappedCardState,
): void {
  const { width, height, scale } = WRAPPED_CARD;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(scale, scale);
  ctx.textBaseline = "alphabetic";

  if (isWrappedYear(wrapped.month)) {
    drawYearlyCard(ctx, wrapped, cloud, state);
    return;
  }

  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, width, height);
  const month = wrappedMonthName(wrapped.month), MONTH = month.toUpperCase();

  panel(ctx, 0, LIME, INK, `YOUR ${MONTH} · WRAPPED`, INK, () => {
    line(ctx, "You started", PAD, 135, { size: 25, color: INK, spacing: -0.03 });
    line(ctx, count(wrapped.agents), PAD - 5, 244, { size: 118, weight: 800, color: INK, spacing: -0.07, fit: INNER + 8 });
    line(ctx, `agents in ${month}.`, PAD, 288, { size: 25, color: INK, spacing: -0.03, fit: INNER });
    const note = wrapped.subagents === 1 ? "1 of them was started by another agent."
      : wrapped.subagents > 1 ? `${count(wrapped.subagents)} of them were started by other agents.`
      : wrapped.cloud > 0 ? `${count(wrapped.cloud)} of them ran in the cloud.`
      : `You sent them ${count(wrapped.prompts)} prompts.`;
    ctx.font = `500 14.5px ${SANS}`;
    ctx.letterSpacing = "0px";
    const lines = wrap(ctx, note, 205 - 28), boxHeight = 24 + lines.length * 19.5;
    ctx.fillStyle = INK;
    ctx.fillRect(PAD, PANEL_H - PAD - boxHeight, 205, boxHeight);
    lines.forEach((text, row) => line(ctx, text, PAD + 14, PANEL_H - PAD - boxHeight + 27 + row * 19.5, { size: 14.5, weight: 500, color: LIME }));
    // The mascot peeks in from the bottom right corner.
    ctx.translate(PANEL_W + 64 - 105, PANEL_H + 34 - 105);
    ctx.rotate((-14 * Math.PI) / 180);
    ctx.drawImage(cloud, -105, -105, 210, 210);
  });

  panel(ctx, 1, INK, CREAM, "TIME IN CLOUDROOM", GRAY, () => {
    ctx.strokeStyle = "#2b2b2b";
    ctx.lineWidth = 2;
    ctx.strokeRect(0, 0, PANEL_W, PANEL_H);
    const active = wrapped.days.filter((day) => day > 0).length, all = active === wrapped.days.length;
    line(ctx, all ? "You never" : "You showed up", PAD, 107, { size: 25, color: CREAM, spacing: -0.03 });
    line(ctx, all ? "missed a day." : `${active} of ${wrapped.days.length} days.`, PAD, 135, { size: 25, color: CREAM, spacing: -0.03 });
    const cell = (INNER - (COLUMNS - 1) * CELL_GAP) / COLUMNS, most = Math.max(...wrapped.days, 1);
    wrapped.days.forEach((value, day) => {
      const share = value / most;
      ctx.globalAlpha = value <= 0 ? 1 : share < 0.25 ? 0.25 : share < 0.5 ? 0.45 : share < 0.75 ? 0.72 : 1;
      ctx.fillStyle = value <= 0 ? "#1d1d1d" : LIME;
      ctx.fillRect(PAD + (day % COLUMNS) * (cell + CELL_GAP), 162 + Math.floor(day / COLUMNS) * (cell + CELL_GAP), cell, cell);
    });
    ctx.globalAlpha = 1;
    line(ctx, String(wrappedStreak(wrapped.days)), PAD - 2, PANEL_H - 54, { size: 54, weight: 800, color: LIME, spacing: -0.06 });
    line(ctx, "day streak", PAD, PANEL_H - 29, { size: 13, weight: 400, color: CREAM });
    const timed = wrapped.hours > 0;
    line(ctx, count(timed ? wrapped.hours : wrapped.prompts), PANEL_W - PAD, PANEL_H - 54, { size: 54, weight: 800, color: CREAM, spacing: -0.06, right: true, fit: 170 });
    line(ctx, timed ? (wrapped.hours === 1 ? "hour" : "hours") : "prompts", PANEL_W - PAD, PANEL_H - 29, { size: 13, weight: 400, color: CREAM, right: true });
  });

  panel(ctx, 2, CREAM, INK, `MY ${MONTH}`, INK, () => {
    const baseRows = summaryRows(wrapped);
    const tokenModes = wrappedTokenModes(wrapped.tokens);
    const modeIndex = tokenModes.length > 0 ? ((state?.tokensMode ?? 0) % tokenModes.length + tokenModes.length) % tokenModes.length : 0;
    const activeToken = tokenModes[modeIndex] ?? null;
    const rows: [string, string][] = activeToken ? [...baseRows, [activeToken.label, activeToken.value]] : baseRows;
    const tokenRow = activeToken ? baseRows.length : -1;
    const tp = Math.max(0, Math.min(1, state?.tokensHoverProgress ?? 0));
    const flash = Math.max(0, Math.min(1, state?.tokensFlash ?? 0));

    rows.forEach(([name, value], row) => {
      const y = 103 + row * 51.3;
      const isTokenRow = row === tokenRow;
      if (isTokenRow && tp > 0.02) {
        ctx.fillStyle = `rgba(10,10,10,${0.065 * tp})`;
        ctx.fillRect(PAD, y - 24, INNER, 49);
      }
      if (isTokenRow && flash > 0.01) {
        ctx.fillStyle = `rgba(191,255,0,${0.6 * flash})`;
        ctx.fillRect(PAD, y - 24, INNER, 49);
      }
      const inset = isTokenRow ? 6 * tp : 0;
      line(ctx, name, PAD + inset, y, { size: 12, weight: 500, color: INK, mono: true, spacing: 0.1 });
      if (isTokenRow && tp > 0.02 && tokenModes.length > 1) {
        ctx.save();
        ctx.globalAlpha = tp;
        ctx.font = `500 12px ${MONO}`;
        ctx.letterSpacing = `${0.1 * 12}px`;
        const lw = ctx.measureText(name).width;
        for (let m = 0; m < tokenModes.length; m += 1) {
          ctx.fillStyle = m === modeIndex ? INK : "rgba(10,10,10,0.22)";
          ctx.fillRect(PAD + inset + lw + 10 + m * 7, y - 7, 4, 4);
        }
        ctx.restore();
      }
      line(ctx, value, PANEL_W - PAD - inset, y, { size: 19, color: INK, spacing: -0.02, right: true, fit: INNER - (isTokenRow ? 124 : 118) });
      ctx.fillStyle = INK;
      ctx.fillRect(PAD, y + 25, INNER, 1.5);
      if (isTokenRow && activeToken && tp > 0.02) {
        ctx.save();
        ctx.globalAlpha = tp;
        const barY = y + 31 + (1 - tp) * 3;
        ctx.fillStyle = INK;
        ctx.fillRect(PAD, barY, INNER, 22);
        const canCycle = tokenModes.length > 1;
        line(ctx, activeToken.detail, PAD + 8, barY + 14.5, {
          size: 10,
          weight: 500,
          color: LIME,
          mono: true,
          spacing: 0.01,
          fit: INNER - (canCycle ? 72 : 16),
        });
        if (canCycle) {
          line(ctx, "CLICK ↻", PANEL_W - PAD - 8, barY + 14.5, {
            size: 9,
            weight: 500,
            color: GRAY,
            mono: true,
            spacing: 0.08,
            right: true,
          });
        }
        ctx.restore();
      }
    });
    // The brag box: the rank when the website knows it, else the cloud share.
    const cloudShare = wrapped.agents > 0 ? Math.round((wrapped.cloud / wrapped.agents) * 100) : 0;
    const [big, small] = wrapped.top !== null ? [`Top ${wrapped.top}%`, "of Cloudroom users"]
      : cloudShare > 0 ? [`${cloudShare}%`, "ran in the cloud"]
      : [count(wrapped.prompts), "prompts sent"];
    const top = PANEL_H - 160;
    ctx.fillStyle = INK;
    ctx.fillRect(PAD, top, INNER, 102);
    line(ctx, big, PAD + 14, top + 53, { size: 50, weight: 800, color: LIME, spacing: -0.06, fit: INNER - 28 });
    line(ctx, small, PAD + 16, top + 78, { size: 13, weight: 400, color: CREAM });
    drawWordmark(ctx, cloud, PAD, PANEL_H - 33, PANEL_W - PAD, INK);
  });
}

/** Centers the 16:9 card on a 2:1 dark frame for X's summary_large_image card preview. */
export function renderWrappedOgCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const og = document.createElement("canvas");
  og.width = WRAPPED_OG.width;
  og.height = WRAPPED_OG.height;
  const ctx = og.getContext("2d");
  if (!ctx) return og;
  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, og.width, og.height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, (og.width - WRAPPED_CARD.width) / 2, 0, WRAPPED_CARD.width, WRAPPED_CARD.height);
  return og;
}
