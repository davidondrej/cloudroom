import {
  EMPTY_PROVIDER_NATIVE_ROOTS,
  isNamespacedGlyph,
  isPluginOwnedIconPath,
  reasoningLevelSchema,
} from "@cloudroom/domain";
import type { NormalizedPluginProviderDeclaration } from "@cloudroom/plugin-sdk/internal/host-policy";
import type {
  AvailableModel,
  ProviderComposerAction,
  ProviderExtensionKinds,
  ProviderInfo,
  ProviderOptionDescriptor,
} from "@cloudroom/domain";
import type {
  PluginProviderDeclaration,
  PluginProviderOptionDescriptor,
  PluginProviderOptionsContext,
} from "@cloudroom/plugin-sdk";
import { deriveValidatedProviderOptions } from "@cloudroom/plugin-sdk/internal/host-policy";
import type {
  ProviderRegistration,
  ProviderServerCapabilities,
} from "./provider-registry.js";

const REASONING_LEVEL_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  ultracode: "Ultracode",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const DEFAULT_SERVICE_TIERS: readonly ProviderOptionDescriptor[] = [
  { id: "default", label: "Default" },
  { id: "fast", label: "Fast" },
];

function toOptionDescriptors(
  declared: readonly PluginProviderOptionDescriptor[],
): ProviderOptionDescriptor[] {
  return declared.map((option) => ({
    id: option.id,
    label: option.label,
    ...(option.description === undefined
      ? {}
      : { description: option.description }),
  }));
}

function projectReasoningLevels(
  declaration: PluginProviderDeclaration,
): ProviderOptionDescriptor[] {
  if (declaration.reasoningLevels !== undefined) {
    return toOptionDescriptors(declaration.reasoningLevels);
  }
  return declaration.capabilities.reasoningLevels.map((level) => ({
    id: level,
    label: REASONING_LEVEL_LABELS[level] ?? level,
  }));
}

function projectServiceTiers(
  declaration: PluginProviderDeclaration,
): ProviderOptionDescriptor[] | undefined {
  if (declaration.serviceTiers !== undefined) {
    return toOptionDescriptors(declaration.serviceTiers);
  }
  return declaration.capabilities.supportsServiceTier
    ? [...DEFAULT_SERVICE_TIERS]
    : undefined;
}

function projectExtensionKinds(
  pluginId: string,
  declaration: PluginProviderDeclaration,
): ProviderExtensionKinds | undefined {
  const declared = declaration.extensionKinds;
  if (declared === undefined) return undefined;
  const kinds: ProviderExtensionKinds = {};
  for (const [name, kind] of Object.entries(declared)) {
    kinds[`${pluginId}/${name}`] = {
      item: kind.item !== undefined,
      state: kind.state !== undefined,
    };
  }
  return kinds;
}

export function projectFallbackModels(
  declaration: PluginProviderDeclaration,
): AvailableModel[] {
  const fallback = declaration.models?.fallback ?? [];
  return fallback.map((model) => ({
    id: model.id,
    model: model.id,
    displayName: model.displayName,
    description: model.description,
    supportedReasoningEfforts: model.supportedReasoningEfforts.flatMap(
      (effort) => {
        const level = reasoningLevelSchema.safeParse(effort.reasoningEffort);
        return level.success
          ? [{ reasoningEffort: level.data, description: effort.description }]
          : [];
      },
    ),
    defaultReasoningEffort:
      reasoningLevelSchema.safeParse(model.defaultReasoningEffort).data ??
      "medium",
    isDefault: model.isDefault,
    ...(model.parameterCount ? { parameterCount: model.parameterCount } : {}),
    ...(model.modelInfo ? { modelInfo: model.modelInfo } : {}),
  }));
}

function buildProviderLogoUrl(
  providerId: string,
  iconHash: string | null,
): string {
  const path = `/api/v1/system/providers/${providerId}/logo`;
  return iconHash === null ? path : `${path}?h=${iconHash}`;
}

/**
 * A plugin may start its ACP agent with `process.execPath` to run a Node
 * script. In the desktop app that is the Electron binary, and the ACP bridge
 * removes ELECTRON_RUN_AS_NODE before it starts the agent: a second Cloudroom
 * opens and exits with code 0 instead of running the script. The bridge
 * applies the launch spec's env after that, so the spec puts the flag back.
 */
function runOwnBinaryAsNode(
  bridgeOptions: ProviderRegistration["bridgeOptions"],
): ProviderRegistration["bridgeOptions"] {
  const spec = bridgeOptions.acpLaunchSpec;
  if (
    process.versions.electron === undefined ||
    typeof spec !== "object" ||
    spec === null ||
    Array.isArray(spec) ||
    spec.command !== process.execPath
  ) {
    return bridgeOptions;
  }
  const env =
    typeof spec.env === "object" &&
    spec.env !== null &&
    !Array.isArray(spec.env)
      ? spec.env
      : {};
  return {
    ...bridgeOptions,
    acpLaunchSpec: { ...spec, env: { ELECTRON_RUN_AS_NODE: "1", ...env } },
  };
}

export function buildPluginProviderRegistration(args: {
  available: boolean;
  pluginId: string;
  declaration: NormalizedPluginProviderDeclaration;
  iconHash: string | null;
  readSettings: () => PluginProviderOptionsContext["settings"];
}): Omit<ProviderRegistration, "pluginId" | "iconNames"> {
  const { declaration } = args;
  const { capabilities } = declaration;
  const {
    supportsThreadArchive,
    supportsThreadRename,
    supportsServiceTier,
    supportsNativeUserQuestion,
    permissionModes,
  } = capabilities;

  const composerActions: ProviderComposerAction[] = [
    { kind: "skills", trigger: "/" },
  ];
  for (const action of declaration.composerActions) {
    composerActions.push(
      action === "plan"
        ? {
            kind: "plan",
            command: { trigger: "/", name: "plan", trailingText: " " },
          }
        : {
            kind: "goal",
            command: { trigger: "/", name: "goal", trailingText: " " },
          },
    );
  }

  const strings = declaration.strings;
  const serviceTiers = projectServiceTiers(declaration);
  const extensionKinds = projectExtensionKinds(args.pluginId, declaration);

  const info: ProviderInfo = {
    id: declaration.id,
    pluginId: args.pluginId,
    displayName: declaration.displayName,
    ...(declaration.family === undefined ? {} : { family: declaration.family }),
    available: args.available,
    maintenance: { ...declaration.maintenance },
    logoUrl:
      declaration.icon !== undefined &&
      (isPluginOwnedIconPath(declaration.icon) ||
        isNamespacedGlyph(declaration.icon))
        ? buildProviderLogoUrl(declaration.id, args.iconHash)
        : null,
    ...(declaration.icon !== undefined &&
    !isPluginOwnedIconPath(declaration.icon) &&
    !isNamespacedGlyph(declaration.icon)
      ? { icon: { glyph: declaration.icon } }
      : {}),
    capabilities: {
      supportsThreadArchive,
      supportsThreadRename,
      supportsServiceTier,
      supportsNativeUserQuestion,
      permissionModes: [...permissionModes],
      supportsFork: capabilities.fork !== "none",
      supportsSessionRewind: capabilities.fork === "checkpoint",
      supportsManualCompaction: capabilities.supportsManualCompaction,
      modelCatalogScope: declaration.models.scope,
      ...(declaration.models.experimental_asksFolderTrust === true
        ? { modelCatalogAsksFolderTrust: true }
        : {}),
    },
    composerActions,
    completedTurnDisplay: declaration.completedTurnDisplay,
    ...(strings === undefined
      ? {}
      : {
          strings: {
            signInHint: strings.signInHint,
            expiredHint: strings.expiredHint,
            installUrl: strings.installUrl,
            ...(strings.signInCommand === undefined
              ? {}
              : { signInCommand: strings.signInCommand }),
            ...(strings.brandPrefix === undefined
              ? {}
              : { brandPrefix: strings.brandPrefix }),
            ...(strings.planModeCopy === undefined
              ? {}
              : { planModeCopy: strings.planModeCopy }),
            ...(strings.iconTint === undefined
              ? {}
              : { iconTint: { ...strings.iconTint } }),
          },
        }),
    reasoningLevels: projectReasoningLevels(declaration),
    ...(serviceTiers === undefined ? {} : { serviceTiers }),
    ...(extensionKinds === undefined ? {} : { extensionKinds }),
  };

  const serverCapabilities: ProviderServerCapabilities = {
    reasoningLevels: [...capabilities.reasoningLevels],
    fork: capabilities.fork,
    supportsManualCompaction: capabilities.supportsManualCompaction,
    resumesInNewFolder: capabilities.resumesInNewFolder ?? false,
  };

  return {
    info,
    serverCapabilities,
    bridgeOptions: runOwnBinaryAsNode(
      declaration.experimental_bridgeOptions ?? {},
    ),
    extensionKinds: declaration.extensionKinds ?? {},
    visibility: declaration.experimental_visibility ?? "always",
    fallbackModels: projectFallbackModels(declaration),
    ...(declaration.experimental_modelDiscoveryRestart === undefined
      ? {}
      : {
          modelDiscoveryRestart: declaration.experimental_modelDiscoveryRestart,
        }),
    envPassthrough: declaration.env?.passthrough ?? [],
    nativeSkillRoots:
      declaration.experimental_nativeSkillRoots ?? EMPTY_PROVIDER_NATIVE_ROOTS,
    nativeCommandRoots:
      declaration.experimental_nativeCommandRoots ??
      EMPTY_PROVIDER_NATIVE_ROOTS,
    resolvesNativeRoots: declaration.experimental_resolvesNativeRoots,
    deriveProviderOptions: (context) =>
      deriveValidatedProviderOptions({
        declaration,
        context: { ...context, settings: args.readSettings() },
      }),
  };
}
