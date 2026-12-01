import type * as Monaco from "monaco-editor";
import type { PluginCodeThemeData } from "@cloudroom/plugin-sdk/app";
import { toast } from "sonner";

// Grouped extension → Monaco grammar ID mapping (~86 claimed file types)
const LANG_GROUPS: readonly (readonly [string, readonly string[]])[] = [
  ["javascript", ["js", "jsx", "mjs", "cjs"]],
  ["typescript", ["ts", "tsx", "mts", "cts"]],
  ["html", ["html", "htm", "vue", "svelte"]],
  ["css", ["css"]],
  ["scss", ["scss"]],
  ["less", ["less"]],
  ["json", ["json", "jsonc"]],
  ["yaml", ["yaml", "yml"]],
  ["ini", ["toml", "ini", "cfg", "conf"]],
  ["xml", ["xml"]],
  ["markdown", ["md", "mdx", "markdown"]],
  ["c", ["c", "h"]],
  ["cpp", ["cc", "cpp", "cxx", "hpp", "hh"]],
  ["rust", ["rs"]],
  ["go", ["go"]],
  ["swift", ["swift"]],
  ["objective-c", ["m", "mm"]],
  ["java", ["java"]],
  ["kotlin", ["kt", "kts"]],
  ["scala", ["scala"]],
  ["csharp", ["cs"]],
  ["fsharp", ["fs"]],
  ["python", ["py", "pyi"]],
  ["ruby", ["rb"]],
  ["php", ["php"]],
  ["perl", ["pl"]],
  ["lua", ["lua"]],
  ["r", ["r"]],
  ["shell", ["env", "sh", "bash", "zsh", "fish"]],
  ["powershell", ["ps1"]],
  ["bat", ["bat", "cmd"]],
  ["sql", ["sql"]],
  ["graphql", ["graphql", "gql"]],
  ["hcl", ["tf", "tfvars", "hcl"]],
  ["dockerfile", ["dockerfile"]],
  ["dart", ["dart"]],
  ["clojure", ["clj"]],
  ["julia", ["jl"]],
  [
    "plaintext",
    ["csv", "tsv", "txt", "text", "rst", "adoc", "zig", "groovy", "proto", "ex", "exs", "erl", "hs", "patch", "diff", "log"],
  ],
];

const EXT_TO_LANG = new Map<string, string>(
  LANG_GROUPS.flatMap(([lang, exts]) => exts.map((ext) => [ext, lang] as const)),
);

export const CLAIMED_EXTENSIONS: readonly string[] = [...EXT_TO_LANG.keys()];

export function detectLanguage(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "plaintext";
  return EXT_TO_LANG.get(base.slice(dot + 1).toLowerCase()) ?? "plaintext";
}

// --- Lazy Monaco loader & overflow container ---

const OVERFLOW_HOST_ID = "cloudroom-monaco-overflow";
const WORD_DELIMITERS = "`~!@#$%^&*()-=+[{]}\\|;:'\",.<>/?";
let loaderPromise: Promise<typeof Monaco> | null = null;

function ensureCss(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const el = document.createElement("link");
    el.rel = "stylesheet";
    el.href = href;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`Unable to load stylesheet ${href}`));
    document.head.appendChild(el);
  });
}

export function loadMonacoRuntime(baseUrl: string): Promise<typeof Monaco> {
  loaderPromise ??= (async () => {
    await ensureCss(`${baseUrl}/editor.css`);
    (globalThis as Record<string, unknown>).MonacoEnvironment = {
      getWorker: () =>
        new Worker(new URL(`${baseUrl}/editor.worker.js`, window.location.origin), {
          type: "module",
        }),
    };
    const mod = (await import(/* @vite-ignore */ `${baseUrl}/editor.js`)) as {
      monaco?: typeof Monaco;
    };
    if (!mod.monaco) throw new Error("Monaco bundle failed to export monaco API");
    const api = mod.monaco;
    const ids = api.languages.getLanguages().map((l) => l.id);
    api.languages.registerDocumentHighlightProvider(ids, {
      provideDocumentHighlights(model, pos) {
        const hit = model.getWordAtPosition(pos);
        if (!hit) return [];
        return model
          .findMatches(hit.word, false, false, true, WORD_DELIMITERS, false, 1000)
          .map((m) => ({ range: m.range, kind: api.languages.DocumentHighlightKind.Text }));
      },
    });
    return api;
  })();
  return loaderPromise;
}

export function getOverflowContainer(): HTMLElement {
  let host = document.getElementById(OVERFLOW_HOST_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = OVERFLOW_HOST_ID;
    host.className = "monaco-editor";
    Object.assign(host.style, { position: "absolute", top: "0", left: "0", zIndex: "40" });
    document.body.appendChild(host);
  }
  return host;
}

export function syncOverflowTheme(base: "vs" | "vs-dark"): void {
  const host = document.getElementById(OVERFLOW_HOST_ID);
  if (host) host.className = `monaco-editor ${base}`;
}

// --- Theme translation ---

const HEX_COLOR = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function toBareHex(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const h = raw.startsWith("#") ? raw.slice(1) : raw;
  const full = h.length === 3 || h.length === 4 ? [...h].map((c) => c + c).join("") : h;
  return /^([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.test(full) ? full : undefined;
}

function collectColors(theme: PluginCodeThemeData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(theme.colors)) {
    if (typeof v === "string" && HEX_COLOR.test(v)) out[k] = v;
  }
  if (!out["editor.background"] && HEX_COLOR.test(theme.bg)) out["editor.background"] = theme.bg;
  if (!out["editor.foreground"] && HEX_COLOR.test(theme.fg)) out["editor.foreground"] = theme.fg;
  return out;
}

export function resolveEditorBg(theme: PluginCodeThemeData | null): string | null {
  return theme ? (collectColors(theme)["editor.background"] ?? null) : null;
}

export function convertToMonacoTheme(theme: PluginCodeThemeData): Monaco.editor.IStandaloneThemeData {
  const rules: Monaco.editor.ITokenThemeRule[] = [];
  const defaultFg = toBareHex(theme.fg);
  if (defaultFg) rules.push({ token: "", foreground: defaultFg });

  for (const entry of theme.tokenColors) {
    const fg = toBareHex(entry.settings.foreground);
    const bg = toBareHex(entry.settings.background);
    const style = entry.settings.fontStyle
      ?.split(/\s+/)
      .filter((s) => s === "italic" || s === "bold" || s === "underline")
      .join(" ");
    if (!fg && !bg && !style) continue;

    const scopes =
      entry.scope === undefined
        ? [""]
        : typeof entry.scope === "string"
          ? entry.scope.split(",")
          : entry.scope;
    for (const rawScope of scopes) {
      const token = rawScope.trim();
      if (entry.scope !== undefined && !token) continue;
      const rule: Monaco.editor.ITokenThemeRule = { token };
      if (fg) rule.foreground = fg;
      if (bg) rule.background = bg;
      if (style) rule.fontStyle = style;
      rules.push(rule);
    }
  }

  return {
    base: theme.type === "light" ? "vs" : "vs-dark",
    inherit: true,
    rules,
    colors: collectColors(theme),
  };
}

export function applyEditorTheme(
  api: typeof Monaco,
  input: { mode: "light" | "dark"; theme: PluginCodeThemeData | null },
): { name: string; base: "vs" | "vs-dark" } {
  if (!input.theme) {
    const base = input.mode === "dark" ? "vs-dark" : "vs";
    return { name: base, base };
  }
  const slug = `cr-${input.theme.name.replace(/[^a-zA-Z0-9-]/g, "-")}`;
  api.editor.defineTheme(slug, convertToMonacoTheme(input.theme));
  return { name: slug, base: input.theme.type === "light" ? "vs" : "vs-dark" };
}

// --- Preferences (reads legacy keys so existing settings persist) ---

const WRAP_KEY = "cloudroom:editor:word-wrap";
const LEGACY_WRAP_KEY = "bb-plugin-monaco-editor:word-wrap";
const TREE_HEIGHT_KEY = "cloudroom:editor:tree-height";
const LEGACY_TREE_HEIGHT_KEY = "bb-plugin-monaco-editor:file-tree-height";

export const DEFAULT_TREE_PX = 256;
export const MIN_TREE_PX = 96;
export const MIN_EDITOR_PX = 120;

export function loadWordWrap(): boolean {
  try {
    const cur = window.localStorage.getItem(WRAP_KEY) ?? window.localStorage.getItem(LEGACY_WRAP_KEY);
    return cur === "on";
  } catch {
    return false;
  }
}

export function saveWordWrap(on: boolean): void {
  try {
    window.localStorage.setItem(WRAP_KEY, on ? "on" : "off");
  } catch {}
}

export function clampTreePx(requested: number, containerPx: number): number {
  const upper = Math.max(MIN_TREE_PX, containerPx - MIN_EDITOR_PX);
  return Math.round(Math.min(Math.max(requested, MIN_TREE_PX), upper));
}

export function loadTreePx(): number {
  try {
    const raw =
      window.localStorage.getItem(TREE_HEIGHT_KEY) ?? window.localStorage.getItem(LEGACY_TREE_HEIGHT_KEY);
    const val = raw ? Number.parseInt(raw, 10) : Number.NaN;
    return Number.isFinite(val) && val > 0 ? Math.max(val, MIN_TREE_PX) : DEFAULT_TREE_PX;
  } catch {
    return DEFAULT_TREE_PX;
  }
}

export function saveTreePx(px: number): void {
  try {
    window.localStorage.setItem(TREE_HEIGHT_KEY, String(Math.round(px)));
  } catch {}
}

// --- Clipboard & Palette Commands ---

export async function copyToClipboard(text: string, doneMessage: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(doneMessage);
  } catch {
    toast.error("Failed to copy");
  }
}

export interface FocusedEditor {
  instance: Monaco.editor.IStandaloneCodeEditor;
  absolutePath: string;
  relativePath: string;
}

let activeEditor: FocusedEditor | null = null;

export const setActiveEditor = (entry: FocusedEditor): void => {
  activeEditor = entry;
};

export const clearActiveEditor = (instance: Monaco.editor.IStandaloneCodeEditor): void => {
  if (activeEditor?.instance === instance) activeEditor = null;
};

function visibleActiveEditor(): FocusedEditor | null {
  const dom = activeEditor?.instance.getDomNode();
  return dom && dom.isConnected && dom.offsetParent !== null ? activeEditor : null;
}

const multiLineSelected = ({ instance }: FocusedEditor): boolean =>
  instance.getSelections()?.some((s) => !s.isEmpty() && s.startLineNumber !== s.endLineNumber) ?? false;

export interface PaletteCommand {
  id: string;
  title: string;
  when?: (ed: FocusedEditor) => boolean;
  exec: (ed: FocusedEditor) => void | Promise<void>;
}

const bindAction = (
  id: string,
  title: string,
  monacoId: string,
  when?: (ed: FocusedEditor) => boolean,
): PaletteCommand => ({
  id,
  title,
  when,
  exec: async ({ instance }) => {
    instance.focus();
    await instance.getAction(monacoId)?.run();
  },
});

export const PALETTE_COMMANDS: readonly PaletteCommand[] = [
  ...[1, 2, 3, 4, 5].map((n) => bindAction(`fold-level-${n}`, `Monaco: fold level ${n}`, `editor.foldLevel${n}`)),
  bindAction("fold-recursively", "Monaco: fold recursively", "editor.foldRecursively"),
  bindAction("unfold-all", "Monaco: unfold all", "editor.unfoldAll"),
  bindAction("unfold-recursively", "Monaco: unfold recursively", "editor.unfoldRecursively"),
  bindAction("unfold", "Monaco: unfold at cursor", "editor.unfold"),
  bindAction("sort-lines-ascending", "Monaco: sort selected lines ascending", "editor.action.sortLinesAscending", multiLineSelected),
  bindAction("sort-lines-descending", "Monaco: sort selected lines descending", "editor.action.sortLinesDescending", multiLineSelected),
  { id: "copy-path", title: "Monaco: copy path of current file", exec: ({ absolutePath }) => copyToClipboard(absolutePath, "Absolute path copied") },
  { id: "copy-relative-path", title: "Monaco: copy relative path of current file", exec: ({ relativePath }) => copyToClipboard(relativePath, "Relative path copied") },
];

export const canRunCommand = (cmd: PaletteCommand): boolean => {
  const target = visibleActiveEditor();
  return target !== null && (cmd.when ? cmd.when(target) : true);
};

export const executeCommand = async (cmd: PaletteCommand): Promise<void> => {
  const target = visibleActiveEditor();
  if (!target || (cmd.when && !cmd.when(target))) return;
  await cmd.exec(target);
};
