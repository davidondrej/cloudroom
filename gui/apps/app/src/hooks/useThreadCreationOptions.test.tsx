// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type {
  SystemExecutionOptionsResponse,
  SystemProviderStatesResponse,
} from "@cloudroom/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  ACP_AGENT_MANAGED_REASONING_EFFORT,
  type ProviderModelCatalogScope,
} from "@cloudroom/domain";
import type { QueryClient } from "@tanstack/react-query";
import {
  hostsQueryKey,
  systemConfigQueryKey,
  systemProvidersQueryKey,
} from "./queries/query-keys";
import { getProjectScopedStorageKey } from "@/lib/settings/storage";
import {
  selectPreferredReadyProvider,
  useThreadCreationOptions,
} from "./useThreadCreationOptions";
import {
  providerListCacheKey,
  writeCachedProviderList,
} from "@/lib/settings/caches";
import { makeProviderInfo } from "@cloudroom/test-helpers/domain-fixtures";

const PROJECT_ID = "proj_prompt_defaults";
const GLOBAL_PROVIDER_ID = "global-provider";
const PROJECT_PROVIDER_ID = "project-provider";

vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    cloudroom: {
      status: vi.fn(),
      claudeAuth: vi.fn(),
      codexAuth: vi.fn(),
    },
    system: {
      executionOptions: vi.fn(),
      providerStates: vi.fn(),
    },
  },
}));

function readyProviderStates(providerId: string): SystemProviderStatesResponse {
  return {
    providers: [
      {
        providerId,
        displayName: providerId,
        status: "ready",
        statusMessage: null,
        planLabel: null,
        accountEmail: null,
        installedVersion: null,
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
      },
    ],
  };
}

function seedDeclaredCatalogScope(
  queryClient: QueryClient,
  providerId: string,
  modelCatalogScope: ProviderModelCatalogScope,
): void {
  const template = executionOptionsResponse().providers[0];
  if (template === undefined) {
    throw new Error("fixture has no provider to clone");
  }
  queryClient.setQueryData(
    systemProvidersQueryKey({
      capability: null,
      environmentId: null,
      hostId: null,
    }),
    [
      {
        ...template,
        id: providerId,
        capabilities: { ...template.capabilities, modelCatalogScope },
      },
    ],
  );
}

function rememberedProviders() {
  const base = executionOptionsResponse().providers;
  const template = base[0];
  if (template === undefined) {
    throw new Error("execution-options fixture has no provider");
  }
  return [
    {
      ...template,
      id: "codex",
      displayName: "Codex",
      logoUrl: "/api/v1/system/providers/codex/logo",
    },
    ...base,
  ];
}

function executionOptionsResponse(): SystemExecutionOptionsResponse {
  return {
    providers: [
      makeProviderInfo({
        id: GLOBAL_PROVIDER_ID,
        displayName: "Global Provider",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [
          { kind: "skills", trigger: "/" },
          {
            kind: "plan",
            command: { trigger: "/", name: "plan", trailingText: " " },
          },
        ],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
      makeProviderInfo({
        id: PROJECT_PROVIDER_ID,
        displayName: "Project Provider",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [{ kind: "skills", trigger: "/" }],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
    ],
    models: [
      {
        id: "global-model",
        model: "global-model",
        displayName: "Global Model",
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: true,
      },
      {
        id: "project-model",
        model: "project-model",
        displayName: "Project Model",
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
    selectedOnlyModels: [],
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function providerExecutionOptionsResponse(
  providerId: string | undefined,
): SystemExecutionOptionsResponse {
  const base = executionOptionsResponse();
  const isProjectProvider = providerId === PROJECT_PROVIDER_ID;
  const modelPrefix = isProjectProvider ? "project" : "global";
  return {
    ...base,
    models: [
      {
        id: `${modelPrefix}-default`,
        model: `${modelPrefix}-default`,
        displayName: `${modelPrefix} default`,
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "" },
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: isProjectProvider ? "high" : "low",
        isDefault: true,
      },
      {
        id: `${modelPrefix}-remembered`,
        model: `${modelPrefix}-remembered`,
        displayName: `${modelPrefix} remembered`,
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
  };
}

function claudeExecutionOptionsResponse(): SystemExecutionOptionsResponse {
  return {
    providers: [
      makeProviderInfo({
        id: "claude-code",
        displayName: "Claude Code",
        logoUrl: null,
        maintenance: { health: true, usage: true, installation: false },
        composerActions: [],
        capabilities: {
          supportsThreadArchive: true,
          supportsThreadRename: true,
          supportsServiceTier: true,
          supportsNativeUserQuestion: true,
          supportsFork: true,
          supportsSessionRewind: true,
          modelCatalogScope: "workspace",
          permissionModes: ["accept-edits", "auto", "full"],
        },
      }),
    ],
    models: [
      {
        id: "claude-opus-4-8[1m]",
        model: "claude-opus-4-8[1m]",
        displayName: "Opus 4.8 (1M)",
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "high",
        isDefault: true,
      },
      {
        id: "claude-sonnet-5",
        model: "claude-sonnet-5",
        displayName: "Sonnet 5",
        description: "",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium", description: "" },
          { reasoningEffort: "high", description: "" },
        ],
        defaultReasoningEffort: "medium",
        isDefault: false,
      },
    ],
    selectedOnlyModels: [],
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function claudeThreadCreationArgs(resetKey: string, initialModel: string) {
  return {
    scope: "component-local" as const,
    resetKey,
    initialProviderId: "claude-code",
    initialModel,
    initialReasoningLevel: "high" as const,
    initialPermissionMode: "full" as const,
  };
}

function setProjectScopedValue(baseKey: string, value: string): void {
  window.localStorage.setItem(
    getProjectScopedStorageKey(baseKey, PROJECT_ID),
    value,
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  vi.mocked(sdk.system.executionOptions).mockResolvedValue(
    executionOptionsResponse(),
  );
  vi.mocked(sdk.system.providerStates).mockResolvedValue({ providers: [] });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("useThreadCreationOptions", () => {
  it("keeps the selected remembered provider branded while models load", () => {
    window.localStorage.setItem("room.promptbox.provider", "codex");
    writeCachedProviderList(
      providerListCacheKey({ environmentId: null, hostId: null }),
      rememberedProviders(),
    );
    vi.mocked(sdk.system.executionOptions).mockImplementation(
      () => new Promise(() => undefined),
    );

    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    expect(result.current.isLoadingModels).toBe(true);
    expect(result.current.selectedProviderId).toBe("codex");
    expect(
      result.current.providerOptions.find((option) => option.value === "codex")
        ?.icon,
    ).toBeDefined();
  });

  it("does not switch away from a provider when its failed plugin response arrives", async () => {
    window.localStorage.setItem("room.promptbox.provider", "codex");
    writeCachedProviderList(
      providerListCacheKey({ environmentId: null, hostId: null }),
      rememberedProviders(),
    );
    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    const optionsPromise = new Promise<SystemExecutionOptionsResponse>(
      (resolve) => {
        resolveOptions = resolve;
      },
    );
    vi.mocked(sdk.system.executionOptions).mockReturnValue(optionsPromise);
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    act(() => {
      result.current.setSelectedProviderId("codex");
    });
    expect(result.current.selectedProviderId).toBe("codex");

    const base = executionOptionsResponse();
    const templateProvider = base.providers[0];
    if (templateProvider === undefined) {
      throw new Error("execution-options fixture has no provider");
    }
    act(() => {
      resolveOptions({
        ...base,
        providers: [
          {
            ...templateProvider,
            id: "codex",
            pluginId: "provider-codex",
            displayName: "Codex",
            available: false,
          },
          ...base.providers,
        ],
        models: [],
        modelLoadError: {
          providerId: "codex",
          code: "provider_unavailable",
        },
      });
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("codex");
      expect(result.current.modelLoadError).toEqual({
        providerId: "codex",
        code: "provider_unavailable",
      });
      expect(
        result.current.providerOptions.map((option) => option.value),
      ).toContain("codex");
    });
  });

  it("uses the model default for providers without reasoning history", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.reasoningLevel).toBe("low");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("high");
    });
  });

  it("follows each model's default effort until one is picked (#656)", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({ initialProviderId: PROJECT_PROVIDER_ID }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => expect(result.current.reasoningLevel).toBe("high"));
    const pick = (model: string) =>
      act(() =>
        result.current.setProviderModelReasoning({
          providerId: PROJECT_PROVIDER_ID,
          model,
        }),
      );
    pick("project-remembered");
    await waitFor(() => expect(result.current.reasoningLevel).toBe("medium"));
    act(() => result.current.setSelectedModel("project-default"));
    await waitFor(() => expect(result.current.reasoningLevel).toBe("high"));
    expect(result.current.executionInputSources.reasoningLevel).toBeUndefined();
  });

  it("keeps a supported effort when ACP reports a placeholder instead of a real medium-only model (#712)", async () => {
    const response = executionOptionsResponse();
    response.providers[0]!.reasoningLevels = [
      { id: "medium", label: "Medium" },
      { id: "max", label: "Max" },
    ];
    response.models[0]!.supportedReasoningEfforts = [ACP_AGENT_MANAGED_REASONING_EFFORT];
    response.models[1]!.supportedReasoningEfforts = [{ reasoningEffort: "medium", description: "Medium" }];
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(response);
    const { result } = renderHook(
      () => useThreadCreationOptions({ initialProviderId: GLOBAL_PROVIDER_ID, initialReasoningLevel: "max" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => expect(result.current.selectedModel).toBe("global-model"));
    expect(result.current.reasoningLevel).toBe("max");
    expect(result.current.reasoningOptions).toEqual([]);

    act(() => result.current.setReasoningLevel("ultra"));
    expect(result.current.reasoningLevel).toBe("max");
    act(() => result.current.setSelectedModel("project-model"));
    expect(result.current.reasoningLevel).toBe("medium");
    expect(result.current.reasoningOptions.map((option) => option.value)).toEqual(["medium"]);
  });

  it("persists the reconciled reasoning level when switching to a shorter model ladder", async () => {
    const response = executionOptionsResponse();
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...response,
      models: [
        {
          id: "wide-model",
          model: "wide-model",
          displayName: "Wide Model",
          description: "",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
            { reasoningEffort: "xhigh", description: "" },
            { reasoningEffort: "max", description: "" },
          ],
          defaultReasoningEffort: "medium",
          isDefault: true,
        },
        {
          id: "short-model",
          model: "short-model",
          displayName: "Short Model",
          description: "",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
          ],
          defaultReasoningEffort: "medium",
          isDefault: false,
        },
      ],
    });
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "wide-model",
          initialReasoningLevel: "max",
        }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("wide-model");
      expect(result.current.reasoningLevel).toBe("max");
    });

    act(() => {
      result.current.setSelectedModel("short-model");
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("short-model");
      expect(result.current.reasoningLevel).toBe("high");
      expect(result.current.executionInputSources.reasoningLevel).toBe(
        "client-preference",
      );
    });

    act(() => {
      result.current.setSelectedModel("wide-model");
    });

    await waitFor(() => {
      expect(result.current.reasoningLevel).toBe("high");
    });
  });

  it("applies a fork provider, model, and reasoning seed atomically", async () => {
    window.localStorage.setItem("room.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
    });
    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setProviderModelReasoning({
        providerId: PROJECT_PROVIDER_ID,
        model: "project-remembered",
        reasoningLevel: "high",
      });
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("high");
    });

    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("high");
    });
  });

  it("migrates legacy model preferences without leaking them to another provider", async () => {
    window.localStorage.setItem("room.promptbox.provider", GLOBAL_PROVIDER_ID);
    window.localStorage.setItem("room.promptbox.model", "global-remembered");
    window.localStorage.setItem("room.promptbox.reasoning", "medium");
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { result } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
    });
    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("high");
    });
    expect(window.localStorage.getItem("room.promptbox.model")).toBeNull();

    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });
  });

  it("restores each provider's model and reasoning selection", async () => {
    window.localStorage.setItem("room.promptbox.provider", GLOBAL_PROVIDER_ID);
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result, unmount } = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
      expect(result.current.reasoningLevel).toBe("low");
    });

    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("high");
    });

    act(() => {
      result.current.setSelectedModel("project-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });

    unmount();
    const reloaded = renderHook(
      () => useThreadCreationOptions({ scope: "new-thread" }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => {
      expect(reloaded.result.current.selectedProviderId).toBe(
        PROJECT_PROVIDER_ID,
      );
      expect(reloaded.result.current.selectedModel).toBe("project-remembered");
      expect(reloaded.result.current.reasoningLevel).toBe("medium");
    });
    act(() => {
      reloaded.result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });
    await waitFor(() => {
      expect(reloaded.result.current.selectedModel).toBe("global-remembered");
      expect(reloaded.result.current.reasoningLevel).toBe("medium");
    });
  });

  it("refreshes untouched Fast defaults but preserves an unsent choice until thread reset", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result, rerender } = renderHook(
      ({ tier, threadId }: { tier: "fast" | "default"; threadId: string }) =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: threadId,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialServiceTier: tier,
        }),
      { wrapper, initialProps: { tier: "fast", threadId: "thr_one" } },
    );
    await waitFor(() => expect(result.current.serviceTier).toBe("fast"));
    rerender({ tier: "default", threadId: "thr_one" });
    expect(result.current.serviceTier).toBe("default");
    act(() => result.current.setServiceTier("fast"));
    rerender({ tier: "fast", threadId: "thr_one" });
    rerender({ tier: "default", threadId: "thr_one" });
    expect(result.current.serviceTier).toBe("fast");
    rerender({ tier: "default", threadId: "thr_two" });
    expect(result.current.serviceTier).toBe("default");
  });

  it("keeps provider selections local in component-local composers", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(async (args) =>
      providerExecutionOptionsResponse(args?.providerId),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-default");
    });
    act(() => {
      result.current.setSelectedModel("global-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(PROJECT_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("project-default");
      expect(result.current.reasoningLevel).toBe("high");
    });
    act(() => {
      result.current.setSelectedModel("project-remembered");
      result.current.setReasoningLevel("medium");
    });
    act(() => {
      result.current.setSelectedProviderId(GLOBAL_PROVIDER_ID);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("global-remembered");
      expect(result.current.reasoningLevel).toBe("medium");
    });
    expect(window.localStorage.getItem("room.promptbox.model")).toBeNull();
  });

  it("preserves a model's nested provider route for the picker", async () => {
    const response = executionOptionsResponse();
    const firstModel = response.models[0];
    if (!firstModel) throw new Error("Expected a model fixture");
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...response,
      models: [
        { ...firstModel, routeProviderId: "openai-codex" },
        ...response.models.slice(1),
      ],
    });
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.modelOptions[0]).toEqual({
        value: "global-model",
        label: "Global Model",
        routeProviderId: "openai-codex",
      });
    });
  });

  it("routes root-composer provider discovery through the selected project host", async () => {
    window.localStorage.setItem("room.promptbox.provider", GLOBAL_PROVIDER_ID);
    window.localStorage.setItem("room.promptbox.model", "global-model");
    window.localStorage.setItem("room.promptbox.service-tier", "default");
    window.localStorage.setItem("room.promptbox.reasoning", "high");
    window.localStorage.setItem(
      "room.promptbox.permission-mode",
      "workspace-write",
    );
    window.localStorage.setItem(
      "room.promptbox.environment",
      "host:global-host:worktree",
    );

    setProjectScopedValue("room.promptbox.provider", PROJECT_PROVIDER_ID);
    setProjectScopedValue("room.promptbox.model", "project-model");
    setProjectScopedValue("room.promptbox.service-tier", "fast");
    setProjectScopedValue("room.promptbox.reasoning", "low");
    setProjectScopedValue("room.promptbox.permission-mode", "readonly");
    setProjectScopedValue(
      "room.promptbox.environment",
      "host:project-host:local",
    );

    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          resolveProviderRouting: (value) =>
            value === "provider:project-checkout"
              ? { hostId: "project-host" }
              : {},
          initialProviderId: "initial-provider",
          initialModel: "initial-model",
          initialServiceTier: "fast",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "provider:git-worktree",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "project-host",
          providerId: GLOBAL_PROVIDER_ID,
        }),
      );
      expect(sdk.system.executionOptions).not.toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "project-host",
          providerId: PROJECT_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.selectedProviderComposerActions).toEqual([
        { kind: "skills", trigger: "/" },
        {
          kind: "plan",
          command: { trigger: "/", name: "plan", trailingText: " " },
        },
      ]);
      expect(result.current.selectedModel).toBe("global-model");
      expect(result.current.serviceTier).toBe("default");
      expect(result.current.reasoningLevel).toBe("high");
      expect(result.current.permissionMode).toBe("accept-edits");
      expect(result.current.environmentSelectionValue).toBe(
        "provider:project-checkout",
      );
      expect(result.current.executionOptionsRouting).toEqual({
        hostId: "project-host",
      });
    });
  });

  it("disables permission modes above the machine's permission limit", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...executionOptionsResponse(),
      permissionCeiling: "auto",
    });
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "host:capped-host:local",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(
        result.current.permissionModeOptions.map((option) => [
          option.value,
          option.disabled ?? false,
        ]),
      ).toEqual([
        ["accept-edits", false],
        ["auto", false],
        ["full", true],
      ]);
      expect(result.current.permissionMode).toBe("auto");
    });
    expect(
      result.current.permissionModeOptions.find(
        (option) => option.value === "full",
      )?.disabledReason,
    ).toContain("permission limit");
  });

  it("uses the cached machine limit before the routed answer lands", async () => {
    let resolveExecutionOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void;
    vi.mocked(sdk.system.executionOptions).mockReturnValue(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveExecutionOptions = resolve;
      }),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(hostsQueryKey(), [
      {
        id: "capped-host",
        name: "capped",
        type: "persistent",
        status: "connected",
        maxPermissionMode: "accept-edits",
        lastSeenAt: null,
        lastRejectedProtocolVersion: null,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialPermissionMode: "full",
          initialEnvironmentSelectionValue: "host:capped-host:local",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(
        result.current.permissionModeOptions.find(
          (option) => option.value === "full",
        )?.disabled,
      ).toBe(true);
    });
    resolveExecutionOptions!(executionOptionsResponse());
  });

  it("persists new-thread environment selection under the project key", () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
        }),
      { wrapper },
    );

    act(() => {
      result.current.setEnvironmentSelectionValue("host:project-host:worktree");
    });

    expect(window.localStorage.getItem("room.promptbox.environment")).toBeNull();
    expect(
      window.localStorage.getItem(
        getProjectScopedStorageKey("room.promptbox.environment", PROJECT_ID),
      ),
    ).toBe("host:project-host:worktree");
  });

  it("migrates a stored legacy worktree selection to the worktree provider", () => {
    const { wrapper } = createQueryClientTestHarness();
    window.localStorage.setItem(
      getProjectScopedStorageKey("room.promptbox.environment", PROJECT_ID),
      "host:project-host:worktree",
    );

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
        }),
      { wrapper },
    );

    expect(result.current.environmentSelectionValue).toBe(
      "provider:git-worktree",
    );
  });

  it("routes a host-scoped component-local catalog by the environment's host", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    seedDeclaredCatalogScope(queryClient, "claude-code", "host");

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: "env_follow_up",
          environmentHostId: "host_follow_up",
          resetKey: "thr_host_scoped",
          initialProviderId: "claude-code",
          initialModel: "claude-opus-5",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: "host_follow_up",
          providerId: "claude-code",
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        hostId: "host_follow_up",
      });
    });
  });

  it("re-routes to the host once the first probe's own roster declares host scope", async () => {
    const hostScoped = executionOptionsResponse();
    const [provider] = hostScoped.providers;
    if (provider === undefined) throw new Error("fixture has no provider");
    provider.capabilities = {
      ...provider.capabilities,
      modelCatalogScope: "host",
    };
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(hostScoped);

    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: "env_follow_up",
          environmentHostId: "host_follow_up",
          resetKey: "thr_cold_cache",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "model-a",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({ environmentId: "env_follow_up" }),
      );
    });
    await waitFor(() => {
      expect(result.current.executionOptionsRouting).toEqual({
        hostId: "host_follow_up",
      });
    });
  });

  it("keeps a workspace-scoped component-local catalog routed by environment", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    seedDeclaredCatalogScope(queryClient, "pi", "workspace");

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: "env_follow_up",
          environmentHostId: "host_follow_up",
          resetKey: "thr_workspace_scoped",
          initialProviderId: "pi",
          initialModel: "anthropic/opus",
          initialReasoningLevel: "medium",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env_follow_up",
          hostId: undefined,
          providerId: "pi",
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        environmentId: "env_follow_up",
      });
    });
  });

  it("loads provider composer actions for environmentless component-local threads", async () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          environmentId: undefined,
          resetKey: "thr_environmentless",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "global-model",
          initialServiceTier: "default",
          initialReasoningLevel: "medium",
          initialPermissionMode: "accept-edits",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          providerId: GLOBAL_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(GLOBAL_PROVIDER_ID);
      expect(result.current.selectedProviderComposerActions).toEqual([
        { kind: "skills", trigger: "/" },
        {
          kind: "plan",
          command: { trigger: "/", name: "plan", trailingText: " " },
        },
      ]);
    });
  });

  it("keeps the thread model even when the list drops it and effort changes", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "thr_stale_model",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "claude-mythos-5",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.modelCatalogIsVerified).toBe(true);
      expect(result.current.selectedModel).toBe("claude-mythos-5");
      expect(result.current.activeModel).toBeUndefined();
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
    act(() => result.current.setReasoningLevel("medium"));
    expect(result.current.executionInputSources.model).toBeUndefined();
  });

  it("keeps an unlisted project default when creating a new thread", async () => {
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferenceProjectId: PROJECT_ID,
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "removed-project-default",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.modelCatalogIsVerified).toBe(true);
      expect(result.current.selectedModel).toBe("removed-project-default");
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("keeps an existing model when provider discovery fails temporarily", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValueOnce({
      ...executionOptionsResponse(),
      modelLoadError: { providerId: GLOBAL_PROVIDER_ID, code: "failed" },
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          resetKey: "thr_model_discovery_failure",
          initialProviderId: GLOBAL_PROVIDER_ID,
          initialModel: "still-valid-model",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.modelLoadFailed).toBe(true);
      expect(result.current.selectedModel).toBe("still-valid-model");
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("keeps an exact context variant through a cold-cache probe", async () => {
    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    vi.mocked(sdk.system.executionOptions).mockReturnValueOnce(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveOptions = resolve;
      }),
    );
    const { wrapper, queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(["cloudroom-connection"], {
      harnesses: [{
        id: "claude-code",
        models: ["opus", "claude-opus-5-6"].map((model) => ({ model, reasoning_levels: ["high"] })),
      }],
    });
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "component-local",
          cloud: true,
          resetKey: "thr_claude_preload",
          initialProviderId: "claude-code",
          initialModel: "claude-opus-5-6[1m]",
          initialReasoningLevel: "high",
          initialPermissionMode: "full",
        }),
      { wrapper },
    );

    expect(result.current.modelOptions).toEqual([]);
    expect(result.current.selectedModel).toBe("claude-opus-5-6[1m]");
    expect(result.current.executionInputSources.model).toBeUndefined();

    act(() => {
      resolveOptions(claudeExecutionOptionsResponse());
    });

    await waitFor(() => {
      expect(result.current.modelOptions.map((m) => m.label)).toEqual([
        "Opus 5.6 (1M)", "Opus 4.8 (1M)", "Sonnet 5", "Opus 5.6",
      ]);
      expect(result.current.selectedModel).toBe("claude-opus-5-6[1m]");
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("preloads the account's real model ids so a preload-window pick survives", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue(
      claudeExecutionOptionsResponse(),
    );

    const first = renderHook(
      () =>
        useThreadCreationOptions(
          claudeThreadCreationArgs("thr_cached_first", "claude-opus-4-8[1m]"),
        ),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => {
      expect(
        first.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["claude-opus-4-8[1m]", "claude-sonnet-5"]);
    });
    first.unmount();

    let resolveOptions: (
      value: SystemExecutionOptionsResponse,
    ) => void = () => {};
    vi.mocked(sdk.system.executionOptions).mockReturnValueOnce(
      new Promise<SystemExecutionOptionsResponse>((resolve) => {
        resolveOptions = resolve;
      }),
    );
    const second = renderHook(
      () =>
        useThreadCreationOptions(
          claudeThreadCreationArgs("thr_cached_second", "claude-sonnet-5"),
        ),
      { wrapper: createQueryClientTestHarness().wrapper },
    );

    await waitFor(() => {
      expect(
        second.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["claude-opus-4-8[1m]", "claude-sonnet-5"]);
    });
    expect(second.result.current.selectedModel).toBe("claude-sonnet-5");

    act(() => {
      resolveOptions(claudeExecutionOptionsResponse());
    });

    await waitFor(() => {
      expect(second.result.current.selectedModel).toBe("claude-sonnet-5");
      expect(second.result.current.executionInputSources.model).toBeUndefined();
    });
  });

  it("lets the server resolve the catalog default when no selection exists", async () => {
    const { wrapper } = createQueryClientTestHarness();

    renderHook(() => useThreadCreationOptions(), { wrapper });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: undefined,
          hostId: undefined,
          providerId: undefined,
        }),
      );
    });
  });

  it("latches the initial ready provider instead of resolving it again after a machine switch", async () => {
    window.localStorage.setItem(
      "room.promptbox.environment",
      "provider:project-checkout",
    );
    vi.mocked(sdk.system.providerStates).mockImplementation(async (args) =>
      args?.hostId === "remote-host"
        ? readyProviderStates(PROJECT_PROVIDER_ID)
        : readyProviderStates(GLOBAL_PROVIDER_ID),
    );
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
          resolveProviderRouting: (value) =>
            value === "provider:project-checkout"
              ? { hostId: "remote-host" }
              : value === "provider:git-worktree"
                ? { hostId: "second-host" }
                : {},
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.system.providerStates).toHaveBeenCalledWith({
        environmentId: undefined,
        hostId: "remote-host",
        signal: expect.any(AbortSignal),
      });
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
      expect(result.current.executionInputSources).toMatchObject({
        providerId: "client-preference",
      });
      expect(result.current.executionInputSources.model).toBeUndefined();
    });
    const initialDiscoveryCallCount = vi.mocked(sdk.system.providerStates).mock
      .calls.length;

    act(() => {
      result.current.setEnvironmentSelectionValue("provider:git-worktree");
    });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          hostId: "second-host",
          providerId: PROJECT_PROVIDER_ID,
        }),
      );
      expect(result.current.selectedProviderId).toBe(PROJECT_PROVIDER_ID);
    });
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(
      initialDiscoveryCallCount,
    );
    expect(sdk.system.providerStates).not.toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "second-host" }),
    );
  });

  it("offers a self-hosted Core's Hermes models for Cloud, or its default when it lists none", async () => {
    const levels = ["none", "low", "medium", "high", "xhigh", "max"];
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [makeProviderInfo({ id: "acp-hermes-agent" })],
      models: [
        {
          ...claudeExecutionOptionsResponse().models[0]!,
          id: "mac/only",
          model: "mac/only",
        },
      ],
    });
    const status = (models?: unknown) =>
      new Response(
        JSON.stringify({
          ready: true,
          selfHosted: true,
          projectId: null,
          repository: null,
          model: null,
          error: null,
          harnesses: [{ id: "hermes", reasoning_levels: levels, models }],
        }),
      );
    const fetchMock = vi.fn(async () =>
      status([{ model: "vps/a", reasoning_levels: levels }]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const args = {
      cloud: true,
      scope: "component-local" as const,
      resetKey: "hermes",
      initialProviderId: "acp-hermes-agent",
    };
    const first = renderHook(() => useThreadCreationOptions(args), {
      wrapper: createQueryClientTestHarness().wrapper,
    });
    await waitFor(() => {
      expect(
        first.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["vps/a"]);
    });
    expect(first.result.current.selectedModel).toBe("vps/a");
    expect(first.result.current.reasoningLevel).toBe("medium");
    first.unmount();
    // A Core that predates the Hermes catalog still runs its configured default.
    fetchMock.mockImplementation(async () => status());
    const second = renderHook(() => useThreadCreationOptions(args), {
      wrapper: createQueryClientTestHarness().wrapper,
    });
    await waitFor(() => {
      expect(
        second.result.current.modelOptions.map((option) => option.value),
      ).toEqual(["default"]);
    });
    expect(second.result.current.selectedModel).toBe("default");
  });

  it("keeps self-hosted Cloud Hermes selected when the Mac lists Hermes only on request", async () => {
    vi.mocked(sdk.system.executionOptions).mockImplementation(
      async (query) => ({
        ...claudeExecutionOptionsResponse(),
        providers: [
          ...claudeExecutionOptionsResponse().providers,
          ...(query?.providerId === "acp-hermes-agent"
            ? [makeProviderInfo({ id: "acp-hermes-agent" })]
            : []),
        ],
      }),
    );
    const hermes = { model: "vps/a", reasoning_levels: ["medium"] };
    const status = {
      ready: true,
      selfHosted: true,
      projectId: null,
      repository: null,
      model: null,
      error: null,
      harnesses: [
        { id: "hermes", reasoning_levels: ["medium"], models: [hermes] },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(status))),
    );
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          cloud: true,
          scope: "component-local",
          resetKey: "hermes-missing",
          initialProviderId: "acp-hermes-agent",
        }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalled();
      expect(result.current.modelOptions.map((option) => option.value)).toEqual(
        ["vps/a"],
      );
    });
    expect(result.current.selectedProviderId).toBe("acp-hermes-agent");
  });

  it("offers a self-hosted Core's configured Pi provider and model first for Cloud", async () => {
    const pc = (model: string) => ({
      ...claudeExecutionOptionsResponse().models[0]!,
      id: model,
      model,
      isDefault: false,
    });
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [makeProviderInfo({ id: "pi" })],
      models: [pc("pc/a"), pc("pc/b")],
    });
    const status = {
      ready: true,
      selfHosted: true,
      projectId: null,
      repository: null,
      model: null,
      error: null,
      harnesses: [
        { id: "pi", model: "vps-model", provider: "vps", reasoning_levels: ["none", "medium"] },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(status))),
    );
    const { wrapper } = createQueryClientTestHarness();
    const args = { scope: "new-thread" as const, initialProviderId: "pi" };
    const cloud = renderHook(
      () => useThreadCreationOptions({ ...args, cloud: true }),
      { wrapper },
    );
    await waitFor(() => {
      expect(cloud.result.current.modelOptions.map((option) => option.value)).toEqual(
        ["vps/vps-model", "pc/a", "pc/b"],
      );
    });
    expect(cloud.result.current.selectedModel).toBe("vps/vps-model");
    // No model-specific levels: the Core's Pi levels show, and an untouched effort starts on the model's own.
    expect(cloud.result.current.reasoningOptions.map((option) => option.value)).toEqual(["none", "medium"]);
    expect(cloud.result.current.reasoningLevel).toBe("medium");
    expect(cloud.result.current.reasoningLevelIsModelDefault).toBe(true);
    act(() => cloud.result.current.setReasoningLevel("none"));
    expect(cloud.result.current.reasoningLevel).toBe("none");
    expect(cloud.result.current.reasoningLevelIsModelDefault).toBe(false);
    act(() => cloud.result.current.setSelectedModel("pc/b"));
    expect(cloud.result.current.reasoningLevelIsModelDefault).toBe(false);
    act(() => cloud.result.current.setSelectedModel("vps/vps-model"));
    act(() => cloud.result.current.setSelectedProviderId("pi"));
    expect(cloud.result.current.selectedModel).toBe("vps/vps-model");
    expect(cloud.result.current.reasoningLevelIsModelDefault).toBe(true);
    // The Core-only pick doesn't replace the Pi model Local threads remember.
    const local = renderHook(() => useThreadCreationOptions(args), { wrapper });
    await waitFor(() => {
      expect(local.result.current.selectedModel).toBe("pc/b");
    });
  });

  it("routes reusable root-composer worktrees through their environment", async () => {
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
        }),
      { wrapper },
    );

    act(() => {
      result.current.setEnvironmentSelectionValue("reuse:env-remote");
    });

    await waitFor(() => {
      expect(sdk.system.executionOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-remote",
          hostId: undefined,
          providerId: undefined,
        }),
      );
      expect(result.current.executionOptionsRouting).toEqual({
        environmentId: "env-remote",
      });
    });
  });

  it("falls back to Codex when Claude is not ready, else Cloudroom Agent", async () => {
    const visible = (id: string | null | undefined) => id ?? "";
    expect(
      selectPreferredReadyProvider({
        providers: [
          { providerId: "claude-code", status: "unauthenticated" },
          { providerId: "codex", status: "ready" },
          { providerId: "cloudroom-agent", status: "ready" },
        ],
        visibleProvider: visible,
      }),
    ).toBe("codex");
    expect(
      selectPreferredReadyProvider({
        providers: [
          { providerId: "claude-code", status: "not_installed" },
          { providerId: "codex", status: "unauthenticated" },
          { providerId: "cloudroom-agent", status: "unauthenticated" },
        ],
        visibleProvider: visible,
      }),
    ).toBe("cloudroom-agent");

    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [
        makeProviderInfo({ id: "claude-code", displayName: "Claude Code" }),
        makeProviderInfo({ id: "codex", displayName: "Codex" }),
        makeProviderInfo({ id: "cloudroom-agent", displayName: "Cloudroom Agent" }),
      ],
    });
    vi.mocked(sdk.system.providerStates).mockResolvedValue({
      providers: [
        { ...readyProviderStates("claude-code").providers[0]!, status: "unauthenticated" },
        { ...readyProviderStates("codex").providers[0]!, status: "unauthenticated" },
        { ...readyProviderStates("cloudroom-agent").providers[0]!, status: "ready" },
      ],
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
        }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("cloudroom-agent");
      expect(result.current.executionInputSources.providerId).toBe(
        "client-preference",
      );
    });
  });

  it("preserves generalSettings.defaultProviderId instead of overriding it with the fallback", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [
        makeProviderInfo({ id: "claude-code", displayName: "Claude Code" }),
        makeProviderInfo({ id: "codex", displayName: "Codex" }),
      ],
    });
    const { queryClient, wrapper } = createQueryClientTestHarness();
    queryClient.setQueryData(systemConfigQueryKey(), {
      primaryHostId: "host-1",
      generalSettings: {
        defaultProviderId: "claude-code",
        hiddenProviderIds: [],
      },
    });
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
        }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("claude-code");
    });
    expect(sdk.system.providerStates).not.toHaveBeenCalled();
  });

  it("uses Cloud auth instead of local providerStates when resolving default for Cloud target", async () => {
    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [
        makeProviderInfo({ id: "claude-code", displayName: "Claude Code" }),
        makeProviderInfo({ id: "codex", displayName: "Codex" }),
        makeProviderInfo({ id: "cloudroom-agent", displayName: "Cloudroom Agent" }),
      ],
    });
    vi.mocked(sdk.cloudroom.status).mockResolvedValue({
      ready: true,
      selfHosted: false,
      signingIn: false,
      account: { id: "acct_1", email: "user@example.com" },
    } as Awaited<ReturnType<typeof sdk.cloudroom.status>>);
    vi.mocked(sdk.cloudroom.claudeAuth).mockResolvedValue({
      state: "missing",
      email: null,
      plan: null,
      message: null,
      login_id: null,
      verification_url: null,
      user_code: null,
    });
    vi.mocked(sdk.cloudroom.codexAuth).mockResolvedValue({
      state: "connected",
      email: null,
      plan: null,
      message: null,
      login_id: null,
      verification_url: null,
      user_code: null,
    });
    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          cloud: true,
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
        }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("codex");
      expect(result.current.executionInputSources.providerId).toBe(
        "client-preference",
      );
    });
    expect(sdk.system.providerStates).not.toHaveBeenCalled();
  });

  it("never falls back to or latches Cloudroom Agent while readiness is pending, unknown, or empty (#4)", async () => {
    const visible = (id: string | null | undefined) => id ?? "";
    expect(
      selectPreferredReadyProvider({
        providers: [
          { providerId: "claude-code", status: "unknown" },
          { providerId: "cloudroom-agent", status: "ready" },
        ],
        visibleProvider: visible,
      }),
    ).toBeUndefined();
    expect(
      selectPreferredReadyProvider({
        providers: [{ providerId: "cloudroom-agent", status: "unauthenticated" }],
        visibleProvider: visible,
      }),
    ).toBeUndefined();

    vi.mocked(sdk.system.executionOptions).mockResolvedValue({
      ...claudeExecutionOptionsResponse(),
      providers: [
        makeProviderInfo({ id: "claude-code", displayName: "Claude Code" }),
        makeProviderInfo({ id: "cloudroom-agent", displayName: "Cloudroom Agent" }),
      ],
    });
    let resolveStates: (value: SystemProviderStatesResponse) => void = () => {};
    vi.mocked(sdk.system.providerStates).mockReturnValueOnce(
      new Promise<SystemProviderStatesResponse>((resolve) => {
        resolveStates = resolve;
      }),
    );

    const { wrapper } = createQueryClientTestHarness();
    const { result } = renderHook(
      () =>
        useThreadCreationOptions({
          scope: "new-thread",
          preferReadyProviderWhenUnset: true,
        }),
      { wrapper },
    );

    // While providerStates is still pending, stay on Claude (matching loaded models) instead of jumping to Cloudroom Agent.
    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("claude-code");
    });
    expect(result.current.executionInputSources.providerId).toBeUndefined();

    // Once providerStates resolves with definite unauthenticated Claude, then fall back to Cloudroom Agent.
    act(() => {
      resolveStates({
        providers: [
          { ...readyProviderStates("claude-code").providers[0]!, status: "unauthenticated" },
          { ...readyProviderStates("cloudroom-agent").providers[0]!, status: "ready" },
        ],
      });
    });

    await waitFor(() => {
      expect(result.current.selectedProviderId).toBe("cloudroom-agent");
      expect(result.current.executionInputSources.providerId).toBe(
        "client-preference",
      );
    });
  });
});
