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
          cloud.length ? await cloudClaudeUsage(cloud) : usage,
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

const LIMITS = "anthropic-ratelimit-unified";

function claudeCreditsInUse(
  headers: Headers,
  windows: readonly { usedPercent: number }[],
): boolean {
  if (headers.get(`${LIMITS}-overage-in-use`) === "true") return true;
  const overage = headers.get(`${LIMITS}-overage-status`);
  return (
    (overage === "allowed" || overage === "allowed_warning") &&
    (headers.get(`${LIMITS}-status`) === "rejected" ||
      windows.some((window) => window.usedPercent >= 100))
  );
}

function resetIso(value: string | null): string | null {
  if (!value) return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric)
    ? new Date(numeric < 1e12 ? numeric * 1000 : numeric)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** A signed-out Mac's Claude threads use the account's cloud Claude login (ADR 0175), so its usage comes from that login.
 *  One-year setup tokens can't read /api/oauth/usage, but every Claude reply carries the limits in its headers, even a 429.
 *  OAuth replies need the Claude Code system prompt, or Anthropic answers 429. */
export async function cloudClaudeUsage(
  environment: readonly HostDaemonContributedEnvEntry[],
): Promise<ProviderUsage> {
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
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (response.status === 401) return { status: "expired" };
    const windows = (
      [
        ["Current session", "5h", "five-hour"],
        ["Weekly limit", "7d", "weekly"],
      ] as const
    ).flatMap(([label, key, kind]) => {
      const used = Number(
        response.headers.get(`${LIMITS}-${key}-utilization`) ?? NaN,
      );
      if (!Number.isFinite(used)) return [];
      return [
        {
          label,
          kind,
          usedPercent: Math.min(100, Math.max(0, used * 100)),
          resetsAt: resetIso(response.headers.get(`${LIMITS}-${key}-reset`)),
        },
      ];
    });
    return windows.length
      ? {
          status: "ok",
          ...known,
          windows,
          credits: claudeCreditsInUse(response.headers, windows)
            ? { detail: null }
            : null,
        }
      : {
          status: "error",
          message: `Claude usage request failed (HTTP ${response.status}).`,
          ...known,
        };
  } catch {
    return {
      status: "error",
      message: "Claude usage could not be loaded.",
      ...known,
    };
  }
}
