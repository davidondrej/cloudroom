import {
  ACP_AGENT_MANAGED_REASONING_EFFORT,
  followModel,
  supportedPermissionMode,
  unofferedModelMessage,
} from "@cloudroom/domain";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type {
  AgentEnvironment,
  PermissionMode,
  ReasoningLevel,
} from "./rpc-types.js";

type ProviderPermissionApi = {
  sdk: {
    providers: Pick<RoomPluginApi["sdk"]["providers"], "list">;
  };
};

type ProviderRouting = NonNullable<
  Parameters<ProviderPermissionApi["sdk"]["providers"]["list"]>[0]
>;

export function providerRoutingForEnvironment(
  environment: AgentEnvironment,
): ProviderRouting {
  if (environment.type === "reuse") {
    return { environmentId: environment.environmentId };
  }
  if (environment.type === "host" && environment.hostId !== undefined) {
    return { hostId: environment.hostId };
  }
  return {};
}

export async function resolvePermissionMode(
  room: ProviderPermissionApi,
  providerId: string,
  requested: PermissionMode | undefined,
  routing: ProviderRouting = {},
  /** The creating thread's mode when it is below Full Access: the default never goes above it (#2093). */
  ceiling?: PermissionMode,
): Promise<PermissionMode> {
  const providers = await room.sdk.providers.list(routing);
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (provider === undefined || provider.available === false) {
    throw new Error(`Provider ${providerId} is not available.`);
  }
  if (
    requested !== undefined &&
    !provider.capabilities.permissionModes.includes(requested)
  ) {
    throw new Error(
      `Permission mode ${requested} is not supported by provider ${providerId}.`,
    );
  }
  if (requested !== undefined) return requested;
  if (ceiling !== undefined) {
    const capped = supportedPermissionMode(ceiling, provider.capabilities.permissionModes);
    if (capped === null) {
      throw new Error(
        `Provider ${providerId} has no permission mode at or below ${ceiling}.`,
      );
    }
    return capped;
  }
  // Loops run unattended, so they default to Full like new threads do.
  if (provider.capabilities.permissionModes.includes("full")) {
    return "full";
  }
  if (provider.capabilities.permissionModes.includes("auto")) {
    return "auto";
  }
  throw new Error(
    `Provider ${providerId} has no supported default permission mode.`,
  );
}

export async function requireReasoningLevel(
  room: ProviderPermissionApi,
  providerId: string,
  reasoningLevel: string,
  routing: ProviderRouting = {},
): Promise<void> {
  const providers = await room.sdk.providers.list(routing);
  const supported =
    providers
      .find((candidate) => candidate.id === providerId)
      ?.reasoningLevels?.map(({ id }) => id) ?? [];
  if (supported.length > 0 && !supported.includes(reasoningLevel)) {
    throw new Error(
      `Reasoning level ${reasoningLevel} is not supported by provider ${providerId}. Supported: ${supported.join(", ")}.`,
    );
  }
}

export async function requireServiceTier(
  room: ProviderPermissionApi,
  providerId: string,
  serviceTier: string | undefined,
  routing: ProviderRouting = {},
): Promise<void> {
  if (serviceTier === undefined || serviceTier === "default") return;
  const providers = await room.sdk.providers.list(routing);
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (provider?.capabilities.supportsServiceTier === false) {
    throw new Error(
      `Service tier ${serviceTier} is not supported by provider ${providerId}. Clear it with --service-tier none.`,
    );
  }
}

export type ModelsRoom = {
  sdk: {
    system?: Pick<
      RoomPluginApi["sdk"]["system"],
      "config" | "executionOptions"
    >;
  };
};
export type OfferedModelsRead = (
  providerId: string,
) => ReturnType<RoomPluginApi["sdk"]["system"]["executionOptions"]>;

/** Each provider's models where a loop's threads start, read once per provider, so a template's fallback and the
 *  model check share one read (#3907). Null where no model is checked: an unmanaged folder this listing can't read. */
export function offeredModelsRead(
  room: ModelsRoom,
  environment: AgentEnvironment,
  projectId: string,
): OfferedModelsRead | null {
  const { system } = room.sdk;
  const workspace = environment.type === "host" ? environment.workspace : null;
  if (
    system === undefined ||
    (workspace?.type === "unmanaged" && workspace.path !== null)
  )
    return null;
  const reads = new Map<string, ReturnType<OfferedModelsRead>>();
  return (providerId) => {
    const read =
      reads.get(providerId) ??
      system.executionOptions({
        ...providerRoutingForEnvironment(environment),
        ...(workspace?.type === "personal" ? {} : { projectId }),
        providerId,
      });
    reads.set(providerId, read);
    return read;
  };
}

/** A loop's model must be one its provider offers where its threads start, as a thread's is (#3815): in the project's
 *  checkout or a worktree of it, a reused folder, or no folder for a personal workspace. A folder this listing can't
 *  read (an unmanaged path), or Streamer mode hiding config.json's custom models from it, refuses nothing. */
export async function requireOfferedModel(
  room: ModelsRoom,
  agent: { providerId: string; model: string },
  environment: AgentEnvironment,
  projectId: string,
  models = offeredModelsRead(room, environment, projectId),
): Promise<void> {
  if (models === null) return;
  let listed: string[] = [];
  const unoffered = await unofferedModelMessage(
    agent.providerId,
    agent.model,
    async () => {
      const options = await models(agent.providerId);
      listed = options.models.map((entry) => entry.model);
      return options;
    },
  );
  // A family name ("astra") or an older version runs as the newest the provider lists (followModel).
  if (unoffered === null || followModel(agent.model, listed) !== agent.model) return;
  const settings = await Promise.resolve()
    .then(() => room.sdk.system?.config())
    .then((config) => config?.generalSettings)
    .catch(() => null);
  if (settings?.streamerMode === false) throw new Error(unoffered);
}

/** A loop whose model changes keeps its reasoning level (#4498). One the new model doesn't offer, like Fable's max on
 *  Haiku, saved silently and its runs didn't start on the model `loop show` named, so it is refused here, as Cloud's
 *  `room-cli loop update` refuses it. A model or list that can't be read refuses nothing. True when the model's levels
 *  were checked. */
export async function requireKeptReasoningLevel(
  room: ModelsRoom,
  agent: { providerId: string; model: string; reasoningLevel: ReasoningLevel },
  environment: AgentEnvironment,
  projectId: string,
): Promise<boolean> {
  const options = await offeredModelsRead(
    room,
    environment,
    projectId,
  )?.(agent.providerId).catch(() => null);
  // A failed discovery can list fallback models, whose levels say nothing about this model.
  if (!options || options.modelLoadError) return false;
  const listed = [...options.models, ...options.selectedOnlyModels];
  // A family name ("astra") is checked as the model it runs (followModel).
  const model = followModel(agent.model, options.models.map((entry) => entry.model));
  const efforts = listed.find((entry) => entry.model === model)?.supportedReasoningEfforts;
  const levels = (efforts ?? [])
    .filter(
      (effort) =>
        effort.description !== ACP_AGENT_MANAGED_REASONING_EFFORT.description,
    )
    .map((effort) => effort.reasoningEffort);
  if (levels.length === 0) return false;
  if (levels.includes(agent.reasoningLevel)) return true;
  throw new Error(
    `${agent.model} doesn't offer the ${agent.reasoningLevel} reasoning level this loop keeps from its last model. Add --reasoning with one it offers: ${levels.join(", ")}.`,
  );
}
