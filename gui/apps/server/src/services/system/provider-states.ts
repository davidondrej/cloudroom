import type {
  SystemProviderState,
  SystemProviderStatesQuery,
  SystemProviderStatesResponse,
} from "@cloudroom/server-contract";
import type { ProviderInfo } from "@cloudroom/domain";
import type { AppDeps } from "../../types.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import {
  callHostRetryableOnlineRpc,
  isHostUnavailableApiError,
} from "../hosts/online-rpc.js";
import {
  requireConnectedHostSession,
  requireEnvironment,
} from "../lib/entity-lookup.js";
import { listSystemProviderInfos } from "./execution-options.js";
import { resolveSystemLookupHostId } from "./host-lookup.js";
import { resolveBridgeLaunchForProviderId } from "./provider-bridge-launch.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";
import { mapProviderMaintenanceRequests } from "./provider-maintenance-concurrency.js";
import { resolvePluginProviderEnvHealth } from "../plugins/plugin-agent-contributions.js";
import { isSuspendedHostUnavailableError } from "../lib/lifecycle-api-errors.js";
import { providerLoginEnvironment } from "../hosts/host-environment.js";
import { cloudroom } from "../cloudroom/commands.js";

function unknownProviderState(
  provider: ProviderInfo,
  statusMessage: string,
): SystemProviderState {
  return {
    providerId: provider.id,
    displayName: provider.displayName,
    status: "unknown",
    statusMessage,
    accountEmail: null,
    planLabel: null,
    installedVersion: null,
    minimumSupportedVersion: null,
    canInstall: false,
    canUpdate: false,
    loginCommand: null,
  };
}

async function getProviderState(
  deps: AppDeps,
  args: { cwd?: string; hostId: string; provider: ProviderInfo },
): Promise<SystemProviderState> {
  if (!args.provider.maintenance.health) {
    return unknownProviderState(
      args.provider,
      "This provider does not report readiness.",
    );
  }
  const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, args.provider.id);
  if (bridgeLaunch === null) {
    return unknownProviderState(
      args.provider,
      "The provider bridge is unavailable.",
    );
  }

  try {
    const result = await callHostRetryableOnlineRpc(deps, {
      hostId: args.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: {
        type: "provider.health",
        providerId: args.provider.id,
        bridgeLaunch,
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
      },
    });
    if (!result.supported) {
      return unknownProviderState(
        args.provider,
        "Provider readiness was not reported.",
      );
    }
    const health = {
      providerId: args.provider.id,
      displayName: args.provider.displayName,
      ...result.health,
    };
    // Cloudroom Agent writes a placeholder token so Pi boots before sign-in; don't report ready when signed out.
    if (args.provider.id === "cloudroom-agent" && health.status === "ready" && (await cloudroom(deps).sandboxes.account()) === null) {
      return { ...health, status: "unauthenticated", statusMessage: "Sign in to Cloudroom to use Cloudroom Agent.", accountEmail: null, planLabel: null };
    }
    if (health.status !== "unauthenticated" && health.status !== "expired") {
      return health;
    }
    const contributed = await resolvePluginProviderEnvHealth({
      providerId: args.provider.id,
      hostId: args.hostId,
    });
    if (contributed === null) {
      // This computer's own login is out, but threads run on one Cloudroom passes in: a picked account or the cloud login.
      const login = (
        await providerLoginEnvironment(deps, {
          hostId: args.hostId,
          providerId: args.provider.id,
        })
      ).find((entry) => entry.value !== "");
      if (login === undefined) return health;
      return {
        ...health,
        status: "ready",
        statusMessage: `Using ${login.reason}.`,
        accountEmail: null,
        planLabel: null,
        loginCommand: null,
      };
    }
    return {
      ...health,
      status: "ready",
      statusMessage: contributed.statusMessage,
      accountEmail: null,
      planLabel: contributed.label,
      loginCommand: null,
    };
  } catch {
    return unknownProviderState(
      args.provider,
      "Provider readiness could not be checked.",
    );
  }
}

export async function getProviderStates(
  deps: AppDeps,
  query: SystemProviderStatesQuery,
): Promise<SystemProviderStatesResponse> {
  const hostId = resolveSystemLookupHostId(deps, query);
  const cwd =
    query.environmentId === undefined
      ? undefined
      : (requireEnvironment(deps.db, query.environmentId).path ?? undefined);
  // One provider is checked alone: listing would probe, and wait on, every other provider.
  const { providerId } = query;
  if (providerId !== undefined)
    await deps.providerRegistry.whenProviderRegistered(providerId);
  const one = providerId && deps.providerRegistry.get(providerId)?.info;
  const providers =
    providerId === undefined
      ? await listSystemProviderInfos(deps, { hostId })
      : one
        ? [one]
        : [];
  try {
    requireConnectedHostSession(deps, hostId);
  } catch (error) {
    if (!isHostUnavailableApiError(error)) {
      throw error;
    }
    const statusMessage = isSuspendedHostUnavailableError(error)
      ? "Machine is paused."
      : "Provider readiness could not be checked.";
    return {
      providers: providers.map((provider) =>
        unknownProviderState(provider, statusMessage),
      ),
    };
  }
  // Low-memory npx mode does not probe every provider on page load. Selecting
  // a provider sends its providerId and still gets the real readiness check.
  if (
    isCloudroomLowMemoryMode() &&
    cwd === undefined &&
    query.providerId === undefined
  ) {
    return {
      providers: providers.map((provider) =>
        unknownProviderState(
          provider,
          "Select this provider to check readiness.",
        ),
      ),
    };
  }
  return {
    providers: await mapProviderMaintenanceRequests(providers, (provider) =>
      getProviderState(deps, {
        hostId,
        provider,
        ...(cwd === undefined ? {} : { cwd }),
      }),
    ),
  };
}
