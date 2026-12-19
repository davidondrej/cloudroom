// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_THEME_IDS, defaultAppTheme } from "@cloudroom/domain";
import {
  APP_THEME_CSS_STORAGE_KEY,
  applyAppThemeCss,
  applyCachedAppThemeCss,
  clearAppThemePreview,
  getAppThemeEpoch,
  previewAppThemeCss,
  resolveAppThemeCss,
} from "./index";

const BASE_THEME_CSS = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../../components/ui/theme.css",
  ),
  "utf8",
);

const LIGHT_ROOT_SELECTORS = new Map<string, number>([
  ["html", 1],
  [":root", 10],
  [".light", 10],
  ["html.light", 11],
  ["html:not(.dark)", 11],
  [":root.light", 20],
  [":root:not(.dark)", 20],
  [".light:not(.dark)", 20],
]);

const DARK_ROOT_SELECTORS = new Map<string, number>([
  ["html", 1],
  [":root", 10],
  [".dark", 10],
  ["html.dark", 11],
  [":root.dark", 20],
]);

interface LinearRgb {
  r: number;
  g: number;
  b: number;
}

interface Oklab {
  L: number;
  a: number;
  b: number;
}

function parseTopLevelRules(
  css: string,
): Array<{ selector: string; vars: Map<string, string> }> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Array<{ selector: string; vars: Map<string, string> }> = [];
  let depth = 0;
  let selectorStart = 0;
  let currentSelector = "";
  let bodyStart = -1;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === ";" && depth === 0) {
      selectorStart = i + 1;
    } else if (ch === "{") {
      if (depth === 0) {
        currentSelector = stripped
          .slice(selectorStart, i)
          .trim()
          .replace(/\s+/g, " ");
        bodyStart = i + 1;
      }
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        if (currentSelector && !currentSelector.startsWith("@")) {
          const body = stripped.slice(bodyStart, i);
          const vars = new Map<string, string>();
          for (const match of body.matchAll(
            /(--[a-z0-9-]+)\s*:\s*([^;]+)(?:;|$)/gi,
          )) {
            const name = match[1];
            const value = match[2]?.trim();
            if (name && value) vars.set(name, value);
          }
          if (vars.size > 0) {
            rules.push({ selector: currentSelector, vars });
          }
        }
        selectorStart = i + 1;
      }
    }
  }
  return rules;
}

function resolveModeVars(
  sources: readonly string[],
  mode: "light" | "dark",
): Map<string, string> {
  const allowed = mode === "light" ? LIGHT_ROOT_SELECTORS : DARK_ROOT_SELECTORS;
  const resolved = new Map<string, { value: string; weight: number }>();

  for (const css of sources) {
    for (const rule of parseTopLevelRules(css)) {
      let bestWeight = -1;
      for (const rawSelector of rule.selector.split(",")) {
        const weight = allowed.get(rawSelector.trim().replace(/\s+/g, " "));
        if (weight !== undefined && weight > bestWeight) {
          bestWeight = weight;
        }
      }
      if (bestWeight < 0) continue;

      for (const [token, value] of rule.vars) {
        const existing = resolved.get(token);
        if (!existing || bestWeight >= existing.weight) {
          resolved.set(token, { value, weight: bestWeight });
        }
      }
    }
  }

  return new Map([...resolved].map(([token, entry]) => [token, entry.value]));
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearRgbToOklab(rgb: LinearRgb): Oklab {
  const l = Math.cbrt(
    0.4122214708 * rgb.r + 0.5363325363 * rgb.g + 0.0514459929 * rgb.b,
  );
  const m = Math.cbrt(
    0.2119034982 * rgb.r + 0.6806995451 * rgb.g + 0.1073969566 * rgb.b,
  );
  const s = Math.cbrt(
    0.0883024619 * rgb.r + 0.2817188376 * rgb.g + 0.6299787005 * rgb.b,
  );
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToLinearRgb(lab: Oklab): LinearRgb {
  const l = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
  const m = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
  const s = lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b;
  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = s * s * s;
  return {
    r: Math.max(
      0,
      Math.min(1, 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
    ),
    g: Math.max(
      0,
      Math.min(1, -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
    ),
    b: Math.max(
      0,
      Math.min(1, -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3),
    ),
  };
}

function splitTopLevelComma(input: string): [string, string] | null {
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      return [input.slice(0, i).trim(), input.slice(i + 1).trim()];
    }
  }
  return null;
}

function parseColorMixStop(raw: string): { color: string; pct: number | null } {
  const match = raw.match(/^(.+?)\s+([\d.]+)%$/);
  if (match?.[1] && match[2]) {
    return { color: match[1].trim(), pct: Number(match[2]) / 100 };
  }
  return { color: raw.trim(), pct: null };
}

function resolveColor(
  raw: string,
  vars: ReadonlyMap<string, string>,
  seen: ReadonlySet<string> = new Set(),
): LinearRgb {
  const value = raw.trim();
  const varMatch = value.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (varMatch?.[1]) {
    const token = varMatch[1];
    if (seen.has(token)) throw new Error(`cyclic CSS variable: ${token}`);
    const target = vars.get(token);
    if (target === undefined) throw new Error(`missing CSS variable: ${token}`);
    const nextSeen = new Set(seen);
    nextSeen.add(token);
    return resolveColor(target, vars, nextSeen);
  }
  if (value === "black") return { r: 0, g: 0, b: 0 };
  if (value === "white") return { r: 1, g: 1, b: 1 };

  const hex3 = value.match(/^#([0-9a-f]{3})$/i);
  if (hex3?.[1]) {
    const [r, g, b] = hex3[1]
      .split("")
      .map((ch) => parseInt(ch + ch, 16) / 255);
    return {
      r: srgbToLinear(r ?? 0),
      g: srgbToLinear(g ?? 0),
      b: srgbToLinear(b ?? 0),
    };
  }

  const hex6 = value.match(/^#([0-9a-f]{6})$/i);
  if (hex6?.[1]) {
    const n = parseInt(hex6[1], 16);
    return {
      r: srgbToLinear(((n >> 16) & 0xff) / 255),
      g: srgbToLinear(((n >> 8) & 0xff) / 255),
      b: srgbToLinear((n & 0xff) / 255),
    };
  }

  const oklch = value.match(/^oklch\(([\d.]+%?)\s+([\d.]+)\s+([\d.]+)\)$/);
  if (oklch?.[1] && oklch[2] && oklch[3]) {
    const L = oklch[1].endsWith("%")
      ? Number(oklch[1].slice(0, -1)) / 100
      : Number(oklch[1]);
    const C = Number(oklch[2]);
    const rad = (Number(oklch[3]) * Math.PI) / 180;
    return oklabToLinearRgb({ L, a: C * Math.cos(rad), b: C * Math.sin(rad) });
  }

  const mix = value.match(/^color-mix\(in (oklch|oklab),\s*(.+)\)$/i);
  if (mix?.[1] && mix[2]) {
    const parts = splitTopLevelComma(mix[2]);
    if (parts) {
      const space = mix[1].toLowerCase();
      const s1 = parseColorMixStop(parts[0]);
      const s2 = parseColorMixStop(parts[1]);
      let p1 = s1.pct ?? (s2.pct === null ? 0.5 : 1 - s2.pct);
      let p2 = s2.pct ?? 1 - p1;
      const sum = p1 + p2;
      if (sum <= 0) throw new Error(`invalid color-mix weights: ${value}`);
      p1 /= sum;
      p2 /= sum;
      const lab1 = linearRgbToOklab(resolveColor(s1.color, vars, seen));
      const lab2 = linearRgbToOklab(resolveColor(s2.color, vars, seen));
      if (space === "oklab") {
        return oklabToLinearRgb({
          L: lab1.L * p1 + lab2.L * p2,
          a: lab1.a * p1 + lab2.a * p2,
          b: lab1.b * p1 + lab2.b * p2,
        });
      }
      const c1 = Math.hypot(lab1.a, lab1.b);
      const c2 = Math.hypot(lab2.a, lab2.b);
      let h1 = Math.atan2(lab1.b, lab1.a);
      let h2 = Math.atan2(lab2.b, lab2.a);
      if (c1 < 1e-6) h1 = h2;
      if (c2 < 1e-6) h2 = h1;
      let deltaH = h2 - h1;
      if (deltaH > Math.PI) deltaH -= 2 * Math.PI;
      if (deltaH < -Math.PI) deltaH += 2 * Math.PI;
      const L = lab1.L * p1 + lab2.L * p2;
      const C = c1 * p1 + c2 * p2;
      const H = h1 + deltaH * p2;
      return oklabToLinearRgb({ L, a: C * Math.cos(H), b: C * Math.sin(H) });
    }
  }

  throw new Error(`unsupported CSS color value: ${value}`);
}

function contrastRatio(a: LinearRgb, b: LinearRgb): number {
  const la = 0.2126 * a.r + 0.7152 * a.g + 0.0722 * a.b;
  const lb = 0.2126 * b.r + 0.7152 * b.g + 0.0722 * b.b;
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

const COMMITTED = ":root { --canvas: white; }";
const PREVIEW = ":root { --canvas: black; }";

function styleText(): string | null {
  return document.getElementById("room-app-theme")?.textContent ?? null;
}

afterEach(() => {
  clearAppThemePreview();
  applyAppThemeCss("");
  localStorage.clear();
});

describe("app theme preview", () => {
  it("applies readable default details before the first render without a cached theme", () => {
    applyCachedAppThemeCss();
    const css = resolveAppThemeCss(defaultAppTheme);
    expect(styleText()).toBe(css);
    const light = css.split(":root:not(.dark), .light {")[1];
    expect(light).toContain("--primary: #457500");
    expect(light).toContain("--primary-foreground: #ffffff");
    expect(light).toContain("--primary-text: #3d5600");
    for (const token of ["ring", "skill-mention-foreground"]) {
      expect(light).toContain(`--${token}: var(--primary)`);
    }
    expect(light).toContain("--sidebar-ring: var(--ring)");
  });

  it("preserves a cached non-default theme at startup", () => {
    const css = resolveAppThemeCss({ ...defaultAppTheme, themeId: "nord" });
    localStorage.setItem(APP_THEME_CSS_STORAGE_KEY, css);
    applyCachedAppThemeCss();
    expect(styleText()).toBe(css);
  });

  it("restores the default accent borders and file labels after previewing another palette", () => {
    const defaultCss = resolveAppThemeCss(defaultAppTheme);
    const nordCss = resolveAppThemeCss({ ...defaultAppTheme, themeId: "nord" });
    for (const token of [
      "border",
      "border-hairline",
      "sidebar-border",
      "input",
    ]) {
      expect(defaultCss).toContain(
        `--${token}: color-mix(in oklab, var(--primary)`,
      );
    }
    // Dividers between panes are neutral gray.
    expect(defaultCss).toContain("--border-seam: color-mix(in oklab, var(--ink)");
    expect(defaultCss).toContain(
      "--input: color-mix(in oklab, var(--primary) 80%, var(--canvas))",
    );
    expect(defaultCss).toContain("--file-accent: var(--timeline-accent)");
    applyAppThemeCss(defaultCss);

    previewAppThemeCss(nordCss);
    expect(styleText()).toBe(nordCss);
    expect(styleText()).not.toContain(
      "--border: color-mix(in oklab, var(--primary)",
    );

    clearAppThemePreview();
    expect(styleText()).toBe(defaultCss);
    expect(localStorage.getItem(APP_THEME_CSS_STORAGE_KEY)).toBe(defaultCss);
  });

  it("applies preview CSS to the document without persisting it", () => {
    applyAppThemeCss(COMMITTED);
    const epochBefore = getAppThemeEpoch();

    previewAppThemeCss(PREVIEW);

    expect(styleText()).toBe(PREVIEW);
    expect(getAppThemeEpoch()).toBe(epochBefore + 1);
    expect(localStorage.getItem(APP_THEME_CSS_STORAGE_KEY)).toBe(COMMITTED);
  });

  it("restores the committed CSS when the preview is cleared", () => {
    applyAppThemeCss(COMMITTED);
    previewAppThemeCss(PREVIEW);

    clearAppThemePreview();

    expect(styleText()).toBe(COMMITTED);
    expect(localStorage.getItem(APP_THEME_CSS_STORAGE_KEY)).toBe(COMMITTED);
  });

  it("lets a committed theme supersede an active preview", () => {
    applyAppThemeCss(COMMITTED);
    previewAppThemeCss(PREVIEW);

    applyAppThemeCss(PREVIEW);
    clearAppThemePreview();

    expect(styleText()).toBe(PREVIEW);
    expect(localStorage.getItem(APP_THEME_CSS_STORAGE_KEY)).toBe(PREVIEW);
  });

  it("does not bump the epoch when clearing without a preview", () => {
    applyAppThemeCss(COMMITTED);
    const epochBefore = getAppThemeEpoch();

    clearAppThemePreview();

    expect(getAppThemeEpoch()).toBe(epochBefore);
  });

  it("keeps --primary and --primary-foreground at or above WCAG AA 4.5:1 across all built-in themes", () => {
    const failures: string[] = [];

    for (const themeId of BUILTIN_THEME_IDS) {
      const themeCss = resolveAppThemeCss({ ...defaultAppTheme, themeId });
      for (const mode of ["light", "dark"] as const) {
        const vars = resolveModeVars([BASE_THEME_CSS, themeCss], mode);
        const primary = resolveColor("var(--primary)", vars);
        const primaryForeground = resolveColor(
          "var(--primary-foreground)",
          vars,
        );
        const ratio = contrastRatio(primary, primaryForeground);
        if (ratio < 4.5) {
          failures.push(
            `${themeId} (${mode}): ${vars.get("--primary")} / ${vars.get("--primary-foreground")} = ${ratio.toFixed(2)}:1`,
          );
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
