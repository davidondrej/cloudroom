import { stripVTControlCharacters } from "node:util";

export interface BorderlessTableOptions {
  head: string[];
  colWidths: number[];
  trimTrailingWhitespace?: boolean;
}

const GRAPHEME_RE =
  /\p{Regional_Indicator}\p{Regional_Indicator}|[#*0-9]\u{fe0f}?\u{20e3}|\p{Extended_Pictographic}(?:[\u{fe0f}\p{Emoji_Modifier}\u{e0020}-\u{e007f}]|\u{200d}\p{Extended_Pictographic})*|./gsu;
const WIDE_EMOJI_RE = /^(?:\p{Emoji_Presentation}|.{2,})$/su;
const ZERO_COL_RE = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{300}-\u{36f}]/u;
const EAST_ASIAN_WIDE_RE =
  /[\u{1100}-\u{115f}\u{2329}\u{232a}\u{2e80}-\u{303e}\u{3040}-\u{3247}\u{3250}-\u{4dbf}\u{4e00}-\u{a4c6}\u{a960}-\u{a97c}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe10}-\u{fe19}\u{fe30}-\u{fe6b}\u{ff01}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1b000}\u{1b001}\u{1f200}-\u{1f251}\u{20000}-\u{3fffd}]/u;

function cellCols(glyph: string): number {
  if (WIDE_EMOJI_RE.test(glyph)) return 2;
  if (ZERO_COL_RE.test(glyph)) return 0;
  return EAST_ASIAN_WIDE_RE.test(glyph) ? 2 : 1;
}

function padOrClip(raw: string, targetCols: number): string {
  const glyphs = stripVTControlCharacters(raw).match(GRAPHEME_RE) ?? [];
  const colList = glyphs.map(cellCols);
  const total = colList.reduce((acc, n) => acc + n, 0);
  if (total <= targetCols) return raw + " ".repeat(targetCols - total);

  let prefix = "";
  let used = 1; // ellipsis width
  for (let i = 0; i < glyphs.length; i += 1) {
    if (used + colList[i]! > targetCols) break;
    used += colList[i]!;
    prefix += glyphs[i]!;
  }
  return `${prefix}…${" ".repeat(targetCols - used)}`;
}

export function renderBorderlessTable(opts: BorderlessTableOptions, rows: string[][]): string {
  const widths = opts.colWidths.map((w) => Math.max(1, w));
  const withHeader = opts.head.length > 0;
  const allRows = withHeader ? [opts.head, ...rows] : rows;
  const divider = widths.map((w) => "-".repeat(w)).join("  ");
  const out: string[] = [];

  for (let r = 0; r < allRows.length; r += 1) {
    if (withHeader && r === 1) out.push(divider);
    const cols = widths.map((_, c) => (allRows[r]?.[c] ?? "").split("\n"));
    const lineCount = Math.max(...cols.map((lines) => lines.length));
    for (let ln = 0; ln < lineCount; ln += 1) {
      const rendered = widths.map((w, c) => padOrClip(cols[c]![ln] ?? "", w)).join("  ");
      out.push(opts.trimTrailingWhitespace ? rendered.trimEnd() : rendered);
    }
  }
  return out.join("\n");
}

export function printBorderlessTable(opts: BorderlessTableOptions, rows: string[][]): void {
  console.log("");
  console.log(renderBorderlessTable(opts, rows));
  console.log("");
}

export function columnWidths(rows: string[][], floors: readonly number[]): number[] {
  return floors.map((floor, c) => Math.max(floor, ...rows.map((row) => row[c]!.length)));
}

export function truncateCell(raw: string, limit: number): string {
  const collapsed = raw.replace(/\s+/gu, " ");
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`;
}
