import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

const FONT_SANS = '"Inter Variable", Inter, sans-serif';
const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

const paletteSwatchSchema = z
  .object({
    canvas: z.string().nullable(),
    sidebar: z.string().nullable(),
    card: z.string().nullable(),
    primary: z.string().nullable(),
    accent: z.string().nullable(),
    foreground: z.string().nullable(),
    fontSans: z.string().nullable(),
    fontMono: z.string().nullable(),
  })
  .strict();

const themeItemSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    light: paletteSwatchSchema.nullable(),
    dark: paletteSwatchSchema.nullable(),
  })
  .strict();

const themeCatalogSchema = z
  .object({
    activeThemeId: z.string().nullable(),
    themes: z.array(themeItemSchema),
    revision: z.number().int().nonnegative(),
  })
  .strict();

export type PaletteSwatch = z.infer<typeof paletteSwatchSchema>;
export type ThemeCatalogPayload = z.infer<typeof themeCatalogSchema>;

export const rpcContract = defineRpcContract({
  themeCatalog: { input: z.object({}).strict(), output: themeCatalogSchema },
  setTheme: { input: z.object({ themeId: z.string().min(1) }).strict(), output: themeCatalogSchema },
});

const mkSwatch = (canvas: string, fg: string, primary: string, accent: string, mixPct: string): PaletteSwatch => ({
  canvas,
  sidebar: `color-mix(in oklch, ${fg} ${mixPct}, ${canvas})`,
  card: canvas,
  primary,
  accent,
  foreground: fg,
  fontSans: FONT_SANS,
  fontMono: FONT_MONO,
});

export const CORE_THEMES: readonly { id: string; name: string; light: PaletteSwatch; dark: PaletteSwatch }[] = [
  {
    id: "default",
    name: "Default",
    light: mkSwatch("oklch(1 0 0)", "oklch(0.3211 0 0)", "oklch(0.27 0 0)", "oklch(0.55 0.1 250)", "2.2%"),
    dark: mkSwatch("oklch(0.195 0 0)", "oklch(0.81 0 0)", "oklch(0.82 0 0)", "oklch(0.72 0.09 250)", "4.3%"),
  },
  {
    id: "nord",
    name: "Nord",
    light: mkSwatch("#eceff4", "#2e3440", "#5e81ac", "#5e81ac", "2.2%"),
    dark: mkSwatch("#2e3440", "#d8dee9", "#88c0d0", "#88c0d0", "4.3%"),
  },
  {
    id: "dracula",
    name: "Dracula",
    light: mkSwatch("#f8f8f2", "#282a36", "#7d5bbe", "#1f6f8b", "2.2%"),
    dark: mkSwatch("#282a36", "#f8f8f2", "#bd93f9", "#8be9fd", "4.3%"),
  },
  {
    id: "solarized",
    name: "Solarized",
    light: mkSwatch("#fdf6e3", "#073642", "#268bd2", "#268bd2", "2.2%"),
    dark: mkSwatch("#002b36", "#93a1a1", "#268bd2", "#2aa198", "4.3%"),
  },
  {
    id: "gruvbox",
    name: "Gruvbox",
    light: mkSwatch("#fbf1c7", "#3c3836", "#076678", "#076678", "2.2%"),
    dark: mkSwatch("#282828", "#ebdbb2", "#83a598", "#83a598", "4.3%"),
  },
  {
    id: "catppuccin",
    name: "Catppuccin",
    light: mkSwatch("#eff1f5", "#4c4f69", "#8839ef", "#1e66f5", "2.2%"),
    dark: mkSwatch("#1e1e2e", "#cdd6f4", "#cba6f7", "#89b4fa", "4.3%"),
  },
];

const CORE_MAP = new Map(CORE_THEMES.map((t) => [t.id, t] as const));
const DEFAULT_SWATCHES = CORE_MAP.get("default")!;

const SWATCH_KEYS: readonly [keyof PaletteSwatch, readonly string[]][] = [
  ["canvas", ["canvas", "background"]],
  ["sidebar", ["sidebar"]],
  ["card", ["card"]],
  ["primary", ["primary"]],
  ["accent", ["file-accent", "timeline-accent", "ring"]],
  ["foreground", ["foreground"]],
  ["fontSans", ["font-sans"]],
  ["fontMono", ["font-mono"]],
];

const LIGHT_SEL = new Set([".light", ".light:not(.dark)", ":root:not(.dark)", "html:not(.dark)"]);
const DARK_SEL = new Set([".dark", ":root.dark", "html.dark"]);

export function matchSelectorScope(selector: string): "both" | "light" | "dark" | null {
  const items = selector.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return null;
  let both = false;
  let light = false;
  let dark = false;
  for (const item of items) {
    if (/\s/.test(item.replace(/:not\([^)]*\)/g, ""))) return null;
    if (item === ":root") both = true;
    else if (LIGHT_SEL.has(item)) light = true;
    else if (DARK_SEL.has(item)) dark = true;
    else return null;
  }
  if (both) return "both";
  if (dark && !light) return "dark";
  if (light && !dark) return "light";
  return null;
}

function expandVar(token: string, env: Map<string, string>, visited = new Set<string>()): string | null {
  if (visited.has(token)) return null;
  const raw = env.get(token);
  if (raw === undefined) return null;
  const nextVisited = new Set(visited).add(token);
  let cur = raw;
  for (let i = 0; i < 16 && cur.includes("var("); i++) {
    const prev = cur;
    cur = cur.replace(
      /var\(\s*--([a-zA-Z0-9-]+)(?:\s*,\s*([^()]*))?\s*\)/g,
      (full, ref: string, fb: string | undefined) => expandVar(ref, env, nextVisited) ?? fb?.trim() ?? full,
    );
    if (cur === prev) break;
  }
  return cur.includes("var(") ? null : cur;
}

export function extractSwatchesFromCss(css: string): { light: PaletteSwatch; dark: PaletteSwatch } {
  const vars = { light: new Map<string, string>(), dark: new Map<string, string>() };
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");

  for (const [, sel, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const scope = matchSelectorScope(sel);
    if (!scope) continue;
    for (const [, name, val] of body.matchAll(/--([a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
      const trimmed = val.trim();
      if (scope === "both") {
        vars.light.set(name, trimmed);
        vars.dark.set(name, trimmed);
      } else {
        vars[scope].set(name, trimmed);
      }
    }
  }

  const finish = (mode: "light" | "dark"): PaletteSwatch => {
    const base = DEFAULT_SWATCHES[mode];
    const merged = new Map<string, string>();
    for (const [field, names] of SWATCH_KEYS) {
      for (const n of names) merged.set(n, base[field] ?? "");
    }
    for (const [k, v] of vars[mode]) merged.set(k, v);
    const out = {} as PaletteSwatch;
    for (const [field, names] of SWATCH_KEYS) {
      const pick = names.find((n) => vars[mode].has(n)) ?? names[0]!;
      out[field] = expandVar(pick, merged) ?? base[field];
    }
    return out;
  };

  return { light: finish("light"), dark: finish("dark") };
}

const PLUGIN_THEME_RE = /^plugin:([^:]+):(.+)$/;

async function resolveThemeFile(
  themeId: string,
  customDir: string | null,
  pluginDirs: Map<string, string>,
  signal?: AbortSignal,
): Promise<string | null> {
  const pm = PLUGIN_THEME_RE.exec(themeId);
  if (pm) {
    const dir = pluginDirs.get(pm[1]!);
    if (!dir) return null;
    try {
      const pkg = JSON.parse(await readFile(resolve(dir, "package.json"), { encoding: "utf8", signal })) as {
        room?: { themes?: Array<{ id?: string; css?: string }> };
        bb?: { themes?: Array<{ id?: string; css?: string }> };
      };
      const match = (pkg.room ?? pkg.bb)?.themes?.find((t) => t.id === pm[2]);
      return match?.css ? resolve(dir, match.css) : null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }
  if (!customDir) return null;
  for (const p of [resolve(customDir, themeId, "theme.css"), resolve(customDir, `${themeId}.css`)]) {
    try {
      await stat(p);
      signal?.throwIfAborted();
      return p;
    } catch {
      signal?.throwIfAborted();
    }
  }
  return null;
}

export async function assembleCatalog(
  rawCatalog: unknown,
  loadCss: (id: string) => Promise<string | null>,
): Promise<ThemeCatalogPayload> {
  const data = (rawCatalog ?? {}) as Record<string, unknown>;
  const active = data.active as Record<string, unknown> | undefined;
  const activeThemeId = typeof active?.themeId === "string" ? active.themeId : null;

  const list: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  const push = (id: string, name: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    list.push({ id, name });
  };

  if (Array.isArray(data.custom)) {
    for (const id of data.custom) if (typeof id === "string") push(id, id);
  }
  if (Array.isArray(data.plugins)) {
    for (const item of data.plugins) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === "string") push(rec.id, typeof rec.name === "string" ? rec.name : rec.id);
    }
  }
  for (const core of CORE_THEMES) push(core.id, core.name);
  if (activeThemeId && !seen.has(activeThemeId)) list.unshift({ id: activeThemeId, name: activeThemeId });

  const themes = await Promise.all(
    list.map(async (item) => {
      const css = await loadCss(item.id);
      if (css) return { ...item, ...extractSwatchesFromCss(css) };
      const builtin = CORE_MAP.get(item.id);
      return { ...item, light: builtin?.light ?? null, dark: builtin?.dark ?? null };
    }),
  );

  return { activeThemeId, themes, revision: 0 };
}

export function createThemeCoordinator(api: RoomPluginApi) {
  const TIMEOUT_MS = 15_000;
  const SLOW_MS = 5_000;
  const fileStamps = new Map<string, string>();
  let revision = 0;
  let epoch = 0;
  let applyChain: Promise<void> = Promise.resolve();
  let snapshot: ThemeCatalogPayload | null = null;
  let pendingLoad: { epoch: number; promise: Promise<ThemeCatalogPayload> } | null = null;

  async function timed<T>(name: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    const slowTimer = setTimeout(() => api.log.warn(`theme-preview: ${name} taking over ${SLOW_MS}ms`), SLOW_MS);
    const killTimer = setTimeout(() => ac.abort(new Error(`theme-preview: ${name} timed out`)), TIMEOUT_MS);
    try {
      return await Promise.race([
        fn(ac.signal),
        new Promise<never>((_, reject) => ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true })),
      ]);
    } finally {
      clearTimeout(slowTimer);
      clearTimeout(killTimer);
    }
  }

  async function fetchFresh(startEpoch: number): Promise<ThemeCatalogPayload> {
    const raw = (await timed("catalog", (signal) => api.sdk.theme.catalog({ signal }))) as { dir?: unknown };
    const dir = typeof raw?.dir === "string" ? raw.dir : null;

    const pluginDirs = new Map<string, string>();
    try {
      const listed = (await timed("plugins", (signal) => api.sdk.plugins.list({ signal }))) as {
        plugins?: Array<{ id?: string; rootDir?: string }>;
      };
      for (const p of listed.plugins ?? []) {
        if (typeof p.id === "string" && typeof p.rootDir === "string") pluginDirs.set(p.id, p.rootDir);
      }
    } catch (err) {
      api.log.warn(`theme-preview: plugin scan failed: ${String(err)}`);
    }

    const built = await timed("swatches", (signal) =>
      assembleCatalog(raw, async (id) => {
        const cssPath = await resolveThemeFile(id, dir, pluginDirs, signal);
        if (!cssPath) return null;
        try {
          return await readFile(cssPath, { encoding: "utf8", signal });
        } catch {
          signal.throwIfAborted();
          return null;
        }
      }),
    );

    if (built.activeThemeId) {
      const file = await timed("active-path", (signal) => resolveThemeFile(built.activeThemeId!, dir, pluginDirs, signal));
      if (file) {
        try {
          const st = await stat(file);
          const nextStamp = `${file}:${st.mtimeMs}:${st.size}`;
          const prevStamp = fileStamps.get(file);
          fileStamps.set(file, nextStamp);
          if (prevStamp !== undefined && prevStamp !== nextStamp) {
            const check = (await timed("confirm", (signal) => api.sdk.theme.catalog({ signal }))) as {
              active?: { themeId?: unknown };
            };
            if (epoch === startEpoch && check.active?.themeId === built.activeThemeId) {
              await api.sdk.theme.set(built.activeThemeId);
              revision += 1;
              api.log.info(`theme-preview: reloaded ${built.activeThemeId} (rev ${revision})`);
            }
          }
        } catch (err) {
          api.log.warn(`theme-preview: stat failed for ${file}: ${String(err)}`);
        }
      }
    }

    const result = { ...built, revision };
    if (epoch === startEpoch) snapshot = result;
    return result;
  }

  const getCatalog = (): Promise<ThemeCatalogPayload> => {
    const current = epoch;
    if (pendingLoad?.epoch === current) return pendingLoad.promise;
    const promise = fetchFresh(current).finally(() => {
      if (pendingLoad?.promise === promise) pendingLoad = null;
    });
    pendingLoad = { epoch: current, promise };
    return promise;
  };

  const selectTheme = async (themeId: string): Promise<ThemeCatalogPayload> => {
    epoch += 1;
    const myEpoch = epoch;
    const next = applyChain.then(async () => {
      await api.sdk.theme.set(themeId);
    });
    applyChain = next.catch(() => undefined);
    await next;

    const base = snapshot ?? (await getCatalog());
    const updated = { ...base, activeThemeId: themeId };
    if (epoch === myEpoch) snapshot = updated;
    return updated;
  };

  return { getCatalog, selectTheme };
}

export default async function registerThemePreview(api: RoomPluginApi) {
  const coordinator = createThemeCoordinator(api);

  api.background.service("theme-watch", {
    async start(signal) {
      let fsWatcher: FSWatcher | null = null;
      let debounce: ReturnType<typeof setTimeout> | null = null;
      try {
        const raw = (await api.sdk.theme.catalog({ signal })) as { dir?: unknown };
        if (signal.aborted || typeof raw?.dir !== "string") return;

        const schedule = () => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(async () => {
            try {
              const updated = await coordinator.getCatalog();
              api.realtime.publish("theme-preview:changed", { revision: updated.revision, at: Date.now() });
            } catch (err) {
              api.log.warn(`theme-preview: live refresh failed: ${String(err)}`);
            }
          }, 120);
        };

        try {
          fsWatcher = watch(raw.dir, { recursive: true }, schedule);
          fsWatcher.on("error", (err) => api.log.warn(`theme-preview: watcher error: ${String(err)}`));
        } catch (err) {
          api.log.warn(`theme-preview: watch unavailable for ${raw.dir}: ${String(err)}`);
          return;
        }

        await new Promise<void>((done) => {
          if (signal.aborted) done();
          else signal.addEventListener("abort", () => done(), { once: true });
        });
      } catch (err) {
        if (!signal.aborted) throw err;
      } finally {
        if (debounce) clearTimeout(debounce);
        fsWatcher?.close();
      }
    },
  });

  api.rpc.register(rpcContract, {
    themeCatalog: () => coordinator.getCatalog(),
    setTheme: ({ themeId }) => coordinator.selectTheme(themeId),
  });
}
