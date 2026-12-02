// Monthly & Yearly Wrapped (docs/scopes/wrapped.md): drawn on a canvas so the picture on screen is
// the exact picture that is saved, copied and shared. Fixed brand colors, like the onboarding screens.
// Monthly uses the 3-panel triptych; Yearly (Jan 1st) uses a 5-slide Swiss Annual Report story ending on Option 3.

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
  /** 0..4 for Yearly Wrapped multi-slide story (4 = final shareable Swiss Annual Report poster). */
  slide?: number;
  /** Which metric the Yearly X/Y chart plots (0 = default primary: commits if available, else output tokens/agents). */
  chartMode?: number;
  chartHover?: boolean;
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
  heading: string;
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
      heading: "01 / MONTHLY COMMITS & OUTPUT",
      unit: totalCommits === 1 ? "commit" : "commits",
      total: totalCommits,
      format: (v) => (v >= 10_000 ? shortNumber(v) : count(v)),
      values: monthly.map((m) => ({ label: m.label, value: m.commits })),
    });
  }
  if (totalWritten > 0) {
    modes.push({
      id: "written",
      heading: "01 / MONTHLY OUTPUT TOKENS",
      unit: "written",
      total: totalWritten,
      format: shortNumber,
      values: monthly.map((m) => ({ label: m.label, value: m.written })),
    });
  }
  if (totalAgents > 0) {
    modes.push({
      id: "agents",
      heading: "01 / MONTHLY AGENTS STARTED",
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

/** Hit box of the Yearly X/Y chart cell on the final Option 3 poster, so users can click to cycle Commits / Output / Agents. */
export function wrappedYearlyChartHitRect(wrapped: Wrapped): { x: number; y: number; width: number; height: number } | null {
  if (!isWrappedYear(wrapped.month) || wrappedYearlyChartModes(wrapped).length <= 1) return null;
  const pad = 20, spineW = 376;
  return { x: pad + spineW, y: pad, width: WRAPPED_CARD.width - 2 * pad - spineW, height: 310 };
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
  ctx.fillText(value, style.right ? x + (style.spacing ?? 0) * size : x, y);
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

/** Rounds a raw maximum up to a clean 3-step axis ceiling (e.g. 536 → 600, 1420 → 1500, 72M → 75M). */
function niceAxisMax(rawMax: number): number {
  if (rawMax <= 0) return 3;
  const step = rawMax / 3;
  const mag = 10 ** Math.floor(Math.log10(step));
  const norm = step / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return niceStep * 3;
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

function yearlyBrag(wrapped: Wrapped): [string, string, string] {
  const cloudShare = wrapped.agents > 0 ? Math.round((wrapped.cloud / wrapped.agents) * 100) : 0;
  if (wrapped.top !== null) return [`Top ${wrapped.top}%`, "of Cloudroom users", `RANKED BY ${wrapped.month} AGENTS STARTED`];
  if (cloudShare > 0) return [`${cloudShare}%`, "ran in the cloud", `${count(wrapped.cloud)} CLOUD AGENTS IN ${wrapped.month}`];
  return [count(wrapped.prompts), "prompts sent", `ACROSS ${count(wrapped.agents)} AGENTS IN ${wrapped.month}`];
}

function yearlySubagentNote(wrapped: Wrapped): string {
  return wrapped.subagents === 1 ? "1 agent was started by another agent."
    : wrapped.subagents > 1 ? `${count(wrapped.subagents)} agents were started by other agents.`
    : wrapped.cloud > 0 ? `${count(wrapped.cloud)} agents ran in the cloud.`
    : `You sent them ${count(wrapped.prompts)} prompts.`;
}

function yearlyTokensReadout(tokens: WrappedTokens | null | undefined): string {
  if (!tokens) return "";
  const total = tokens.written + tokens.read + tokens.cached;
  if (total <= 0) return "";
  return tokens.written > 0
    ? `${shortNumber(total)} TOKENS  ·  ${shortNumber(tokens.written)} WRITTEN`
    : `${shortNumber(total)} TOKENS`;
}

/** Draws the Swiss X/Y column chart used on both Slide 2 (full stage) and Slide 5 (Option 3 top-right cell). */
function drawSwissXYChart(
  ctx: CanvasRenderingContext2D,
  mode: YearlyChartMode,
  year: string,
  rect: { x: number; y: number; w: number; h: number },
  large: boolean,
): void {
  const shortYear = `'${year.slice(-2)}`;
  const rawMax = Math.max(...mode.values.map((m) => m.value), 1);
  const maxY = niceAxisMax(rawMax);
  const tickCount = 3;
  const labelW = large ? 54 : 40;
  const cx = rect.x + labelW;
  const cy = rect.y;
  const cw = rect.w - labelW - 6;
  const ch = rect.h;

  for (let i = 0; i <= tickCount; i += 1) {
    const val = (maxY * i) / tickCount;
    const y = cy + ch - (i / tickCount) * ch;
    ctx.strokeStyle = i === 0 ? INK : "rgba(10,10,10,0.16)";
    ctx.lineWidth = i === 0 ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(cx, y + 0.5);
    ctx.lineTo(cx + cw, y + 0.5);
    ctx.stroke();
    line(ctx, mode.format(Math.round(val)), cx - 10, y + 3.5, {
      size: large ? 11.5 : 10,
      weight: 600,
      color: "#524E45",
      mono: true,
      right: true,
    });
  }

  const n = mode.values.length;
  const peakVal = Math.max(...mode.values.map((m) => m.value));
  let peakIdx = -1;
  for (let i = mode.values.length - 1; i >= 0; i -= 1) {
    if (mode.values[i]!.value === peakVal && peakVal > 0) { peakIdx = i; break; }
  }
  const slotW = cw / Math.max(n, 1);
  const barW = Math.min(large ? 96 : 72, Math.max(14, slotW * 0.56));
  const compactLabels = n > 6;

  mode.values.forEach((m, i) => {
    const center = cx + slotW * (i + 0.5);
    const bh = m.value > 0 ? Math.max(3, (m.value / maxY) * ch) : 0;
    const by = cy + ch - bh;
    const isPeak = i === peakIdx;

    if (bh > 0) {
      ctx.fillStyle = isPeak ? LIME : INK;
      ctx.fillRect(center - barW / 2, by, barW, bh);
      if (isPeak) {
        ctx.strokeStyle = INK;
        ctx.lineWidth = 2;
        ctx.strokeRect(center - barW / 2 + 1, by + 1, barW - 2, Math.max(1, bh - 2));
      }
      if (!compactLabels || isPeak || large) {
        line(ctx, mode.format(m.value), center, by - (large ? 10 : 8), {
          size: large ? 13 : compactLabels ? 10 : 12,
          weight: 800,
          color: INK,
          mono: true,
          center: true,
          fit: slotW - 4,
        });
      }
    }

    const xLabel = compactLabels ? m.label : `${m.label} ${shortYear}`;
    line(ctx, xLabel, center, cy + ch + (large ? 28 : 22), {
      size: large ? 12 : compactLabels ? 9.5 : 11,
      weight: 700,
      color: isPeak ? INK : "#3B3831",
      mono: true,
      spacing: compactLabels ? 0.04 : 0.1,
      center: true,
      fit: slotW - 2,
    });
  });
}

/** Draws one of the 5 slides of the Yearly Swiss Annual Report story (slide 4 = Option 3 shareable poster). */
function drawYearlyCard(
  ctx: CanvasRenderingContext2D,
  wrapped: Wrapped,
  cloud: CanvasImageSource,
  state?: WrappedCardState,
): void {
  const { width, height } = WRAPPED_CARD;
  const PAD_OUT = 20;
  const INNER_W = width - 2 * PAD_OUT;
  const INNER_H = height - 2 * PAD_OUT;
  const slide = Math.max(0, Math.min(YEARLY_SUMMARY_SLIDE, state?.slide ?? YEARLY_SUMMARY_SLIDE));
  const chartModes = wrappedYearlyChartModes(wrapped);
  const modeIdx = chartModes.length > 0 ? ((state?.chartMode ?? 0) % chartModes.length + chartModes.length) % chartModes.length : 0;
  const activeChart = chartModes[modeIdx] ?? null;
  const topList = yearlyTopModels(wrapped);
  const [bragBig, bragSmall, bragSub] = yearlyBrag(wrapped);
  const tokensText = yearlyTokensReadout(wrapped.tokens);
  const timed = wrapped.hours > 0;
  const streak = wrappedStreak(wrapped.days);

  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, width, height);

  // Slide 0 — Full-Bleed Electric Lime Agents Reveal
  if (slide === 0) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD_OUT, PAD_OUT, INNER_W, INNER_H);
    ctx.clip();
    ctx.fillStyle = LIME;
    ctx.fillRect(PAD_OUT, PAD_OUT, INNER_W, INNER_H);
    drawStoryBars(ctx, PAD_OUT + 40, PAD_OUT + 28, INNER_W - 80, YEARLY_SLIDE_COUNT, 1, INK);
    line(ctx, `ANNUAL REPORT · ${wrapped.month}`, PAD_OUT + 40, PAD_OUT + 68, { size: 12, weight: 700, color: INK, mono: true, spacing: 0.22 });
    line(ctx, "You started", PAD_OUT + 40, PAD_OUT + 158, { size: 34, weight: 700, color: INK, spacing: -0.03 });
    line(ctx, count(wrapped.agents), PAD_OUT + 30, PAD_OUT + 324, { size: 184, weight: 800, color: INK, spacing: -0.065, fit: INNER_W - 260 });
    line(ctx, `agents in ${wrapped.month}.`, PAD_OUT + 40, PAD_OUT + 382, { size: 36, weight: 700, color: INK, spacing: -0.03 });

    const note = yearlySubagentNote(wrapped);
    ctx.fillStyle = INK;
    ctx.fillRect(PAD_OUT + 40, PAD_OUT + INNER_H - 102, 460, 56);
    line(ctx, note, PAD_OUT + 62, PAD_OUT + INNER_H - 67, { size: 18, weight: 600, color: LIME, fit: 416 });

    ctx.translate(PAD_OUT + INNER_W - 140, PAD_OUT + INNER_H - 120);
    ctx.rotate((-14 * Math.PI) / 180);
    ctx.drawImage(cloud, -175, -175, 350, 350);
    ctx.restore();
    return;
  }

  // Slide 1 — Full-Bleed Swiss Warm Cream Monthly X/Y Output Chart
  if (slide === 1) {
    ctx.fillStyle = CREAM;
    ctx.fillRect(PAD_OUT, PAD_OUT, INNER_W, INNER_H);
    drawStoryBars(ctx, PAD_OUT + 40, PAD_OUT + 28, INNER_W - 80, YEARLY_SLIDE_COUNT, 2, INK);
    line(ctx, activeChart ? activeChart.heading : "01 / MONTHLY OUTPUT", PAD_OUT + 40, PAD_OUT + 68, { size: 12, weight: 700, color: INK, mono: true, spacing: 0.2 });

    if (activeChart) {
      line(ctx, `${activeChart.format(activeChart.total)} ${activeChart.unit}`, PAD_OUT + 40, PAD_OUT + 130, {
        size: 58,
        weight: 800,
        color: INK,
        spacing: -0.05,
        fit: 560,
      });
      if (tokensText) {
        line(ctx, tokensText, PAD_OUT + INNER_W - 40, PAD_OUT + 122, { size: 13, weight: 700, color: "#4E4B43", mono: true, spacing: 0.1, right: true });
      }
      ctx.fillStyle = INK;
      ctx.fillRect(PAD_OUT + 40, PAD_OUT + 154, INNER_W - 80, 2);
      drawSwissXYChart(ctx, activeChart, wrapped.month, {
        x: PAD_OUT + 40,
        y: PAD_OUT + 200,
        w: INNER_W - 80,
        h: 310,
      }, true);
    } else {
      line(ctx, `${count(wrapped.agents)} agents`, PAD_OUT + 40, PAD_OUT + 240, { size: 84, weight: 800, color: INK, spacing: -0.06 });
      line(ctx, `Your ${wrapped.month} output in Cloudroom.`, PAD_OUT + 40, PAD_OUT + 292, { size: 24, weight: 600, color: "#4E4B43" });
    }
    return;
  }

  // Slide 2 — Full-Bleed Swiss Top 3 Models Podium
  if (slide === 2) {
    ctx.fillStyle = CREAM;
    ctx.fillRect(PAD_OUT, PAD_OUT, INNER_W, INNER_H);
    drawStoryBars(ctx, PAD_OUT + 40, PAD_OUT + 28, INNER_W - 80, YEARLY_SLIDE_COUNT, 3, INK);
    line(ctx, "02 / TOP 3 MODELS", PAD_OUT + 40, PAD_OUT + 68, { size: 12, weight: 700, color: INK, mono: true, spacing: 0.2 });
    line(ctx, topList[0] ? `${topList[0].name} led your year.` : "Your model lineup.", PAD_OUT + 40, PAD_OUT + 124, {
      size: 46,
      weight: 800,
      color: INK,
      spacing: -0.045,
      fit: INNER_W - 80,
    });
    ctx.fillStyle = INK;
    ctx.fillRect(PAD_OUT + 40, PAD_OUT + 148, INNER_W - 80, 2.5);

    const rowW = INNER_W - 80;
    topList.forEach((m, i) => {
      const y = PAD_OUT + 218 + i * 94;
      line(ctx, `#${i + 1}`, PAD_OUT + 40, y, { size: 22, weight: 800, color: INK, mono: true });
      line(ctx, m.name, PAD_OUT + 96, y, { size: 34, weight: i === 0 ? 800 : 650, color: INK, spacing: -0.035, fit: rowW - 180 });
      line(ctx, `${m.share}%`, PAD_OUT + 40 + rowW, y, { size: 26, weight: 800, color: INK, mono: true, right: true });
      ctx.fillStyle = "rgba(10,10,10,0.12)";
      ctx.fillRect(PAD_OUT + 40, y + 18, rowW, 14);
      ctx.fillStyle = i === 0 ? INK : i === 1 ? "#423F37" : "#8B8576";
      ctx.fillRect(PAD_OUT + 40, y + 18, (rowW * m.share) / 100, 14);
      if (i === 0) {
        ctx.fillStyle = LIME;
        ctx.fillRect(PAD_OUT + 44, y + 21, 18, 8);
      }
    });

    ctx.fillStyle = INK;
    ctx.fillRect(PAD_OUT + 40, PAD_OUT + INNER_H - 86, rowW, 2);
    const specs: [string, string][] = [
      ["TOP HARNESS", wrapped.topHarness ?? "—"],
      ["TOP SKILL", wrapped.topSkill ? `/${wrapped.topSkill}` : "—"],
      ["PEAK HOUR", wrapped.peakHour !== null ? hourName(wrapped.peakHour) : "—"],
    ];
    specs.forEach(([lbl, val], idx) => {
      const sx = PAD_OUT + 40 + idx * (rowW / 3);
      line(ctx, lbl, sx, PAD_OUT + INNER_H - 58, { size: 10.5, weight: 700, color: "#524E45", mono: true, spacing: 0.14 });
      line(ctx, val, sx, PAD_OUT + INNER_H - 30, { size: 22, weight: 800, color: INK, spacing: -0.025, fit: rowW / 3 - 24 });
    });
    return;
  }

  // Slide 3 — Full-Bleed Swiss Split: Rhythm & Standing Reveal
  if (slide === 3) {
    const half = Math.round(INNER_W * 0.5);
    ctx.fillStyle = INK;
    ctx.fillRect(PAD_OUT, PAD_OUT, half, INNER_H);
    ctx.fillStyle = LIME;
    ctx.fillRect(PAD_OUT + half, PAD_OUT, INNER_W - half, INNER_H);
    drawStoryBars(ctx, PAD_OUT + 40, PAD_OUT + 28, INNER_W - 80, YEARLY_SLIDE_COUNT, 4, CREAM);

    line(ctx, "03 / RHYTHM", PAD_OUT + 40, PAD_OUT + 78, { size: 12, weight: 700, color: GRAY, mono: true, spacing: 0.2 });
    line(ctx, String(streak), PAD_OUT + 34, PAD_OUT + 236, { size: 132, weight: 800, color: LIME, spacing: -0.065, fit: half - 76 });
    line(ctx, "DAY LONGEST STREAK", PAD_OUT + 40, PAD_OUT + 272, { size: 13, weight: 700, color: CREAM, mono: true, spacing: 0.16 });
    ctx.fillStyle = "#2A2A2A";
    ctx.fillRect(PAD_OUT + 40, PAD_OUT + 314, half - 80, 1.5);
    line(ctx, count(timed ? wrapped.hours : wrapped.prompts), PAD_OUT + 34, PAD_OUT + 454, { size: 112, weight: 800, color: CREAM, spacing: -0.06, fit: half - 76 });
    line(ctx, timed ? "HOURS IN CLOUDROOM" : "PROMPTS SENT", PAD_OUT + 40, PAD_OUT + 490, { size: 13, weight: 700, color: GRAY, mono: true, spacing: 0.16 });

    const rx = PAD_OUT + half + 40;
    const rw = INNER_W - half - 80;
    line(ctx, "04 / STANDING", rx, PAD_OUT + 78, { size: 12, weight: 700, color: INK, mono: true, spacing: 0.2 });
    line(ctx, bragBig, rx - 4, PAD_OUT + 296, { size: 126, weight: 800, color: INK, spacing: -0.065, fit: rw });
    line(ctx, bragSmall, rx, PAD_OUT + 348, { size: 28, weight: 700, color: INK, spacing: -0.03 });
    ctx.fillStyle = INK;
    ctx.fillRect(rx, PAD_OUT + 392, rw, 2);
    line(ctx, bragSub, rx, PAD_OUT + 424, { size: 12, weight: 700, color: INK, mono: true, spacing: 0.12, fit: rw });
    return;
  }

  // Slide 4 — Option 3: Swiss Annual Report Poster (The 16:9 Shareable Card)
  const SPINE_W = 376;
  const SHEET_X = PAD_OUT + SPINE_W;
  const SHEET_W = INNER_W - SPINE_W;
  const TOP_H = 310;

  // Left Full-Height Electric Lime Spine
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD_OUT, PAD_OUT, SPINE_W, INNER_H);
  ctx.clip();
  ctx.fillStyle = LIME;
  ctx.fillRect(PAD_OUT, PAD_OUT, SPINE_W, INNER_H);

  drawStoryBars(ctx, PAD_OUT + 26, PAD_OUT + 22, SPINE_W - 52, YEARLY_SLIDE_COUNT, YEARLY_SLIDE_COUNT, INK);
  line(ctx, `ANNUAL REPORT · ${wrapped.month}`, PAD_OUT + 26, PAD_OUT + 54, { size: 11, weight: 600, color: INK, mono: true, spacing: 0.2 });

  line(ctx, "You started", PAD_OUT + 26, PAD_OUT + 120, { size: 25, weight: 700, color: INK, spacing: -0.03 });
  line(ctx, count(wrapped.agents), PAD_OUT + 20, PAD_OUT + 220, { size: 108, weight: 800, color: INK, spacing: -0.065, fit: SPINE_W - 44 });
  line(ctx, `agents in ${wrapped.month}.`, PAD_OUT + 26, PAD_OUT + 272, { size: 25, weight: 700, color: INK, spacing: -0.03 });

  ctx.fillStyle = INK;
  ctx.fillRect(PAD_OUT + 26, PAD_OUT + 298, SPINE_W - 52, 2);

  line(ctx, String(streak), PAD_OUT + 24, PAD_OUT + 362, { size: 54, weight: 800, color: INK, spacing: -0.06, fit: 145 });
  line(ctx, "DAY STREAK", PAD_OUT + 26, PAD_OUT + 382, { size: 10.5, weight: 700, color: INK, mono: true, spacing: 0.14 });

  line(ctx, count(timed ? wrapped.hours : wrapped.prompts), PAD_OUT + 190, PAD_OUT + 362, { size: 54, weight: 800, color: INK, spacing: -0.06, fit: 158 });
  line(ctx, timed ? "HOURS IN APP" : "PROMPTS", PAD_OUT + 192, PAD_OUT + 382, { size: 10.5, weight: 700, color: INK, mono: true, spacing: 0.14 });

  const note = yearlySubagentNote(wrapped);
  ctx.font = `600 14px ${SANS}`;
  ctx.letterSpacing = "0px";
  const noteLines = wrap(ctx, note, 198 - 26);
  const boxH = 24 + noteLines.length * 19;
  ctx.fillStyle = INK;
  ctx.fillRect(PAD_OUT + 26, PAD_OUT + INNER_H - 26 - boxH, 198, boxH);
  noteLines.forEach((t, r) => line(ctx, t, PAD_OUT + 39, PAD_OUT + INNER_H - 26 - boxH + 26 + r * 19, { size: 14, weight: 500, color: LIME }));

  ctx.translate(PAD_OUT + SPINE_W + 52 - 102, PAD_OUT + INNER_H + 28 - 102);
  ctx.rotate((-14 * Math.PI) / 180);
  ctx.drawImage(cloud, -102, -102, 204, 204);
  ctx.restore();

  // Right Swiss Print Sheet (Warm Cream + 2.5px Black Dividers)
  ctx.fillStyle = CREAM;
  ctx.fillRect(SHEET_X, PAD_OUT, SHEET_W, INNER_H);

  const SPLIT_X = SHEET_X + Math.round(SHEET_W * 0.54);
  ctx.fillStyle = INK;
  ctx.fillRect(SHEET_X, PAD_OUT, 2.5, INNER_H);
  ctx.fillRect(SHEET_X, PAD_OUT + TOP_H, SHEET_W, 2.5);
  ctx.fillRect(SPLIT_X, PAD_OUT + TOP_H, 2.5, INNER_H - TOP_H);

  // Top-Right Cell — Monthly Commits & Output X/Y Column Chart
  const tx = SHEET_X + 28;
  const tw = SHEET_W - 56;
  if (state?.chartHover && chartModes.length > 1) {
    ctx.fillStyle = "rgba(10,10,10,0.035)";
    ctx.fillRect(SHEET_X + 2.5, PAD_OUT, SHEET_W - 2.5, TOP_H);
  }
  line(ctx, activeChart ? activeChart.heading : "01 / MONTHLY COMMITS & OUTPUT", tx, PAD_OUT + 36, {
    size: 11,
    weight: 700,
    color: INK,
    mono: true,
    spacing: 0.16,
  });
  if (state?.chartHover && chartModes.length > 1) {
    line(ctx, "CLICK TO SWITCH ↻", tx + tw, PAD_OUT + 36, { size: 9.5, weight: 700, color: "#524E45", mono: true, spacing: 0.1, right: true });
  }
  if (activeChart) {
    line(ctx, `${activeChart.format(activeChart.total)} ${activeChart.unit}`, tx, PAD_OUT + 74, {
      size: 34,
      weight: 800,
      color: INK,
      spacing: -0.045,
      fit: 310,
    });
    if (tokensText) {
      line(ctx, tokensText, tx + tw, PAD_OUT + 70, {
        size: 11,
        weight: 600,
        color: "#524E45",
        mono: true,
        spacing: 0.08,
        right: true,
        fit: tw - 320,
      });
    }
    drawSwissXYChart(ctx, activeChart, wrapped.month, {
      x: tx,
      y: PAD_OUT + 104,
      w: tw,
      h: 160,
    }, false);
  }

  // Bottom-Left Cell — Top 3 Models + Specs
  const blX = SHEET_X + 28;
  const blY = PAD_OUT + TOP_H;
  const blW = SPLIT_X - SHEET_X - 54;
  line(ctx, "02 / TOP 3 MODELS", blX, blY + 34, { size: 11, weight: 700, color: INK, mono: true, spacing: 0.16 });

  topList.forEach((m, i) => {
    const y = blY + 68 + i * 50;
    line(ctx, `#${i + 1}`, blX, y, { size: 13, weight: 800, color: INK, mono: true });
    line(ctx, m.name, blX + 28, y, { size: 19, weight: i === 0 ? 800 : 650, color: INK, spacing: -0.03, fit: blW - 84 });
    line(ctx, `${m.share}%`, blX + blW, y, { size: 13.5, weight: 700, color: INK, mono: true, right: true });
    ctx.fillStyle = "rgba(10,10,10,0.12)";
    ctx.fillRect(blX, y + 10, blW, 8);
    ctx.fillStyle = i === 0 ? INK : i === 1 ? "#423F37" : "#8B8576";
    ctx.fillRect(blX, y + 10, (blW * m.share) / 100, 8);
    if (i === 0) {
      ctx.fillStyle = LIME;
      ctx.fillRect(blX + 2, y + 12, 10, 4);
    }
  });

  ctx.fillStyle = "rgba(10,10,10,0.22)";
  ctx.fillRect(blX, PAD_OUT + INNER_H - 46, blW, 1);
  const specLine = [
    wrapped.topHarness?.toUpperCase(),
    wrapped.topSkill ? `/${wrapped.topSkill.toUpperCase()}` : null,
    wrapped.peakHour !== null ? hourName(wrapped.peakHour) : null,
  ].filter(Boolean).join("  ·  ");
  if (specLine) {
    line(ctx, specLine, blX, PAD_OUT + INNER_H - 22, {
      size: 10,
      weight: 600,
      color: "#4B4840",
      mono: true,
      spacing: 0.08,
      fit: blW,
    });
  }

  // Bottom-Right Cell — Brag Box + Wordmark Stamp
  const brX = SPLIT_X + 24;
  const brW = SHEET_X + SHEET_W - SPLIT_X - 48;
  line(ctx, "03 / STANDING", brX, blY + 34, { size: 11, weight: 700, color: INK, mono: true, spacing: 0.16 });

  const boxY = blY + 52;
  const boxH2 = 148;
  ctx.fillStyle = INK;
  ctx.fillRect(brX, boxY, brW, boxH2);
  line(ctx, bragBig, brX + 18, boxY + 74, { size: 58, weight: 800, color: LIME, spacing: -0.06, fit: brW - 34 });
  line(ctx, bragSmall, brX + 20, boxY + 104, { size: 15, weight: 500, color: CREAM });
  line(ctx, bragSub, brX + 20, boxY + 130, { size: 9.5, weight: 600, color: GRAY, mono: true, spacing: 0.1, fit: brW - 36 });

  drawWordmark(ctx, cloud, brX, PAD_OUT + INNER_H - 22, brX + brW, INK);
}

/** Draws the card for one month (triptych) or full year (Option 3 Swiss Annual Report story). Load fonts and cloud image first. */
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
