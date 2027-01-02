// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionControlsProps } from "@/components/promptbox/ExecutionControls";
import type { FollowUpComposerProps } from "@/components/promptbox/FollowUpPromptBox";
import type { PluginComposerHost } from "@/components/plugin/plugin-composer-host";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { HttpError } from "@/lib/net/http";
import { EmbeddedThreadChat } from "./EmbeddedThreadChat";

const mocks = vi.hoisted(() => ({
  createQueuedMessageMutateAsync: vi.fn(),
  markThreadReadMutate: vi.fn(),
  updateThreadMutate: vi.fn(),
  setCloudReasoningMutate: vi.fn(),
  setProviderModelReasoning: vi.fn(),
  onOpenLink: vi.fn(),
  onOpenLocalFileLink: vi.fn(),
  executionTarget: "local" as "local" | "cloud",
  threadProviderId: "provider-1" as string,
  threadStatus: "active" as string,
  cloudThreadState: {
    model: "claude-opus-4-6",
    reasoning: "medium",
    serviceTier: "default",
    sessionId: null as string | null,
    switchAgent: false as boolean | undefined,
  },
  macOff: false,
  providerOptions: [
    { value: "claude-code", label: "Claude Code" },
    { value: "codex", label: "Codex" },
  ] as Array<{ value: string; label: string }>,
  latestExecution: null as ExecutionControlsProps | null,
  pendingInteractions: [] as
    | Array<{
        id: string;
        createdAt: number;
        payload: { kind: string };
        origin?: { kind: string; pluginId: string };
      }>
    | undefined,
  pendingInteractionsIsError: false,
  pendingInteractionsIsFetching: false,
  pendingInteractionsIsLoading: false,
  pendingInteractionsRefetch: vi.fn(),
  queuedMessages: [] as Array<{ id: string }>,
  readTrackingThreads: [] as Array<unknown>,
  sendQueuedMessageMutateAsync: vi.fn(),
  sendThreadMessageMutateAsync: vi.fn(),
  threadRuntimeDisplayStatus: "idle" as string,
  creationPermissionMode: "auto" as string,
  defaultExecutionOptions: null as Record<string, unknown> | null,
  timelineRows: [] as Array<{ text: string }>,
  contextWindowUsage: null as { usedTokens: number } | null,
  injectedTimelineProps: [] as Array<unknown>,
  timelinePanelProps: [] as Array<Record<string, unknown>>,
  timelineProjectIds: [] as Array<string | undefined>,
  resolveMentionLink: vi.fn(),
}));

const hostDraftMocks = vi.hoisted(() => ({
  latestHost: null as {
    getCurrent(): { text: string };
    subscribeDraft(listener: () => void): () => void;
  } | null,
  textAtNotify: [] as string[],
  subscribed: false,
}));

vi.mock("@/components/promptbox/FollowUpPromptBox", async () => {
  const { usePluginComposerHostDraft } =
    await import("@/components/plugin/plugin-composer-host");
  function BottomHostDraftProbe({ host }: { host: PluginComposerHost | null }) {
    useLayoutEffect(() => {
      hostDraftMocks.latestHost = host;
    }, [host]);
    useEffect(() => {
      if (hostDraftMocks.subscribed || !host) return;
      hostDraftMocks.subscribed = true;
      host.subscribeDraft(() => {
        hostDraftMocks.textAtNotify.push(
          hostDraftMocks.latestHost?.getCurrent().text ?? "",
        );
      });
    }, [host]);
    const draft = usePluginComposerHostDraft(host);
    return <div data-testid="embedded-host-draft">{draft?.text ?? ""}</div>;
  }
  return {
    FollowUpPromptBox: ({
      composer,
      execution,
      pendingInteraction,
      stack,
      pluginComposerHost,
      contextWindowUsage,
    }: {
      composer: Pick<
        FollowUpComposerProps,
        "message" | "onChangeMessage" | "onSubmit" | "submitMode"
      >;
      execution?: ExecutionControlsProps;
      pendingInteraction?: ReactNode;
      stack: ReactNode;
      pluginComposerHost?: PluginComposerHost | null;
      contextWindowUsage?: { usedTokens: number } | null;
    }) => {
      if (execution && !execution.disabled) {
        mocks.latestExecution = execution;
      } else if (execution) {
        mocks.latestExecution = execution;
      }
      return (
      <div>
        {stack}
        {pendingInteraction}
        <input
          data-testid="embedded-chat-composer"
          data-submit-mode={composer.submitMode.kind}
          data-context-used={contextWindowUsage?.usedTokens}
          data-submit-reason={
            composer.submitMode.kind === "blocked"
              ? composer.submitMode.reason
              : undefined
          }
          hidden={
            pendingInteraction !== undefined && pendingInteraction !== null
          }
          value={composer.message}
          onChange={(event) => composer.onChangeMessage(event.target.value, [])}
        />
        <button type="button" onClick={composer.onSubmit}>
          Send
        </button>
        <BottomHostDraftProbe host={pluginComposerHost ?? null} />
      </div>
      );
    },
  };
});

vi.mock("@/components/promptbox/banner/QueuedMessagesList", () => ({
  QueuedMessagesList: ({
    attachedToComposer,
    onSend,
    queuedMessages,
    sendAction,
    sendDisabled,
  }: {
    attachedToComposer: boolean;
    onSend: (queuedMessageId: string) => void;
    queuedMessages: readonly unknown[];
    sendAction: "send-now" | "steer-when-ready";
    sendDisabled: boolean;
  }) => (
    <div
      data-testid="embedded-chat-queued-messages"
      data-attached-to-composer={String(attachedToComposer)}
      data-send-action={sendAction}
      data-send-disabled={sendDisabled ? "" : undefined}
    >
      <span data-testid="queued-count">{queuedMessages.length}</span>
      <button type="button" onClick={() => onSend("q1")}>
        Send queued message
      </button>
    </div>
  ),
}));

vi.mock("@/components/ui/bottom-anchored-scroll-body", () => ({
  BottomAnchoredScrollBody: ({
    children,
    footer,
    scrollAreaClassName,
  }: {
    children: ReactNode;
    footer: ReactNode;
    scrollAreaClassName: string;
  }) => (
    <div
      data-testid="embedded-chat-scroll-area"
      className={scrollAreaClassName}
    >
      {children}
      {footer}
    </div>
  ),
}));

vi.mock("@/components/ui/overflow-fade", () => ({
  OverflowFade: ({ tone }: { tone: string }) => (
    <div data-testid="embedded-chat-overflow-fade" data-tone={tone} />
  ),
}));

vi.mock("@/components/thread/timeline", () => ({
  isRunningThreadRuntimeDisplayStatus: (status: string) => status === "active",
  ThreadTimelinePanelContent: (props: Record<string, unknown>) => {
    mocks.timelinePanelProps.push(props);
    mocks.injectedTimelineProps.push(props.timeline);
    mocks.timelineProjectIds.push(props.projectId as string | undefined);
    return (
      <div>
        {mocks.timelineRows.map((row, index) => (
          <div key={index} data-testid="embedded-chat-timeline-row">
            {row.text}
          </div>
        ))}
        {props.trailingContent as ReactNode}
      </div>
    );
  },
  ThreadTimelineSurface: () => <div data-testid="draft-mode-surface" />,
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { error: vi.fn() },
}));

vi.mock("@/components/promptbox/banner/CloudClaudeStrip", () => ({
  useLocalThreadAuthGate: () => ({ blockedReason: null, header: undefined }),
}));

vi.mock("@/hooks/useThreadCreationOptions", () => ({
  useThreadCreationOptions: () => ({
    executionOptionsRouting: {},
    selectedProviderId: mocks.threadProviderId,
    setProviderModelReasoning: mocks.setProviderModelReasoning,
    providerOptions: mocks.providerOptions,
    hasMultipleProviders: mocks.providerOptions.length > 1,
    selectedProviderDisplayName: "Provider",
    selectedProviderComposerActions: [],
    selectedModel: "gpt-5",
    setSelectedModel: vi.fn(),
    serviceTier: undefined,
    setServiceTier: vi.fn(),
    reasoningLevel: "medium",
    setReasoningLevel: vi.fn(),
    permissionMode: mocks.creationPermissionMode,
    setPermissionMode: vi.fn(),
    activeModel: { model: "gpt-5", supportedReasoningEfforts: [] },
    modelOptions: [],
    moreModelOptions: [],
    modelCatalogIsVerified: true,
    modelLoadFailed: false,
    modelLoadError: null,
    reasoningOptions: [],
    permissionModeOptions: [],
    supportsPermissionModeSelection: true,
    supportsServiceTier: false,
    supportsUltraFast: false,
    serviceTierSupportByProvider: {},
    isLoadingModels: false,
  }),
}));

vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomThread: (_threadId: string, enabled: boolean) => ({
    data: enabled ? mocks.cloudThreadState : undefined,
    isLoading: false,
  }),
  useCloudroomConnection: () => ({ data: undefined }),
  useStoringAccount: () => null,
  useRetryCloudStart: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useSetCloudReasoning: () => ({
    mutate: mocks.setCloudReasoningMutate,
    isPending: false,
    variables: undefined,
  }),
  cloudCanRunHarness: (providerId: string) =>
    ["claude-code", "codex"].includes(providerId),
  cloudHarness: () => undefined,
  canCloudChangeModelInSession: (
    _status: unknown,
    providerId: string,
    sessionId: string | null | undefined,
  ) =>
    Boolean(sessionId) &&
    (providerId === "claude-code" || providerId === "acp-hermes-agent"),
  cloudOpenCodeCatalog: () => null,
  cloudReasoningLevels: () => ["low", "medium", "high"],
  resolveCloudFollowUpReasoningOptions: () => [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ],
  cloudServiceTierSupported: () => false,
  cloudUltraFastSupported: () => false,
  partitionCloudOpenCodeModelOptions: () => null,
}));

vi.mock("@/cloud/cloud-mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/cloud/cloud-mode")>()),
  macIsOff: () => mocks.macOff,
}));

vi.mock("@/hooks/usePromptMentions", () => ({
  usePromptMentions: () => ({
    triggers: [],
    results: { groups: [], suggestions: [] },
    isLoading: false,
    isError: false,
    setQuery: vi.fn(),
  }),
}));

vi.mock("@/hooks/useCommandSuggestions", () => ({
  useCommandSuggestions: () => ({
    trigger: null,
    catalog: [],
    suggestions: [],
    isLoading: false,
    isError: false,
  }),
}));

vi.mock("@/hooks/queries/thread-queries", () => ({
  useThread: (threadId: string) => ({
    data:
      threadId.length > 0
        ? {
            id: threadId,
            executionTarget: mocks.executionTarget,
            providerId: mocks.threadProviderId,
            status: mocks.threadStatus,
            runtime: { displayStatus: mocks.threadRuntimeDisplayStatus },
            environmentId: null,
            latestAttentionAt: 1,
          }
        : undefined,
  }),
  useThreadQueuedMessages: () => ({ data: mocks.queuedMessages }),
  useThreadTimeline: (
    _threadId: string,
    options: { select: (timeline: unknown) => unknown },
  ) => ({
    data: options.select({ contextWindowUsage: mocks.contextWindowUsage }),
  }),
  useThreadPendingInteractions: () => ({
    data: mocks.pendingInteractions,
    isError: mocks.pendingInteractionsIsError,
    isFetching: mocks.pendingInteractionsIsFetching,
    isLoading: mocks.pendingInteractionsIsLoading,
    refetch: mocks.pendingInteractionsRefetch,
  }),
  getLatestPendingInteraction: (
    interactions: readonly { createdAt: number }[] | undefined,
  ) => (interactions && interactions.length > 0 ? interactions[0] : null),
  isPendingInteractionStateUnknown: (
    interactions: readonly { createdAt: number }[] | undefined,
    isFetching: boolean,
  ) => (!interactions || interactions.length === 0) && isFetching,
}));

vi.mock(
  "@/components/thread/pending-interactions/ThreadPendingInteractionBanner",
  () => ({
    ThreadPendingInteractionBanner: ({ threadId }: { threadId: string }) => (
      <div data-testid="pending-interaction-banner">{threadId}</div>
    ),
  }),
);

vi.mock("@/hooks/queries/thread-default-execution-options-query", () => ({
  useThreadDefaultExecutionOptions: () => ({
    data: mocks.defaultExecutionOptions,
    isLoading: false,
  }),
}));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data: {
      generalSettings: {
        steerActiveThreadOnEnter: false,
      },
    },
  }),
}));

vi.mock("@/hooks/mutations/thread-runtime-mutations", () => ({
  useCreateThreadQueuedMessage: () => ({
    mutateAsync: mocks.createQueuedMessageMutateAsync,
    mutate: vi.fn(),
    isPending: false,
  }),
  useSendThreadMessage: () => ({
    mutateAsync: mocks.sendThreadMessageMutateAsync,
    isPending: false,
  }),
  useStopThread: () => ({
    mutate: vi.fn(),
    isPending: false,
    variables: undefined,
  }),
  useDeleteThreadQueuedMessage: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useReorderThreadQueuedMessage: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useSendThreadQueuedMessage: () => ({
    mutateAsync: mocks.sendQueuedMessageMutateAsync,
    isPending: false,
  }),
  useUpdateThreadQueuedMessage: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  useSaveThreadModel: () => ({ save: vi.fn().mockResolvedValue(undefined), pendingModel: null }),
  useThreadSpeed: (_id: string, saved: unknown) => [saved, vi.fn()],
  useMarkThreadRead: () => ({ mutate: mocks.markThreadReadMutate }),
  useUpdateThread: () => ({
    mutate: mocks.updateThreadMutate,
    isPending: false,
    variables: undefined,
  }),
}));

vi.mock("@/hooks/useThreadReadTracking", () => ({
  useThreadReadTracking: ({ thread }: { thread?: unknown }) => {
    mocks.readTrackingThreads.push(thread);
  },
}));

vi.mock("@/hooks/mutations/project-mutations", () => ({
  useUploadPromptAttachment: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

let testQueryClient = new QueryClient();

function buildEmbeddedChat({
  threadId = "thr_child",
  surfaceTone = "background",
  permissionPolicy = "snapshot",
  pluginComposerBottomScope,
}: {
  threadId?: string;
  surfaceTone?: "background" | "sidebar";
  permissionPolicy?: "editable" | "snapshot";
  pluginComposerBottomScope?: PluginComposerHost["scope"];
} = {}) {
  return (
    <QueryClientProvider client={testQueryClient}>
      <EmbeddedThreadChat
        variant="compact"
        surfaceTone={surfaceTone}
        threadId={threadId}
        projectId="proj-1"
        providerId={mocks.threadProviderId}
        promptContextEnvironmentId={null}
        onOpenLink={mocks.onOpenLink}
        onOpenLocalFileLink={mocks.onOpenLocalFileLink}
        resolveMentionLink={mocks.resolveMentionLink}
        workspaceRootPath="/workspace"
        composer={{
          draftScope: {
            kind: "thread",
            projectId: "proj-1",
            threadId,
          },
          executionDefaultsThreadId: threadId,
          executionResetKey: "thr_parent",
          permissionPolicy,
          environmentSummary: null,
          ...(pluginComposerBottomScope ? { pluginComposerBottomScope } : {}),
        }}
      />
    </QueryClientProvider>
  );
}

function renderEmbeddedChat(
  options: Parameters<typeof buildEmbeddedChat>[0] = {},
) {
  return render(buildEmbeddedChat(options));
}

describe("EmbeddedThreadChat", () => {
  beforeEach(() => {
    testQueryClient = new QueryClient();
    window.localStorage.clear();
    mocks.createQueuedMessageMutateAsync.mockReset().mockResolvedValue({});
    mocks.sendThreadMessageMutateAsync.mockReset().mockResolvedValue({});
    mocks.markThreadReadMutate.mockReset();
    mocks.updateThreadMutate.mockReset();
    mocks.setCloudReasoningMutate.mockReset();
    mocks.setProviderModelReasoning.mockReset();
    mocks.onOpenLink.mockReset();
    mocks.onOpenLocalFileLink.mockReset();
    mocks.executionTarget = "local";
    mocks.threadProviderId = "provider-1";
    mocks.cloudThreadState = {
      model: "claude-opus-4-6",
      reasoning: "medium",
      serviceTier: "default",
      sessionId: null,
      switchAgent: false,
    };
    mocks.macOff = false;
    mocks.providerOptions = [
      { value: "claude-code", label: "Claude Code" },
      { value: "codex", label: "Codex" },
    ];
    mocks.latestExecution = null;
    mocks.pendingInteractions = [];
    mocks.pendingInteractionsIsError = false;
    mocks.pendingInteractionsIsFetching = false;
    mocks.pendingInteractionsIsLoading = false;
    mocks.pendingInteractionsRefetch.mockReset().mockResolvedValue({});
    mocks.queuedMessages = [];
    mocks.readTrackingThreads = [];
    mocks.sendQueuedMessageMutateAsync.mockReset().mockResolvedValue({});
    mocks.threadRuntimeDisplayStatus = "idle";
    mocks.creationPermissionMode = "auto";
    mocks.defaultExecutionOptions = {
      model: "gpt-5",
      permissionMode: "auto",
      reasoningLevel: "medium",
      serviceTier: undefined,
    };
    mocks.timelineRows = [];
    mocks.contextWindowUsage = null;
    mocks.injectedTimelineProps = [];
    mocks.timelinePanelProps = [];
    mocks.timelineProjectIds = [];
    mocks.resolveMentionLink.mockReset();
    hostDraftMocks.latestHost = null;
    hostDraftMocks.textAtNotify = [];
    hostDraftMocks.subscribed = false;
  });

  it("applies the requested surface tone to the timeline and footer", () => {
    renderEmbeddedChat({ surfaceTone: "sidebar" });

    expect(
      document.querySelector(
        '[data-thread-window][data-surface-tone="sidebar"]',
      ),
    ).not.toBeNull();
    expect(screen.getByTestId("embedded-chat-overflow-fade").dataset.tone).toBe(
      "sidebar",
    );
    expect(
      screen.getByTestId("embedded-chat-composer").closest(".bg-sidebar"),
    ).not.toBeNull();
  });
  afterEach(() => {
    cleanup();
  });

  it("forwards the project to the timeline so attachment images resolve to API URLs", () => {
    renderEmbeddedChat();
    expect(mocks.timelineProjectIds.at(-1)).toBe("proj-1");
  });

  it("forwards host navigation to the embedded timeline", () => {
    renderEmbeddedChat();

    expect(mocks.timelinePanelProps.at(-1)).toEqual(
      expect.objectContaining({
        onOpenLink: mocks.onOpenLink,
        onOpenLocalFileLink: mocks.onOpenLocalFileLink,
        resolveMentionLink: mocks.resolveMentionLink,
        workspaceRootPath: "/workspace",
      }),
    );
  });

  it("keeps add-to-chat callbacks stable while the composer draft changes", () => {
    renderEmbeddedChat();
    const initialTimelineProps = mocks.timelinePanelProps.at(-1);

    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "Typing must not invalidate timeline rows" },
    });

    expect(mocks.timelinePanelProps.at(-1)).toEqual(
      expect.objectContaining({
        onMessageAddToChat: initialTimelineProps?.onMessageAddToChat,
        onSelectionAddToChat: initialTimelineProps?.onSelectionAddToChat,
      }),
    );
  });

  it("passes the thread's context window usage to the composer ring", () => {
    mocks.contextWindowUsage = { usedTokens: 109169 };
    renderEmbeddedChat();
    expect(
      screen.getByTestId("embedded-chat-composer").dataset.contextUsed,
    ).toBe("109169");
  });

  it("restores the draft and a stream that advanced while unmounted on remount", () => {
    mocks.threadRuntimeDisplayStatus = "active";
    mocks.timelineRows = [{ text: "First reply" }];
    const first = renderEmbeddedChat();
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "A reply in progress" },
    });
    expect(screen.getAllByTestId("embedded-chat-timeline-row")).toHaveLength(1);
    first.unmount();

    mocks.timelineRows = [{ text: "First reply" }, { text: "Streamed later" }];
    renderEmbeddedChat();
    expect(
      screen.getByTestId<HTMLInputElement>("embedded-chat-composer").value,
    ).toBe("A reply in progress");
    const rows = screen.getAllByTestId("embedded-chat-timeline-row");
    expect(rows).toHaveLength(2);
    expect(rows[1]?.textContent).toBe("Streamed later");
    expect(mocks.injectedTimelineProps.at(-1)).toBeUndefined();
  });

  it("queues the submitted draft itself while the thread runtime is active", async () => {
    mocks.threadRuntimeDisplayStatus = "active";
    renderEmbeddedChat();
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "Queue me" },
    });
    // A real click starts with a press, which catches React up on typed text.
    fireEvent.pointerDown(screen.getByText("Send"));
    fireEvent.click(screen.getByText("Send"));
    await vi.waitFor(() => {
      expect(mocks.createQueuedMessageMutateAsync).toHaveBeenCalledTimes(1);
    });
    expect(mocks.createQueuedMessageMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "thr_child",
        input: [{ type: "text", text: "Queue me", mentions: [] }],
        model: "gpt-5",
        permissionMode: "auto",
      }),
    );
    expect(mocks.sendThreadMessageMutateAsync).not.toHaveBeenCalled();
    expect(
      screen.getByTestId<HTMLInputElement>("embedded-chat-composer").value,
    ).toBe("");
  });

  it("sends directly when the thread runtime is idle", async () => {
    mocks.threadRuntimeDisplayStatus = "idle";
    renderEmbeddedChat();
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "Send me" },
    });
    // A real click starts with a press, which catches React up on typed text.
    fireEvent.pointerDown(screen.getByText("Send"));
    fireEvent.click(screen.getByText("Send"));
    await vi.waitFor(() => {
      expect(mocks.sendThreadMessageMutateAsync).toHaveBeenCalledTimes(1);
    });
    expect(mocks.sendThreadMessageMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "thr_child",
        mode: "queue-if-active",
        input: [{ type: "text", text: "Send me", mentions: [] }],
      }),
    );
  });

  it("sends the editable side chat's access mode when the server gave defaults", async () => {
    const sent = Promise.withResolvers<unknown>();
    mocks.sendThreadMessageMutateAsync.mockImplementationOnce((request) => {
      sent.resolve(request);
      return Promise.resolve({});
    });
    renderEmbeddedChat({ permissionPolicy: "editable" });
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "Send me" },
    });
    fireEvent.pointerDown(screen.getByText("Send"));
    fireEvent.click(screen.getByText("Send"));
    expect(await sent.promise).toMatchObject({
      id: "thr_child",
      permissionMode: "auto",
    });
  });

  it("never sends a hidden Full from a side chat saved in a mode its agent dropped", async () => {
    // The agent no longer offers the saved Manual: the server refuses it, so the chat has no defaults and no picker,
    // while its selection clamps the saved Manual up to Full.
    mocks.defaultExecutionOptions = null;
    mocks.creationPermissionMode = "full";
    const submit = () => {
      fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
        target: { value: "Send me" },
      });
      fireEvent.pointerDown(screen.getByText("Send"));
      fireEvent.click(screen.getByText("Send"));
    };
    const sent = Promise.withResolvers<unknown>();
    mocks.sendThreadMessageMutateAsync.mockImplementationOnce((request) => {
      sent.resolve(request);
      return Promise.resolve({});
    });
    const queued = Promise.withResolvers<unknown>();
    mocks.createQueuedMessageMutateAsync.mockImplementationOnce((request) => {
      queued.resolve(request);
      return Promise.resolve({});
    });

    const { unmount } = renderEmbeddedChat({ permissionPolicy: "editable" });
    submit();
    expect(await sent.promise).not.toHaveProperty("permissionMode");
    unmount();

    mocks.threadRuntimeDisplayStatus = "active";
    renderEmbeddedChat({ permissionPolicy: "editable" });
    submit();
    expect(await queued.promise).not.toHaveProperty("permissionMode");
  });

  it("restores a failed send even after the chat closed", async () => {
    let reject: (error: Error) => void = () => {};
    mocks.sendThreadMessageMutateAsync.mockReturnValueOnce(
      new Promise((_, fail) => (reject = fail)),
    );
    const first = renderEmbeddedChat();
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "Keep me" },
    });
    fireEvent.pointerDown(screen.getByText("Send"));
    fireEvent.click(screen.getByText("Send"));
    await vi.waitFor(() => expect(mocks.sendThreadMessageMutateAsync).toHaveBeenCalled());
    first.unmount();
    reject(new Error("offline"));
    await vi.waitFor(() =>
      expect(Object.keys(window.localStorage).some((key) => key.startsWith("room.failed-messages:"))).toBe(true),
    );
    renderEmbeddedChat();
    expect(screen.getByLabelText("Failed message").textContent).toContain("may not have been sent · Keep me");
  });

  it("keeps a failed send aside while the user typed, and restores it only on click", async () => {
    let reject: (error: Error) => void = () => {};
    mocks.sendThreadMessageMutateAsync.mockReturnValueOnce(
      new Promise((_, fail) => (reject = fail)),
    );
    renderEmbeddedChat();
    const composer = screen.getByTestId<HTMLInputElement>("embedded-chat-composer");
    fireEvent.change(composer, { target: { value: "Keep me" } });
    fireEvent.pointerDown(screen.getByText("Send"));
    fireEvent.click(screen.getByText("Send"));
    await vi.waitFor(() => expect(composer.value).toBe(""));
    fireEvent.change(composer, { target: { value: "Follow-up" } });
    reject(new HttpError({ status: 400, message: "bad" }));
    await vi.waitFor(() => screen.getByLabelText("Failed message"));
    const draft = getPromptDraftAccessor({ kind: "thread", projectId: "proj-1", threadId: "thr_child" });
    expect(draft.getCurrent().text).toBe("Follow-up");
    fireEvent.click(screen.getByText("Restore failed message"));
    expect(draft.getCurrent().text).toBe("Keep me\n\nFollow-up");
    expect(screen.queryByLabelText("Failed message")).toBeNull();
    expect(mocks.sendThreadMessageMutateAsync).toHaveBeenCalledTimes(1);
  });

  it("keeps queued messages adjacent to the composer", () => {
    mocks.queuedMessages = [{ id: "q1" }, { id: "q2" }];
    renderEmbeddedChat();

    const queue = screen.getByTestId("embedded-chat-queued-messages");
    const composer = screen.getByTestId("embedded-chat-composer");
    expect(queue.nextElementSibling).toBe(composer);
    expect(screen.getByTestId("queued-count").textContent).toBe("2");
  });

  it("steers a queued row once provisioning is ready", async () => {
    mocks.threadRuntimeDisplayStatus = "provisioning";
    mocks.queuedMessages = [{ id: "q1" }];
    renderEmbeddedChat();

    const queue = screen.getByTestId("embedded-chat-queued-messages");
    expect(queue.dataset.sendAction).toBe("steer-when-ready");
    expect(queue.dataset.sendDisabled).toBeUndefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Send queued message" }),
    );

    await vi.waitFor(() => {
      expect(mocks.sendQueuedMessageMutateAsync).toHaveBeenCalledWith({
        id: "thr_child",
        mode: "steer",
        queuedMessageId: "q1",
      });
    });
  });

  it("shows a pending approval in place of the composer", () => {
    mocks.pendingInteractions = [
      { id: "int_1", createdAt: 1, payload: { kind: "approval" } },
    ];

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByTestId("pending-interaction-banner").textContent).toBe(
      "thr_side_chat",
    );
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
  });

  it("hides held messages while a pending side-chat question is answered", () => {
    mocks.pendingInteractions = [
      { id: "int_1", createdAt: 1, payload: { kind: "user_question" } },
    ];
    mocks.queuedMessages = [{ id: "q1" }];

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByTestId("pending-interaction-banner")).toBeTruthy();
    expect(screen.queryByTestId("embedded-chat-queued-messages")).toBeNull();
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
  });

  it("shows a plugin request such as the Secrets form in place of the composer", () => {
    mocks.pendingInteractions = [
      {
        id: "int_2",
        createdAt: 1,
        payload: { kind: "plugin" },
        origin: { kind: "plugin", pluginId: "secrets" },
      },
    ];

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByTestId("pending-interaction-banner").textContent).toBe(
      "thr_side_chat",
    );
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
  });

  it("shows a chat-card plugin request in the chat and keeps the composer and attached queue", () => {
    mocks.pendingInteractions = [
      {
        id: "int_2",
        createdAt: 1,
        payload: { kind: "plugin" },
        origin: { kind: "plugin", pluginId: "gpu" },
      },
    ];
    mocks.queuedMessages = [{ id: "q1" }];

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByTestId("pending-interaction-banner").textContent).toBe(
      "thr_side_chat",
    );
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(false);
    expect(
      screen
        .getByTestId("embedded-chat-queued-messages")
        .getAttribute("data-attached-to-composer"),
    ).toBe("true");
  });

  it("hides the composer while pending interactions are initially unknown", () => {
    mocks.pendingInteractions = undefined;
    mocks.pendingInteractionsIsFetching = true;
    mocks.pendingInteractionsIsLoading = true;

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByRole("status").textContent).toContain(
      "Checking pending interactions",
    );
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
    expect(
      screen.getByTestId("embedded-chat-composer").dataset.submitReason,
    ).toBe("loading-pending-interactions");
  });

  it("hides the composer while cached empty interactions refresh", () => {
    mocks.pendingInteractions = [];
    mocks.pendingInteractionsIsFetching = true;
    mocks.queuedMessages = [{ id: "q1" }];

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByRole("status").textContent).toContain(
      "Checking pending interactions",
    );
    expect(screen.queryByTestId("embedded-chat-queued-messages")).toBeNull();
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
  });

  it("keeps the composer unavailable when pending interactions fail to load", () => {
    mocks.pendingInteractions = undefined;
    mocks.pendingInteractionsIsError = true;

    renderEmbeddedChat({ threadId: "thr_side_chat" });

    expect(screen.getByRole("alert").textContent).toContain(
      "Couldn't check pending interactions",
    );
    expect(screen.getByTestId("embedded-chat-composer").hidden).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.pendingInteractionsRefetch).toHaveBeenCalledOnce();
  });

  it("gives plugins typed text before React hears about it", () => {
    render(
      buildEmbeddedChat({
        threadId: "thr_child",
        pluginComposerBottomScope: { kind: "thread", threadId: "thr_child" },
      }),
    );
    fireEvent.change(screen.getByTestId("embedded-chat-composer"), {
      target: { value: "review this" },
    });
    // A plugin edit right after typing must build on the latest text.
    expect(hostDraftMocks.latestHost?.getCurrent().text).toBe("review this");
  });

  it("delivers the new thread's draft to host subscribers immediately on a thread switch", () => {
    getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-1",
      threadId: "thr_switch_a",
    }).setDraft({ text: "alpha draft", mentions: [], attachments: [] });
    getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-1",
      threadId: "thr_switch_b",
    }).setDraft({ text: "beta draft", mentions: [], attachments: [] });

    const scopeFor = (threadId: string) =>
      ({ kind: "thread", threadId }) as const;
    const view = render(
      buildEmbeddedChat({
        threadId: "thr_switch_a",
        pluginComposerBottomScope: scopeFor("thr_switch_a"),
      }),
    );
    expect(screen.getByTestId("embedded-host-draft").textContent).toBe(
      "alpha draft",
    );

    view.rerender(
      buildEmbeddedChat({
        threadId: "thr_switch_b",
        pluginComposerBottomScope: scopeFor("thr_switch_b"),
      }),
    );
    expect(screen.getByTestId("embedded-host-draft").textContent).toBe(
      "beta draft",
    );
    expect(hostDraftMocks.textAtNotify).toEqual(["beta draft"]);

    view.rerender(
      buildEmbeddedChat({
        threadId: "thr_switch_a",
        pluginComposerBottomScope: scopeFor("thr_switch_a"),
      }),
    );
    expect(screen.getByTestId("embedded-host-draft").textContent).toBe(
      "alpha draft",
    );
    expect(hostDraftMocks.textAtNotify).toEqual(["beta draft", "alpha draft"]);
  });

  it("unlocks harness switching on Cloud side chats", () => {
    mocks.executionTarget = "cloud";
    mocks.threadProviderId = "claude-code";

    renderEmbeddedChat({ threadId: "thr_cloud_side" });

    expect(mocks.latestExecution?.lockModelSelection).toBeUndefined();
    expect(mocks.latestExecution?.provider.hasMultiple).toBe(true);
    expect(mocks.latestExecution?.provider.options?.map((o) => o.value)).toEqual([
      "claude-code",
      "codex",
    ]);

    mocks.latestExecution?.onSelectModel?.({
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
    });

    expect(mocks.setProviderModelReasoning).toHaveBeenCalledWith({
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
    });
    expect(mocks.updateThreadMutate).toHaveBeenCalledWith(
      {
        id: "thr_cloud_side",
        providerId: "codex",
        model: "gpt-5.4",
        reasoningLevel: "high",
      },
      expect.any(Object),
    );
  });

  it("switches harness on Local side chats via onSelectModel", () => {
    mocks.executionTarget = "local";
    mocks.threadProviderId = "claude-code";

    renderEmbeddedChat({ threadId: "thr_local_side" });

    expect(mocks.latestExecution?.provider.hasMultiple).toBe(true);

    mocks.latestExecution?.onSelectModel?.({
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "high",
    });

    expect(mocks.updateThreadMutate).toHaveBeenCalledWith(
      {
        id: "thr_local_side",
        providerId: "codex",
        model: "gpt-5.4",
        reasoningLevel: "high",
      },
      expect.any(Object),
    );
  });

  it("omits preview effort on Local side-chat switches and applies busy-state guards", () => {
    mocks.executionTarget = "local";
    mocks.threadProviderId = "claude-code";
    mocks.threadStatus = "active";

    renderEmbeddedChat({ threadId: "thr_local_side_preview" });

    expect(mocks.latestExecution?.providerSwitchDisabledReason).toBeTruthy();
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toBeUndefined();

    mocks.latestExecution?.onSelectModel?.({
      providerId: "codex",
      model: "gpt-5.4",
      previewReasoningLevel: "high",
    });

    const payload = mocks.updateThreadMutate.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toEqual({
      id: "thr_local_side_preview",
      providerId: "codex",
      model: "gpt-5.4",
    });
    expect("reasoningLevel" in payload).toBe(false);

    mocks.latestExecution?.onSelectModel?.({
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: null,
    });
    expect(mocks.updateThreadMutate.mock.calls.at(-1)?.[0]).toEqual({
      id: "thr_local_side_preview",
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: null,
    });

    // Fresh idle Cloud side chat before sessionId stays switchable.
    cleanup();
    mocks.executionTarget = "cloud";
    mocks.threadProviderId = "codex";
    mocks.threadStatus = "idle";
    mocks.cloudThreadState.sessionId = null;

    renderEmbeddedChat({ threadId: "thr_cloud_side_fresh" });
    expect(mocks.latestExecution?.providerSwitchDisabledReason).toBeUndefined();
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toBeUndefined();
    mocks.threadStatus = "active";
  });

  it("with the Mac off, switches an idle Cloud thread's agent or model only when the website can", () => {
    mocks.executionTarget = "cloud";
    mocks.threadProviderId = "codex";
    mocks.threadStatus = "idle";
    mocks.cloudThreadState.sessionId = "cr_a";
    mocks.macOff = true;
    // A website without `switch_agent` (or a shared-sandbox child): the computer's message, as before.
    renderEmbeddedChat({ threadId: "thr_cloud_mac_off" });
    expect(mocks.latestExecution?.providerSwitchDisabledReason).toMatch(/^Open Cloudroom on your /);
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toMatch(/^Open Cloudroom on your /);

    cleanup();
    mocks.cloudThreadState.switchAgent = true;
    renderEmbeddedChat({ threadId: "thr_cloud_mac_off" });
    expect(mocks.latestExecution?.providerSwitchDisabledReason).toBeUndefined();
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toBeUndefined();
    mocks.latestExecution?.onSelectModel?.({ providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" });
    expect(mocks.updateThreadMutate.mock.calls.at(-1)?.[0]).toEqual({ id: "thr_cloud_mac_off", providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" });

    // Busy: its own words, as with the Mac on.
    cleanup();
    mocks.threadStatus = "active";
    renderEmbeddedChat({ threadId: "thr_cloud_mac_off" });
    expect(mocks.latestExecution?.providerSwitchDisabledReason).toBe("Wait until the agent finishes to switch agents.");
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toBe("Wait until the agent finishes to switch models.");

    // Hermes can queue a model change on the computer, but the phone needs an idle session.
    cleanup();
    mocks.threadProviderId = "acp-hermes-agent";
    renderEmbeddedChat({ threadId: "thr_cloud_mac_off" });
    expect(mocks.latestExecution?.modelSwitchDisabledReason).toBe("Wait until the agent finishes to switch models.");
  });

  it("omits inherited reasoningLevel when submitting during an in-flight Local switch", async () => {
    mocks.executionTarget = "local";
    mocks.threadProviderId = "claude-code";
    mocks.threadStatus = "idle";
    mocks.threadRuntimeDisplayStatus = "idle";
    const sent = Promise.withResolvers<Record<string, unknown>>();
    mocks.sendThreadMessageMutateAsync.mockImplementation(
      (req: Record<string, unknown>) => {
        sent.resolve(req);
        return Promise.resolve({ delivery: "sent" });
      },
    );

    // Simulate an in-flight Local harness switch without explicit reasoningLevel.
    void testQueryClient
      .getMutationCache()
      .build(testQueryClient, {
        mutationKey: ["thread-update", "thr_local_switch_send"],
        mutationFn: () => new Promise(() => {}),
      })
      .execute({
        id: "thr_local_switch_send",
        providerId: "pi",
        model: "llamacpp/qwen",
      });

    renderEmbeddedChat({ threadId: "thr_local_switch_send" });

    const input = screen.getByTestId("embedded-chat-composer");
    fireEvent.change(input, { target: { value: "run after switch" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const payload = await sent.promise;
    expect(payload).toMatchObject({
      id: "thr_local_switch_send",
      model: "llamacpp/qwen",
    });
    expect("reasoningLevel" in payload).toBe(false);
    mocks.threadStatus = "active";
  });
});
