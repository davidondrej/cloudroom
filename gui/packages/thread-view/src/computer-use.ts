import type {
  TimelineCommandWorkRow,
  TimelineSystemRow,
  TimelineToolWorkRow,
} from "@cloudroom/server-contract";
import type {
  ThreadTimelineViewRow,
  TimelineViewWorkRow,
  TimelineWorkSummaryRow,
} from "./view.js";
import { extractShellCommandFromString } from "./shell.js";

export type ComputerUseGlyph =
  | "Laptop"
  | "Eye"
  | "Cursor"
  | "Globe"
  | "Search";

export interface ComputerUseAction {
  kind: "computer-use" | "browser";
  onMac: boolean;
  tool: string;
  glyph: ComputerUseGlyph;
  pendingLabel: string;
  completedLabel: string;
  target: string;
  appName: string | null;
  windowTitle: string | null;
  purpose: string | null;
  pid: number | null;
  isLowNoise: boolean;
}

export interface ComputerUseChapterItem {
  row: TimelineViewWorkRow;
  action: ComputerUseAction | null;
}

export interface ComputerUseChapter {
  onMac: boolean;
  appName: string | null;
  windowTitle: string | null;
  headline: string;
  actionCount: number;
  visibleItems: ComputerUseChapterItem[];
  allWorkRows: TimelineViewWorkRow[];
  thoughts: Extract<TimelineSystemRow, { systemKind: "operation" }>[];
  latestThought: Extract<TimelineSystemRow, { systemKind: "operation" }> | null;
  latestThoughtLine: string | null;
  isPending: boolean;
  startedAt: number;
  completedAt: number | null;
}

const COMPUTER_USE_CMD_RE =
  /^(?:room-cli|cloudroom)\s+((?:local|mac)\s+)?computer-use\s+(start|status|setup|tools|launch|call)\b(.*)$/s;
const BROWSER_HARNESS_CMD_RE =
  /^(?:((?:room-cli|cloudroom)\s+(?:local|mac)\s+run)\b[^'"\n]*['"]\s*)?(?:["']?\$ROOM_DATA_DIR\/bin\/)?browser-harness["']?\b(.*)$/s;
const MAC_REMOTE_CMD_RE =
  /(?:^|&&|\|\||;|\|)\s*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:timeout\s+(?:-\S+\s+)*\S+\s+)?(?:room-cli|cloudroom)\s+(?:local|mac)\s+(?:run|pull|push)\b/;
const SLEEP_ONLY_RE = /^\s*(?:sleep\s+[\d.]+\s*;?\s*)+$/;

/** Strips shell wrappers (`zsh -lc "..."`) and benign preambles (`cd ... &&`, `sleep N &&`, `timeout ...`, env assignments) so grep/echo mentions don't trigger CU parsing. */
function stripCommandPreamble(cmd: string): string {
  let rest = (extractShellCommandFromString(cmd) ?? cmd).trim();
  for (let i = 0; i < 6; i += 1) {
    const next = rest
      .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "")
      .replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)|sleep\s+[\d.]+)\s*(?:&&|;)\s*/, "")
      .replace(/^timeout\s+(?:(?:--?[a-zA-Z0-9-]+(?:=\S+)?(?:\s+(?![\d.]+[smhd]?\b)\S+)?)\s+)*[\d.]+[smhd]?\s+/, "")
      .trim();
    if (next === rest) break;
    rest = next;
  }
  return rest;
}

const LOW_NOISE_CU_SUBCOMMANDS = new Set(["status", "tools", "start", "setup"]);
const LOW_NOISE_CU_TOOLS = new Set([
  "start_session",
  "end_session",
  "get_session",
  "list_sessions",
  "get_screen_size",
  "get_cursor_position",
  "get_agent_cursor_state",
  "set_agent_cursor",
  "set_agent_cursor_enabled",
  "set_agent_cursor_motion",
  "set_agent_cursor_theme",
  "get_guide",
  "health_report",
  "check_permissions",
]);

function stringArg(
  args: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  if (!args) return null;
  const val = args[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function getRawCommandText(row: TimelineViewWorkRow): string | null {
  if (row.workKind === "command") return row.command;
  if (row.workKind === "tool") {
    return (
      stringArg(row.toolArgs, "CommandLine") ??
      stringArg(row.toolArgs, "command") ??
      stringArg(row.toolArgs, "cmd") ??
      row.toolName
    );
  }
  return null;
}

/** Extracts Antigravity's clean `toolSummary` when present on a shell/tool call. */
export function extractToolSummary(row: TimelineViewWorkRow): string | null {
  if (row.workKind !== "tool") return null;
  const summary = stringArg(row.toolArgs, "toolSummary");
  if (!summary) return null;
  // Ignore summaries that look like raw command strings or JSON blobs.
  if (summary.startsWith("{") || summary.includes("room-cli ")) return null;
  return collapseWhitespace(summary);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, max: number): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function quotedSnippet(value: unknown, max = 36): string | null {
  if (typeof value !== "string") return null;
  const clean = collapseWhitespace(value);
  if (!clean) return null;
  return `"${truncate(clean, max)}"`;
}

function cleanAppName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let name = raw.trim();
  if (!name) return null;
  // Convert bundle IDs like com.brave.Browser or com.apple.mail into readable names.
  if (/^[a-z0-9-]+(?:\.[a-zA-Z0-9-]+){2,}$/.test(name)) {
    const parts = name.split(".");
    const last = parts[parts.length - 1] ?? name;
    const prev = parts[parts.length - 2] ?? "";
    const candidate =
      last.toLowerCase() === "browser" || last.toLowerCase() === "app"
        ? prev
        : last;
    if (candidate) {
      name = candidate.charAt(0).toUpperCase() + candidate.slice(1);
    }
  }
  name = name.replace(/\.app$/i, "").replace(/\s+Browser$/i, "");
  return name.trim() || null;
}

function shortUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return truncate(`${parsed.host}${path}`, 48);
  } catch {
    return truncate(raw.trim(), 48);
  }
}

function findJsonRange(text: string): { start: number; end: number } | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return { start, end: i + 1 };
      }
    }
  }
  return { start, end: text.length };
}

function parsePurposeFlag(rest: string): string | null {
  // Strip JSON payload so `--purpose` inside typed text never leaks as a CLI flag.
  const jsonRange = findJsonRange(rest);
  const outsideJson = jsonRange
    ? `${rest.slice(0, jsonRange.start)} ${rest.slice(jsonRange.end)}`
    : rest;
  const match =
    /(?:^|\s)--purpose(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(outsideJson);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value ? collapseWhitespace(value) : null;
}

function parseJsonArgObject(rest: string): Record<string, unknown> {
  const range = findJsonRange(rest);
  if (!range) return {};
  const slice = rest.slice(range.start, range.end);
  if (slice.endsWith("}")) {
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to partial extraction for truncated commands.
    }
  }
  const partial: Record<string, unknown> = {};
  const pidMatch = /"pid"\s*:\s*(\d+)/.exec(slice);
  if (pidMatch) partial.pid = Number(pidMatch[1]);
  for (const key of ["name", "bundle_id", "text", "value", "key", "url", "label", "app"]) {
    const m = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`).exec(
      slice,
    );
    if (m?.[1] !== undefined) {
      partial[key] = m[1].replace(/\\"/g, '"');
    }
  }
  return partial;
}

const WINDOW_TITLE_TOOLS = new Set([
  "get_window_state",
  "list_windows",
  "launch_app",
  "get_browser_state",
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function collectAppsByPidFromOutput(
  output: string,
  targetMap: Map<number, string>,
): void {
  if (!output || output.length > 131_072) return;
  const trimmed = output.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(recordOf(parsed)?.apps)
        ? (recordOf(parsed)!.apps as unknown[])
        : null;
    if (!list) return;
    for (const entry of list) {
      const rec = recordOf(entry);
      if (!rec || typeof rec.pid !== "number") continue;
      const app = cleanAppName(
        typeof rec.name === "string"
          ? rec.name
          : typeof rec.app_name === "string"
            ? rec.app_name
            : typeof rec.bundle_id === "string"
              ? rec.bundle_id
              : null,
      );
      if (app) targetMap.set(rec.pid, app);
    }
  } catch {
    // Ignore partial/non-JSON output.
  }
}

function parseOutputMeta(
  output: string,
  tool: string,
  targetPid: number | null,
): {
  appName: string | null;
  windowTitle: string | null;
  pid: number | null;
} {
  if (!output || (!output.includes("{") && !output.includes("["))) {
    return { appName: null, windowTitle: null, pid: null };
  }

  let appName: string | null = null;
  let windowTitle: string | null = null;
  let pid: number | null = null;

  // Fast structured path for valid Cua JSON responses (windows[], window.title, title, etc.).
  const trimmed = output.trim();
  if (trimmed.length <= 131_072 && trimmed.startsWith("{")) {
    try {
      const parsed = recordOf(JSON.parse(trimmed));
      if (parsed) {
        const nestedWindow = recordOf(parsed.window);
        if (typeof parsed.pid === "number") pid = parsed.pid;
        else if (typeof nestedWindow?.pid === "number") pid = nestedWindow.pid;

        const rawApp =
          stringArg(parsed, "app_name") ??
          stringArg(parsed, "appName") ??
          stringArg(parsed, "application_name") ??
          stringArg(parsed, "owner_name") ??
          stringArg(nestedWindow, "app_name") ??
          stringArg(nestedWindow, "owner_name") ??
          (tool !== "list_apps" ? stringArg(parsed, "bundle_id") : null);
        if (rawApp) appName = cleanAppName(rawApp);

        const rawTitle =
          stringArg(parsed, "window_title") ??
          stringArg(parsed, "windowTitle") ??
          stringArg(parsed, "page_title") ??
          stringArg(nestedWindow, "title") ??
          (WINDOW_TITLE_TOOLS.has(tool) ? stringArg(parsed, "title") : null);
        if (rawTitle) windowTitle = collapseWhitespace(rawTitle);

        if (Array.isArray(parsed.windows)) {
          const windows = parsed.windows
            .map(recordOf)
            .filter((w): w is Record<string, unknown> => w !== null);
          const matched =
            (targetPid !== null
              ? windows.find(
                  (w) => w.pid === targetPid && stringArg(w, "title") !== null,
                )
              : undefined) ??
            windows.find((w) => stringArg(w, "title") !== null) ??
            windows[0];
          if (matched) {
            if (pid === null && typeof matched.pid === "number") {
              pid = matched.pid;
            }
            if (!windowTitle) {
              const t = stringArg(matched, "title");
              if (t) windowTitle = collapseWhitespace(t);
            }
            if (!appName) {
              const owner =
                stringArg(matched, "owner_name") ??
                stringArg(matched, "app_name");
              if (owner) appName = cleanAppName(owner);
            }
          }
        }
        return { appName, windowTitle, pid };
      }
    } catch {
      // Fall through to regex extraction for truncated or mixed stdout.
    }
  }

  const head = output.slice(0, 8192);
  const appMatch =
    /"(?:app_name|appName|application_name|owner_name)"\s*:\s*"([^"]+)"/.exec(
      head,
    );
  if (appMatch?.[1]) appName = cleanAppName(appMatch[1]);

  const titlePattern = WINDOW_TITLE_TOOLS.has(tool)
    ? /"(?:window_title|windowTitle|page_title|title)"\s*:\s*"([^"]+)"/
    : /"(?:window_title|windowTitle|page_title)"\s*:\s*"([^"]+)"/;
  const titleMatch = titlePattern.exec(head);
  if (titleMatch?.[1]) windowTitle = collapseWhitespace(titleMatch[1]);

  const pidMatch = /"pid"\s*:\s*(\d+)/.exec(head);
  if (pidMatch) pid = Number(pidMatch[1]);

  return { appName, windowTitle, pid };
}

function formatKeys(keys: unknown): string | null {
  if (Array.isArray(keys)) {
    const list = keys.filter((k): k is string => typeof k === "string" && k.length > 0);
    return list.length > 0 ? list.join("+") : null;
  }
  if (typeof keys === "string" && keys.trim()) return keys.trim();
  return null;
}

function formatMenuPath(path: unknown): string | null {
  if (Array.isArray(path)) {
    const list = path.filter((p): p is string => typeof p === "string" && p.length > 0);
    return list.length > 0 ? list.join(" › ") : null;
  }
  if (typeof path === "string" && path.trim()) return path.trim();
  return null;
}

function formatWindowTarget(
  appName: string | null,
  windowTitle: string | null,
): string {
  if (appName && windowTitle) {
    const normTitle = truncate(windowTitle, 44);
    if (normTitle.toLowerCase().includes(appName.toLowerCase())) {
      return normTitle;
    }
    return `${appName} — ${normTitle}`;
  }
  if (windowTitle) return truncate(windowTitle, 48);
  if (appName) return appName;
  return "window";
}

function makeBrowserAction(
  onMac: boolean,
  summary: string | null,
  overrides: Pick<
    ComputerUseAction,
    "tool" | "glyph" | "pendingLabel" | "completedLabel" | "target"
  > &
    Partial<Pick<ComputerUseAction, "windowTitle" | "isLowNoise">>,
): ComputerUseAction {
  return {
    kind: "browser",
    onMac,
    appName: "Browser",
    windowTitle: overrides.windowTitle ?? null,
    purpose: summary,
    pid: null,
    isLowNoise: overrides.isLowNoise ?? false,
    ...overrides,
  };
}

function parseBrowserHarnessScript(
  script: string,
  summary: string | null,
  onMac: boolean,
): ComputerUseAction {
  const clickMatch =
    /\b(double_click|right_click|click)\s*\(\s*(?:[^)]*?\btext\s*=\s*)?(?:['"]([^'"\n]{1,60})['"])?/.exec(
      script,
    );
  const typeMatch =
    /\b(type_text|type|fill)\s*\(\s*(?:[^,\n)]+,\s*)?['"]([^'"\n]{1,60})['"]/.exec(
      script,
    );
  const pressMatch =
    /\b(?:press_key|press|hotkey)\s*\(\s*['"]([^'"\n]{1,40})['"]/.exec(script);
  const navMatch =
    /\b(?:new_tab|goto|open|navigate)\s*\(\s*['"](https?:\/\/[^'"\s]+)['"]/.exec(
      script,
    );
  const navUrl = navMatch ? shortUrl(navMatch[1]) : null;

  if (typeMatch) {
    return makeBrowserAction(onMac, summary, {
      tool: typeMatch[1]!,
      glyph: "Cursor",
      pendingLabel: "Typing",
      completedLabel: "Typed",
      target: summary ?? quotedSnippet(typeMatch[2]) ?? "in browser",
      windowTitle: navUrl,
    });
  }
  if (clickMatch) {
    const fn = clickMatch[1]!;
    return makeBrowserAction(onMac, summary, {
      tool: fn,
      glyph: "Cursor",
      pendingLabel: fn === "double_click" ? "Double-clicking" : "Clicking",
      completedLabel: fn === "double_click" ? "Double-clicked" : "Clicked",
      target: summary ?? quotedSnippet(clickMatch[2]) ?? "in browser",
      windowTitle: navUrl,
    });
  }
  if (pressMatch) {
    return makeBrowserAction(onMac, summary, {
      tool: "press",
      glyph: "Cursor",
      pendingLabel: "Pressing",
      completedLabel: "Pressed",
      target: summary ?? pressMatch[1]!,
      windowTitle: navUrl,
    });
  }
  if (navUrl || /\b(?:new_tab|goto|navigate)\s*\(/.test(script)) {
    return makeBrowserAction(onMac, summary, {
      tool: "navigate",
      glyph: "Globe",
      pendingLabel: "Opening",
      completedLabel: "Opened",
      target: navUrl ?? summary ?? "page in browser",
      windowTitle: navUrl,
    });
  }
  if (/\b(?:screenshot|page_info|tabs|list_tabs|dom|html|get_text|text|eval)\s*\(/.test(script)) {
    return makeBrowserAction(onMac, summary, {
      tool: "inspect",
      glyph: "Eye",
      pendingLabel: "Inspecting",
      completedLabel: "Inspected",
      target: summary ?? "browser page",
    });
  }
  return makeBrowserAction(onMac, summary, {
    tool: "browser",
    glyph: "Globe",
    pendingLabel: "Using",
    completedLabel: "Used",
    target: summary ?? "browser",
  });
}

function parseBrowserHarnessCommand(
  rest: string,
  row: TimelineViewWorkRow,
  onMac: boolean,
): ComputerUseAction {
  const summary = extractToolSummary(row);
  const trimmed = rest.trim();

  // Primary browser-harness usage: `browser-harness <<'PY'\n...\nPY`
  const heredocMatch = /<<-?\s*['"]?[A-Za-z0-9_]+['"]?\s*\r?\n([\s\S]+)$/.exec(trimmed);
  if (heredocMatch?.[1]) {
    return parseBrowserHarnessScript(heredocMatch[1], summary, onMac);
  }
  if (/\b(?:new_tab|goto|click|fill|type|press|screenshot|page_info|tabs)\s*\(/.test(trimmed)) {
    return parseBrowserHarnessScript(trimmed, summary, onMac);
  }

  const sub = /^([a-z_-]+)/i.exec(trimmed)?.[1]?.toLowerCase() ?? "";
  if (sub === "skill" || sub === "status" || sub === "version") {
    return makeBrowserAction(onMac, summary, {
      tool: sub,
      glyph: "Globe",
      pendingLabel: "Checking",
      completedLabel: "Checked",
      target: "browser guide",
      isLowNoise: true,
    });
  }

  const urlMatch = /https?:\/\/[^\s'"]+/.exec(trimmed);
  const url = urlMatch ? shortUrl(urlMatch[0]) : null;
  if (sub === "goto" || sub === "open" || sub === "navigate") {
    return makeBrowserAction(onMac, summary, {
      tool: sub,
      glyph: "Globe",
      pendingLabel: "Opening",
      completedLabel: "Opened",
      target: url ?? summary ?? "page in browser",
      windowTitle: url,
    });
  }
  if (sub === "click" || sub === "type" || sub === "fill" || sub === "press") {
    const [pendingLabel, completedLabel] =
      sub === "click"
        ? ["Clicking", "Clicked"]
        : sub === "press"
          ? ["Pressing", "Pressed"]
          : ["Typing", "Typed"];
    return makeBrowserAction(onMac, summary, {
      tool: sub,
      glyph: "Cursor",
      pendingLabel: pendingLabel!,
      completedLabel: completedLabel!,
      target: summary ?? "in browser",
    });
  }
  if (sub === "state" || sub === "screenshot" || sub === "tabs" || sub === "list_tabs") {
    return makeBrowserAction(onMac, summary, {
      tool: sub,
      glyph: "Eye",
      pendingLabel: "Inspecting",
      completedLabel: "Inspected",
      target: summary ?? "browser tab",
    });
  }
  return makeBrowserAction(onMac, summary, {
    tool: sub || "browser",
    glyph: "Globe",
    pendingLabel: "Using",
    completedLabel: "Used",
    target: summary ?? (url ?? "browser"),
    windowTitle: url,
  });
}

export function parseComputerUseRow(
  row: TimelineViewWorkRow,
  knownAppsByPid?: ReadonlyMap<number, string>,
  fallbackAppName?: string | null,
): ComputerUseAction | null {
  if (row.workKind !== "command" && row.workKind !== "tool") return null;
  const cmd = getRawCommandText(row);
  if (!cmd) return null;

  const strippedCmd = stripCommandPreamble(cmd);
  const cuMatch = COMPUTER_USE_CMD_RE.exec(strippedCmd);
  if (!cuMatch) {
    const bhMatch = BROWSER_HARNESS_CMD_RE.exec(strippedCmd);
    if (bhMatch && !/(?:^|\s)(?:--help|-h)(?:\s|$)/.test(bhMatch[2] ?? "")) {
      return parseBrowserHarnessCommand(bhMatch[2] ?? "", row, Boolean(bhMatch[1]));
    }
    return null;
  }

  const onMac = Boolean(cuMatch[1]);
  const subcommand = cuMatch[2]!;
  const rest = cuMatch[3] ?? "";
  const purpose = parsePurposeFlag(rest);
  const summary = extractToolSummary(row);
  const output =
    row.workKind === "command" || row.workKind === "tool" ? row.output : "";

  if (subcommand !== "call") {
    const outMeta = parseOutputMeta(output, subcommand, null);
    if (subcommand === "launch") {
      const targetApp = cleanAppName(rest.trim().split(/\s+/)[0]) ?? "app";
      return {
        kind: "computer-use",
        onMac,
        tool: "launch",
        glyph: "Laptop",
        pendingLabel: "Launching",
        completedLabel: "Launched",
        target: purpose ?? targetApp,
        appName: targetApp,
        windowTitle: outMeta.windowTitle,
        purpose,
        pid: outMeta.pid,
        isLowNoise: false,
      };
    }
    return {
      kind: "computer-use",
      onMac,
      tool: subcommand,
      glyph: "Laptop",
      pendingLabel: subcommand === "start" ? "Starting" : "Checking",
      completedLabel: subcommand === "start" ? "Started" : "Checked",
      target: "computer use",
      appName: null,
      windowTitle: null,
      purpose,
      pid: null,
      isLowNoise: LOW_NOISE_CU_SUBCOMMANDS.has(subcommand),
    };
  }

  const callMatch = /^\s*([^\s'"]+)(.*)$/s.exec(rest);
  const rawTool = callMatch?.[1] ?? "";
  if (!rawTool || rawTool.startsWith("-")) {
    return {
      kind: "computer-use",
      onMac,
      tool: "help",
      glyph: "Laptop",
      pendingLabel: "Checking",
      completedLabel: "Checked",
      target: "computer use help",
      appName: null,
      windowTitle: null,
      purpose,
      pid: null,
      isLowNoise: true,
    };
  }

  const tool = rawTool;
  const toolRest = callMatch?.[2] ?? "";
  const args = parseJsonArgObject(toolRest);
  const argPid = typeof args.pid === "number" ? args.pid : null;
  const outMeta = parseOutputMeta(output, tool, argPid);

  const pid = argPid ?? outMeta.pid;
  const rawArgApp =
    typeof args.name === "string"
      ? args.name
      : typeof args.app === "string"
        ? args.app
        : typeof args.bundle_id === "string"
          ? args.bundle_id
          : null;
  const appFromArgs = cleanAppName(rawArgApp);
  const appFromPid = pid !== null ? (knownAppsByPid?.get(pid) ?? null) : null;
  const appName =
    outMeta.appName ?? appFromArgs ?? appFromPid ?? cleanAppName(fallbackAppName);
  const windowTitle = outMeta.windowTitle;
  const isLowNoise = LOW_NOISE_CU_TOOLS.has(tool);
  const cleanHint = purpose ?? summary;

  const action = (
    glyph: ComputerUseGlyph,
    pendingLabel: string,
    completedLabel: string,
    target: string,
    extra: Partial<Pick<ComputerUseAction, "kind" | "appName" | "isLowNoise">> = {},
  ): ComputerUseAction => ({
    kind: extra.kind ?? "computer-use",
    onMac,
    tool,
    glyph,
    pendingLabel,
    completedLabel,
    target,
    appName: extra.appName !== undefined ? extra.appName : appName,
    windowTitle,
    purpose,
    pid,
    isLowNoise: extra.isLowNoise ?? false,
  });
  const isBrowserTool = tool.startsWith("browser_");
  const toolKind: ComputerUseAction["kind"] = isBrowserTool
    ? "browser"
    : "computer-use";

  switch (tool) {
    case "get_window_state":
      return action("Eye", "Inspecting", "Inspected", purpose ?? formatWindowTarget(appName, windowTitle));
    case "get_desktop_state":
      // metadata_only reads the screen size or pointer, with no screenshot.
      if (args.metadata_only === "display" || args.metadata_only === "pointer")
        return action("Search", "Checking", "Checked", args.metadata_only === "display" ? "screen size" : "pointer", {
          isLowNoise: true,
        });
      return action("Eye", "Inspecting", "Inspected", purpose ?? "screen");
    case "list_windows":
      return action("Eye", "Checking", "Checked", appName ? `${appName} windows` : "open windows");
    case "list_apps":
      return action("Search", "Checking", "Checked", "running apps");
    case "launch_app":
      return action("Laptop", "Opening", "Opened", purpose ?? appName ?? "app");
    case "click":
    case "double_click":
    case "right_click":
    case "browser_click": {
      // Since Cua 0.86, click takes count and button instead of double_click, right_click and move_cursor.
      const [pending, completed] =
        tool === "double_click" || args.count === 2
          ? ["Double-clicking", "Double-clicked"]
          : tool === "right_click" || args.button === "right"
            ? ["Right-clicking", "Right-clicked"]
            : args.button === "none"
              ? ["Pointing at", "Pointed at"]
              : ["Clicking", "Clicked"];
      return action("Cursor", pending!, completed!, cleanHint ?? (appName ? `in ${appName}` : "element"), { kind: toolKind });
    }
    case "type_text":
    case "browser_type":
      return action(
        "Cursor",
        "Typing",
        "Typed",
        purpose ?? quotedSnippet(args.text) ?? summary ?? (appName ? `in ${appName}` : "text"),
        { kind: toolKind },
      );
    case "set_value":
    case "browser_select":
      return action(
        "Cursor",
        "Setting",
        "Set",
        purpose ?? quotedSnippet(args.value) ?? summary ?? (appName ? `field in ${appName}` : "field"),
        { kind: toolKind },
      );
    case "press_key":
    case "hotkey": {
      const key =
        tool === "hotkey"
          ? formatKeys(args.keys ?? args.key)
          : typeof args.key === "string"
            ? formatKeys([...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key])
            : null;
      return action("Cursor", "Pressing", "Pressed", purpose ?? key ?? summary ?? "key");
    }
    case "scroll":
      return action("Cursor", "Scrolling", "Scrolled", purpose ?? appName ?? "window");
    case "drag":
      return action("Cursor", "Dragging", "Dragged", cleanHint ?? (appName ? `in ${appName}` : "element"));
    case "invoke_menu":
      return action("Cursor", "Choosing", "Chose", purpose ?? formatMenuPath(args.path) ?? "menu item");
    case "bring_to_front":
      return action("Laptop", "Focusing", "Focused", purpose ?? appName ?? "window");
    case "browser_navigate":
      return action("Globe", "Opening", "Opened", purpose ?? shortUrl(args.url) ?? "page", {
        kind: "browser",
        appName: appName ?? "Browser",
      });
    case "browser_cdp": {
      const params = args.params && typeof args.params === "object" ? (args.params as Record<string, unknown>) : {};
      const url = args.method === "Page.navigate" ? shortUrl(params.url) : null;
      return action(
        "Globe",
        url ? "Opening" : "Using",
        url ? "Opened" : "Used",
        purpose ?? url ?? summary ?? "browser",
        { kind: "browser", appName: appName ?? "Browser" },
      );
    }
    case "get_browser_state":
    case "browser_prepare":
      return action(
        "Globe",
        tool === "browser_prepare" ? "Connecting to" : "Inspecting",
        tool === "browser_prepare" ? "Connected to" : "Inspected",
        purpose ?? appName ?? "browser",
        { kind: "browser", appName: appName ?? "Browser" },
      );
    case "clipboard_read":
    case "clipboard_write":
      return action(
        "Laptop",
        tool === "clipboard_read" ? "Reading" : "Updating",
        tool === "clipboard_read" ? "Read" : "Updated",
        "clipboard",
      );
    case "run_steps": {
      const stepCount = Array.isArray(args.steps) ? args.steps.length : 0;
      const defaultTarget =
        stepCount > 0
          ? `${stepCount} ${stepCount === 1 ? "step" : "steps"}${appName ? ` in ${appName}` : ""}`
          : appName
            ? `steps in ${appName}`
            : "steps";
      return action("Cursor", "Running", "Ran", cleanHint ?? defaultTarget);
    }
    default:
      return action("Laptop", "Running", "Ran", cleanHint ?? tool.replace(/_/g, " "), {
        isLowNoise,
      });
  }
}

export function isComputerUseRow(row: TimelineViewWorkRow): boolean {
  return parseComputerUseRow(row) !== null;
}

/** Polling/wait helpers (sleep, Antigravity manage_task status) that often interleave between CU steps. */
export function isComputerUseHelperNoiseRow(row: TimelineViewWorkRow): boolean {
  if (row.workKind === "tool") {
    if (
      /^run\s+manage_task\b/i.test(row.toolName) ||
      row.toolName === "manage_task"
    ) {
      const action = stringArg(row.toolArgs, "Action")?.toLowerCase();
      if (!action || action === "status" || action === "list") {
        return true;
      }
    }
    const cmd = getRawCommandText(row);
    if (cmd && SLEEP_ONLY_RE.test(cmd)) return true;
  }
  if (row.workKind === "command" && SLEEP_ONLY_RE.test(row.command)) {
    return true;
  }
  const cu = parseComputerUseRow(row);
  return cu !== null && cu.isLowNoise;
}

export function extractFirstThoughtLine(
  detail: string | null | undefined,
  maxLength = 140,
): string | null {
  if (!detail) return null;
  const line = detail
    .split(/\r?\n/u)
    .map((part) => part.replace(/^\s*(?:[-*•]+|#+\s*|\*\*)/u, "").replace(/\*\*$/u, "").trim())
    .find((part) => part.length > 0);
  if (!line) return null;
  return truncate(line, maxLength);
}

export interface AnalyzeComputerUseChapterOptions {
  active?: boolean;
  activeAppName?: string | null;
}

/**
 * Recognizes a summary row (live `bundle-summary` or closed `step-summary`) that represents a
 * computer-use chapter, resolving `pid -> appName` across its calls and folding polling noise.
 */
export function analyzeComputerUseChapter(
  row: TimelineWorkSummaryRow,
  options: AnalyzeComputerUseChapterOptions = {},
): ComputerUseChapter | null {
  const allWorkRows: TimelineViewWorkRow[] = [];
  const thoughts: Extract<TimelineSystemRow, { systemKind: "operation" }>[] = [];

  for (const child of row.children) {
    if (child.kind === "work") {
      // Only take over chapters made of command/tool rows so subagents, file diffs, and extensions keep their own renderers.
      if (child.workKind !== "command" && child.workKind !== "tool") {
        return null;
      }
      if (child.approvalStatus !== null) {
        return null;
      }
      allWorkRows.push(child);
    } else if (
      child.kind === "system" &&
      child.systemKind === "operation" &&
      child.operationKind === "reasoning"
    ) {
      thoughts.push(child);
    }
  }
  if (allWorkRows.length === 0) return null;

  // Pass 1: collect pid -> appName maps (from list_apps outputs + explicit app calls) and count real CU actions.
  const knownAppsByPid = new Map<number, string>();
  for (const work of allWorkRows) {
    if (work.workKind === "command" || work.workKind === "tool") {
      collectAppsByPidFromOutput(work.output, knownAppsByPid);
    }
  }

  let discoveredAppName: string | null = null;
  let discoveredWindowTitle: string | null = null;
  let onMac = false;
  let meaningfulCuCount = 0;
  let nonNoiseCount = 0;

  for (const work of allWorkRows) {
    const parsed = parseComputerUseRow(work, knownAppsByPid);
    if (parsed) {
      if (parsed.onMac) onMac = true;
      if (!parsed.isLowNoise) {
        meaningfulCuCount += 1;
      }
      if (parsed.pid !== null && parsed.appName) {
        knownAppsByPid.set(parsed.pid, parsed.appName);
      }
      if (parsed.appName && parsed.tool !== "list_apps") {
        discoveredAppName = parsed.appName;
      }
      if (parsed.windowTitle) {
        discoveredWindowTitle = parsed.windowTitle;
      }
    }
    if (!isComputerUseHelperNoiseRow(work)) {
      nonNoiseCount += 1;
    }
  }

  if (meaningfulCuCount === 0) return null;
  // Require real (non-setup) computer-use actions to be the majority of meaningful work in the chapter.
  if (nonNoiseCount > 0 && meaningfulCuCount * 2 < nonNoiseCount) return null;

  const isPending = row.status === "pending" || options.active === true;
  const resolvedAppName =
    discoveredAppName ??
    (isPending ? cleanAppName(options.activeAppName) : null);

  // Pass 2: enrich every row with the resolved app map and fold pure polling noise.
  const parsedItems: ComputerUseChapterItem[] = allWorkRows.map((work) => ({
    row: work,
    action: parseComputerUseRow(work, knownAppsByPid, resolvedAppName),
  }));

  const meaningful = parsedItems.filter(
    ({ row: work, action }) =>
      work.status === "pending" ||
      work.status === "error" ||
      (action !== null && !action.isLowNoise) ||
      (action === null && !isComputerUseHelperNoiseRow(work)),
  );
  const visibleItems = meaningful.length > 0 ? meaningful : parsedItems;
  const actionCount = visibleItems.length;

  const latestThought = thoughts.length > 0 ? thoughts[thoughts.length - 1]! : null;
  const latestThoughtLine = extractFirstThoughtLine(latestThought?.detail);

  const verb = isPending ? "Using" : "Used";
  const hostSuffix = onMac ? ` on your computer` : "";
  const subject = resolvedAppName
    ? `${resolvedAppName}${hostSuffix}`
    : onMac
      ? `your computer`
      : "computer";
  const showTitle =
    discoveredWindowTitle !== null &&
    (resolvedAppName === null ||
      !discoveredWindowTitle
        .toLowerCase()
        .includes(resolvedAppName.toLowerCase()));
  const headline = showTitle
    ? `${verb} ${subject} — ${truncate(discoveredWindowTitle!, 38)}`
    : `${verb} ${subject}`;

  let completedAt: number | null = isPending ? null : row.createdAt;
  if (!isPending) {
    let latestEnd = 0;
    for (const work of allWorkRows) {
      const end =
        "completedAt" in work && work.completedAt !== null
          ? work.completedAt
          : work.createdAt;
      if (end > latestEnd) latestEnd = end;
    }
    if (latestEnd > 0) completedAt = latestEnd;
  }

  return {
    onMac,
    appName: resolvedAppName,
    windowTitle: discoveredWindowTitle,
    headline,
    actionCount,
    visibleItems,
    allWorkRows,
    thoughts,
    latestThought,
    latestThoughtLine,
    isPending,
    startedAt: row.startedAt,
    completedAt,
  };
}

/**
 * Finds the active computer-use chapter at the live frontier, skipping trailing
 * user messages, streaming `pending` reasoning rows, and standalone helper-noise rows
 * so the chapter stays lit and expanded while the agent thinks between actions.
 */
export function findActiveComputerUseChapterId(
  rows: readonly ThreadTimelineViewRow[],
): string | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.kind === "conversation" && row.role === "user") continue;
    if (
      row.kind === "system" &&
      row.systemKind === "operation" &&
      row.operationKind === "reasoning" &&
      row.status === "pending"
    ) {
      continue;
    }
    if (row.kind === "work" && isComputerUseHelperNoiseRow(row)) {
      continue;
    }
    if (
      row.kind === "bundle-summary" &&
      analyzeComputerUseChapter(row, { active: true }) !== null
    ) {
      return row.id;
    }
    return null;
  }
  return null;
}

export function isMacRemoteCommandRow(
  row: TimelineCommandWorkRow | TimelineToolWorkRow,
): boolean {
  const cmd = getRawCommandText(row);
  if (!cmd) return false;
  return MAC_REMOTE_CMD_RE.test(stripCommandPreamble(cmd));
}
