// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadModelFallbackCard } from "./ThreadModelFallbackCard";

const mocks = vi.hoisted(() => ({
  checkUncensoredGate: vi.fn(),
  stopMutate: vi.fn(),
  updateMutate: vi.fn(),
  toastError: vi.fn(),
  lastDialogProps: null as null | {
    gate: { kind: string; message?: string };
    onClose: () => void;
    onConfirmed: () => void;
  },
  planLimitAgents: {
    thread: {
      id: "thread-1",
      providerId: "claude-code",
      executionTarget: "cloud",
      status: "idle",
      environmentId: null,
      queuedMessageCount: 0,
    } as
      | {
          id: string;
          providerId: string;
          executionTarget: string;
          status: string;
          environmentId: string | null;
          queuedMessageCount: number;
        }
      | undefined,
    permissionMode: null as string | null,
    environmentId: null as string | null,
    cloudroomAgent: {
      providerId: "cloudroom-agent",
      name: "Cloudroom",
      model: "cloudroom/deepseek-v4.1-flash-1214",
      modelLabel: "DeepSeek V4.1 Flash 1214",
      reasoningLevel: "high",
      reasoningLabel: "High",
      icon: () => null,
      tint: undefined,
      resetsAt: null,
      models: [
        {
          model: "cloudroom/cloudroom-agent",
          modelLabel: "Auto",
          reasoningLevel: "high",
          reasoningLabel: "High",
        },
        {
          model: "cloudroom/deepseek-v4.1-flash-1214",
          modelLabel: "DeepSeek V4.1 Flash 1214",
          reasoningLevel: "high",
          reasoningLabel: "High",
        },
      ],
    },
    cloudroomAgentMissing: false,
    uncensoredAgent: {
      providerId: "uncensored",
      name: "Uncensored",
      model: "uncensored/deepseek-v4-1-flash-1214-uncensored",
      modelLabel: "DeepSeek 1214",
      reasoningLevel: "high",
      reasoningLabel: "High",
      icon: () => null,
      tint: undefined,
      resetsAt: null,
      models: [],
    },
  },
}));

vi.mock("@/components/thread/timeline/plan-limit-agents", () => ({
  CLOUDROOM_AGENT_ID: "cloudroom-agent",
  UNCENSORED_AGENT_ID: "uncensored",
  usePlanLimitAgents: () => mocks.planLimitAgents,
}));

vi.mock("@/components/pickers/UncensoredGateDialog", () => ({
  checkUncensoredGate: () => mocks.checkUncensoredGate(),
  UncensoredGateDialog: (props: {
    gate: { kind: string; message?: string };
    onClose: () => void;
    onConfirmed: () => void;
  }) => {
    mocks.lastDialogProps = props;
    return <div data-testid="uncensored-gate-dialog">{props.gate.kind}</div>;
  },
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { error: (...args: unknown[]) => mocks.toastError(...args) },
}));

vi.mock("@/hooks/mutations/thread-runtime-mutations", () => ({
  useStopThread: () => ({ mutate: mocks.stopMutate, isPending: false }),
}));

vi.mock("@/hooks/mutations/thread-state-mutations", () => ({
  useUpdateThread: () => ({ mutate: mocks.updateMutate, isPending: false }),
}));

const refusalFallback = {
  sourceSeq: 42,
  detectedAt: 123,
  originalModel: "claude-fable-5",
  fallbackModel: "claude-opus-4-8",
  reason: "refusal" as const,
  message: "Fable refused this request. Switched to Opus.",
};

const providerFallback = {
  ...refusalFallback,
  reason: "provider" as const,
};

function renderWithQuery(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.checkUncensoredGate.mockReset().mockResolvedValue("ready");
  mocks.stopMutate.mockReset();
  mocks.updateMutate.mockReset();
  mocks.toastError.mockReset();
  mocks.lastDialogProps = null;
  mocks.planLimitAgents.permissionMode = null;
  mocks.planLimitAgents.thread = {
    id: "thread-1",
    providerId: "claude-code",
    executionTarget: "cloud",
    status: "idle",
    environmentId: null,
    queuedMessageCount: 0,
  };
  mocks.planLimitAgents.cloudroomAgent.models = [
    {
      model: "cloudroom/cloudroom-agent",
      modelLabel: "Auto",
      reasoningLevel: "high",
      reasoningLabel: "High",
    },
    {
      model: "cloudroom/deepseek-v4.1-flash-1214",
      modelLabel: "DeepSeek V4.1 Flash 1214",
      reasoningLevel: "high",
      reasoningLabel: "High",
    },
  ];
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("ThreadModelFallbackCard", () => {
  it("renders the red downgrade bar with Uncensored and Cloudroom switches and persists dismissal", () => {
    const first = renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );

    expect(screen.getByText("Downgraded to Opus 4.8")).toBeTruthy();
    expect(
      screen.getByText("Anthropic's safety filter blocked Fable 5"),
    ).toBeTruthy();
    expect(screen.getByText("Auto · mix of frontier models")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Switch to Uncensored" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Switch to Cloudroom" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss model fallback" }),
    );
    expect(screen.queryByText("Downgraded to Opus 4.8")).toBeNull();

    first.unmount();
    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );
    expect(screen.queryByText("Downgraded to Opus 4.8")).toBeNull();
  });

  it("shows a later fallback occurrence after an earlier one was dismissed", () => {
    window.localStorage.setItem(
      "room.thread.model-fallback-dismissed.thread-1",
      "42",
    );

    renderWithQuery(
      <ThreadModelFallbackCard
        fallback={{ ...refusalFallback, sourceSeq: 43 }}
        threadId="thread-1"
      />,
    );
    expect(screen.getByText("Downgraded to Opus 4.8")).toBeTruthy();
  });

  it("keeps the compact card for non-refusal provider fallbacks", () => {
    renderWithQuery(
      <ThreadModelFallbackCard fallback={providerFallback} threadId="thread-1" />,
    );

    expect(screen.getByText("Model fallback")).toBeTruthy();
    expect(screen.getByText("Switched from Fable 5 to Opus 4.8")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch to Uncensored" })).toBeNull();
  });

  it("switches to Uncensored or Cloudroom Auto when idle, and shows actual model when Auto is absent", async () => {
    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Switch to Uncensored" }));
    await waitFor(() =>
      expect(mocks.updateMutate).toHaveBeenCalledWith(
        {
          id: "thread-1",
          providerId: "uncensored",
          model: "uncensored/deepseek-v4-1-flash-1214-uncensored",
          reasoningLevel: "high",
          resend: true,
        },
        expect.anything(),
      ),
    );

    cleanup();
    mocks.planLimitAgents.cloudroomAgent.models = [];
    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );
    expect(screen.getByText("DeepSeek V4.1 Flash 1214")).toBeTruthy();
  });

  it("stops an active Opus 4.8 turn first, then switches to Cloudroom Auto once idle", () => {
    mocks.planLimitAgents.thread = {
      id: "thread-1",
      providerId: "claude-code",
      executionTarget: "cloud",
      status: "active",
      environmentId: null,
      queuedMessageCount: 0,
    };

    const view = renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Switch to Cloudroom" }));
    expect(mocks.stopMutate).toHaveBeenCalledWith("thread-1", expect.anything());
    expect(mocks.updateMutate).not.toHaveBeenCalled();

    mocks.planLimitAgents.thread = {
      ...mocks.planLimitAgents.thread,
      status: "idle",
    };
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />
      </QueryClientProvider>,
    );

    expect(mocks.updateMutate).toHaveBeenCalledWith(
      {
        id: "thread-1",
        providerId: "cloudroom-agent",
        model: "cloudroom/cloudroom-agent",
        reasoningLevel: "high",
        resend: true,
      },
      expect.anything(),
    );
  });

  it("blocks switching without stopping when Local permissions are not full or Cloud has queued messages", () => {
    mocks.planLimitAgents.thread = {
      id: "thread-1",
      providerId: "claude-code",
      executionTarget: "local",
      status: "active",
      environmentId: "env-1",
      queuedMessageCount: 0,
    };
    mocks.planLimitAgents.permissionMode = "auto";

    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );
    const localBtn = screen.getByRole("button", { name: "Switch to Uncensored" });
    expect((localBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Switch to Full permissions first")).toBeTruthy();
    fireEvent.click(localBtn);
    expect(mocks.stopMutate).not.toHaveBeenCalled();

    cleanup();
    mocks.planLimitAgents.thread = {
      id: "thread-1",
      providerId: "claude-code",
      executionTarget: "cloud",
      status: "active",
      environmentId: null,
      queuedMessageCount: 1,
    };
    mocks.planLimitAgents.permissionMode = null;

    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );
    const cloudBtn = screen.getByRole("button", { name: "Switch to Cloudroom" });
    expect((cloudBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Finish queued messages first")).toBeTruthy();
    fireEvent.click(cloudBtn);
    expect(mocks.stopMutate).not.toHaveBeenCalled();
  });

  it("shows the gate error dialog instead of stopping an active turn, and ignores late confirms after dismiss", async () => {
    mocks.planLimitAgents.thread = {
      id: "thread-1",
      providerId: "claude-code",
      executionTarget: "cloud",
      status: "active",
      environmentId: null,
      queuedMessageCount: 0,
    };
    mocks.checkUncensoredGate.mockResolvedValueOnce({
      kind: "error",
      message: "Service unavailable",
    });

    renderWithQuery(
      <ThreadModelFallbackCard fallback={refusalFallback} threadId="thread-1" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Switch to Uncensored" }));

    await waitFor(() =>
      expect(screen.getByTestId("uncensored-gate-dialog").textContent).toBe("error"),
    );
    expect(mocks.stopMutate).not.toHaveBeenCalled();

    const staleOnConfirmed = mocks.lastDialogProps!.onConfirmed;
    mocks.lastDialogProps!.onClose();
    staleOnConfirmed();
    expect(mocks.stopMutate).not.toHaveBeenCalled();
    expect(mocks.updateMutate).not.toHaveBeenCalled();
  });
});
