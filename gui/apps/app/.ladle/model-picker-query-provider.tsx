import { useMemo, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AvailableModel,
  ProviderComposerAction,
  ProviderInfo,
  ReasoningLevel,
} from "@cloudroom/domain";
import type { SystemExecutionOptionsResponse } from "@cloudroom/server-contract";
import type { PickerOption } from "../src/components/pickers/OptionPicker";
import type { ModelPickerOption } from "../src/components/pickers/model-picker-option";
import {
  hostsQueryKey,
  systemConfigQueryKey,
  systemExecutionOptionsQueryKey,
} from "../src/hooks/queries/query-keys";
import { makeSystemConfig } from "../src/test/fixtures/system-config";
import {
  STORY_CLAUDE_CODE_MODELS,
  STORY_CLAUDE_CODE_MORE_MODELS,
  STORY_CLAUDE_REASONING,
  STORY_CODEX_MODELS,
  STORY_CODEX_REASONING,
  STORY_PI_MODELS,
  STORY_PI_REASONING,
  STORY_PROVIDER_OPTIONS,
  STORY_SERVICE_TIER_SUPPORT,
} from "./story-fixtures";

const PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;

const COMPOSER_ACTIONS: Record<string, readonly ProviderComposerAction[]> = {
  codex: [
    { kind: "skills", trigger: "/" },
    {
      kind: "plan",
      command: { trigger: "/", name: "plan", trailingText: " " },
    },
    {
      kind: "goal",
      command: { trigger: "/", name: "goal", trailingText: " " },
    },
  ],
  "claude-code": [
    { kind: "skills", trigger: "/" },
    {
      kind: "plan",
      command: { trigger: "/", name: "plan", trailingText: " " },
    },
  ],
  pi: [],
};

const PROVIDERS: ProviderInfo[] = STORY_PROVIDER_OPTIONS.map((p) => ({
  id: p.value,
  pluginId: `provider-${p.value}`,
  displayName: p.label,
  logoUrl: null,
  available: true,
  maintenance: { health: true, usage: true, installation: true },
  composerActions: [...(COMPOSER_ACTIONS[p.value] ?? [])],
  completedTurnDisplay: "collapse",
  capabilities: {
    supportsThreadArchive: true,
    supportsThreadRename: true,
    supportsServiceTier: STORY_SERVICE_TIER_SUPPORT[p.value] ?? false,
    supportsNativeUserQuestion: true,
    supportsFork: true,
    supportsSessionRewind: true,
    modelCatalogScope: "workspace",
    permissionModes: [...PERMISSION_MODES],
  },
}));

function toAvailableModels(
  list: readonly (ModelPickerOption & {
    reasoningOptions?: readonly PickerOption<ReasoningLevel>[];
  })[],
  fallbackReasoning: readonly PickerOption<ReasoningLevel>[],
  markFirstDefault = true,
): AvailableModel[] {
  return list.map((item, idx) => {
    const levels = item.reasoningOptions ?? fallbackReasoning;
    const defaultEffort =
      levels.find((o) => o.value === "medium")?.value ??
      levels[0]?.value ??
      "medium";
    return {
      id: item.value,
      model: item.value,
      displayName: item.label,
      ...(item.routeProviderId
        ? { routeProviderId: item.routeProviderId }
        : {}),
      description: "",
      supportedReasoningEfforts: levels.map((o) => ({
        reasoningEffort: o.value,
        description: o.label,
      })),
      defaultReasoningEffort: defaultEffort,
      isDefault: markFirstDefault && idx === 0,
    };
  });
}

function buildOptions(
  models: AvailableModel[],
  more: AvailableModel[] = [],
): SystemExecutionOptionsResponse {
  return {
    providers: PROVIDERS,
    models,
    selectedOnlyModels: more,
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function seedClient(environmentId: string | null): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
    },
  });

  const byProvider: Record<string, SystemExecutionOptionsResponse> = {
    codex: buildOptions(
      toAvailableModels(STORY_CODEX_MODELS, STORY_CODEX_REASONING),
    ),
    "claude-code": buildOptions(
      toAvailableModels(STORY_CLAUDE_CODE_MODELS, STORY_CLAUDE_REASONING),
      toAvailableModels(
        STORY_CLAUDE_CODE_MORE_MODELS,
        STORY_CLAUDE_REASONING,
        false,
      ),
    ),
    pi: buildOptions(toAvailableModels(STORY_PI_MODELS, STORY_PI_REASONING)),
  };

  for (const [providerId, data] of Object.entries(byProvider)) {
    client.setQueryData(
      systemExecutionOptionsQueryKey({
        environmentId,
        hostId: null,
        providerId,
      }),
      data,
    );
  }
  client.setQueryData(hostsQueryKey(), []);
  client.setQueryData(systemConfigQueryKey(), makeSystemConfig());
  return client;
}

export function ModelPickerStoryQueryProvider({
  children,
  environmentId = null,
}: {
  children: ReactNode;
  environmentId?: string | null;
}) {
  const client = useMemo(() => seedClient(environmentId), [environmentId]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
