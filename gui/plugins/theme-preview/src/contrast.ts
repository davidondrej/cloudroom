type Rgba = readonly [number, number, number, number];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function linearToSrgb255(c: number): number {
  const clamped = clamp01(c);
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clamp01(s) * 255;
}

function parseAlpha(raw: string | undefined): number {
  if (!raw) return 1;
  const t = raw.trim();
  if (t === "none") return 0;
  return t.endsWith("%") ? clamp01(Number.parseFloat(t) / 100) : clamp01(Number.parseFloat(t));
}

function parseAngleDeg(raw: string): number {
  const t = raw.trim().toLowerCase();
  if (t === "none") return 0;
  const n = Number.parseFloat(t);
  if (!Number.isFinite(n)) return Number.NaN;
  if (t.endsWith("rad")) return (n * 180) / Math.PI;
  if (t.endsWith("grad")) return n * 0.9;
  if (t.endsWith("turn")) return n * 360;
  return n;
}

function oklabToRgba(L: number, a: number, b: number, alpha: number): Rgba | null {
  if (![L, a, b, alpha].every(Number.isFinite)) return null;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [linearToSrgb255(rLin), linearToSrgb255(gLin), linearToSrgb255(bLin), clamp01(alpha)];
}

function parseHex(trimmed: string): Rgba | null {
  if (!trimmed.startsWith("#")) return null;
  const h = trimmed.slice(1);
  if (h.length === 3 || h.length === 4) {
    const r = Number.parseInt(h[0]! + h[0]!, 16);
    const g = Number.parseInt(h[1]! + h[1]!, 16);
    const b = Number.parseInt(h[2]! + h[2]!, 16);
    const a = h.length === 4 ? Number.parseInt(h[3]! + h[3]!, 16) / 255 : 1;
    return [r, g, b, a].every(Number.isFinite) ? [r, g, b, a] : null;
  }
  if (h.length === 6 || h.length === 8) {
    const r = Number.parseInt(h.slice(0, 2), 16);
    const g = Number.parseInt(h.slice(2, 4), 16);
    const b = Number.parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a].every(Number.isFinite) ? [r, g, b, a] : null;
  }
  return null;
}

function parseOklch(trimmed: string): Rgba | null {
  const m = /^oklch\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (!m) return null;
  const [coordsRaw, alphaRaw] = m[1]!.split("/");
  const parts = coordsRaw!.trim().split(/\s+/);
  if (parts.length !== 3) return null;
  const lTok = parts[0]!;
  const cTok = parts[1]!;
  const hTok = parts[2]!;
  const L = lTok === "none" ? 0 : lTok.endsWith("%") ? Number.parseFloat(lTok) / 100 : Number.parseFloat(lTok);
  const C = cTok === "none" ? 0 : cTok.endsWith("%") ? (Number.parseFloat(cTok) / 100) * 0.4 : Number.parseFloat(cTok);
  const Hdeg = parseAngleDeg(hTok);
  const rad = (Hdeg * Math.PI) / 180;
  return oklabToRgba(L, C * Math.cos(rad), C * Math.sin(rad), parseAlpha(alphaRaw));
}

function parseOklab(trimmed: string): Rgba | null {
  const m = /^oklab\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (!m) return null;
  const [coordsRaw, alphaRaw] = m[1]!.split("/");
  const parts = coordsRaw!.trim().split(/\s+/);
  if (parts.length !== 3) return null;
  const L = parts[0]!.endsWith("%") ? Number.parseFloat(parts[0]!) / 100 : Number.parseFloat(parts[0]!);
  const a = parts[1]!.endsWith("%") ? (Number.parseFloat(parts[1]!) / 100) * 0.4 : Number.parseFloat(parts[1]!);
  const b = parts[2]!.endsWith("%") ? (Number.parseFloat(parts[2]!) / 100) * 0.4 : Number.parseFloat(parts[2]!);
  return oklabToRgba(L, a, b, parseAlpha(alphaRaw));
}

function parseColorSrgb(trimmed: string): Rgba | null {
  const m = /^color\(\s*srgb\s+([^)]+)\s*\)$/i.exec(trimmed);
  if (!m) return null;
  const [coordsRaw, alphaRaw] = m[1]!.split("/");
  const parts = coordsRaw!.trim().split(/\s+/);
  if (parts.length !== 3) return null;
  const chan = (t: string) => (t.endsWith("%") ? Number.parseFloat(t) * 2.55 : clamp01(Number.parseFloat(t)) * 255);
  const out: Rgba = [chan(parts[0]!), chan(parts[1]!), chan(parts[2]!), parseAlpha(alphaRaw)];
  return out.every(Number.isFinite) ? out : null;
}

function parseRgb(trimmed: string): Rgba | null {
  const m = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (!m) return null;
  const normalized = m[1]!.replace(/\s*\/\s*/g, ",");
  const parts = normalized.includes(",") ? normalized.split(",") : normalized.trim().split(/\s+/);
  if (parts.length < 3 || parts.length > 4) return null;
  const num = (s: string, scale: number) => {
    const t = s.trim();
    return t.endsWith("%") ? Number.parseFloat(t) * scale : Number.parseFloat(t);
  };
  const out: Rgba = [
    num(parts[0]!, 2.55),
    num(parts[1]!, 2.55),
    num(parts[2]!, 2.55),
    parts[3] !== undefined ? parseAlpha(parts[3]) : 1,
  ];
  return out.every(Number.isFinite) ? out : null;
}

let scratchCtx: CanvasRenderingContext2D | null | undefined;
function rasterizeCssColor(cssColor: string): Rgba | null {
  if (typeof document === "undefined") return null;
  if (scratchCtx === undefined) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      scratchCtx = canvas.getContext("2d", { willReadFrequently: true });
    } catch {
      scratchCtx = null;
    }
  }
  if (!scratchCtx) return null;
  try {
    scratchCtx.clearRect(0, 0, 1, 1);
    scratchCtx.fillStyle = "rgba(0, 0, 0, 0)";
    scratchCtx.fillStyle = cssColor;
    scratchCtx.fillRect(0, 0, 1, 1);
    const data = scratchCtx.getImageData(0, 0, 1, 1).data;
    return [data[0]!, data[1]!, data[2]!, data[3]! / 255];
  } catch {
    return null;
  }
}

export function parseColor(cssColor: string): Rgba | null {
  const trimmed = cssColor.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "transparent") return [0, 0, 0, 0];
  return (
    parseRgb(trimmed) ??
    parseHex(trimmed) ??
    parseOklch(trimmed) ??
    parseOklab(trimmed) ??
    parseColorSrgb(trimmed) ??
    rasterizeCssColor(trimmed)
  );
}

function blendOver(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3] + bottom[3] * (1 - top[3]);
  if (a === 0) return [0, 0, 0, 0];
  const mix = (c1: number, c2: number) => (c1 * top[3] + c2 * bottom[3] * (1 - top[3])) / a;
  return [mix(top[0], bottom[0]), mix(top[1], bottom[1]), mix(top[2], bottom[2]), a];
}

function relativeLuminance(c: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}

export function wcagContrast(fg: string, bg: string, pageBackdrop = "rgb(255, 255, 255)"): number | null {
  const fgRgba = parseColor(fg);
  const bgRgba = parseColor(bg);
  const backRgba = parseColor(pageBackdrop);
  if (!fgRgba || !bgRgba || !backRgba) return null;

  const base = backRgba[3] < 1 ? blendOver(backRgba, [255, 255, 255, 1]) : backRgba;
  const surface = blendOver(bgRgba, base);
  const ink = blendOver(fgRgba, surface);
  const l1 = relativeLuminance(ink);
  const l2 = relativeLuminance(surface);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function contrastGrade(ratio: number | null): { label: string; pass: boolean; status: "pass" | "fail" | "unknown" } {
  if (ratio === null) return { label: "Unknown", pass: false, status: "unknown" };
  if (ratio >= 7) return { label: `${ratio.toFixed(1)} AAA`, pass: true, status: "pass" };
  if (ratio >= 4.5) return { label: `${ratio.toFixed(1)} AA`, pass: true, status: "pass" };
  if (ratio >= 3) return { label: `${ratio.toFixed(1)} AA Large`, pass: true, status: "pass" };
  return { label: `${ratio.toFixed(1)} Fail`, pass: false, status: "fail" };
}

export type ViewportBand = "mobile" | "narrow" | "desktop";

export function detectBand(width: number): ViewportBand {
  if (width <= 599) return "mobile";
  if (width < 1200) return "narrow";
  return "desktop";
}

export function previewChromeFlags(width: number) {
  return {
    showSidebar: width >= 608,
    showInfoRail: width >= 1028,
    splitSideBySide: width >= 968,
    compact: width < 748,
    height: Math.min(720, Math.max(430, Math.round(width * 0.56))),
  };
}
