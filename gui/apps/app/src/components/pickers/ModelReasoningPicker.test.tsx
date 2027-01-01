// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { DSH, dshModels, type AvailableModel, type ReasoningLevel } from "@cloudroom/domain";
import type {
  SystemExecutionOptionsModelLoadError,
  SystemExecutionOptionsResponse,
  SystemProviderState,
  SystemProvidersQuery,
  TerminalSession,
} from "@cloudroom/server-contract";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemExecutionOptionsQueryKey } from "@/hooks/queries/query-keys";
import { mostUsedModels } from "@/lib/model-usage";
import { sdk } from "@/lib/net/sdk";
import { appToast } from "@/components/ui/app-toast";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  PaneContext,
  type PaneContextValue,
} from "@/views/thread-detail/PaneContext";
import {
  buildModelNavRows,
  ModelReasoningPicker,
  type ModelReasoningPickerSelection,
} from "./ModelReasoningPicker";
import {
  cloudroomStatusSchema,
  resolveCloudFollowUpReasoningOptions,
} from "@/hooks/queries/cloudroom-queries";
import type { PickerOption } from "./OptionPicker";
import type { ProviderPickerOption } from "./model-brand-prefix";
import type { ModelPickerOption } from "./model-picker-option";

type CapturedCommandHandler = (invocation: {
  target: EventTarget | null;
}) => boolean;

const commandHandlers = vi.hoisted(
  () => new Map<string, CapturedCommandHandler>(),
);

vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    system: { executionOptions: vi.fn(async () => ({ providers: [], models: [], selectedOnlyModels: [] })), providerStates: vi.fn() },
    providers: { restartModelDiscovery: vi.fn() },
    cloudroom: {
      localModels: async () => ({
        totalRamGb: 16, downloads: [],
        starterModels: [{
          id: "gemma", displayName: "Gemma", ollamaTag: "gemma",
          hfRepo: "org/gemma-GGUF", ggufFile: "gemma.gguf", minRamGb: 8, sizeGb: 4,
        }],
        models: [{ id: "gemma.gguf", engine: "llamacpp" }],
      }),
      useLocalModel: async () => ({ ready: true, modelId: "gemma.gguf", engine: "llamacpp" }),
    },
    terminals: { create: vi.fn(), close: vi.fn(async () => undefined) },
  },
}));

const providerLogin = vi.hoisted(() => ({
  hostId: null as string | null,
  onDone: () => {},
  start: vi.fn(),
}));
vi.mock("@/components/settings/ProviderLoginButton", () => ({
  useProviderLogin: (hostId: string | null, onDone: () => void) => {
    providerLogin.hostId = hostId;
    providerLogin.onDone = onDone;
    return { start: providerLogin.start, starting: false, drawer: null };
  },
}));

const terminalView = vi.hoisted(() => ({
  onSessionChange: (_: TerminalSession) => {},
}));
vi.mock("@/components/thread/terminal/ThreadTerminalView", () => ({
  ThreadTerminalView: (props: {
    onSessionChange: (next: TerminalSession) => void;
  }) => {
    terminalView.onSessionChange = props.onSessionChange;
    return null;
  },
}));

vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandContext: () => undefined,
  useAppCommandRunner: () => ({
    dispatch: (command: string) =>
      commandHandlers.get(command)?.({ target: null }) ?? false,
    isCommandAvailable: () => false,
  }),
  useAppCommandHandler: (command: string, handler: CapturedCommandHandler) => {
    commandHandlers.set(command, handler);
  },
  useIndexedAppCommandHandlers: (
    commands: readonly string[],
    handler: (
      index: number,
      invocation: { target: EventTarget | null },
    ) => boolean,
  ) => {
    commands.forEach((command, index) => {
      commandHandlers.set(command, (invocation) => handler(index, invocation));
    });
  },
  useAppCommandShortcut: (command: string) =>
    command === "modelPicker.cycleReasoning"
      ? { label: "⌥T", ariaKeyshortcuts: "Alt+T" }
      : null,
  useIsAppCommandModifierHeld: () => false,
}));

const providerOptions: readonly ProviderPickerOption[] = [
  { value: "codex", label: "Codex", brandPrefix: "GPT-" },
  { value: "claude-code", label: "Claude Code", brandPrefix: "Claude " },
];

function ProviderMaskIcon({ className }: { className?: string }) {
  return <span className={className} data-testid="provider-mask-icon" />;
}

const codexModels: readonly PickerOption<string>[] = [
  { value: "gpt-5.5", label: "GPT-5.5" },
];

const manyCodexModels: readonly PickerOption<string>[] = [
  { value: "gpt-5.5", label: "GPT-5.5" },
  { value: "gpt-5.2", label: "GPT-5.2" },
  { value: "gpt-4.1", label: "GPT-4.1" },
  { value: "o3", label: "o3" },
  { value: "o4-mini", label: "o4-mini" },
  { value: "sonnet-in-codex", label: "Sonnet" },
];

const reasoningOptions: readonly PickerOption<ReasoningLevel>[] = [
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const splitPaneContext: PaneContextValue = {
  paneId: "test-pane",
  isFocused: true,
  isSplitPane: true,
  secondaryPanelHost: null,
  reservesWindowPanelToggle: false,
  onRequestClose: null,
  isMaximized: false,
  onToggleMaximize: null,
  isBoundedPane: true,
  isTopRow: true,
  ownsWindowTopLeft: true,
  navigateInPane: () => undefined,
};

function availableModel({
  value,
  label,
  isDefault = false,
}: {
  value: string;
  label: string;
  isDefault?: boolean;
}): AvailableModel {
  return {
    id: value,
    model: value,
    displayName: label,
    description: "",
    supportedReasoningEfforts: [
      { reasoningEffort: "medium", description: "Medium" },
    ],
    defaultReasoningEffort: "medium",
    isDefault,
  };
}

function executionOptions({
  models,
  selectedOnlyModels = [],
}: {
  models: AvailableModel[];
  selectedOnlyModels?: AvailableModel[];
}): SystemExecutionOptionsResponse {
  return {
    providers: [],
    models,
    selectedOnlyModels,
    permissionCeiling: "full",
    modelLoadError: null,
  };
}

function renderPicker({
  onSelectedProviderChange = vi.fn(),
  onModelChange = vi.fn(),
  onReasoningChange = vi.fn(),
  modelOptions = codexModels,
  modelValue = modelOptions[0]?.value ?? "",
  pickerReasoningOptions = reasoningOptions,
  reasoningValue = "medium",
  moreModelOptions = [],
  pickerProviderOptions = providerOptions,
  alternateProviderModels,
  providerRouting,
  selectedProviderId = "codex",
  modelIsLoading = false,
  modelLoadError = null,
  compact = false,
  splitPane = false,
  muted = false,
  onSelectModel,
  providerSwitchDisabledReason,
  modelSwitchDisabledReason,
}: {
  onSelectedProviderChange?: ((value: string) => void) | null;
  onModelChange?: (value: string) => void;
  onReasoningChange?: (value: ReasoningLevel) => void;
  modelOptions?: readonly ModelPickerOption[];
  modelValue?: string;
  pickerReasoningOptions?: readonly PickerOption<ReasoningLevel>[];
  reasoningValue?: ReasoningLevel;
  moreModelOptions?: readonly ModelPickerOption[];
  pickerProviderOptions?: readonly ProviderPickerOption[];
  alternateProviderModels?: AvailableModel[];
  providerRouting?: SystemProvidersQuery;
  selectedProviderId?: string;
  modelIsLoading?: boolean;
  modelLoadError?: SystemExecutionOptionsModelLoadError | null;
  compact?: boolean;
  splitPane?: boolean;
  muted?: boolean;
  onSelectModel?: (selection: ModelReasoningPickerSelection) => void;
  providerSwitchDisabledReason?: string;
  modelSwitchDisabledReason?: string;
} = {}) {
  const { queryClient, wrapper } = createQueryClientTestHarness();
  queryClient.setQueryData(
    systemExecutionOptionsQueryKey({
      environmentId: providerRouting?.environmentId ?? null,
      hostId: providerRouting?.hostId ?? null,
      providerId: "claude-code",
    }),
    executionOptions({
      models: alternateProviderModels ?? [
        availableModel({
          value: "claude-opus-4-7",
          label: "Claude Opus 4.7",
          isDefault: true,
        }),
      ],
    }),
  );

  const picker = (
    <div data-app-composer>
      <ModelReasoningPicker
        providerOptions={pickerProviderOptions}
        providerRouting={providerRouting}
        selectedProviderId={selectedProviderId}
        onSelectedProviderChange={onSelectedProviderChange ?? undefined}
        hasMultipleProviders
        modelValue={modelValue}
        modelOptions={modelOptions}
        moreModelOptions={moreModelOptions}
        modelIsLoading={modelIsLoading}
        modelLoadError={modelLoadError}
        onModelChange={onModelChange}
        reasoningValue={reasoningValue}
        reasoningOptions={pickerReasoningOptions}
        onReasoningChange={onReasoningChange}
        serviceTier="default"
        onServiceTierChange={vi.fn()}
        showServiceTiers={false}
        muted={muted}
        modal={false}
        onSelectModel={onSelectModel}
        providerSwitchDisabledReason={providerSwitchDisabledReason}
        modelSwitchDisabledReason={modelSwitchDisabledReason}
      />
      <button type="button">Composer action</button>
    </div>
  );
  const pickerWithPane = splitPane ? (
    <PaneContext.Provider value={splitPaneContext}>
      {picker}
    </PaneContext.Provider>
  ) : (
    picker
  );
  render(
    compact ? (
      <CompactViewportOverrideProvider isCompactViewport>
        {pickerWithPane}
      </CompactViewportOverrideProvider>
    ) : (
      pickerWithPane
    ),
    { wrapper },
  );

  return { onSelectedProviderChange, onModelChange, onReasoningChange };
}

afterEach(() => {
  cleanup();
  commandHandlers.clear();
  vi.clearAllMocks();
});

describe("ModelReasoningPicker", () => {
  it.each([
    ["ArrowRight", "medium", "high"],
    ["ArrowLeft", "high", "medium"],
  ] as const)(
    "adjusts reasoning with %s on the focused trigger",
    (key, value, next) => {
      const { onReasoningChange } = renderPicker({ reasoningValue: value });
      const trigger = screen.getByRole("button", {
        name: "Provider and model",
      });
      trigger.focus();
      fireEvent.keyDown(trigger, { key });
      expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith(next);
      expect(document.activeElement).toBe(trigger);
    },
  );

  it.each([
    ["ArrowLeft", "medium"],
    ["ArrowRight", "high"],
  ] as const)("stops at the reasoning limit for %s", (key, value) => {
    const { onReasoningChange } = renderPicker({ reasoningValue: value });
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
      { key },
    );
    expect(onReasoningChange).not.toHaveBeenCalled();
  });

  it("adjusts reasoning in an empty search but preserves text navigation", () => {
    const { onReasoningChange, onModelChange } = renderPicker({
      modelOptions: manyCodexModels,
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
    );
    const search = screen.getByPlaceholderText("Search models");
    fireEvent.keyDown(search, { key: "ArrowRight" });
    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("high");
    fireEvent.change(search, { target: { value: "o4" } });
    fireEvent.keyDown(search, { key: "ArrowRight" });
    expect(onReasoningChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it("adjusts reasoning from a model row without changing the model", () => {
    const { onReasoningChange, onModelChange } = renderPicker();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
    );
    const model = screen.getByRole("button", { name: "5.5" });
    model.focus();
    fireEvent.keyDown(model, { key: "ArrowRight" });
    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("high");
    expect(onModelChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(model);
  });

  it("expands extra models in place", () => {
    renderPicker({
      moreModelOptions: [{ value: "legacy", label: "Legacy" }],
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
    );
    expect(screen.queryByText("Legacy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More models" }));
    expect(screen.getByText("Legacy")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Fewer models" })).not.toBeNull();
  });

  it("leaves modified arrows and models without reasoning alone", () => {
    const { onReasoningChange } = renderPicker();
    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      fireEvent.keyDown(trigger, { key: "ArrowRight", [modifier]: true });
    }
    expect(onReasoningChange).not.toHaveBeenCalled();
    cleanup();
    renderPicker({ pickerReasoningOptions: [], onReasoningChange });
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
      { key: "ArrowRight" },
    );
    expect(onReasoningChange).not.toHaveBeenCalled();
  });

  it("steps effort one level from the hover arrows and stops at the ends", () => {
    const { onReasoningChange } = renderPicker();
    const stepButton = (name: string) =>
      screen.getByRole("button", { name }) as HTMLButtonElement;
    expect(stepButton("Lower reasoning effort").disabled).toBe(true);
    fireEvent.click(stepButton("Raise reasoning effort"));
    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("high");
    cleanup();
    renderPicker({ reasoningValue: "high", onReasoningChange });
    expect(stepButton("Raise reasoning effort").disabled).toBe(true);
    fireEvent.click(stepButton("Lower reasoning effort"));
    expect(onReasoningChange).toHaveBeenLastCalledWith("medium");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("uses the lower-emphasis chrome token for the composer caret", () => {
    renderPicker({ muted: true });

    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });
    const effort = screen.getByRole("button", {
      name: "Reasoning effort: Medium",
    });
    expect(
      screen.getByRole("button", { name: "Raise reasoning effort" }).classList,
    ).toContain("text-subtle-foreground/75");
    expect(trigger.classList).toContain("font-normal");
    expect(effort.classList).toContain("font-normal");
  });

  it("gives a non-SVG provider mark the same 16px trigger size as button SVGs", () => {
    renderPicker({
      pickerProviderOptions: [
        { ...providerOptions[0], icon: ProviderMaskIcon },
        providerOptions[1],
      ],
    });

    expect(screen.getByTestId("provider-mask-icon").classList).toContain(
      "size-4",
    );
  });

  it("keeps a failed provider tab visible with its provider-plugin error", () => {
    renderPicker({
      modelOptions: [],
      modelValue: "",
      pickerReasoningOptions: [],
      modelLoadError: {
        providerId: "codex",
        code: "provider_unavailable",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    expect(screen.getByRole("button", { name: "Codex" })).not.toBeNull();
    expect(
      screen.getByText(
        "Codex is unavailable because its provider plugin failed to load.",
      ),
    ).not.toBeNull();
  });

  it("keeps the picker open when Pi lists only cloud models and selects the local model on retry", async () => {
    const cloud = availableModel({ value: "openai/gpt-5.5", label: "GPT-5.5" });
    const hosted = availableModel({ value: "openrouter/google/gemma", label: "Gemma" });
    const local = { ...availableModel({ value: "llama.cpp/gemma", label: "Gemma" }), localOnly: true };
    vi.mocked(sdk.providers.restartModelDiscovery)
      .mockResolvedValueOnce(executionOptions({ models: [cloud] }))
      .mockResolvedValueOnce(executionOptions({ models: [cloud, hosted], selectedOnlyModels: [local] }));
    const { onModelChange } = renderPicker({
      pickerProviderOptions: [{ value: "pi", label: "Pi" }],
      selectedProviderId: "pi",
      modelOptions: [{ value: cloud.model, label: cloud.displayName }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    fireEvent.click(screen.getByText("Download local model…"));
    fireEvent.click(await screen.findByRole("button", { name: "Use" }));
    await waitFor(() => {
      expect(onModelChange).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toContain("Pi");
    });
    fireEvent.click(screen.getByRole("button", { name: "Use" }));
    await waitFor(() => expect(onModelChange).toHaveBeenCalledExactlyOnceWith(local.model));
  });

  describe("sign-in for a provider with no models", () => {
    const piOptions: readonly ProviderPickerOption[] = [
      {
        value: "pi",
        label: "Pi",
        signInCommand: "pi",
        signInHint: "Run `pi`, type /login, and pick a provider.",
      },
    ];
    const piState = (
      state: Pick<SystemProviderState, "status" | "loginCommand" | "loginOptions">,
    ) => ({
      providers: [{ providerId: "pi", ...state } as SystemProviderState],
    });
    beforeEach(() => {
      vi.mocked(sdk.system.providerStates).mockResolvedValue(
        piState({ status: "unauthenticated", loginCommand: "pi" }),
      );
    });
    const openEmptyPiPicker = () => {
      renderPicker({
        pickerProviderOptions: piOptions,
        selectedProviderId: "pi",
        modelOptions: [],
        modelValue: "",
        pickerReasoningOptions: [],
        providerRouting: { hostId: "host_pi" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Provider and model" }),
      );
    };

    it("keeps sign-in and Cloud Credits separate when DeepSeek has no key", async () => {
      const onSelectModel = vi.fn();
      renderPicker({
        pickerProviderOptions: [{ value: DSH.providerId, label: DSH.name, signInCommand: "dsh web" }],
        selectedProviderId: DSH.providerId, providerRouting: { hostId: "host_dsh" }, modelValue: "", onSelectModel,
        modelOptions: dshModels([]).map(({ id: value, displayName: label, modelInfo }) =>
          ({ value, label, ...(modelInfo && { modelInfo }) })),
      });
      fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
      expect(screen.getByText(/1214 · Cloud Credits/)).toBeTruthy();
      fireEvent.click(screen.getByText("Sign in to DeepSeek"));
      await waitFor(() => expect(providerLogin.start).toHaveBeenCalledWith(
        DSH.providerId, "dsh web", DSH.name, "host_dsh", undefined,
      ));
      expect(onSelectModel).not.toHaveBeenCalled();
    });

    it("runs the provider's login on the machine that checks its models", async () => {
      openEmptyPiPicker();

      expect(screen.getByText("Download a local model")).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));

      expect(providerLogin.hostId).toBe("host_pi");
      // Only Pi is checked, not every harness on that machine.
      expect(sdk.system.providerStates).toHaveBeenCalledWith({
        hostId: "host_pi",
        providerId: "pi",
        signal: expect.any(AbortSignal),
      });
      await waitFor(() =>
        expect(providerLogin.start).toHaveBeenCalledWith("pi", "pi", "Pi", "host_pi", undefined),
      );
    });

    it("runs that machine's own login command, like the bundled Pi", async () => {
      const bundled =
        "/usr/bin/env ELECTRON_RUN_AS_NODE=1 /Applications/Cloudroom.app/Contents/MacOS/Cloudroom /bundle/cli.js";
      const loginOptions = [{ label: "ChatGPT", command: `${bundled} auth login openai-codex` }];
      vi.mocked(sdk.system.providerStates).mockResolvedValue(
        piState({ status: "unauthenticated", loginCommand: bundled, loginOptions }),
      );
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));

      await waitFor(() =>
        expect(providerLogin.start).toHaveBeenCalledWith(
          "pi",
          bundled,
          "Pi",
          "host_pi",
          loginOptions,
        ),
      );
    });

    it("skips the login when Pi isn't installed, and falls back to `pi` when the lookup fails", async () => {
      vi.mocked(sdk.system.providerStates).mockResolvedValueOnce(
        piState({ status: "not_installed", loginCommand: null }),
      );
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      await act(async () => {});
      expect(providerLogin.start).not.toHaveBeenCalled();

      vi.mocked(sdk.system.providerStates).mockRejectedValueOnce(
        new Error("offline"),
      );
      cleanup();
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      await waitFor(() =>
        expect(providerLogin.start).toHaveBeenCalledWith("pi", "pi", "Pi", "host_pi", undefined),
      );
    });

    it("starts no login after the picker unmounts during the lookup", async () => {
      const lookup = Promise.withResolvers<{
        providers: SystemProviderState[];
      }>();
      vi.mocked(sdk.system.providerStates).mockReturnValue(lookup.promise);
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      const { signal } = vi.mocked(sdk.system.providerStates).mock
        .calls[0]![0]!;

      cleanup();
      expect(signal?.aborted).toBe(true);
      await act(async () =>
        lookup.resolve(
          piState({ status: "unauthenticated", loginCommand: "pi" }),
        ),
      );

      expect(providerLogin.start).not.toHaveBeenCalled();
    });

    it("starts only the latest lookup's login when Sign in is clicked again", async () => {
      vi.mocked(sdk.providers.restartModelDiscovery).mockResolvedValue(
        executionOptions({ models: [] }),
      );
      const first = Promise.withResolvers<{
        providers: SystemProviderState[];
      }>();
      const second = Promise.withResolvers<{
        providers: SystemProviderState[];
      }>();
      vi.mocked(sdk.system.providerStates)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      await act(async () =>
        fireEvent.click(
          screen.getByRole("button", {
            name: "Provider and model",
            hidden: true,
          }),
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      const [[firstQuery], [secondQuery]] = vi.mocked(sdk.system.providerStates)
        .mock.calls;
      expect(firstQuery?.signal?.aborted).toBe(true);
      expect(secondQuery?.signal?.aborted).toBe(false);

      await act(async () =>
        second.resolve(
          piState({ status: "unauthenticated", loginCommand: "latest" }),
        ),
      );
      await act(async () =>
        first.resolve(
          piState({ status: "unauthenticated", loginCommand: "stale" }),
        ),
      );

      expect(providerLogin.start).toHaveBeenCalledExactlyOnceWith(
        "pi",
        "latest",
        "Pi",
        "host_pi",
        undefined,
      );
    });

    it("closes a login terminal that opens after a newer login or unmount", async () => {
      const { useProviderLogin } = await vi.importActual<
        typeof import("@/components/settings/ProviderLoginButton")
      >("@/components/settings/ProviderLoginButton");
      const opens = [0, 1, 2].map(() =>
        Promise.withResolvers<TerminalSession>(),
      );
      for (const open of opens) {
        vi.mocked(sdk.terminals.create).mockReturnValueOnce(open.promise);
      }
      const terminal = (id: string) => ({ id }) as TerminalSession;
      const closed = () =>
        vi
          .mocked(sdk.terminals.close)
          .mock.calls.map(([input]) => input.terminalId);
      const { wrapper } = createQueryClientTestHarness();
      const { result, unmount } = renderHook(
        () => useProviderLogin("host_pi", vi.fn()),
        { wrapper },
      );

      act(() => result.current.start("pi", "pi", "Pi"));
      act(() => result.current.start("pi", "pi", "Pi"));
      await act(async () => opens[0]!.resolve(terminal("term_old")));
      await act(async () => opens[1]!.resolve(terminal("term_new")));
      expect(closed()).toEqual(["term_old"]);

      act(() => result.current.start("pi", "pi", "Pi"));
      unmount();
      await act(async () => opens[2]!.resolve(terminal("term_late")));
      expect(closed()).toEqual(["term_old", "term_new", "term_late"]);
    });

    it("says a login that ends by itself was closed early, once per Done or dismiss (#3475)", async () => {
      const { useProviderLogin } = await vi.importActual<
        typeof import("@/components/settings/ProviderLoginButton")
      >("@/components/settings/ProviderLoginButton");
      const message = vi.spyOn(appToast, "message");
      const running = { id: "term", status: "running" } as TerminalSession;
      vi.mocked(sdk.terminals.create).mockResolvedValue(running);
      // Settings and Connect agents refresh without a result.
      const onDone = vi.fn();
      let start: ReturnType<typeof useProviderLogin>["start"] = () => {};
      function Login() {
        const login = useProviderLogin("host_win", onDone);
        useEffect(() => {
          start = login.start;
        });
        return login.drawer;
      }
      const { wrapper: Wrapper } = createQueryClientTestHarness();
      render(
        <Wrapper>
          <Login />
        </Wrapper>,
      );
      const signIn = (id = "acp-antigravity", command = "agy acp --login") =>
        act(async () => start(id, command, "Antigravity"));
      const closeButton = (name: "Cancel" | "Done") =>
        fireEvent.click(screen.getByRole("button", { name }));
      const exit = (exitCode: number) =>
        act(async () =>
          terminalView.onSessionChange({
            ...running,
            status: "exited",
            exitCode,
          }),
        );

      await signIn();
      closeButton("Cancel");
      await signIn();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(message).toHaveBeenCalledTimes(2);
      expect(message).toHaveBeenLastCalledWith(
        "Antigravity sign-in was closed before it finished. If you're still signed out, sign in again and keep this window open until it closes by itself.",
      );

      // Ended by itself, or a login that stays open once signed in: nothing new.
      await signIn();
      await exit(0);
      await signIn();
      await exit(1);
      closeButton("Done");
      await signIn("claude-code", "claude /login");
      closeButton("Done");
      expect(message).toHaveBeenCalledTimes(2);
      expect(onDone).toHaveBeenCalledTimes(5);
    });

    it("reloads models on that machine when the login ends", async () => {
      vi.mocked(sdk.providers.restartModelDiscovery).mockResolvedValue(
        executionOptions({ models: [] }),
      );
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));

      await act(async () => providerLogin.onDone());

      expect(sdk.providers.restartModelDiscovery).toHaveBeenCalledWith({
        providerId: "pi",
        hostId: "host_pi",
      });
    });

    it("reloads models when the picker reopens after sign-in", async () => {
      vi.mocked(sdk.providers.restartModelDiscovery).mockResolvedValue(
        executionOptions({
          models: [
            availableModel({ value: "anthropic/claude", label: "Claude" }),
          ],
        }),
      );
      openEmptyPiPicker();
      fireEvent.click(screen.getByRole("button", { name: "Sign in to Pi" }));
      expect(sdk.providers.restartModelDiscovery).not.toHaveBeenCalled();
      // Sign in closes the picker so the login drawer is in front.
      expect(
        screen.queryByRole("button", { name: "Sign in to Pi" }),
      ).toBeNull();

      await act(async () =>
        fireEvent.click(
          screen.getByRole("button", { name: "Provider and model", hidden: true }),
        ),
      );

      expect(sdk.providers.restartModelDiscovery).toHaveBeenCalledWith({
        providerId: "pi",
        hostId: "host_pi",
      });
    });
  });

  it("holds the trigger and model-list layout with skeletons while loading", () => {
    renderPicker({
      modelOptions: [],
      modelValue: "",
      pickerReasoningOptions: [],
      modelIsLoading: true,
    });
    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });

    expect(
      trigger.querySelectorAll("[data-model-loading-placeholder]"),
    ).toHaveLength(2);
    expect(trigger.textContent).not.toContain("Loading models...");

    fireEvent.click(trigger);

    const loadingStatus = screen.getByRole("status", {
      name: "Loading models",
    });
    expect(
      loadingStatus.querySelectorAll("[data-model-loading-row]"),
    ).toHaveLength(4);
    expect(screen.queryByText("Loading models…")).toBeNull();
  });

  it("cycles models backward from a Tab-focused composer control", () => {
    const { onModelChange } = renderPicker({
      modelOptions: [
        { value: "gpt-5.5", label: "GPT-5.5" },
        { value: "gpt-5.2", label: "GPT-5.2" },
      ],
    });
    const target = screen.getByRole("button", {
      name: "Composer action",
    });

    expect(
      commandHandlers.get("modelPicker.cycleModelBackward")?.({ target }),
    ).toBe(true);
    expect(onModelChange).toHaveBeenCalledWith("gpt-5.2");
  });

  it("cycles reasoning backward in canonical order and wraps", () => {
    const { onReasoningChange } = renderPicker({
      pickerReasoningOptions: [
        { value: "max", label: "Max" },
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      reasoningValue: "low",
    });
    const target = screen.getByRole("button", {
      name: "Provider and model",
    });

    expect(
      commandHandlers.get("modelPicker.cycleReasoningBackward")?.({ target }),
    ).toBe(true);
    expect(onReasoningChange).toHaveBeenCalledWith("max");
  });

  it("swallows the provider cycle chord when provider switching is locked", () => {
    renderPicker({ onSelectedProviderChange: null });
    const lockedTarget = screen.getByRole("button", {
      name: "Provider and model",
    });
    expect(
      commandHandlers.get("modelPicker.cycleProvider")?.({
        target: lockedTarget,
      }),
    ).toBe(true);
  });

  it("does not swallow the provider cycle chord outside its composer", () => {
    renderPicker({ onSelectedProviderChange: null, splitPane: true });
    const outsideTarget = document.createElement("textarea");
    document.body.append(outsideTarget);

    expect(
      commandHandlers.get("modelPicker.cycleProvider")?.({
        target: outsideTarget,
      }),
    ).toBe(false);
  });

  it("still opens the split pane's picker from an unrelated editable", () => {
    renderPicker({ splitPane: true });
    const outsideTarget = document.createElement("textarea");
    document.body.append(outsideTarget);

    act(() => {
      expect(
        commandHandlers.get("modelPicker.toggle")?.({ target: outsideTarget }),
      ).toBe(true);
    });
    expect(screen.getByRole("dialog")).not.toBeNull();
  });

  it("cycles the provider while the picker popover is open", () => {
    const { onSelectedProviderChange } = renderPicker();
    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });
    fireEvent.click(trigger);

    expect(
      commandHandlers.get("modelPicker.cycleProvider")?.({ target: trigger }),
    ).toBe(true);
    expect(onSelectedProviderChange).toHaveBeenCalledWith("claude-code");
  });

  it("keeps search focused and clears it when switching providers", () => {
    const alternateProviderModels = [
      "claude-opus-4-7",
      "claude-sonnet-4-7",
      "claude-haiku-4-6",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ].map((value, index) =>
      availableModel({
        value,
        label: value,
        isDefault: index === 0,
      }),
    );
    const { onSelectedProviderChange, onModelChange } = renderPicker({
      modelOptions: manyCodexModels,
      alternateProviderModels,
    });
    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    const search = screen.getByPlaceholderText("Search models");
    search.focus();
    fireEvent.change(search, { target: { value: "o4" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });

    const claudeTab = screen.getByRole("button", { name: "Claude Code" });
    if (fireEvent.mouseDown(claudeTab)) claudeTab.focus();
    fireEvent.click(claudeTab);

    expect(onSelectedProviderChange).toHaveBeenCalledWith("claude-code");
    const nextSearch = screen.getByPlaceholderText(
      "Search models",
    ) as HTMLInputElement;
    expect(nextSearch.value).toBe("");
    expect(document.activeElement).toBe(nextSearch);
    fireEvent.keyDown(nextSearch, { key: "Enter" });
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it("cycles the provider backward while the picker popover is open", () => {
    const { onSelectedProviderChange } = renderPicker({
      pickerProviderOptions: [
        ...providerOptions,
        { value: "cursor", label: "Cursor" },
      ],
    });
    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });
    fireEvent.click(trigger);

    expect(
      commandHandlers.get("modelPicker.cycleProviderBackward")?.({
        target: trigger,
      }),
    ).toBe(true);
    expect(onSelectedProviderChange).toHaveBeenCalledWith("cursor");
  });

  it("offers Persistent on a Cloud model that advertises it", () => {
    const model = "gpt-6.3-astra";
    const status = cloudroomStatusSchema.parse({
      ready: true,
      projectId: null,
      repository: "/code/test",
      model,
      error: null,
      harnesses: [
        {
          id: "codex",
          reasoning_levels: ["medium"],
          models: [{ model, reasoning_levels: ["medium", "persistent"] }],
        },
      ],
    });
    const { onReasoningChange } = renderPicker({
      pickerReasoningOptions: resolveCloudFollowUpReasoningOptions({
        status,
        harness: "codex",
        model,
        current: "medium",
      }),
    });
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Reasoning effort: Medium" }),
      { key: "Enter" },
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Persistent" }));
    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("persistent");
  });

  it("changes effort from its own menu without touching the model", () => {
    const { onModelChange, onReasoningChange } = renderPicker();

    fireEvent.keyDown(
      screen.getByRole("button", { name: "Reasoning effort: Medium" }),
      { key: "Enter" },
    );
    expect(
      screen
        .getByRole("menuitemradio", { name: "Medium" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.getByRole("menu").textContent).toContain("Cycle⌥T");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));

    expect(onReasoningChange).toHaveBeenCalledExactlyOnceWith("high");
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it("closes after picking a model", () => {
    const { onModelChange } = renderPicker({
      modelOptions: [...codexModels, { value: "gpt-5.2", label: "GPT-5.2" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    fireEvent.click(screen.getByText("5.2"));

    expect(onModelChange).toHaveBeenCalledWith("gpt-5.2");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("marks the portaled picker as native no-drag content", () => {
    renderPicker();

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    expect(
      screen.getByRole("dialog").getAttribute("data-room-portaled-overlay"),
    ).toBe("");
  });

  it("caps the desktop picker and scrolls only the model list", () => {
    renderPicker({ modelOptions: manyCodexModels });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    const menu = screen.getByRole("dialog");
    expect(menu.className).toContain(
      "max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-0.5rem))]",
    );
    expect(menu.className).toContain("overflow-hidden");

    const scrollers = [
      ...(menu.className.includes("overflow-y-auto") ? [menu] : []),
      ...menu.querySelectorAll<HTMLElement>("[class*='overflow-y-auto']"),
    ];
    expect(scrollers).toHaveLength(1);

    const models = screen.getByRole("listbox", { name: "Models" });
    expect(scrollers[0]).toBe(models);
    expect(models.className).toContain("overscroll-contain");
    expect(models.className).toContain(
      "max-h-[calc(5*var(--model-row-height)+0.5rem)]",
    );
    expect(menu.textContent).not.toContain("Medium");
  });

  it("keeps the compact floating card short by scrolling the model list", async () => {
    renderPicker({ compact: true, modelOptions: manyCodexModels });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    expect(screen.getByRole("dialog").className).not.toContain("100dvh");
    expect(screen.getByRole("dialog").className).toContain("inset-x-2");
    const models = await screen.findByRole("listbox", { name: "Models" });
    expect(models.className).toContain("max-h-[calc(5*var(--model-row-height))]");
    expect(models.className).toContain("overflow-y-auto");
  });

  it("commits a provider tab immediately and keeps its models selectable", async () => {
    const { onSelectedProviderChange, onModelChange } = renderPicker();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
    );
    expect(screen.getAllByText("5.5")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));

    expect(onSelectedProviderChange).toHaveBeenCalledWith("claude-code");
    expect(await screen.findByText("Opus 4.7")).not.toBeNull();
    expect(screen.getAllByText("5.5")).toHaveLength(1);
    expect(onModelChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Opus 4.7"));

    expect(onSelectedProviderChange).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenCalledWith("claude-opus-4-7");
  });

  it("reports a pick on another provider tab with that provider (ADR 0211)", async () => {
    const onSelectModel = vi.fn();
    const noMedium = availableModel({ value: "claude-haiku", label: "Haiku" });
    noMedium.supportedReasoningEfforts = (["low", "high", "max"] as const).map(
      (reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }),
    );
    const { onModelChange } = renderPicker({
      onSelectedProviderChange: null,
      onSelectModel,
      alternateProviderModels: [
        availableModel({
          value: "claude-opus-4-7",
          label: "Claude Opus 4.7",
          isDefault: true,
        }),
        noMedium,
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    fireEvent.click(await screen.findByText("Haiku"));
    expect(onSelectModel).toHaveBeenCalledExactlyOnceWith({
      providerId: "claude-code",
      model: "claude-haiku",
      previewReasoningLevel: "high",
    });
    expect(onModelChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    {
      label: "fetches every sibling",
      locked: false,
      expected: ["cursor", "pi"],
    },
    { label: "fetches nothing", locked: true, expected: [] },
  ])(
    "$label on the routed host when opened with switching locked: $locked",
    async ({ locked, expected }) => {
      vi.mocked(sdk.system.executionOptions).mockImplementation(
        () => new Promise<SystemExecutionOptionsResponse>(() => undefined),
      );
      renderPicker({
        ...(locked ? { onSelectedProviderChange: null } : {}),
        providerRouting: { hostId: "h1" },
        pickerProviderOptions: [
          { value: "codex", label: "Codex" },
          { value: "cursor", label: "Cursor" },
          { value: "pi", label: "Pi" },
        ],
      });
      expect(sdk.system.executionOptions).not.toHaveBeenCalled();

      fireEvent.click(
        screen.getByRole("button", { name: "Provider and model" }),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(screen.getByRole("dialog")).not.toBeNull();
      expect(
        vi
          .mocked(sdk.system.executionOptions)
          .mock.calls.map(([args]) => `${args?.hostId}/${args?.providerId}`)
          .sort(),
      ).toEqual(expected.map((providerId) => `h1/${providerId}`));
    },
  );

  it("loads provider models on the compose-selected host", async () => {
    renderPicker({ providerRouting: { hostId: "host-remote" } });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Provider and model",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));

    expect(await screen.findByText("Opus 4.7")).not.toBeNull();
  });

  it("keeps duplicate Pi models distinct by their nested provider", () => {
    const apiModel = "openai/gpt-5.3-codex-spark";
    const subscriptionModel = "openai-codex/gpt-5.3-codex-spark";
    const modelLabel = "GPT-5.3 Codex Spark";
    const { onModelChange } = renderPicker({
      modelOptions: [
        { value: apiModel, label: modelLabel, routeProviderId: "openai" },
        {
          value: subscriptionModel,
          label: modelLabel,
          routeProviderId: "openai-codex",
        },
      ],
      modelValue: subscriptionModel,
      pickerProviderOptions: [{ value: "pi", label: "Pi" }],
      selectedProviderId: "pi",
    });

    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });
    expect(trigger.textContent).toContain(modelLabel);
    expect(trigger.textContent).not.toContain("openai-codex");

    fireEvent.click(trigger);

    expect(screen.getAllByText(modelLabel)).toHaveLength(3);
    const apiQualifier = screen.getByText("openai");
    expect(screen.getByText("openai-codex")).not.toBeNull();

    fireEvent.click(apiQualifier);

    expect(onModelChange).toHaveBeenCalledWith(apiModel);
  });

  it("uses picker search policy and selects the match by keyboard", () => {
    const { onModelChange } = renderPicker({ modelOptions: manyCodexModels });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    const search = screen.getByPlaceholderText("Search models");
    fireEvent.change(search, { target: { value: "o4m" } });

    expect(screen.getByText("o4-mini")).not.toBeNull();
    expect(screen.queryByText("Sonnet")).toBeNull();

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onModelChange).toHaveBeenCalledWith("o4-mini");
  });

  it("ranks primary and selected-only model matches together", () => {
    const looseMatch = "Super GPT-4 Compatibility";
    const directMatch = "GPT-4 Turbo";
    renderPicker({
      modelOptions: [
        { value: "super-gpt-4", label: looseMatch },
        { value: "alpha", label: "Alpha" },
        { value: "beta", label: "Beta" },
        { value: "gamma", label: "Gamma" },
        { value: "delta", label: "Delta" },
      ],
      moreModelOptions: [{ value: "gpt-4-turbo", label: directMatch }],
      pickerProviderOptions: [{ value: "codex", label: "Codex" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    fireEvent.change(screen.getByPlaceholderText("Search models"), {
      target: { value: "gpt4" },
    });

    const directResult = screen.getByText(directMatch);
    const looseResult = screen.getAllByText(looseMatch).at(-1);
    expect(looseResult).toBeTruthy();
    if (!looseResult) return;
    expect(
      directResult.compareDocumentPosition(looseResult) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("returns the results viewport to the top when searching", () => {
    renderPicker({ modelOptions: manyCodexModels });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    const search = screen.getByPlaceholderText("Search models");
    const list = screen.getByRole("listbox", { name: "Models" });
    list.scrollTop = 120;

    fireEvent.change(search, { target: { value: "o4" } });

    expect(list.scrollTop).toBe(0);
  });

  it("resets retained mobile browse state after the drawer closes", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    renderPicker({ compact: true, modelOptions: manyCodexModels });
    const trigger = screen.getByRole("button", {
      name: "Provider and model",
    });

    fireEvent.click(trigger);
    act(() => frames.shift()?.(0));
    act(() => frames.shift()?.(16));
    const search = screen.getByPlaceholderText(
      "Search models",
    ) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "o4" } });
    expect(search.value).toBe("o4");

    fireEvent.keyDown(document, { key: "Escape" });
    const drawer = document.querySelector<HTMLElement>(
      "[data-persistent-drawer-content]",
    );
    fireEvent.transitionEnd(drawer as HTMLElement, {
      propertyName: "transform",
    });
    fireEvent.click(trigger);

    expect(
      (screen.getByPlaceholderText("Search models") as HTMLInputElement).value,
    ).toBe("");
    expect(screen.getByText("o4-mini")).not.toBeNull();
  });

  it("reaches selected-only models by keyboard once a search flattens them", () => {
    const { onModelChange } = renderPicker({
      modelOptions: manyCodexModels,
      moreModelOptions: [{ value: "gpt-4.1-legacy", label: "GPT-4.1 Legacy" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    const search = screen.getByPlaceholderText("Search models");
    fireEvent.change(search, { target: { value: "legacy" } });

    expect(screen.getByText("4.1 Legacy")).not.toBeNull();

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onModelChange).toHaveBeenCalledWith("gpt-4.1-legacy");
  });

  it("compact: scrolls only the model list", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    renderPicker({ compact: true, modelOptions: manyCodexModels });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    act(() => frames.shift()?.(0));
    act(() => frames.shift()?.(16));

    const modelList = screen.getByRole("listbox", { name: "Models" });

    for (const className of [
      "min-h-0",
      "flex-1",
      "overflow-y-auto",
      "overscroll-contain",
    ]) {
      expect(modelList.classList.contains(className)).toBe(true);
    }

    const scrollParents: string[] = [];
    for (
      let element = modelList.parentElement;
      element !== null && element.getAttribute("role") !== "dialog";
      element = element.parentElement
    ) {
      if (element.classList.contains("overflow-y-auto")) {
        scrollParents.push(element.className);
      }
    }
    expect(scrollParents).toEqual([]);
  });

  it("does not render the search box for short model lists", () => {
    renderPicker();

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));

    expect(screen.queryByPlaceholderText("Search models")).toBeNull();
  });
});

describe("buildModelNavRows", () => {
  const primary: readonly PickerOption<string>[] = [
    { value: "a", label: "A" },
    { value: "b", label: "B" },
  ];
  const more: readonly PickerOption<string>[] = [{ value: "c", label: "C" }];

  it("flattens extra models inline while searching", () => {
    const rows = buildModelNavRows({
      modelOptions: primary,
      moreModelOptions: more,
      isSearching: true,
      showMoreModels: false,
    });

    expect(rows).toEqual([
      { kind: "model", option: primary[0] },
      { kind: "model", option: primary[1] },
      { kind: "model", option: more[0] },
    ]);
  });

  it("puts a toggle before the extra models and lists them only when expanded", () => {
    const collapsed = buildModelNavRows({
      modelOptions: primary,
      moreModelOptions: more,
      isSearching: false,
      showMoreModels: false,
    });
    expect(collapsed.map((row) => row.kind)).toEqual([
      "model",
      "model",
      "more-toggle",
    ]);

    const expanded = buildModelNavRows({
      modelOptions: primary,
      moreModelOptions: more,
      isSearching: false,
      showMoreModels: true,
    });
    expect(expanded.map((row) => row.kind)).toEqual([
      "model",
      "model",
      "more-toggle",
      "model",
    ]);
  });

  it("omits the toggle entirely when there are no extra models", () => {
    const rows = buildModelNavRows({
      modelOptions: primary,
      moreModelOptions: [],
      isSearching: false,
      showMoreModels: true,
    });

    expect(rows).toEqual([
      { kind: "model", option: primary[0] },
      { kind: "model", option: primary[1] },
    ]);
  });

  it("lists local models first, even ones hidden behind the toggle", () => {
    const local = { value: "ollama/qwen", label: "Qwen", localOnly: true };
    const hiddenLocal = { value: "ollama/gemma", label: "Gemma", localOnly: true };
    const input = {
      modelOptions: [primary[0]!, local, primary[1]!],
      moreModelOptions: [more[0]!, hiddenLocal],
      showMoreModels: false,
    };

    expect(buildModelNavRows({ ...input, isSearching: false })).toEqual([
      { kind: "model", option: local },
      { kind: "model", option: hiddenLocal },
      { kind: "model", option: primary[0] },
      { kind: "model", option: primary[1] },
      { kind: "more-toggle" },
    ]);
    expect(
      buildModelNavRows({ ...input, isSearching: true }).map((row) =>
        row.kind === "model" ? row.option.value : row.kind,
      ),
    ).toEqual(["ollama/qwen", "ollama/gemma", "a", "b", "c"]);
  });

  it("lists the models picked most first, even from the extra models, and leaves search alone", () => {
    const allModels = { value: "", label: "All models" };
    const local = { value: "ollama/qwen", label: "Qwen", localOnly: true };
    const rare = { value: "d", label: "D" };
    const input = {
      modelOptions: [allModels, primary[0]!, local, primary[1]!, rare],
      moreModelOptions: more,
      showMoreModels: false,
      // "gone" leads with 4 picks but is no longer offered, so it takes no top spot.
      // "a", "c" and "b" tie at 3: the latest pick leads. "d" has 2: too few to move up.
      mostUsed: mostUsedModels([
        ...["gone", "gone", "gone", "gone", "d", "d"],
        ...["a", "a", "a", "c", "c", "c", "b", "b", "b"],
      ]),
    };
    const values = (isSearching: boolean) =>
      buildModelNavRows({ ...input, isSearching }).map((row) =>
        row.kind === "model" ? row.option.value : row.kind,
      );

    expect(values(false)).toEqual(["", "b", "c", "a", "ollama/qwen", "d"]);
    expect(values(true)).toEqual(["", "ollama/qwen", "a", "b", "d", "c"]);
  });

  it("keeps the reasoning effort control visible for Codex, Claude Code, and Antigravity Cloud threads even when capabilities are degraded", () => {
    const local = [
      { value: "low" as const },
      { value: "medium" as const },
      { value: "high" as const },
      { value: "xhigh" as const },
    ];
    const degraded = cloudroomStatusSchema.parse({
      ready: true,
      projectId: null,
      repository: "/code/test",
      model: "gpt-6-astra",
      error: null,
      harnesses: [
        { id: "codex", reasoning_levels: ["low", "medium", "high", "xhigh"], models: null },
        { id: "claude-code", reasoning_levels: ["low", "medium", "high", "xhigh"], models: null },
        { id: "antigravity", prompt_reasoning: true, reasoning_levels: ["none", "low", "medium", "high", "xhigh", "max"], models: null },
      ],
    });
    const cases = [
      { harness: "codex", model: "gpt-6-astra", label: "GPT-6 Astra" },
      { harness: "claude-code", model: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { harness: "acp-antigravity", model: "gemini-4-neon", label: "Gemini 4 Neon" },
    ] as const;

    for (const { harness, model, label } of cases) {
      for (const status of [degraded, undefined]) {
        const options = resolveCloudFollowUpReasoningOptions({
          status,
          harness,
          model,
          current: "xhigh",
          localOptions: local,
        });
        renderPicker({
          pickerProviderOptions: [{ value: harness, label }],
          modelOptions: [{ value: model, label }],
          modelValue: model,
          pickerReasoningOptions: options,
          reasoningValue: "xhigh",
        });
        expect(screen.getByRole("button", { name: /^Reasoning effort:/u })).toBeTruthy();
        cleanup();
      }
    }

    const healthySingle = cloudroomStatusSchema.parse({
      ready: true,
      projectId: null,
      repository: "/code/test",
      model: "gpt-6-astra",
      error: null,
      harnesses: [
        { id: "antigravity", prompt_reasoning: true, reasoning_levels: ["none", "low", "high"], models: [{ model: "gemini-pro-orchestrator", reasoning_levels: ["none"] }] },
      ],
    });
    renderPicker({
      pickerProviderOptions: [{ value: "acp-antigravity", label: "Antigravity" }],
      modelOptions: [{ value: "gemini-pro-orchestrator", label: "Orchestrator" }],
      modelValue: "gemini-pro-orchestrator",
      pickerReasoningOptions: resolveCloudFollowUpReasoningOptions({
        status: healthySingle,
        harness: "acp-antigravity",
        model: "gemini-pro-orchestrator",
        current: "none",
        localOptions: local,
      }),
      reasoningValue: "none",
    });
    expect(screen.queryByRole("button", { name: /^Reasoning effort:/u })).toBeNull();
  });

  it("disables only blocked switches while busy and keeps allowed picks active", () => {
    const onSelectModel = vi.fn();
    renderPicker({
      onSelectedProviderChange: null,
      onSelectModel,
      modelOptions: manyCodexModels,
      modelValue: "gpt-5.5",
      providerSwitchDisabledReason:
        "Wait until the agent finishes to switch agents.",
    });

    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    const claudeTab = screen.getByRole("button", { name: "Claude Code" });
    expect((claudeTab as HTMLButtonElement).disabled).toBe(true);
    expect(claudeTab.getAttribute("title")).toBeNull();
    fireEvent.click(claudeTab);
    expect(onSelectModel).not.toHaveBeenCalled();

    // Same-harness model picks stay enabled when modelSwitchDisabledReason is unset.
    fireEvent.click(screen.getByText("5.2"));
    expect(onSelectModel).toHaveBeenCalledExactlyOnceWith({
      providerId: "codex",
      model: "gpt-5.2",
    });

    cleanup();
    onSelectModel.mockClear();

    renderPicker({
      onSelectedProviderChange: null,
      onSelectModel,
      modelOptions: manyCodexModels,
      modelValue: "gpt-5.5",
      providerSwitchDisabledReason:
        "Wait until the agent finishes to switch agents.",
      modelSwitchDisabledReason:
        "Wait until the agent finishes to switch models.",
    });
    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    expect(
      screen.getByText("Wait until the agent finishes to switch models."),
    ).toBeTruthy();
    const otherModelRow = screen
      .getByText("5.2")
      .closest("button") as HTMLButtonElement;
    expect(otherModelRow.disabled).toBe(true);
    expect(otherModelRow.getAttribute("title")).toBe(
      "Wait until the agent finishes to switch models.",
    );
    fireEvent.click(otherModelRow);
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("consumes owned cycle shortcuts without changing selection when switches are blocked", () => {
    const onModelChange = vi.fn();
    const onSelectedProviderChange = vi.fn();
    renderPicker({
      onModelChange,
      onSelectedProviderChange,
      modelOptions: manyCodexModels,
      modelValue: "gpt-5.5",
      providerSwitchDisabledReason:
        "Wait until the agent finishes to switch agents.",
      modelSwitchDisabledReason:
        "Wait until the agent finishes to switch models.",
    });
    const target = screen.getByRole("button", { name: "Composer action" });

    expect(commandHandlers.get("modelPicker.cycleModel")?.({ target })).toBe(
      true,
    );
    expect(commandHandlers.get("modelPicker.cycleProvider")?.({ target })).toBe(
      true,
    );
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onSelectedProviderChange).not.toHaveBeenCalled();

    // Outside editable targets are still not owned.
    const outsideTarget = document.createElement("textarea");
    document.body.append(outsideTarget);
    expect(
      commandHandlers.get("modelPicker.cycleModel")?.({
        target: outsideTarget,
      }),
    ).toBe(false);
    expect(
      commandHandlers.get("modelPicker.cycleProvider")?.({
        target: outsideTarget,
      }),
    ).toBe(false);
    outsideTarget.remove();
  });

  it("resets stale preview browsing state when the thread becomes busy", async () => {
    const { queryClient, wrapper } = createQueryClientTestHarness();
    const alternateModels = [
      "claude-opus-4-7",
      "claude-sonnet-4-7",
      "claude-haiku-4-6",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ].map((value, index) =>
      availableModel({ value, label: value, isDefault: index === 0 }),
    );
    queryClient.setQueryData(
      systemExecutionOptionsQueryKey({
        environmentId: null,
        hostId: null,
        providerId: "claude-code",
      }),
      executionOptions({ models: alternateModels }),
    );
    const ui = (providerSwitchDisabledReason?: string) => (
      <div data-app-composer>
        <ModelReasoningPicker
          providerOptions={providerOptions}
          selectedProviderId="codex"
          hasMultipleProviders
          modelValue="gpt-5.5"
          modelOptions={manyCodexModels}
          onModelChange={vi.fn()}
          reasoningValue="medium"
          reasoningOptions={reasoningOptions}
          onReasoningChange={vi.fn()}
          serviceTier="default"
          onServiceTierChange={vi.fn()}
          showServiceTiers={false}
          modal={false}
          onSelectModel={vi.fn()}
          providerSwitchDisabledReason={providerSwitchDisabledReason}
        />
      </div>
    );

    const { rerender } = render(ui(undefined), { wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Provider and model" }));
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    const search = (await screen.findByRole("combobox", {
      name: "Search models",
    })) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "haiku" } });
    expect(search.value).toBe("haiku");

    rerender(ui("Wait until the agent finishes to switch agents."));
    const resetSearch = screen.getByRole("combobox", {
      name: "Search models",
    }) as HTMLInputElement;
    expect(resetSearch.value).toBe("");
    expect(screen.getByText("5.2")).toBeTruthy();
  });
});
