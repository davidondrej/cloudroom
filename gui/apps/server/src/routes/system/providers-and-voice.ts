import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
  type SystemEnvironmentProvider,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { scopeMachineSystemLookupQuery } from "../../machine-access-guard.js";
import { getGateAuthKind } from "../../request-context.js";
import {
  getVoiceTranscriptionJob,
  startVoiceTranscriptionJob,
} from "../../services/ai/voice-transcription-jobs.js";
import { transcribeVoiceInput } from "../../services/ai/voice-transcription.js";
import {
  environmentProviderAcceptsEmptyInputs,
  environmentProviderMatchesContext,
} from "../../services/environments/provider-availability.js";
import { environmentProviderMachineAvailability } from "../../services/environments/provider-machine-availability.js";
import { requirePublicProject } from "../../services/lib/entity-lookup.js";
import { machineProviderAcceptsEmptyInputs } from "../../services/machines/provider-availability.js";
import {
  getEnvironmentProvider,
  listEnvironmentCompositions,
  listEnvironmentProviders,
} from "../../services/plugins/plugin-environment-provider-registry.js";
import {
  getMachineProvider,
  listMachineProviders,
} from "../../services/plugins/plugin-machine-provider-registry.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import {
  listInstallableProviderInfos,
  listSystemProviderInfos,
  resolveSystemExecutionOptions,
  restartSystemModelDiscovery,
} from "../../services/system/execution-options.js";
import { getProviderStates } from "../../services/system/provider-states.js";
import { getProviderUsageLimits } from "../../services/system/usage-limits.js";
import type { ServerAppDeps } from "../../types.js";
import {
  hashedAssetCacheControl,
  pluginImageResponse,
} from "../plugin-image-response.js";

const PINNED_ENVIRONMENT_PROVIDER_ORDER: readonly string[] = [
  "project-checkout",
  "git-worktree",
];

function buildProviderLogoUrl(
  category: "environment" | "machine",
  id: string,
  hash: string,
): string {
  return `/api/v1/system/providers/${encodeURIComponent(`${category}:${id}`)}/logo?h=${hash}`;
}

function compareEnvironmentProviders(
  left: { displayName: string; id: string },
  right: { displayName: string; id: string },
): number {
  const leftRank = PINNED_ENVIRONMENT_PROVIDER_ORDER.indexOf(left.id);
  const rightRank = PINNED_ENVIRONMENT_PROVIDER_ORDER.indexOf(right.id);
  if (leftRank !== -1 || rightRank !== -1) {
    if (leftRank === -1) return 1;
    if (rightRank === -1) return -1;
    return leftRank - rightRank;
  }
  return (
    left.displayName.localeCompare(right.displayName) ||
    left.id.localeCompare(right.id)
  );
}

async function parseAudioUploadForm(context: {
  req: { formData(): Promise<FormData> };
}): Promise<{ clientId?: string; file: File; prompt?: string }> {
  const form = await context.req.formData();
  const audio = form.get("file");
  if (!(audio instanceof File)) {
    throw new ApiError(400, "invalid_request", "Audio file is required");
  }
  const prompt = form.get("prompt");
  const clientId = form.get("clientId");
  return {
    clientId: typeof clientId === "string" ? clientId : undefined,
    file: audio,
    prompt: typeof prompt === "string" ? prompt : undefined,
  };
}

export function registerSystemProviderAndVoiceRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: ServerAppDeps,
  pluginService: PluginService,
): void {
  const endpoints = publicApiRoutes.system;

  router.get(endpoints.environmentProviders, async (context, query) => {
    const project =
      query.projectId !== undefined
        ? requirePublicProject(deps.db, query.projectId)
        : null;
    const isPersonalProject = project?.id === PERSONAL_PROJECT_ID;

    const sortedBase = listEnvironmentProviders()
      .filter(
        (entry) =>
          project === null ||
          entry.provider.requires.projectless === isPersonalProject,
      )
      .sort((a, b) => compareEnvironmentProviders(a.provider, b.provider));

    const resolvedBase = (
      await Promise.all(
        sortedBase.map(
          async (entry): Promise<SystemEnvironmentProvider | null> => {
            if (
              query.projectId !== undefined &&
              !environmentProviderMatchesContext(deps, entry, {
                projectId: query.projectId,
                ...(query.hostId !== undefined ? { hostId: query.hostId } : {}),
              })
            ) {
              return null;
            }
            const machineAvailability =
              query.projectId === undefined
                ? {}
                : environmentProviderMachineAvailability(deps, entry, {
                    projectId: query.projectId,
                    ...(query.hostId !== undefined
                      ? { hostId: query.hostId }
                      : {}),
                  });

            return {
              acceptsEmptyInputs:
                await environmentProviderAcceptsEmptyInputs(entry),
              availability:
                query.hostId === undefined
                  ? null
                  : (machineAvailability[query.hostId] ?? null),
              description: entry.provider.description,
              displayName: entry.provider.displayName,
              icon: entry.provider.icon,
              id: entry.provider.id,
              inputs: entry.provider.inputsJsonSchema,
              logoUrl:
                entry.icon === undefined
                  ? null
                  : buildProviderLogoUrl(
                      "environment",
                      entry.provider.id,
                      entry.icon.hash,
                    ),
              machineAvailability,
              machineProviderId: null,
              pluginId: entry.pluginId,
              requires: entry.provider.requires,
            };
          },
        ),
      )
    ).filter((item): item is SystemEnvironmentProvider => item !== null);

    let compositions: SystemEnvironmentProvider[] = [];
    if (query.hostId === undefined) {
      compositions = (
        await Promise.all(
          listEnvironmentCompositions().map(
            async ({
              composition,
              icon,
              pluginId,
            }): Promise<SystemEnvironmentProvider | null> => {
              const envProvider = getEnvironmentProvider(
                composition.environmentProviderId,
              );
              const machineProvider = getMachineProvider(
                composition.machineProviderId,
              );
              if (!envProvider || !machineProvider) {
                return null;
              }
              if (
                project !== null &&
                (envProvider.provider.requires.projectCheckout ||
                  envProvider.provider.requires.gitRemote) &&
                project.gitRemoteUrl === null
              ) {
                return null;
              }
              if (
                project !== null &&
                envProvider.provider.requires.projectless !== isPersonalProject
              ) {
                return null;
              }

              return {
                acceptsEmptyInputs:
                  await environmentProviderAcceptsEmptyInputs(envProvider),
                availability: null,
                description: composition.description,
                displayName: composition.displayName,
                environmentProviderId: composition.environmentProviderId,
                icon: composition.icon ?? "FolderUnknown",
                id: composition.id,
                inputs: envProvider.provider.inputsJsonSchema,
                logoUrl:
                  icon === undefined
                    ? null
                    : buildProviderLogoUrl(
                        "environment",
                        composition.id,
                        icon.hash,
                      ),
                machineAcceptsEmptyInputs:
                  await machineProviderAcceptsEmptyInputs(machineProvider),
                machineAvailability: {},
                machineInputs: machineProvider.provider.inputsJsonSchema,
                machineProviderId: composition.machineProviderId,
                machineProviderPluginId: machineProvider.pluginId,
                pluginId,
                requires: envProvider.provider.requires,
              };
            },
          ),
        )
      ).filter((item): item is SystemEnvironmentProvider => item !== null);
    }

    return context.json({ providers: [...resolvedBase, ...compositions] });
  });

  router.get(endpoints.machineProviders, async (context) => {
    const providers = await Promise.all(
      listMachineProviders().map(async (entry) => ({
        acceptsEmptyInputs: await machineProviderAcceptsEmptyInputs(entry),
        description: entry.provider.description,
        displayName: entry.provider.displayName,
        icon: entry.provider.icon,
        id: entry.provider.id,
        inputs: entry.provider.inputsJsonSchema,
        logoUrl:
          entry.icon === undefined
            ? null
            : buildProviderLogoUrl(
                "machine",
                entry.provider.id,
                entry.icon.hash,
              ),
        pluginId: entry.pluginId,
        supportsSuspend: entry.provider.suspend !== null,
      })),
    );
    return context.json({ providers });
  });

  router.get(endpoints.providers, async (context, query) =>
    context.json(
      await listSystemProviderInfos(
        deps,
        scopeMachineSystemLookupQuery(deps, context, query),
      ),
    ),
  );

  router.get(endpoints.installableProviders, async (context, query) =>
    context.json(await listInstallableProviderInfos(deps, query)),
  );

  router.get(endpoints.providerLogo, async (context) => {
    const rawId = context.req.param("id");
    const resolveIconOwner = () => {
      if (rawId.startsWith("environment:")) {
        const id = rawId.slice("environment:".length);
        return (
          getEnvironmentProvider(id) ??
          listEnvironmentCompositions().find(
            (entry) => entry.composition.id === id,
          )
        );
      }
      if (rawId.startsWith("machine:")) {
        return getMachineProvider(rawId.slice("machine:".length));
      }
      return deps.providerRegistry.get(rawId);
    };

    let owner = resolveIconOwner();
    if (owner == null) {
      if (rawId.startsWith("environment:") || rawId.startsWith("machine:")) {
        await deps.providerRegistry.whenRegistrationsSettled();
      } else {
        await deps.providerRegistry.whenProviderRegistered(rawId);
      }
      owner = resolveIconOwner();
    }

    if (owner?.icon !== undefined) {
      return pluginImageResponse(
        context,
        owner.icon,
        hashedAssetCacheControl(context.req.query("h"), owner.icon.hash),
      );
    }
    throw new ApiError(
      404,
      "provider_logo_not_found",
      `Provider '${rawId}' has no logo.`,
    );
  });

  router.get(endpoints.providerStates, async (context, query) =>
    context.json(await getProviderStates(deps, query)),
  );

  router.get(endpoints.usageLimits, async (context, query) =>
    context.json(await getProviderUsageLimits(deps, query, pluginService)),
  );

  router.get(endpoints.executionOptions, async (context, query) =>
    context.json(
      await resolveSystemExecutionOptions(
        deps,
        scopeMachineSystemLookupQuery(deps, context, query),
        { omitProviderLoginEnv: getGateAuthKind(context) === "machine" },
      ),
    ),
  );

  router.post(endpoints.restartModelDiscovery, async (context, payload) =>
    context.json(await restartSystemModelDiscovery(deps, payload)),
  );

  router.post(endpoints.voiceTranscription, async (context) => {
    const upload = await parseAudioUploadForm(context);
    return context.json(
      await transcribeVoiceInput(deps, {
        ...upload,
        relayed: getGateAuthKind(context) !== null,
      }),
    );
  });

  router.post(endpoints.startVoiceTranscriptionJob, async (context) => {
    const upload = await parseAudioUploadForm(context);
    return context.json(startVoiceTranscriptionJob(deps, upload), 202);
  });

  router.get(endpoints.voiceTranscriptionJob, (context) =>
    context.json(getVoiceTranscriptionJob(deps, context.req.param("id"))),
  );
}
