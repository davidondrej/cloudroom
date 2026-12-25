import {
  listRecentStoredRateLimitsEventsForProvider,
  type DbQueryConnection,
} from "@cloudroom/db";
import { providerRateLimitStateSchema } from "@cloudroom/domain";
import type {
  HostDaemonContributedEnvEntry,
  ProviderUsage,
  ProviderUsageResponse,
} from "@cloudroom/host-daemon-contract";
import type { SystemUsageLimitsQuery } from "@cloudroom/server-contract";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { cloudClaudeLoginEnvironment } from "../hosts/host-environment.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";
import {
  assertUsableHostId,
  readPrimaryHostIdFromDataDir,
  requirePrimaryHostId,
} from "../hosts/primary-host.js";
import { resolvePluginProviderEnvHealth } from "../plugins/plugin-agent-contributions.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { resolveBridgeLaunchForProviderId } from "./provider-bridge-launch.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";
import { mapProviderMaintenanceRequests } from "./provider-maintenance-concurrency.js";

export async function getProviderUsageLimits(
  deps: AppDeps,
  query: SystemUsageLimitsQuery,
  plugins?: PluginService,
): Promise<ProviderUsageResponse> {
  const hostId = query.hostId ?? requirePrimaryHostId(deps);
  assertUsableHostId(deps, { hostId });
  // Low-memory npx mode skips the all-provider usage fan-out on page load;
  // explicit providerId queries still return usage.
  if (isCloudroomLowMemoryMode() && query.providerId === undefined) {
    return {};
  }
  const registrations =
    query.providerId !== undefined
      ? (() => {
          const registration = deps.providerRegistry.get(query.providerId);
          return registration === null ? [] : [registration];
        })()
      : deps.providerRegistry.list();
  const providers = registrations
    .filter((registration) => registration.info.maintenance.usage)
    .map((registration) => registration.info);
  const entries = await mapProviderMaintenanceRequests(
    providers,
    async (provider): Promise<[string, ProviderUsage] | null> => {
      if (!provider.maintenance.usage) return null;
      const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, provider.id);
      if (bridgeLaunch === null) return null;
      const saved =
        (provider.id === "claude-code" ||
          (provider.id === "codex" && query.hostId === undefined)) &&
        plugins !== undefined &&
        hostId ===
          readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir })
          ? await savedAccountUsage(plugins, provider.id).catch(() => null)
          : null;
      if (saved !== null) return [provider.id, saved];
      try {
        const result = await callHostRetryableOnlineRpc(deps, {
          hostId,
          timeoutMs: COMMAND_TIMEOUT_MS,
          command: {
            type: "provider.usage",
            providerId: provider.id,
            bridgeLaunch,
          },
        });
        if (!result.supported) return null;
        const usage = result.usage;
        if (
          provider.id === "claude-code" &&
          usage.status === "error" &&
          usage.message.includes("long-lived token that can't read usage")
        ) {
          const cached = cachedClaudeTurnUsage(deps.db, hostId, {
            accountEmail: usage.accountEmail,
            planLabel: usage.planLabel,
          });
          if (cached !== null) return [provider.id, cached];
        }
        if (usage.status !== "unauthenticated" && usage.status !== "expired")
          return [provider.id, usage];
        const contributed = await resolvePluginProviderEnvHealth({
          providerId: provider.id,
          hostId,
        });
        if (contributed !== null)
          return [
            provider.id,
            {
              status: "error",
              message: contributed.statusMessage,
              planLabel: contributed.label,
              accountEmail: null,
            },
          ];
        const cloud = cloudClaudeLoginEnvironment(deps, {
          hostId,
          providerId: provider.id,
        });
        return [
          provider.id,
          cloud.length ? cloudClaudeUsage(cloud, deps.db, hostId) : usage,
        ];
      } catch {
        return [
          provider.id,
          {
            status: "error",
            message: "Provider usage could not be loaded.",
            planLabel: null,
            accountEmail: null,
          },
        ];
      }
    },
  );
  return Object.fromEntries(
    entries.filter((entry): entry is [string, ProviderUsage] => entry !== null),
  );
}

const savedAccountsSchema = z.array(
  z.object({
    id: z.string(),
    email: z.string().nullable(),
    plan: z.string().nullable(),
    inUse: z.boolean(),
    limitedUntil: z.number().nullable(),
    error: z.string().nullable(),
    credits: z.object({ detail: z.string().nullable() }).nullable(),
    windows: z.array(
      z.object({
        label: z.string(),
        usedPercent: z.number(),
        resetsAt: z.number().nullable(),
        model: z.string().nullish(),
      }),
    ),
    // A Local turn on it would fail at once. `signedOut` alone can be a rejected one-year token whose full login works.
    localSignedOut: z.boolean(),
  }),
);

/** A saved Claude or Codex account in use (Accounts plugin) runs this computer's turns, so its usage wins over the
 *  CLI's own login (#3558, #3759). Reads the plugin's cached usage: no extra provider call. Other machines stay on their
 *  own login here, since the usage box reads it through this route as that machine's row. A Codex read that names this
 *  computer stays on its own login too: the usage box and Accounts page show it as "This Mac". Same mapping as
 *  provider-usage. */
async function savedAccountUsage(
  plugins: PluginService,
  provider: string,
): Promise<ProviderUsage | null> {
  const plugin = plugins
    .list()
    .find((entry) => entry.source === "builtin:accounts");
  const handler = plugin
    ? plugins.getRpcHandler(plugin.id, "accounts.list")
    : null;
  if (!plugin || handler?.outcome !== "found") return null;
  const result = await plugins.invokeRpcHandler(
    plugin.id,
    "accounts.list",
    handler.value,
    { provider },
    { kind: "client" },
  );
  const accounts = result.ok
    ? savedAccountsSchema.safeParse(result.result)
    : null;
  const account = accounts?.success
    ? accounts.data.find((entry) => entry.inUse && entry.id !== "local")
    : undefined;
  if (account === undefined) return null;
  if (account.localSignedOut) return { status: "expired" };
  const known = {
    accountEmail: account.email,
    planLabel: account.plan || null,
  };
  const windows = account.windows.map((window) => ({
    label: window.label,
    usedPercent: window.usedPercent,
    resetsAt:
      window.resetsAt === null ? null : new Date(window.resetsAt).toISOString(),
    ...(window.model ? { model: window.model } : {}),
  }));
  // A rejection none of the read windows shows yet still means the limit is hit.
  if (
    account.limitedUntil !== null &&
    account.limitedUntil > Date.now() &&
    !windows.some((window) => Math.round(window.usedPercent) >= 100)
  )
    windows.push({
      label: "Limit hit",
      usedPercent: 100,
      resetsAt: new Date(account.limitedUntil).toISOString(),
    });
  if (!windows.length && account.error)
    return { status: "error", message: account.error, ...known };
  return {
    status: "ok",
    ...known,
    windows,
    credits: account.credits
      ? { detail: account.credits.detail || null }
      : null,
  };
}

export const CLAUDE_UPDATES_AFTER_TURN =
  "Usage updates after your next Claude turn.";

const storedRateLimitsDataSchema = z.object({
  rateLimits: providerRateLimitStateSchema,
});

function cachedClaudeTurnUsage(
  db: DbQueryConnection,
  hostId: string,
  known: { accountEmail: string | null; planLabel: string | null },
  now = Date.now(),
): Extract<ProviderUsage, { status: "ok" }> | null {
  const rows = listRecentStoredRateLimitsEventsForProvider(db, {
    providerId: "claude-code",
    hostId,
  });
  type UsageWin = NonNullable<
    Extract<ProviderUsage, { status: "ok" }>["windows"]
  >[number];
  const byLabel = new Map<string, UsageWin>();
  let hasActiveWindow = false;
  let latestCredits: boolean | null = null;
  for (const row of rows) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(row.data);
    } catch {
      continue;
    }
    const parsed = storedRateLimitsDataSchema.safeParse(parsedJson);
    if (!parsed.success) continue;
    const state = parsed.data.rateLimits;
    let rowHasUsage = false;
    for (const win of state.windows) {
      if (win.usedPercent === undefined) continue;
      rowHasUsage = true;
      const mapped =
        win.providerKey === "five_hour"
          ? { label: "Current session", kind: "five-hour" as const }
          : win.providerKey === "seven_day"
            ? { label: "Weekly limit", kind: "weekly" as const }
            : win.model
              ? {
                  label:
                    win.label ??
                    `Weekly · ${win.model.charAt(0).toUpperCase()}${win.model.slice(1)}`,
                  model: win.model,
                }
              : null;
      if (!mapped || byLabel.has(mapped.label)) continue;
      const expired = win.resetsAtMs !== null && win.resetsAtMs <= now;
      if (expired && "model" in mapped) continue;
      if (!expired) hasActiveWindow = true;
      byLabel.set(mapped.label, {
        ...mapped,
        usedPercent: expired ? 0 : Math.min(100, Math.max(0, win.usedPercent)),
        resetsAt:
          expired || win.resetsAtMs === null
            ? null
            : new Date(win.resetsAtMs).toISOString(),
      });
    }
    if (rowHasUsage && latestCredits === null) {
      const overageAllowed =
        state.overageStatus === "allowed" || state.overageStatus === "warning";
      const allWindowsExpired =
        state.windows.length > 0 &&
        state.windows.every(
          (w) => w.resetsAtMs !== null && w.resetsAtMs <= now,
        );
      latestCredits = allWindowsExpired
        ? false
        : state.isUsingOverage === true ||
          (overageAllowed &&
            (state.status === "blocked" ||
              state.windows.some((w) => (w.usedPercent ?? 0) >= 100)));
    }
  }
  const windows = [...byLabel.values()];
  if ((!hasActiveWindow || windows.length === 0) && !latestCredits) return null;
  return {
    status: "ok",
    ...known,
    windows,
    credits: latestCredits ? { detail: null } : null,
  };
}

/** A signed-out Mac's Claude threads use the account's cloud Claude login (ADR 0175).
 *  One-year setup tokens can't read /api/oauth/usage, so we read the live rate-limit snapshots
 *  Claude Code streams on real turns instead of sending synthetic /v1/messages requests. */
export function cloudClaudeUsage(
  environment: readonly HostDaemonContributedEnvEntry[],
  db?: DbQueryConnection,
  hostId?: string,
): ProviderUsage {
  const env = new Map(
    environment.flatMap((entry) =>
      typeof entry.value === "string" ? [[entry.name, entry.value]] : [],
    ),
  );
  const plan = env.get("CLAUDE_CODE_SUBSCRIPTION_TYPE");
  const known = {
    accountEmail: null,
    planLabel: plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : null,
  };
  const token = env.get("CLAUDE_CODE_OAUTH_TOKEN");
  if (!token)
    return {
      status: "error",
      message:
        "Using your cloud Claude API key. API keys have no usage limits to show.",
      ...known,
    };
  if (db && hostId) {
    const cached = cachedClaudeTurnUsage(db, hostId, known);
    if (cached !== null) return cached;
  }
  return {
    status: "error",
    message: CLAUDE_UPDATES_AFTER_TURN,
    ...known,
  };
}
