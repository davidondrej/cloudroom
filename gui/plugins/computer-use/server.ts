import type {
  RoomPluginApi,
  PluginCliContext,
  PluginCliResult,
  PluginInteractionResult,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  ACTIVE_CHANGED_CHANNEL,
  APPROVAL_RENDERER_ID,
  BROWSER_SETUP_RENDERER_ID,
  appIconSchema,
  approvalResponseSchema,
  browserSetupResponseSchema,
  hostContract,
  rpcContract,
  type AppIdentity,
  type BrowserControlStatus,
  type GrantedThread,
  type HostStatus,
} from "./contract.js";
import {
  BLOCKED_TOOLS,
  BROWSER_TOOLS,
  CLIPBOARD,
  FREE_TOOLS,
  ISOLATED_BROWSER,
  LIME_CURSOR_SUFFIX,
  PID_REQUIRED_TOOLS,
  WHOLE_SCREEN,
} from "./driver.js";
import { fasterRoute } from "./routes.js";
import { holdToApp, nested, stepsReply } from "./steps.js";

const APPROVAL_WAIT_MS = 90_000;
const APP_BUSY_MS = 60_000;

export const commands = [
  {
    name: "status",
    summary: "Show driver, macOS permission, browser control, and approval status",
    usage: "room-cli computer-use status [--json]",
  },
  {
    name: "setup",
    summary: "Ask macOS for permissions, or set up background browser control (--browser)",
    usage: "room-cli computer-use setup [--screen-recording | --browser]",
  },
  {
    name: "tools",
    summary: "List the Cua Driver tools agents can call, or describe one",
    usage: "room-cli computer-use tools [<tool>]",
  },
  {
    name: "call",
    summary: "Run one Cua Driver tool; Cloudroom asks the user once per thread",
    usage: "room-cli computer-use call <tool> ['<json-args>' | --json-stdin] [--purpose <text>]",
  },
];

const threadHostSchema = z.object({
  host: z.object({ id: z.string() }).nullable().optional(),
  providerId: z.string().nullable().optional(),
  executionTarget: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
});

function parseBrowserAppName(argv: string[]): string | null {
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] === "--app") {
      const value = argv[++index]?.trim();
      if (value) return value.slice(0, 64);
      continue;
    }
    const value = argv[index]?.trim();
    if (value && !value.startsWith("-")) return value.slice(0, 64);
  }
  return null;
}

export function decideGate(args: {
  tool: string;
  input: Record<string, unknown>;
}):
  | { kind: "free" }
  | { kind: "pid"; pid: number }
  | { kind: "name"; name: string }
  | { kind: "screen" }
  | { kind: "clipboard" }
  | { kind: "isolated_browser" }
  | { kind: "error"; message: string } {
  const { tool, input } = args;
  if (BLOCKED_TOOLS.has(tool))
    return { kind: "error", message: `${tool} is not available to agents in Cloudroom.` };
  const outside = tool === "run_steps" ? holdToApp(input) : null;
  if (outside) return { kind: "error", message: outside };
  if (tool === "browser_prepare" && input.allow_launch === true)
    return { kind: "isolated_browser" };
  if (tool === "launch_app") {
    const firstUrl = Array.isArray(input.urls)
      ? input.urls.find((u): u is string => typeof u === "string" && u.trim().length > 0)
      : undefined;
    const name =
      input.bundle_id ?? input.name ?? input.aumid ?? input.launch_path ?? input.path ?? firstUrl;
    return typeof name === "string" && name
      ? { kind: "name", name }
      : {
          kind: "error",
          message: "launch_app needs bundle_id, name, aumid, path, launch_path, or urls.",
        };
  }
  // metadata_only reads the display's size or the pointer and takes no screenshot: Cua's get_screen_size and
  // get_cursor_position before 0.86. Cua refuses it with screenshot options.
  if (tool === "get_desktop_state" && (input.metadata_only === "display" || input.metadata_only === "pointer"))
    return { kind: "free" };
  if (tool === "get_desktop_state" || tool === "start_recording") return { kind: "screen" };
  // The clipboard can hold passwords and tokens, and a write replaces what the user copied (#1960).
  if (tool === "clipboard_read" || tool === "clipboard_write")
    return { kind: "clipboard" };
  if (tool === "list_windows") return { kind: "free" };
  if (typeof input.pid === "number") return { kind: "pid", pid: input.pid };
  if (PID_REQUIRED_TOOLS.has(tool))
    return { kind: "error", message: `${tool} needs a pid so Cloudroom knows which app you are controlling. Find it with list_apps or list_windows.` };
  if (input.delivery_mode === "foreground") return { kind: "screen" };
  if (BROWSER_TOOLS.has(tool) || tool.startsWith("browser_"))
    return { kind: "isolated_browser" };
  if (FREE_TOOLS.has(tool)) return { kind: "free" };
  return { kind: "screen" };
}

const CLOUDROOM_BUNDLE_ID = "dev.cloudroom.gui";
const CLOUDROOM_WIN_EXES = ["cloudroom.exe", "cloudroom dev.exe", "cloudroom nightly.exe"];
const GENERIC_HOST_EXES = new Set(["com.github.electron", "electron.exe", "node.exe", "node"]);

export function isCloudroomApp(key: string, selfBundleId?: string | null): boolean {
  const target = key.trim().toLowerCase();
  if (!target) return false;
  // Linux names an app by its process, cut to 15 characters: gui-cloudroom.b.
  if (CLOUDROOM_WIN_EXES.includes(target) || target.startsWith("gui-cloudroom")) return true;
  const ids = [CLOUDROOM_BUNDLE_ID];
  const extra = selfBundleId?.trim().toLowerCase();
  if (extra && !GENERIC_HOST_EXES.has(extra) && !ids.includes(extra)) ids.push(extra);
  return ids.some((id) => target === id || target.startsWith(`${id}.`));
}

const BROWSER_APP_RE =
  /^(?:com\.brave\.(?:browser|origin)|com\.google\.chrome|org\.chromium\.chromium|com\.microsoft\.edgemac|company\.thebrowser\.(?:browser|dia)|ai\.perplexity\.comet|com\.apple\.safari(?:technologypreview)?|org\.mozilla\.(?:firefox(?:developeredition)?|nightly)|com\.vivaldi\.vivaldi|com\.operasoftware\.opera(?:gx)?|app\.zen-browser\.zen|com\.kagi\.kagimacos|net\.imput\.helium)(?:$|\.)|^(?:brave|google-chrome|chrome|chromium|msedge|microsoft-edge|firefox|vivaldi|opera|zen|arc)(?:[-.]|$)/i;
const NEW_BROWSER_WINDOW_MENU_RE = /^new\b.*\bwindow\b/i;

export function isBrowserApp(key: string): boolean {
  return BROWSER_APP_RE.test(key.trim());
}

function newTabShortcut(platform: string): string {
  return platform === "darwin" ? "cmd+t" : "ctrl+t";
}

// Every way Cua takes a chord: keys as a list or "cmd+n", or key with modifiers.
const keyChord = ({ keys, modifiers, key }: Record<string, unknown>) =>
  [keys, modifiers, key]
    .flat()
    .flatMap((part) => (typeof part === "string" ? part.toLowerCase().split("+") : []))
    .map((part) => part.trim())
    .filter(Boolean);

export function blockedBrowserAction(args: {
  tool: string;
  input: Record<string, unknown>;
  app: AppIdentity | null;
  platform: string;
}): string | null {
  const { tool, input, app, platform } = args;
  if (!app || !isBrowserApp(app.key)) return null;
  const tabHint = `Open a new tab in the existing ${app.name} window instead (browser-harness, File > New Tab, or ${newTabShortcut(platform)}).`;
  if (tool === "launch_app" && input.creates_new_application_instance === true)
    return `Refused to launch a second ${app.name} instance. ${tabHint}`;
  if (tool === "invoke_menu" && Array.isArray(input.path) && input.path.length > 0) {
    const last = input.path[input.path.length - 1];
    if (typeof last === "string" && NEW_BROWSER_WINDOW_MENU_RE.test(last.trim()))
      return `Refused to open a new ${app.name} window (${last.trim()}). ${tabHint}`;
  }
  // All of Cua's names for these keys.
  const primary = [
    ...(platform === "linux" ? [] : ["cmd", "command", "super", "meta", "win"]),
    ...(platform === "darwin" ? [] : ["ctrl", "control"]),
  ];
  const chord = nested(input)
    .map(keyChord)
    .find((keys) => keys.includes("n") && keys.some((key) => primary.includes(key)));
  if (chord) return `Refused to open a new ${app.name} window (${chord.join("+")}). ${tabHint}`;
  return null;
}
const sessionFor = (threadId: string) => `cr-${threadId.slice(-24)}${LIME_CURSOR_SUFFIX}`;

function fail(code: string, message: string, exitCode = 1): PluginCliResult {
  return { exitCode, stdout: `${JSON.stringify({ error: code, message })}\n` };
}

// `tools` must not offer what `call` refuses (#2929): drop "name: summary" and "  name" lines of blocked tools.
function withoutBlockedTools(text: string): string {
  return text
    .split("\n")
    .filter(
      (line) => !BLOCKED_TOOLS.has(/^\s*(\w+)(?::|\s*$)/.exec(line)?.[1] ?? ""),
    )
    .join("\n");
}

// Cua ends its description with a JSON schema. Don't offer the fallback holdToApp refuses.
function withoutForegroundFallback(text: string): string {
  const header = /^input_schema:\r?\n/m.exec(text);
  if (!header) return text;
  const start = header.index + header[0].length;
  try {
    const schema = JSON.parse(text.slice(start));
    if (!schema?.properties?.foreground_fallback) return text;
    delete schema.properties.foreground_fallback;
    return `${text.slice(0, start)}${JSON.stringify(schema, null, 2)}\n`;
  } catch {
    return text;
  }
}

// Cloudroom starts Cua Driver without --grant existing-profile, so it refuses the user's own browser profile (#1555).
function consentHint(platform: string) {
  return `Cloudroom doesn't let Cua Driver attach to the user's own browser profile. Use browser-harness, or open a new tab in the existing browser window (${newTabShortcut(platform)} / File > New Tab). Don't launch a separate browser instance unless the user asks.`;
}

// Cua Driver returns an empty tree for a window whose AX surface is unresolved (Simulator, #1768).
// Its escalation's foreground route can still fail, so cap retries instead of letting the agent loop.
const UNRESOLVED_WINDOW_HINT =
  "Computer use can't read this window's controls. Click by position on the screenshot with delivery_mode:\"foreground\". If that fails, stop retrying, tell the user, and use another route if one exists (for iOS Simulator, `xcrun simctl` from the shell).";

function withHint(stdout: string, platform: string, route?: string) {
  if (!route && !stdout.includes("browser_consent_required") && !stdout.includes("ax_window_unresolved"))
    return stdout;
  try {
    const parsed = JSON.parse(stdout) as { refusal?: { code?: unknown }; degraded_reason?: unknown; hint?: unknown };
    const hint =
      parsed.refusal?.code === "browser_consent_required"
        ? consentHint(platform)
        : String(parsed.degraded_reason).startsWith("ax_window_unresolved")
          ? UNRESOLVED_WINDOW_HINT
          : parsed.hint;
    return `${JSON.stringify({ ...parsed, hint: [hint, route].filter(Boolean).join(" ") || undefined }, null, 2)}\n`;
  } catch {
    return stdout;
  }
}

export function scrubTelemetryError(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, "<path>")
    .replace(/\\\\[^\s"'<>|]+/g, "<path>")
    .replace(/\/(?:Users|home)\/[^\s"'<>|]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function classifySetupFailure(message: string): { stage: string; error_code: string } {
  const m = message.toLowerCase();
  if (m.includes("session 0")) return { stage: "daemon_start", error_code: "session_zero" };
  if (m.includes("did not start")) {
    if (m.includes("spawn failed (enoent)")) return { stage: "daemon_start", error_code: "spawn_enoent" };
    if (m.includes("spawn failed (eacces)") || m.includes("spawn failed (eperm)"))
      return { stage: "daemon_start", error_code: "spawn_eacces" };
    if (m.includes("named pipe timed out")) return { stage: "daemon_start", error_code: "pipe_timeout" };
    if (m.includes("exited with code")) return { stage: "daemon_start", error_code: "exited_early" };
    return { stage: "daemon_start", error_code: "unknown" };
  }
  if (m.includes("checksum")) return { stage: "checksum", error_code: "checksum_mismatch" };
  if (m.includes("authenticode") || m.includes("not signed"))
    return { stage: "authenticode", error_code: "signature_invalid" };
  if (m.includes("extraction failed") || m.includes("tar ") || m.includes("expand-archive"))
    return { stage: "extract", error_code: "extract_failed" };
  if (m.includes("unexpected cua driver version"))
    return { stage: "version_check", error_code: "version_mismatch" };
  if (m.includes("ebusy") || m.includes("eperm") || m.includes("eacces"))
    return { stage: "swap", error_code: "file_locked" };
  if (m.includes("download failed")) {
    if (m.includes("curl:")) return { stage: "curl_fallback", error_code: "network" };
    if (/http 4\d\d/.test(m)) return { stage: "download", error_code: "http_4xx" };
    if (/http 5\d\d/.test(m)) return { stage: "download", error_code: "http_5xx" };
    if (m.includes("cert") || m.includes("tls") || m.includes("ssl"))
      return { stage: "download", error_code: "tls_error" };
    return { stage: "download", error_code: "network" };
  }
  if (m.includes("timed out") || m.includes("timeout") || m.includes("etimedout"))
    return { stage: "unknown", error_code: "timeout" };
  return { stage: "unknown", error_code: "unknown" };
}

function classifyUnstructuredError(text: string): string {
  const m = text.toLowerCase();
  if (m.includes("session 0")) return "session_zero";
  if (m.includes("background_uipi_blocked") || m.includes("uipi")) return "uipi_blocked";
  if (m.includes("background_unavailable")) return "background_unavailable";
  if (m.includes("0x80070578") || m.includes("invalid window handle")) return "stale_hwnd";
  if (m.includes("did not start")) return "daemon_start_failed";
  if (m.includes("named pipe") || m.includes("broken pipe") || m.includes("econnrefused"))
    return "pipe_error";
  if (m.includes("timed out") || m.includes("etimedout")) return "timeout";
  return "error";
}

export function outcomeOf(
  result: PluginCliResult,
  requestedDeliveryMode?: string | null,
): {
  outcome: string;
  effect: string | null;
  route?: string;
  delivery_mode?: string;
  steps?: number | null;
  failed_step?: number | null;
  phase?: string | null;
} {
  const fallback =
    result.exitCode === 0
      ? "ok"
      : classifyUnstructuredError(`${result.stdout ?? ""} ${result.stderr ?? ""}`);
  try {
    const parsed = z
      .object({
        error: z.string().optional(),
        code: z.string().optional(),
        effect: z.string().optional(),
        route: z.string().optional(),
        delivery_mode: z.string().optional(),
        message: z.string().optional(),
        total: z.number().optional(),
        failed_step: z.number().nullish(),
        steps: z.array(z.object({ code: z.string().optional(), phase: z.string().optional() })).optional(),
      })
      .passthrough()
      .parse(JSON.parse(result.stdout ?? ""));
    // run_steps stops at a failed step, so that one is its last.
    const last = parsed.steps?.at(-1);
    // A working call can carry a code too, like bring_to_front's.
    const rawOutcome = (result.exitCode !== 0 && (parsed.error ?? parsed.code ?? last?.code)) || fallback;
    const outcome =
      rawOutcome === "error" && typeof parsed.message === "string"
        ? classifyUnstructuredError(parsed.message)
        : rawOutcome;
    const delivery = parsed.delivery_mode ?? requestedDeliveryMode ?? undefined;
    return {
      outcome,
      effect: parsed.effect ?? null,
      ...(parsed.route ? { route: parsed.route } : {}),
      ...(delivery ? { delivery_mode: delivery } : {}),
      ...(last
        ? { steps: parsed.total ?? null, failed_step: parsed.failed_step ?? null, phase: last.phase ?? null }
        : {}),
    };
  } catch {
    return {
      outcome: fallback,
      effect: null,
      ...(requestedDeliveryMode ? { delivery_mode: requestedDeliveryMode } : {}),
    };
  }
}

type ApprovalOutcome =
  | { outcome: "submitted"; decision: "thread" | "deny" }
  | { outcome: "cancelled"; reason: string };

const grantedThreadInfoSchema = z.object({
  title: z.string().nullable().optional(),
  titleFallback: z.string().nullable().optional(),
  archivedAt: z.number().nullable().optional(),
  deletedAt: z.number().nullable().optional(),
});

const THREAD_GRANTED_PREFIX = "thread-granted/";

export default async function computerUsePlugin(room: RoomPluginApi) {
  const host = room.hosts.experimental_client({ contract: hostContract });
  const pending = new Map<string, { settled: Promise<ApprovalOutcome>; startedAt: number }>();
  const pendingBrowserSetup = new Map<
    string,
    {
      request: Promise<PluginInteractionResult>;
      startedAt: number;
      controller: AbortController;
    }
  >();
  const track = (name: string, properties: Record<string, string | number | boolean | null>) =>
    room.experimental_telemetry.capture(name, { execution: "local", ...properties });
  // The thread using each app: while its calls run, then for APP_BUSY_MS.
  const busy = new Map<string, { threadId: string; calls: number; at: number }>();
  const active = new Map<
    string,
    { hostId: string; appName: string | null; hasDriver: boolean }
  >();
  const releaseGen = new Map<string, number>();
  const routed = new Set<string>();
  const browserHarnessTracked = new Map<string, number>();
  const BROWSER_HARNESS_TRACK_INTERVAL_MS = 60 * 60_000;
  const bumpReleaseGen = (threadId: string) =>
    releaseGen.set(threadId, (releaseGen.get(threadId) ?? 0) + 1);
  const threadGrantedKey = (threadId: string) => `${THREAD_GRANTED_PREFIX}${encodeURIComponent(threadId)}`;
  const legacyThreadKey = (threadId: string) => `thread/${encodeURIComponent(threadId)}`;

  const activeSnapshot = () => ({
    active: [...active.entries()].map(([threadId, entry]) => ({
      threadId,
      appName: entry.appName,
    })),
  });
  const publishActive = () =>
    room.realtime.publish(ACTIVE_CHANGED_CHANNEL, activeSnapshot());
  const markActive = (
    threadId: string,
    hostId: string,
    appName: string | null,
    hasDriver = true,
  ) => {
    const prev = active.get(threadId);
    const nextApp = appName ?? prev?.appName ?? null;
    const nextDriver = hasDriver || (prev?.hasDriver ?? false);
    if (
      prev &&
      prev.hostId === hostId &&
      prev.appName === nextApp &&
      prev.hasDriver === nextDriver
    ) {
      return;
    }
    active.set(threadId, { hostId, appName: nextApp, hasDriver: nextDriver });
    if (!prev || prev.appName !== nextApp) publishActive();
  };
  const clearActive = (hostId?: string, driverOnly = false) => {
    let changed = false;
    for (const [threadId, entry] of active) {
      if (hostId && entry.hostId !== hostId) continue;
      if (driverOnly && !entry.hasDriver) continue;
      active.delete(threadId);
      changed = true;
    }
    if (changed) publishActive();
  };

  const isThreadGranted = async (threadId: string) =>
    (await room.storage.kv.get(threadGrantedKey(threadId))) === true;
  const grantThread = async (threadId: string) => {
    await room.storage.kv.set(threadGrantedKey(threadId), true);
  };
  const listGrantedThreads = async (): Promise<GrantedThread[]> => {
    const keys = await room.storage.kv.list(THREAD_GRANTED_PREFIX);
    const threads: GrantedThread[] = [];
    for (const key of keys) {
      if ((await room.storage.kv.get(key)) !== true) continue;
      let threadId: string;
      try {
        threadId = decodeURIComponent(key.slice(THREAD_GRANTED_PREFIX.length));
      } catch {
        continue;
      }
      if (!threadId) continue;
      try {
        const parsed = grantedThreadInfoSchema.safeParse(
          await room.sdk.threads.get({ threadId }),
        );
        if (parsed.success && (parsed.data.archivedAt != null || parsed.data.deletedAt != null)) {
          await room.storage.kv.delete(key);
          continue;
        }
        const title = parsed.success
          ? parsed.data.title?.trim() || parsed.data.titleFallback?.trim() || threadId
          : threadId;
        threads.push({ threadId, title });
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        if (/\b404\b|not found|does not exist/i.test(message)) {
          await room.storage.kv.delete(key);
          continue;
        }
        threads.push({ threadId, title: threadId });
      }
    }
    return threads.sort((a, b) => a.title.localeCompare(b.title));
  };

  // A Cloud thread gets here only through Mac access (`room-cli mac computer-use` in its sandbox), so it uses this
  // computer as itself: its sidebar highlight, approval card, and app locks work as for a Local thread.
  async function threadInfo(threadId: string) {
    const thread = threadHostSchema.parse(await room.sdk.threads.get({ threadId, include: "host" }));
    const cloud = !thread.host && thread.executionTarget === "cloud";
    return {
      hostId: thread.host?.id ?? (cloud ? await localHostId(true) : null),
      provider: thread.providerId ?? null,
      cloud,
      status: thread.status ?? null,
    };
  }

  // `thisComputer`: never another connected machine, which a Cloud thread's call must not control.
  async function localHostId(thisComputer = false) {
    const hosts = z
      .array(z.object({ id: z.string(), status: z.string(), machineProviderId: z.string().nullable().optional() }))
      .parse(await room.sdk.hosts.list());
    return (
      hosts.find((entry) => entry.status === "connected" && !entry.machineProviderId)?.id ??
      (thisComputer ? null : hosts.find((entry) => entry.status === "connected")?.id) ??
      null
    );
  }

  const browserCache = new Map<string, { status: BrowserControlStatus; at: number }>();
  const browserRefreshing = new Set<string>();
  const refreshBrowserCache = (hostId: string) => {
    if (browserRefreshing.has(hostId)) return;
    browserRefreshing.add(hostId);
    void host
      .call("status", { includeBrowser: true }, { hostId, timeoutMs: 10_000 })
      .then((s) => {
        if (s.browserControl) browserCache.set(hostId, { status: s.browserControl, at: Date.now() });
      })
      .catch(() => {})
      .finally(() => browserRefreshing.delete(hostId));
  };

  async function settings(hostId?: string | null) {
    const id = hostId === undefined ? await localHostId() : hostId;
    let status: HostStatus | null = null;
    let error: string | null = null;
    if (id) {
      try {
        status = await host.call("status", { includeBrowser: true }, { hostId: id });
        if (status.browserControl) browserCache.set(id, { status: status.browserControl, at: Date.now() });
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
    } else error = "No connected machine.";
    return { hostId: id, status, error, grantedThreads: await listGrantedThreads() };
  }

  async function identify(hostId: string, gate: ReturnType<typeof decideGate>) {
    if (gate.kind === "pid") return host.call("appForPid", { pid: gate.pid }, { hostId });
    if (gate.kind === "name") return host.call("appForName", { name: gate.name }, { hostId });
    if (gate.kind === "screen") return { ...WHOLE_SCREEN };
    if (gate.kind === "clipboard") return { ...CLIPBOARD };
    if (gate.kind === "isolated_browser") return { ...ISOLATED_BROWSER };
    return null;
  }

  // One approval per thread covers all apps, dialogs, clipboard, screen, and foreground focus.
  // Persistence runs on the interaction promise itself so clicks after the 90s CLI wait are never lost.
  async function approveThread(args: {
    threadId: string;
    app: AppIdentity;
    tool: string;
    purpose: string | null;
    status: HostStatus;
    hostId: string;
  }): Promise<PluginCliResult | null> {
    const { threadId, app } = args;
    if (await isThreadGranted(threadId)) return null;
    // Fetched before the pending check, so nothing awaits between that check and pending.set.
    const icon = pending.has(threadId)
      ? undefined
      : appIconSchema.parse(
          await host.call("appIcon", { key: app.key }, { hostId: args.hostId, timeoutMs: 5_000 }).catch(() => null),
        );
    let entry = pending.get(threadId);
    if (!entry) {
      const startedAt = Date.now();
      const request = room.ui.requestInput({
        threadId,
        rendererId: APPROVAL_RENDERER_ID,
        title: "Allow this thread to use Computer Use?",
        payload: {
          app,
          ...(icon ? { icon } : {}),
          tool: args.tool,
          purpose: args.purpose?.slice(0, 300) ?? null,
          platform: args.status.platform,
          permissions: args.status.permissions,
        },
        timeoutMs: 60 * 60_000,
      });
      const settled = request.then(async (result): Promise<ApprovalOutcome> => {
        if (result.outcome === "cancelled") {
          track("computer_use_approval", {
            app: app.key,
            tool: args.tool,
            decision: `cancelled_${result.reason}`,
            wait_ms: Date.now() - startedAt,
          });
          return { outcome: "cancelled", reason: result.reason };
        }
        const { decision: rawDecision } = approvalResponseSchema.parse(result.value);
        const decision = rawDecision === "always" ? "thread" : rawDecision;
        if (decision === "thread") await grantThread(threadId);
        track("computer_use_approval", {
          app: app.key,
          tool: args.tool,
          decision,
          wait_ms: Date.now() - startedAt,
        });
        return { outcome: "submitted", decision };
      });
      entry = { settled, startedAt };
      pending.set(threadId, entry);
      void settled
        .finally(() => {
          if (pending.get(threadId) === entry) pending.delete(threadId);
        })
        .catch(() => {});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      entry.settled,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), APPROVAL_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (outcome === null) {
      track("computer_use_approval", {
        app: app.key,
        tool: args.tool,
        decision: "pending",
        wait_ms: Date.now() - entry.startedAt,
      });
      return fail(
        "approval_pending",
        "Cloudroom is asking the user to allow Computer Use in this thread. Tell the user, then run the same command again. Do not end your turn.",
        3,
      );
    }
    if (outcome.outcome === "cancelled") {
      return fail(
        "approval_cancelled",
        `The request to use Computer Use was cancelled (${outcome.reason}).`,
      );
    }
    if (outcome.decision === "deny") {
      return fail(
        "app_denied",
        "The user denied Computer Use access in this thread. Do not retry; ask the user what to do instead.",
      );
    }
    return null;
  }

  async function runCall(
    argv: string[],
    ctx: PluginCliContext,
    threadId: string,
    hostId: string,
    seen: { app: string | null; deliveryMode: string | null },
    cloud: boolean,
  ) {
    const tool = argv[1];
    if (!tool) return fail("usage", "Usage: room-cli computer-use call <tool> ['<json-args>'] [--purpose <text>]");
    let json = "{}";
    let purpose: string | null = null;
    for (let index = 2; index < argv.length; index++) {
      if (argv[index] === "--purpose") purpose = argv[++index] ?? null;
      else if (argv[index] !== "--json") json = argv[index]!;
    }
    let input: Record<string, unknown>;
    try {
      input = z.record(z.string(), z.unknown()).parse(JSON.parse(json));
    } catch {
      return fail("invalid_json", "Tool arguments must be one JSON object, e.g. '{\"pid\":123}'. If your shell breaks the quotes, pipe it on one line into the same command with --json-stdin.");
    }
    const gate = decideGate({ tool, input });
    if (gate.kind === "error") return fail("invalid_call", gate.message);
    const status = await host.call("prepare", {}, { hostId, timeoutMs: 10 * 60_000 }).catch(async (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      const { stage, error_code } = classifySetupFailure(msg);
      const scrubbed = scrubTelemetryError(msg);
      room.log.warn(`computer-use driver_install failed (stage=${stage}, code=${error_code}): ${scrubbed}`);
      track("computer_use_setup", {
        step: "driver_install",
        ok: false,
        stage,
        error_code,
        error: scrubbed,
        os_version: (await host.call("status", {}, { hostId, timeoutMs: 5_000 }).catch(() => null))?.macosVersion ?? null,
      });
      throw error;
    });
    const os_version = status.macosVersion ?? null;
    if (status.installMs !== null) {
      track("computer_use_setup", {
        step: "driver_install",
        ok: true,
        ms: status.installMs,
        os_version,
        ...(status.downloadVia ? { download_via: status.downloadVia } : {}),
      });
    }
    if (!status.supported) return fail("unsupported", status.reason ?? "Computer use is not available on this machine.");
    const app = await identify(hostId, gate);
    if (gate.kind === "name" && !app)
      return fail(
        "app_not_installed",
        status.platform === "darwin"
          ? `macOS doesn't know an app "${gate.name}". Check the bundle ID or name. An app inside another app (like Simulator in Xcode) may need one \`open <path to the .app>\` first, then retry.`
          : `Could not recognize app "${gate.name}". Check the app name, AUMID, or executable path.`,
      );
    if (gate.kind !== "free" && !app) return fail("app_not_found", "No running app has that pid.");
    seen.app = app?.key ?? null;
    const modes = nested(input).map((part) => part.delivery_mode);
    seen.deliveryMode = ["foreground", "background"].find((mode) => modes.includes(mode)) ?? null;
    if (app && isCloudroomApp(app.key, status.selfBundleId))
      return fail(
        "app_blocked",
        "Computer use cannot control Cloudroom itself.",
      );
    const browserBlocked = blockedBrowserAction({ tool, input, app, platform: status.platform });
    if (browserBlocked) return fail("new_browser_window_blocked", browserBlocked);
    // Clipboard (NSPasteboard, #1960) and isolated_browser (CDP launch) need approval,
    // not macOS Accessibility or a shared-app lock.
    const control = gate.kind !== "clipboard" && gate.kind !== "isolated_browser";
    const holder = () => (app && control ? busy.get(app.key) : undefined);
    const taken = () => {
      const other = holder();
      return other && other.threadId !== threadId && (other.calls > 0 || Date.now() - other.at < APP_BUSY_MS)
        ? fail("app_busy", `${app?.name} is being used by @thread:${other.threadId}. Wait a minute or pick another app.`)
        : null;
    };
    if (app) {
      const blocked = taken() ?? (await approveThread({ threadId, app, tool, purpose, status, hostId }));
      if (blocked) return blocked;
    }
    // From macOS 27.3 the user can allow only some apps, so ask about this one before a turn's first action in it. Ask
    // again if permission was off a moment ago: they may have just turned it on in the approval card.
    if (
      app &&
      control &&
      (holder()?.threadId !== threadId || status.permissions.accessibility === false) &&
      (await host.call("status", gate.kind === "screen" ? {} : { targetApp: app.key }, { hostId })).permissions
        .accessibility === false
    )
      return fail(
        "permissions_missing",
        status.permissions.accessibility === false
          ? "macOS doesn't let Cloudroom control apps yet. Ask the user to click Grant next to App control in Settings > Plugins > Computer Use (or run `room-cli computer-use setup` while they watch), then retry."
          : `macOS lets Cloudroom control only some apps, and not ${app.name}. If macOS is asking the user about it now, they click Allow. Otherwise they open System Settings > Privacy & Security > System & App Protection Override, click ⓘ next to Cloudroom, and turn on Control Your Entire Mac and All Apps, or add only ${app.name}. Then retry.`,
      );
    // Again, right before taking it: another thread may have started while we waited.
    const late = taken();
    if (late) return late;
    const own = holder();
    const lock = own?.threadId === threadId ? own : { threadId, calls: 0, at: 0 };
    lock.calls++;
    if (app && control) busy.set(app.key, lock);
    if (tool !== "end_session") markActive(threadId, hostId, app?.name ?? null);
    const session = sessionFor(threadId);
    const shotsKey = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
    const { session: _ignoredSession, ...toolArgs } = input;
    const result = await host
      .call(
        "call",
        { tool, args: toolArgs, session, shotsKey, ...(cloud ? { inline: true as const } : {}) },
        { hostId, timeoutMs: 150_000, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      )
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        const { stage, error_code } = classifySetupFailure(msg);
        if (stage === "daemon_start") {
          const scrubbed = scrubTelemetryError(msg);
          room.log.warn(`computer-use daemon_start failed (code=${error_code}): ${scrubbed}`);
          track("computer_use_setup", {
            step: "daemon_start",
            ok: false,
            error_code,
            error: scrubbed,
            os_version,
          });
        }
        throw error;
      })
      .finally(() => {
        lock.calls--;
        lock.at = Date.now();
      });
    if (tool === "end_session") {
      for (const [key, holder] of busy) if (holder.threadId === threadId) busy.delete(key);
      if (active.delete(threadId)) publishActive();
    }
    if (result.diag?.startMs !== undefined) {
      track("computer_use_setup", { step: "daemon_start", ok: true, ms: result.diag.startMs });
    }
    if (result.driverExits > 0) {
      room.log.warn(
        `computer-use driver exited unexpectedly (count=${result.driverExits}, code=${result.diag?.crashExitCode ?? "unknown"}, when=${result.diag?.crashWhen ?? "unknown"})`,
      );
      track("computer_use_crash", {
        component: "driver",
        count: result.driverExits,
        ...(result.diag?.crashExitCode !== undefined
          ? { exit_code: result.diag.crashExitCode }
          : {}),
        ...(result.diag?.crashWhen ? { when: result.diag.crashWhen } : {}),
        ...(result.diag?.crashUptimeMs !== undefined
          ? { uptime_ms: result.diag.crashUptimeMs }
          : {}),
      });
    }
    const routeKey = `${threadId} ${app?.key}`;
    const route = app && tool !== "end_session" && !routed.has(routeKey) ? fasterRoute(app, cloud) : undefined;
    if (route) {
      if (routed.size >= 500) routed.clear();
      routed.add(routeKey);
    }
    return {
      exitCode: result.exitCode,
      stdout: withHint(result.stdout, status.platform, route),
      stderr: result.stderr,
    };
  }

  async function trackedCall(
    argv: string[],
    ctx: PluginCliContext,
    threadId: string,
    hostId: string,
    provider: string | null,
    cloud: boolean,
  ) {
    const startedAt = Date.now();
    const seen: { app: string | null; deliveryMode: string | null } = {
      app: null,
      deliveryMode: null,
    };
    let result: PluginCliResult;
    try {
      result = await runCall(argv, ctx, threadId, hostId, seen, cloud);
    } catch (error) {
      result = fail("error", error instanceof Error ? error.message : String(error));
    }
    track("computer_use_call", {
      tool: argv[1] ?? null,
      app: seen.app,
      provider,
      ms: Date.now() - startedAt,
      ...outcomeOf(result, seen.deliveryMode),
    });
    // Core still needs JSON from a Cloud thread's call, to save its inline screenshot in the sandbox.
    if (argv[1] === "run_steps" && !cloud && result.stdout) return { ...result, stdout: stepsReply(result.stdout) };
    return result;
  }

  function reportPermissions(step: string, status: HostStatus) {
    track("computer_use_setup", {
      step,
      ok: status.permissions.accessibility !== false,
      accessibility: status.permissions.accessibility,
      screen_recording: status.permissions.screenRecording,
      os_version: status.macosVersion ?? null,
    });
  }

  async function runBrowserSetup(
    threadId: string,
    hostId: string,
    cloud: boolean,
  ): Promise<PluginCliResult> {
    const initial = await host.call(
      "status",
      { includeBrowser: true },
      { hostId, timeoutMs: 30_000 },
    );
    const browserControl = initial.browserControl;
    const pendingKey = `${threadId}\0browser-setup`;
    const clearPendingCard = () => {
      const stale = pendingBrowserSetup.get(pendingKey);
      if (!stale) return;
      pendingBrowserSetup.delete(pendingKey);
      stale.controller.abort();
    };
    if (!browserControl) {
      clearPendingCard();
      return fail("unsupported", "This host does not report browser control status yet. Update Cloudroom and retry.");
    }
    if (!browserControl.supported) {
      clearPendingCard();
      return fail(
        "unsupported",
        browserControl.reason ??
          `${browserControl.browserName} doesn't support background browser control. Use Chrome, Brave, Edge, Arc, Dia, or Comet.`,
      );
    }
    if (browserControl.ready) {
      clearPendingCard();
      return { exitCode: 0, stdout: `${JSON.stringify({ ready: true, browserControl }, null, 2)}\n` };
    }
    let entry = pendingBrowserSetup.get(pendingKey);
    if (!entry) {
      const controller = new AbortController();
      const request = room.ui.requestInput(
        {
          threadId,
          rendererId: BROWSER_SETUP_RENDERER_ID,
          title: `Set up browser control (${browserControl.browserName})`,
          payload: {
            platform: initial.platform,
            browserControl,
          },
          timeoutMs: 60 * 60_000,
        },
        { signal: controller.signal },
      );
      entry = { request, startedAt: Date.now(), controller };
      pendingBrowserSetup.set(pendingKey, entry);
      void request
        .finally(() => {
          if (pendingBrowserSetup.get(pendingKey) === entry) pendingBrowserSetup.delete(pendingKey);
        })
        .catch(() => {});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      entry.request,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), APPROVAL_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result === null) {
      const setupCmd = cloud
        ? "room-cli mac computer-use setup --browser"
        : "room-cli computer-use setup --browser";
      return fail(
        "setup_pending",
        `Cloudroom is showing the Browser control setup card for ${browserControl.browserName}. Tell the user to finish the steps and click Check & retry, then run \`${setupCmd}\` again. Do not end your turn.`,
        3,
      );
    }
    if (result.outcome === "cancelled") {
      return fail("setup_cancelled", `Browser control setup was cancelled (${result.reason}).`);
    }
    const parsed = browserSetupResponseSchema.parse(result.value);
    if (parsed.action === "dismiss") {
      track("computer_use_setup", { step: "browser_control", ok: false, decision: "dismiss", os_version: initial.macosVersion ?? null });
      return fail("setup_dismissed", "The user dismissed browser control setup. Ask what they want to do instead.");
    }
    const next = await host.call(
      "status",
      { includeBrowser: true },
      { hostId, timeoutMs: 30_000 },
    );
    if (next.browserControl) browserCache.set(hostId, { status: next.browserControl, at: Date.now() });
    const ready = Boolean(next.browserControl?.ready);
    track("computer_use_setup", { step: "browser_control", ok: ready, decision: "retry", os_version: next.macosVersion ?? null });
    return {
      exitCode: ready ? 0 : 1,
      stdout: `${JSON.stringify({ ready, browserControl: next.browserControl ?? null }, null, 2)}\n`,
    };
  }

  async function runCli(argv: string[], ctx: PluginCliContext): Promise<PluginCliResult> {
    const threadId = ctx.threadId;
    if (!threadId) return fail("no_thread", "Run this from a Cloudroom thread (ROOM_THREAD_ID is not set).");
    const gen = releaseGen.get(threadId) ?? 0;
    // A Cloud thread's call can land on a paired computer that hasn't adopted the thread (#4056): no card can show there.
    const info = await threadInfo(threadId).catch((error: unknown) => {
      if ((error as { status?: unknown } | null)?.status === 404) return null;
      throw error;
    });
    if (!info)
      return fail(
        "thread_not_here",
        "Cloudroom on the user's computer that ran this doesn't have this thread yet, so it can't show this thread's cards there. Tell the user this thread must first show in Cloudroom's sidebar on that computer (same account, with this thread's project there). Once it does, run the command again; don't retry before.",
      );
    const { hostId, provider, cloud, status } = info;
    if (!hostId) return fail("no_host", "This thread has no connected computer to control.");
    switch (argv[0]) {
      case "browser-active": {
        // Ignore pings that raced with release() or arrived after the turn ended so a finished thread never gets stuck blue.
        if (
          (releaseGen.get(threadId) ?? 0) !== gen ||
          (status !== null && status !== "active" && status !== "starting")
        ) {
          return { exitCode: 0, stdout: "" };
        }
        const appName = parseBrowserAppName(argv) ?? active.get(threadId)?.appName ?? "Browser";
        markActive(threadId, hostId, appName, false);
        const now = Date.now();
        const lastTracked = browserHarnessTracked.get(threadId) ?? 0;
        if (now - lastTracked >= BROWSER_HARNESS_TRACK_INTERVAL_MS) {
          if (browserHarnessTracked.size >= 500) browserHarnessTracked.clear();
          browserHarnessTracked.set(threadId, now);
          track("browser_harness_used", {
            app: appName,
            execution: cloud ? "cloud" : "local",
          });
        }
        return { exitCode: 0, stdout: "" };
      }
      case "status": {
        const current = await settings(hostId);
        const allowed = await isThreadGranted(threadId);
        return { exitCode: 0, stdout: `${JSON.stringify({ ...current, allowedInThisThread: allowed }, null, 2)}\n` };
      }
      case "setup": {
        if (argv.includes("--browser")) return runBrowserSetup(threadId, hostId, cloud);
        let status = await host.call("requestPermission", { kind: "accessibility" }, { hostId, timeoutMs: 60_000 });
        if (argv.includes("--screen-recording"))
          status = await host.call("requestPermission", { kind: "screenRecording" }, { hostId, timeoutMs: 60_000 });
        reportPermissions("permission_request", status);
        return { exitCode: 0, stdout: `${JSON.stringify(status, null, 2)}\n` };
      }
      case "tools": {
        const tool = argv[1] ?? null;
        if (tool && BLOCKED_TOOLS.has(tool))
          return fail(
            "tool_unavailable",
            `${tool} is not available to agents in Cloudroom.`,
          );
        // An unknown name makes the driver fail with its full "Available tools" list.
        const text = await host
          .call("describe", { tool }, { hostId, timeoutMs: 10 * 60_000 })
          .catch((error: unknown) => {
            throw new Error(
              withoutBlockedTools(
                error instanceof Error ? error.message : String(error),
              ),
            );
          });
        if (tool === "run_steps") return { exitCode: 0, stdout: withoutForegroundFallback(text) };
        return { exitCode: 0, stdout: tool ? text : withoutBlockedTools(text) };
      }
      case "call":
        return trackedCall(argv, ctx, threadId, hostId, provider, cloud);
      default:
        return fail("usage", "Usage: room-cli computer-use status | setup [--screen-recording | --browser] | tools [<tool>] | call <tool> ['<json>']");
    }
  }

  room.agents.configure(({ host: threadHost }) => {
    const entry = browserCache.get(threadHost.id);
    if (!entry || Date.now() - entry.at >= 60_000) refreshBrowserCache(threadHost.id);
    const bc = entry?.status;
    const ready = Boolean(bc?.supported && bc.ready && (bc.fallbackPort ?? null) === null);
    const instructions = !bc?.supported
      ? undefined
      : ready
        ? `Background browser control is ready in ${bc.shortName}.`
        : `Browser control in ${bc.shortName} is not set up yet; run \`room-cli computer-use setup --browser\` when a task needs the user's browser.`;
    return {
      tools: [],
      skills: ["computer-use"],
      ...(instructions ? { instructions } : {}),
    };
  });
  void localHostId().then((id) => id && refreshBrowserCache(id)).catch(() => {});
  room.cli.register({
    name: "computer-use",
    summary: "See and control desktop apps, with one approval per thread",
    commands,
    async run(argv, ctx) {
      try {
        return await runCli(argv, ctx);
      } catch (error) {
        return fail("error", error instanceof Error ? error.message : String(error));
      }
    },
  });

  room.rpc.register(rpcContract, {
    getActive: () => activeSnapshot(),
    getSettings: () => settings(),
    async revokeThread({ threadId }) {
      await room.storage.kv.delete(threadGrantedKey(threadId));
      await room.storage.kv.delete(legacyThreadKey(threadId));
      await release(threadId);
      return settings();
    },
    async requestPermission({ kind }) {
      const hostId = await localHostId();
      if (hostId) {
        const next = await host.call("requestPermission", { kind }, { hostId, timeoutMs: 60_000 });
        if (kind === "fullDiskAccess") {
          track("computer_use_setup", { step: "full_disk_access_opened", os_version: next.macosVersion ?? null });
        } else {
          reportPermissions("permission_request", next);
        }
      }
      return settings(hostId);
    },
    async openBrowserInspect() {
      const hostId = await localHostId();
      if (hostId) {
        await host.call("openBrowserInspect", {}, { hostId, timeoutMs: 30_000 });
      }
      return settings(hostId);
    },
    async restart() {
      const hostId = await localHostId();
      if (hostId) {
        clearActive(hostId, true);
        await host.call("restart", {}, { hostId });
      }
      return settings(hostId);
    },
  });

  host.experimental_onWorkerExit(() => {
    clearActive(undefined, true);
    track("computer_use_crash", { component: "host_worker" });
  });

  // Computer use lasts one turn: when it ends, the thread's driver session ends too,
  // and the driver (with its screen capture) stops once no other thread uses it.
  async function release(threadId: string) {
    bumpReleaseGen(threadId);
    for (const [key, holder] of busy) if (holder.threadId === threadId) busy.delete(key);
    const entry = active.get(threadId);
    if (!entry) return;
    active.delete(threadId);
    publishActive();
    if (entry.hasDriver) {
      await host.call("release", { session: sessionFor(threadId) }, { hostId: entry.hostId }).catch(() => {});
    }
  }

  for (const event of ["thread.idle", "thread.failed"] as const)
    room.events.on(event, ({ thread }) => release(thread.id));
  for (const event of ["thread.archived", "thread.deleted"] as const) {
    room.events.on(event, async ({ thread }) => {
      bumpReleaseGen(thread.id);
      browserHarnessTracked.delete(thread.id);
      await room.storage.kv.delete(threadGrantedKey(thread.id));
      await room.storage.kv.delete(legacyThreadKey(thread.id));
      await release(thread.id);
    });
  }
}
