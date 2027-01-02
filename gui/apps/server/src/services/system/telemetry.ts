import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CustomProviderModel } from "@cloudroom/config/app-managed-config";
import { DEFAULTS } from "@cloudroom/config/defaults";
import { getInstalledPlugin, type DbConnection } from "@cloudroom/db";
import { isPublicModel } from "@cloudroom/domain";
import type { DownloadableLocalEngineId } from "@cloudroom/process-utils/local-models";
import type { PiSetupEvent, SystemProviderState } from "@cloudroom/server-contract";
import { readOrCreateSecretFile } from "@cloudroom/secret-storage";
import type { AppSurface, RequestAppSurface } from "@cloudroom/config/app-surface";
import type { ServerLogger } from "../../types.js";
import { isPublicPlugin } from "../plugins/plugin-registration.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import { createConnectedAgents, PRIVATE_AGENT, type AgentsSnapshot } from "./connected-agents.js";
import turnOrigins from "./turn-origins.json" with { type: "json" };
import { modelName } from "./usage-analytics.js";

export const TELEMETRY_ID_FILE_NAME = "telemetry-id";
const UNSENT_FILE_NAME = "telemetry-unsent.json";
/** Events wait in memory and reach our own server through the website in batches (ADR 20261102-201050). */
const BATCH_SIZE = 100, MAX_QUEUED = 1_000, FIRST_FLUSH_MS = 10_000, FLUSH_MS = 60_000, FEATURE_FLUSH_MS = 60 * 60_000;

const telemetryAppSurfaceStorage = new AsyncLocalStorage<RequestAppSurface>();

// The app records its best estimate. Reports reapply the latest rules to the original codes.
function turnOrigin(properties: Record<string, unknown>): string {
  for (const [field, groups] of Object.entries(turnOrigins)) {
    const code = String(properties[field] ?? "");
    for (const [origin, codes] of Object.entries(groups)) {
      if (origin !== "unknown" && codes.includes(code)) return origin;
    }
  }
  return "unknown";
}

/** Where a thread runs: on this computer, in its own cloud sandbox, or on the older shared cloud VM. */
export type TelemetryExecution = "local" | "cloud_sandbox" | "cloud_vm";

/** The desktop app's first-run setup funnel: which step people see, act on, finish, skip, or leave. */
export const SETUP_STEPS = ["account", "agent", "github", "project", "first_agent"] as const;
export const SETUP_ACTIONS = ["viewed", "started", "done", "skipped", "closed", "detected", "waitlist"] as const;
export const SETUP_AGENTS = ["pi", "opencode", "cursor", "hermes", "grok", "devin", "droid", "kimi", "antigravity", "fx", "openclaw", "agent-zero", "omp", "a0lite"] as const;
export const SETUP_DETAILS = ["github", "gitlab", "google", "email", "claude", "codex", "both", "none", "existing", "found", "folder", "recent_folder", "bb_import", "chat_import", "auto", "manual", "repos", "mac", "cloudroom", "cloud", "local", "blocked", "cancelled", "failed", ...SETUP_AGENTS] as const;

export type TelemetryValue = string | number | boolean | null;

export type TelemetryEvent =
  | { name: "app_started"; properties?: { update_needs_password: boolean } }
  /** Onboarding telemetry (ADR 0198); built in services/cloudroom/setup-telemetry.ts. */
  | { name: "setup_snapshot" | "agent_connect" | "cli_install" | "desktop_sign_in" | "account_sign_in_failed" | "update_install" | "update_ready" | "app_crash" | "windows_install" | "malware_found"; properties: Record<string, TelemetryValue> }
  | {
      name: "thread_created";
      properties: {
        execution: TelemetryExecution;
        is_child_thread: boolean;
        provider: string;
        /** An imported chat's first message: its agent starts now, not at import. */
        imported?: true;
      };
    }
  /** A thread moved to another harness or model in place (ADR 0211), or switched models in a Cloud session. */
  | {
      name: "harness_switched";
      properties: {
        execution: TelemetryExecution;
        from: string;
        to: string;
        resend: boolean;
        outcome: "ok" | "failed";
        in_session?: boolean;
        step?: string | null;
        code?: string | null;
        ms?: number;
        error_message?: string | null;
      };
    }
  /** A thread moved between Local and Cloud. */
  | {
      name: "teleport";
      properties: {
        direction: "to_local" | "to_cloud";
        provider: string;
        outcome: "ok" | "failed" | "cancelled";
        step?: string | null;
        code?: string | null;
        ms?: number;
        conflicts?: number;
        error_message?: string | null;
      };
    }
  | {
      name: "user_message_sent";
      properties: {
        execution: TelemetryExecution;
        is_child_thread: boolean;
        message_source: "queued_message" | "thread_create" | "thread_send";
        provider: string;
        model?: string | null;
        reasoning_level?: string | null;
        service_tier?: string | null;
        permission_mode?: string | null;
        started_by?: "person" | "script" | "agent" | "system";
        /** A message the user typed in the first agent's thread (services/system/first-agent.ts). */
        first_agent?: true;
      };
    }
  | {
      name: "first_response";
      properties: {
        /** The first agent's reply. */
        first_agent?: true;
        execution: TelemetryExecution;
        is_child_thread: boolean;
        message_source: "queued_message" | "thread_create" | "thread_send";
        ms: number;
        provider: string;
        sandbox_woke: boolean | null;
        startup_source?: string | null;
        sandbox_start_ms?: number | null;
        model?: string | null;
        reasoning_level?: string | null;
        service_tier?: string | null;
        harness_version?: string | null;
        /** Local threads: the environment provider, like `git-worktree` for Local Worktree. */
        environment_provider?: string | null;
        /** How long the provider took to create the workspace, on the message whose send created it. */
        workspace_create_ms?: number | null;
        seconds_since_first_launch?: number;
      };
    }
  | {
      name: "provider_auth_failed";
      properties: {
        execution: TelemetryExecution;
        provider: string;
        provider_code: string | null;
        running_threads: number;
      };
    }
  | {
      name: "setup_step";
      properties: {
        step: (typeof SETUP_STEPS)[number];
        action: (typeof SETUP_ACTIONS)[number];
        detail: (typeof SETUP_DETAILS)[number] | null;
        agents?: string;
        seconds_since_first_launch?: number;
        copy_logins?: boolean | null;
        mac_access?: string | null;
      };
    }
  | { name: "pi_setup"; properties: PiSetupEvent }
  | { name: "settings_search_no_results"; properties: { query: string } }
  | { name: "bug_report_clicked" }
  /** Thread share links (docs/scopes/thread-share-links.md#tracking). `share_id` is a hash of the link's token, never
   *  the token, and null while the thread has no link. */
  | { name: "share"; properties: { action: ShareAction; share_id: string | null; provider?: string; execution?: TelemetryExecution } }
  | {
      name: "plugin_installed";
      properties: {
        plugin_id: string | null;
        provenance: "builtin" | "catalog" | "direct";
        marketplace: string | null;
        source_kind: "builtin" | "git" | "npm" | "path";
      };
    }
  /** Plugin use counts and which plugins are on; built in services/plugins/plugin-usage-telemetry.ts. */
  | { name: "plugin_usage"; properties: { plugin_id: string; tool: number; cli: number; mention: number; ui: number } }
  | { name: "plugins_snapshot"; properties: { enabled: string; disabled: string } }
  /** Local threads' tokens per UTC `day`, agent and model; built in token-telemetry.ts. `input` excludes cache reads. */
  | {
      name: "token_usage";
      properties: { day: string; provider: string; model: string; is_child_thread: boolean; input: number; cached: number; cache_write: number; output: number; turns: number };
    }
  /** Skills run and agents started on this computer per finished UTC `day`; built in skill-telemetry.ts. */
  | { name: "skill_usage"; properties: { day: string; skill_runs: number; threads: number } }
  /** Local and Cloud agent turn duration (seconds) per UTC `day`; built in agent-hours-telemetry.ts. */
  | { name: "agent_hours"; properties: { day: string; local_s: number; cloud_s: number } }
  /** The UTC `day`'s active minutes in the app so far; sent from services/cloudroom/time-in-app.ts. */
  | { name: "app_time"; properties: { day: string; minutes: number } }
  /** Agents connected on this computer and in Cloud; built in connected-agents.ts. */
  | { name: "agents_snapshot"; properties: AgentsSnapshot }
  | {
      /** A sent message that got no reply and no error (first-response-telemetry.ts). */
      name: "turn_silent";
      properties: {
        /** `no_reply`: no output 10 minutes after the send. `empty`: the turn ended as completed with no output. */
        reason: "no_reply" | "empty"; ms: number; execution: TelemetryExecution; is_child_thread: boolean;
        message_source: "queued_message" | "thread_create" | "thread_send"; provider: string; model: string | null;
        /** The thread's status at that moment, and whether the agent started a turn for the message. */
        thread_status: string; turn_started: boolean;
        started_by?: string; first_agent?: true;
      };
    }
  | {
      name: "turn_failed";
      properties: {
        /** The provider's category, else Cloud's, else our own code (`host-disconnected`, `rpc-timeout`), else `unknown`. */
        execution: TelemetryExecution; is_child_thread: boolean; provider: string; error_category: string; error_message: string | null; first_agent?: true;
        /** The provider's HTTP status and code, when it gave them. */
        http_status?: number; provider_code?: string;
        failure_stage?: "before_accept" | "before_output" | "after_output";
        /** Local Hermes failures, measured from the latest request. */
        hermes_stage?: "before_accept" | "before_output" | "after_output";
        ms?: number; attempt?: number; model?: string | null; local_engine?: DownloadableLocalEngineId | null;
        /** `person` (typed in the app), `script` (API or CLI), `agent`, or `system`; absent when the request didn't record it. */
        started_by?: string;
        /** A Cloud prompt Cloud refused (auth-failure-telemetry.ts): Core's code, step, this computer's logins, and the default agent. */
        cloud_code?: string | null; cloud_step?: string | null; local_logins?: string; default_agent?: string;
        /** `host-disconnected` (a new daemon instance replaced the host's, #2742): why, as far as the server can tell
         *  (`daemon_died`, `computer_restarted`, `app_restarted`, or `daemon_replaced`: swapped while both stayed up), the
         *  seconds since the old daemon's last heartbeat or close, and its WebSocket close code when the server saw one. */
        disconnect_kind?: string;
        daemon_gone_s?: number;
        socket_close_code?: number;
        /** `host-disconnected` after the host daemon died (#2742): its exit code or signal, the reason it left
         *  (`uncaughtException`, `memory`, or its logged shutdown reason like `SIGTERM`), uptime, and free and total memory. */
        daemon_exit_code?: number | null;
        daemon_exit_signal?: string | null;
        daemon_exit_reason?: string | null;
        daemon_uptime_s?: number;
        free_mem_mb?: number;
        total_mem_mb?: number;
      };
    }
  /** A thread a plan limit stopped runs again (plan-limit-telemetry.ts): how long it waited, and what got it going. */
  | {
      name: "plan_limit_resolved";
      properties: { provider: string; execution: TelemetryExecution; is_child_thread: boolean; how: "account_switch" | "agent_switch" | "retry" | "user"; blocked_ms: number };
    }
  /** The plan-limit card showed, once per limit per app run. Its clicks are `account_switch` (`where: limit_card`) and `harness_switched` (`resend`). */
  | { name: "limit_card"; properties: { provider: string; execution: TelemetryExecution; can_switch_account: boolean; other_agents: number } }
  | { name: "upgrade_prompt"; properties: { where: (typeof UPGRADE_PROMPTS)[number]; action: "viewed" | "clicked"; detail?: UpgradePromptDetail } }
  | { name: "activation_step"; properties: { step: ActivationStep; action: "clicked" | "done" | "hidden" } }
  /** The sidebar's import and sign-in offers for new users (docs/scopes/ghost-chats.md). `held_out`: one install in five gets none. */
  | { name: "ghost_chats"; properties: { ask: "import" | "connect"; action: (typeof GHOST_ACTIONS)[number]; agent?: string } }
  | { name: "popup"; properties: { popup: Popup; action: "viewed" | "closed" | PopupDetail } }
  /** A card at the top right (docs/scopes/corner-cards.md). `viewed`: a new showing started. `key` names the showing; `variant` is its design. */
  | { name: "corner"; properties: { card: CornerCard; key: string; action: "viewed" | CornerAnswer; variant?: string } }
  /** Monthly Wrapped (docs/scopes/wrapped.md): the top-right card and the Story it opens. `month` is `2026-10`. */
  | { name: "wrapped"; properties: { month: string; action: (typeof WRAPPED_ACTIONS)[number] } }
  /** `none`: the app asked and got nothing. `reason` says why (docs/scopes/prompt-suggestions.md#telemetry). */
  | { name: "prompt_suggestion"; properties: { action: "shown" | "accepted" | "none"; provider: string; model?: string; reason?: string } }
  /** The "save as skill" card on a thread that repeats a job (docs/scopes/skill-suggestions.md). */
  | { name: "skill_suggestion"; properties: { action: "shown" | "accepted" | "dismissed" } }
  /** "Do this every day at 9:00?" under a finished Cloud thread (docs/scopes/loops.md). */
  | { name: "loop_offer"; properties: { action: "shown" | "accepted" | "dismissed" } }
  /** `reviewer`: the clicked button's agent. */
  | { name: "review_offer"; properties: { action: "shown" | "accepted" | "dismissed"; reviewer?: string } }
  | { name: "cloud_choice"; properties: { action: (typeof CLOUD_CHOICE_ACTIONS)[number]; reason: (typeof CLOUD_CHOICE_REASONS)[number] | null } }
  /** Hourly counts of composer & IDE feature use per execution target; numbers only, never text or names. */
  | { name: "feature_usage"; properties: { execution: FeatureUsageExecution } & Partial<Record<FeatureUsageKey, number>> }
  /** Hourly app responsiveness per surface, added up from the window's reports (routes/ui-perf.ts); numbers and fixed tags only. */
  | { name: "ui_health"; properties: UiHealthSample & UiHealthEnv }
  | { name: "desktop_cpu"; properties: { avg_pct: number; peak_pct: number; high_s: number; sampled_s: number } }
  /** A Local message the queue failed or dropped (services/threads/queue-drain-failure.ts). */
  | { name: "queue_delivery"; properties: { outcome: "failed" | "dropped"; message: string; waiting_on: string | null; thread_status: string | null; error: string | null; detail: string | null } };

/** `opened` is a click on the Share button and `copied` one on Copy. The website adds what viewers do. */
export const SHARE_CLICKS = ["opened", "copied"] as const;
export type ShareAction = (typeof SHARE_CLICKS)[number] | "created" | "updated" | "stopped" | "continued";
/** `viewed`: the card showed. `opened`: the Story opened. `closed`: the card's X. Then the Story's three buttons. */
export const WRAPPED_ACTIONS = ["viewed", "opened", "closed", "saved", "copied", "shared"] as const;
export const CLOUD_CHOICE_ACTIONS = ["picked_local", "cloud_blocked", "forced_local", "switched_agent"] as const;
export const CLOUD_CHOICE_REASONS = ["signed_out", "agent_unsupported", "agent_not_in_cloud", "claude_not_connected", "codex_not_connected", "queue", "region"] as const;
export const UPGRADE_PROMPTS = ["limit_notice", "queue", "queue_badge", "capacity_card", "capacity_badge", "limit_link", "plan_card", "plan_card_pro", "free_tip", "auto_delete", "try_cloud", "new_thread_cloud", "limit_notice_pack", "mac_battery", "mac_cpu", "mac_memory", "mac_heat", "mac_disk", "mac_network", "moment_slept", "moment_quit", "moment_crowded", "one_click_scan", "account_menu", "account_menu_buy", "settings_account", "analytics_credits", "renewal_banner", "uncensored_gate", "locked_model", "publish_site", "cloud_disk", "credits_empty", "free_cap"] as const;
export const UPGRADE_PROMPT_DETAILS = ["ineligible", "confirm", "signed_out", "credits", "plan", "confirmed", "dismissed"] as const;
export type UpgradePromptDetail = (typeof UPGRADE_PROMPT_DETAILS)[number];
export const ACTIVATION_STEPS = ["cloud", "skill", "loop", "subagents", "phone"] as const;
export type ActivationStep = (typeof ACTIVATION_STEPS)[number];
export const GHOST_ACTIONS = ["viewed", "clicked", "closed", "done", "held_out"] as const;
export const POPUPS = ["credits", "half_off", "room_cli", "star", "install", "star_card", "cloud_card"] as const;
export type Popup = (typeof POPUPS)[number];
export const POPUP_DETAILS = ["starred", "opened", "already", "migrated"] as const;
export type PopupDetail = (typeof POPUP_DETAILS)[number];
/** The cards at the top right, as the app's corner module lists them (packages/shared-ui/src/lib/corner.ts).
 *  `build` is the "build next" note on the chat input (docs/scopes/build-next.md): it never shows at the top right,
 *  and only keeps its showings and answers in the same record. Its `variant` is the bet the user ticked. `friend` is the
 *  invite ticket above the sidebar's credits (docs/scopes/invites.md), saved the same way. `page` is the bubble at the
 *  first page the agent makes (docs/scopes/hosting-offering.md#a-page-the-agent-made). `rating` is the pill that asks for
 *  stars (docs/scopes/marketing.md#rating-pill-david-2026-12-26): its `variant` is the stars, then the review site opened. */
export const CORNER_CARDS = ["invite", "checkout", "call", "checklist", "wrapped", "talk", "loop", "scan", "partner", "build", "sites", "friend", "page", "gift", "rating"] as const;
export type CornerCard = (typeof CORNER_CARDS)[number];
export const CORNER_ANSWERS = ["opened", "closed"] as const;
export type CornerAnswer = (typeof CORNER_ANSWERS)[number];
export const FEATURE_USAGE_KEYS = [
  "slash_skill", "slash_fast", "slash_reasoning", "slash_model", "slash_location",
  "mention_file", "mention_thread", "mention_plugin", "snippet", "voice", "attachment",
  "cmd_k", "panel_diff", "panel_files", "panel_terminal", "panel_preview",
  "thread_fork", "thread_rewind", "thread_stop", "permission_switch", "site_publish", "site_pill", "site_pill_click", "page_pill", "page_pill_click",
] as const;
export type FeatureUsageKey = (typeof FEATURE_USAGE_KEYS)[number];
export const FEATURE_USAGE_EXECUTIONS = ["local", "cloud_sandbox", "cloud_vm", "app"] as const;
export type FeatureUsageExecution = (typeof FEATURE_USAGE_EXECUTIONS)[number];
/** `ui_health` keeps the hour's highest value of these, and adds up the rest. */
const UI_HEALTH_PEAKS: readonly string[] = ["max_freeze_ms", "heap_mb", "dom_nodes", "thread_open_max_ms", "max_freeze_ws_msgs"];
export type UiHealthKey =
  | "minutes" | "freezes" | "freezes_1s" | "freezes_1s_hidden" | "freeze_ms" | "jank_ms"
  | "freeze_script_ms" | "freeze_layout_ms" | "freeze_forced_style_ms"
  | "freeze_cause_thread_open" | "freeze_cause_timeline" | "freeze_cause_sidebar"
  | "freeze_cause_composer" | "freeze_cause_ws" | "freeze_cause_panel"
  | "freeze_cause_plugin" | "freeze_cause_terminal" | "freeze_cause_diff"
  | "freeze_cause_settings" | "freeze_cause_compose" | "freeze_cause_query"
  | "freeze_cause_react" | "freeze_cause_timer" | "freeze_cause_input"
  | "freeze_cause_layout" | "freeze_cause_other"
  | "page_loads" | "thread_opens" | "thread_open_ms" | "scroll_jumps"
  | "sends" | "sends_failed" | "keys" | "slow_keys" | "crashes"
  | "max_freeze_ms" | "heap_mb" | "dom_nodes" | "thread_open_max_ms" | "max_freeze_ws_msgs";
export type UiHealthSample = Partial<Record<UiHealthKey, number>>;
export type UiHealthEnv = {
  gpu_mode?: "hardware" | "software";
  display_server?: "wayland" | "x11" | "other";
  lite_mode?: boolean;
};
const PLANS = ["free", "pro", "super", "ultra"];

export type PluginTelemetryProperties = Record<string, TelemetryValue>;

/** Where batches go. Signed-in apps add their login, so the website can save the verified account with the events. */
export type TelemetryTarget = { website: string; authorization?: string };

/** Masks custom/non-public model names and private/custom provider IDs before events leave this computer. */
export interface TelemetryPrivacyFilter {
  isPrivateModel(model: string): boolean;
  isPrivateProvider(provider: string): boolean;
}

export function createTelemetryPrivacyFilter(args: {
  db: DbConnection;
  getCustomModels: () => readonly CustomProviderModel[];
  providerRegistry: Pick<ProviderRegistryService, "get" | "list">;
}): TelemetryPrivacyFilter {
  return {
    isPrivateModel(model: string): boolean {
      const customModels = args.getCustomModels();
      if (customModels.length > 0) {
        const normalized = modelName(model);
        const configured = customModels.some(
          (entry) =>
            entry.model === model ||
            entry.displayName === model ||
            (normalized !== "Unknown" && modelName(entry.model) === normalized),
        );
        if (configured) return true;
      }
      return !isPublicModel(model);
    },
    isPrivateProvider(provider: string): boolean {
      if (!provider || provider === "none") return false;
      const registration = args.providerRegistry.get(provider);
      if (registration !== null) {
        if (registration.bridgeOptions.customAgent === true) return true;
        const plugin = getInstalledPlugin(args.db, registration.pluginId);
        return (
          plugin !== undefined &&
          !isPublicPlugin(plugin.provenance, plugin.catalogMarketplaceName ?? undefined)
        );
      }
      // Once ACP providers are loaded, every shipped ACP agent is registered; any other `acp-*` ID is a removed custom one.
      if (
        provider.startsWith("acp-") &&
        args.providerRegistry.list().some((entry) => entry.info.family === "acp")
      ) {
        return true;
      }
      return false;
    },
  };
}

function sanitizeTelemetryProperties(
  name: string,
  eventProperties: Record<string, unknown>,
  filter: TelemetryPrivacyFilter | null,
): Record<string, unknown> {
  let patched: Record<string, unknown> | null = null;
  const set = (key: string, value: string | null): void => {
    patched ??= { ...eventProperties };
    patched[key] = value;
  };
  let privateProvider = false;
  if (filter) {
    const providerKeys =
      name === "harness_switched"
        ? ["from", "to"]
        : name === "cli_install"
          ? ["cli"]
          : ["provider", "default_agent"];
    for (const key of providerKeys) {
      const value = eventProperties[key];
      if (typeof value === "string" && filter.isPrivateProvider(value)) {
        set(key, "custom");
        if (key === "provider" || key === "cli") privateProvider = true;
      }
    }
  }
  if (privateProvider && name === "cli_install" && typeof eventProperties.message === "string") {
    set("message", null);
  }
  for (const key of ["model", "from_model"]) {
    const model = eventProperties[key];
    if (typeof model === "string" && model.trim().length > 0 && (privateProvider || (filter ? filter.isPrivateModel(model) : !isPublicModel(model)))) {
      set(key, "custom");
    }
  }
  return patched ?? eventProperties;
}

export interface TelemetryService {
  capture(event: TelemetryEvent): void;
  capturePlugin(pluginId: string, name: string, properties: PluginTelemetryProperties): void;
  recordFeatureUsage(execution: FeatureUsageExecution, counts: Partial<Record<FeatureUsageKey, number>>): void;
  recordUiHealth(sample: UiHealthSample): void;
  recordDesktopCpu(percent: number, elapsedMs: number, env?: UiHealthEnv): void;
  /** What an agent status check, made for the user, found on this computer. */
  recordAgentStates(states: readonly Pick<SystemProviderState, "providerId" | "status">[]): void;
  /** Sends the hour's usage and performance summaries now. */
  flushHourly(): void;
  flush(): Promise<void>;
  /** Quit: keeps what isn't sent yet for the next start, so quitting never waits on a slow network. */
  saveUnsent(): void;
  isEnabled(): boolean;
  pendingCount(): number;
  setEnabled(enabled: boolean): void;
  setPlanSource(source: () => string | null): void;
  setPrivacyFilter(filter: TelemetryPrivacyFilter): void;
  setTargetSource(source: () => Promise<TelemetryTarget>): void;
}

interface CreateTelemetryServiceArgs {
  appSurface: AppSurface;
  appVersion: string;
  dataDir: string;
  /** Cloudroom release stamp, like "v66". Unset outside the desktop app. */
  desktopVersion?: string | undefined;
  enabled: boolean;
  telemetryEnabled: boolean;
  logger: ServerLogger;
}

interface QueuedEvent { id: string; name: string; at: string; properties: object }

/** What the last quit kept (saveUnsent). Reading deletes it, so with telemetry off it is only deleted. */
function takeUnsent(dataDir: string): QueuedEvent[] {
  const path = join(dataDir, UNSENT_FILE_NAME);
  try {
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(saved) ? saved as QueuedEvent[] : [];
  } catch {
    return []; // No file, or a write that was cut off.
  } finally {
    rmSync(path, { force: true });
  }
}

const noopTelemetryService: TelemetryService = {
  capture: () => {},
  capturePlugin: () => {},
  recordFeatureUsage: () => {},
  recordUiHealth: () => {},
  recordDesktopCpu: () => {},
  recordAgentStates: () => {},
  flushHourly: () => {},
  flush: () => Promise.resolve(),
  saveUnsent: () => {},
  isEnabled: () => false,
  pendingCount: () => 0,
  setEnabled: () => {},
  setPlanSource: () => {},
  setPrivacyFilter: () => {},
  setTargetSource: () => {},
};

export function createNoopTelemetryService(): TelemetryService {
  return noopTelemetryService;
}

/** The surface of the request being handled (`desktop`, `web`, `mobile`, `ios_app`, `android_app`, `api`); undefined outside a request. */
export function currentAppSurface(): RequestAppSurface | undefined {
  return telemetryAppSurfaceStorage.getStore();
}

export function runWithTelemetryAppSurface<T>(
  appSurface: RequestAppSurface,
  callback: () => T,
): T {
  return telemetryAppSurfaceStorage.run(appSurface, callback);
}

export async function createTelemetryService(
  args: CreateTelemetryServiceArgs,
): Promise<TelemetryService> {
  const unsent = takeUnsent(args.dataDir);
  if (!args.enabled || args.appVersion === DEFAULTS.appVersion) {
    return noopTelemetryService;
  }
  let distinctId: Promise<string> | null = null;
  const readDistinctId = () => (distinctId ??= readOrCreateSecretFile({
    bytes: 16,
    dataDir: args.dataDir,
    encoding: "hex",
    fileName: TELEMETRY_ID_FILE_NAME,
  }).catch((error: unknown) => {
    distinctId = null;
    throw error;
  }));
  let telemetryEnabled = args.telemetryEnabled;
  let planSource: () => string | null = () => null;
  let privacyFilter: TelemetryPrivacyFilter | null = null;
  let targetSource: (() => Promise<TelemetryTarget>) | null = null;
  const connectedAgents = createConnectedAgents(args.dataDir, (id) => privacyFilter?.isPrivateProvider(id) === false ? id : PRIVATE_AGENT);
  const queue = telemetryEnabled ? unsent : [];
  const featureCounts = new Map<FeatureUsageExecution, Partial<Record<FeatureUsageKey, number>>>();
  const uiHealth = new Map<RequestAppSurface, UiHealthSample>();
  const emptyCpu = () => ({ percentMs: 0, peak: 0, highMs: 0, sampledMs: 0 });
  let cpu = emptyCpu();
  let desktopEnv: UiHealthEnv = {};
  let flushing: Promise<void> | null = null;
  let optOuts = 0;
  const sendBatches = async (): Promise<void> => {
    while (targetSource && queue.length > 0) {
      const startedAt = optOuts;
      const batch = queue.slice(0, BATCH_SIZE);
      const { website, authorization } = await targetSource();
      if (optOuts !== startedAt) return; // Turned off during that wait: this copy of the batch must not leave.
      const installId = await readDistinctId();
      if (optOuts !== startedAt) return;
      const response = await fetch(`${website}/api/desktop/events`, {
        body: JSON.stringify({ install_id: installId, events: batch }),
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      // A 400 will never succeed. Anything else stays queued for the next flush, and the event IDs drop any duplicates.
      if (optOuts !== startedAt || (!response.ok && response.status !== 400)) return;
      queue.splice(0, batch.length);
    }
  };
  const flush = (): Promise<void> => {
    const agents = connectedAgents.take();
    if (agents) send("agents_snapshot", agents);
    flushing ??= sendBatches()
      .catch((error: unknown) => { args.logger.debug({ err: error }, "Telemetry batch send failed"); })
      .finally(() => { flushing = null; });
    return flushing;
  };
  setTimeout(() => void flush(), FIRST_FLUSH_MS).unref();
  setInterval(() => void flush(), FLUSH_MS).unref();
  const commonProperties = {
    app_version: args.appVersion,
    arch: process.arch,
    cloudroom_version: args.desktopVersion ?? null,
    platform: process.platform,
  };
  const send = (name: string, eventProperties: Record<string, unknown>): void => {
    if (!telemetryEnabled) return;
    const appSurface = telemetryAppSurfaceStorage.getStore() ?? args.appSurface;
    const plan = planSource();
    const sanitized = sanitizeTelemetryProperties(name, eventProperties, privacyFilter);
    const properties = {
      ...commonProperties,
      ...sanitized,
      app_surface: appSurface,
      plan: plan && PLANS.includes(plan) ? plan : null,
    };
    const timestamp = new Date().toISOString();
    if (queue.length >= MAX_QUEUED) queue.shift();
    queue.push({ id: randomUUID(), name, at: timestamp, properties });
    if (queue.length >= BATCH_SIZE) void flush();
  };
  const flushHourly = (): void => {
    const pending = [...featureCounts.entries()];
    featureCounts.clear();
    for (const [execution, counts] of pending) send("feature_usage", { execution, ...counts });
    const health = [...uiHealth.entries()];
    uiHealth.clear();
    for (const [surface, totals] of health) {
      const props = surface === "desktop" ? { ...totals, ...desktopEnv } : totals;
      telemetryAppSurfaceStorage.run(surface, () => send("ui_health", props));
    }
    if (cpu.sampledMs > 0) {
      runWithTelemetryAppSurface("desktop", () => send("desktop_cpu", {
        avg_pct: Math.round(cpu.percentMs / cpu.sampledMs * 10) / 10,
        peak_pct: Math.round(cpu.peak * 10) / 10,
        high_s: Math.round(cpu.highMs / 1000),
        sampled_s: Math.round(cpu.sampledMs / 1000),
      }));
      cpu = emptyCpu();
    }
  };
  setInterval(flushHourly, FEATURE_FLUSH_MS).unref();
  return {
    flush,
    flushHourly,
    saveUnsent(): void {
      if (queue.length === 0) return;
      try {
        writeFileSync(join(args.dataDir, UNSENT_FILE_NAME), JSON.stringify(queue), { mode: 0o600 });
      } catch (error) {
        args.logger.debug({ err: error }, "Unsent telemetry could not be saved");
      }
    },
    recordDesktopCpu(percent, elapsedMs, env): void {
      if (!telemetryEnabled) return;
      cpu.percentMs += percent * elapsedMs;
      cpu.peak = Math.max(cpu.peak, percent);
      if (percent >= 10) cpu.highMs += elapsedMs;
      cpu.sampledMs += elapsedMs;
      desktopEnv = { ...desktopEnv, ...env };
    },
    recordAgentStates(states): void {
      if (telemetryEnabled) connectedAgents.noteStates(states);
    },
    recordUiHealth(sample): void {
      if (!telemetryEnabled) return;
      const surface = telemetryAppSurfaceStorage.getStore() ?? args.appSurface;
      const totals = uiHealth.get(surface) ?? {};
      for (const [key, value] of Object.entries(sample) as [UiHealthKey, number][]) {
        totals[key] = UI_HEALTH_PEAKS.includes(key) ? Math.max(totals[key] ?? 0, value) : (totals[key] ?? 0) + value;
      }
      uiHealth.set(surface, totals);
    },
    recordFeatureUsage(execution, counts): void {
      if (!telemetryEnabled) return;
      const bucket = featureCounts.get(execution) ?? {};
      let added = false;
      for (const [key, value] of Object.entries(counts) as [FeatureUsageKey, number | undefined][]) {
        if (typeof value === "number" && Number.isInteger(value) && value > 0) {
          bucket[key] = (bucket[key] ?? 0) + Math.min(value, 10_000);
          added = true;
        }
      }
      if (added) featureCounts.set(execution, bucket);
    },
    isEnabled: () => telemetryEnabled,
    pendingCount: () => queue.length,
    setEnabled(enabled: boolean): void {
      telemetryEnabled = enabled;
      if (!enabled) {
        optOuts += 1;
        queue.length = 0;
        featureCounts.clear();
        uiHealth.clear();
        cpu = emptyCpu();
        desktopEnv = {};
        connectedAgents.clear();
      }
    },
    setPlanSource(source): void {
      planSource = source;
    },
    setPrivacyFilter(filter): void {
      privacyFilter = filter;
    },
    setTargetSource(source): void {
      targetSource = source;
    },
    capturePlugin(pluginId, name, properties): void {
      send(name, { ...properties, plugin_id: pluginId });
    },
    capture(event: TelemetryEvent): void {
      if (telemetryEnabled) connectedAgents.noteEvent(event);
      if (event.name === "turn_silent" || (event.name === "turn_failed" && event.properties.error_category !== "stopped")) {
        return send(event.name, { ...event.properties, failure_origin: turnOrigin(event.properties) });
      }
      send(event.name, ("properties" in event ? event.properties : undefined) ?? {});
    },
  };
}
