// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { Provider, createStore } from "jotai";
import { CompactViewportOverrideProvider } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  hasAnyThreads,
  isPromptDraftEmpty,
  NEW_THREAD_GUIDE_DISMISSED_KEY,
  newThreadGuideDismissedAtom,
  RootComposeWelcome,
  shouldShowNewThreadGuide,
  STARTER_PROMPTS,
} from "./RootComposeWelcome";

describe("RootComposeWelcome helpers", () => {
  it("detects when any threads exist across personal or workspace projects", () => {
    expect(hasAnyThreads(undefined)).toBe(false);
    expect(
      hasAnyThreads({ personalProject: { threads: [] }, projects: [] }),
    ).toBe(false);
    expect(
      hasAnyThreads({
        personalProject: { threads: [{ id: "t-personal" }] },
        projects: [],
      }),
    ).toBe(true);
    expect(
      hasAnyThreads({
        personalProject: { threads: [] },
        projects: [{ threads: [{ id: "t-project" }] }],
      }),
    ).toBe(true);
  });

  it("identifies empty drafts correctly", () => {
    expect(isPromptDraftEmpty(null)).toBe(true);
    expect(isPromptDraftEmpty({ text: "" })).toBe(true);
    expect(isPromptDraftEmpty({ text: "   " })).toBe(true);
    expect(isPromptDraftEmpty({ text: "Hello" })).toBe(false);
    expect(
      isPromptDraftEmpty({
        text: "",
        attachments: [{ path: "test.png" }],
      }),
    ).toBe(false);
  });

  it("checks shouldShowNewThreadGuide against all conditions", () => {
    const baseArgs = {
      dismissed: false,
      hasThreads: false,
      isDraftEmpty: true,
      isForkActive: false,
      isSubmitting: false,
      isStartingThread: false,
      isNavigationReady: true,
    };
    expect(shouldShowNewThreadGuide(baseArgs)).toBe(true);
    expect(shouldShowNewThreadGuide({ ...baseArgs, dismissed: true })).toBe(
      false,
    );
    expect(shouldShowNewThreadGuide({ ...baseArgs, hasThreads: true })).toBe(
      false,
    );
    expect(shouldShowNewThreadGuide({ ...baseArgs, isDraftEmpty: false })).toBe(
      false,
    );
    expect(shouldShowNewThreadGuide({ ...baseArgs, isForkActive: true })).toBe(
      false,
    );
    expect(shouldShowNewThreadGuide({ ...baseArgs, isSubmitting: true })).toBe(
      false,
    );
    expect(
      shouldShowNewThreadGuide({ ...baseArgs, isStartingThread: true }),
    ).toBe(false);
    expect(
      shouldShowNewThreadGuide({ ...baseArgs, isNavigationReady: false }),
    ).toBe(false);
  });
});

describe("RootComposeWelcome component", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("shows with zero threads and empty draft", () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.getByTestId("root-compose-welcome")).not.toBeNull();
    expect(screen.getByText("Start your first thread")).not.toBeNull();
    expect(
      screen.getByText(
        "Cloudroom runs on this machine. Choose a project, pick an agent, then describe what you want to do.",
      ),
    ).not.toBeNull();
    expect(screen.getByText("Choose a project")).not.toBeNull();
    expect(screen.getByText("Pick an agent")).not.toBeNull();
    expect(screen.getByText("Ask anything")).not.toBeNull();

    for (const prompt of STARTER_PROMPTS) {
      expect(screen.getByRole("button", { name: prompt })).not.toBeNull();
    }
  });

  it("hides when any thread exists", () => {
    const store = createStore();
    const { rerender } = render(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{
            personalProject: { threads: [{ id: "thr-1" }] },
            projects: [],
          }}
          draft={{ text: "" }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();

    // Also when a thread is in projects
    rerender(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{
            personalProject: { threads: [] },
            projects: [{ threads: [{ id: "thr-2" }] }],
          }}
          draft={{ text: "" }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();
  });

  it("hides when draft has text", () => {
    const store = createStore();
    const { rerender } = render(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "Investigate performance" }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();

    // Also when draft has attachments
    rerender(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "", attachments: [{ path: "file.ts" }] }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();
  });

  it("hides after dismissal", () => {
    const store = createStore();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          onSelectStarterPrompt={vi.fn()}
          onDismiss={onDismiss}
        />
      </Provider>,
    );

    expect(screen.getByTestId("root-compose-welcome")).not.toBeNull();

    const dismissButton = screen.getByRole("button", {
      name: "Don't show again",
    });
    fireEvent.click(dismissButton);

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(store.get(newThreadGuideDismissedAtom)).toBe(true);
    expect(localStorage.getItem(NEW_THREAD_GUIDE_DISMISSED_KEY)).toBe("true");

    rerender(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );

    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();
  });

  it("writes draft and focuses prompt when clicking starter", () => {
    function StarterTestHarness() {
      const [draft, setDraft] = useState({ text: "" });
      const inputRef = useRef<HTMLInputElement>(null);

      const handleSelectStarter = (promptText: string) => {
        setDraft({ text: promptText });
        inputRef.current?.focus();
      };

      return (
        <div>
          <RootComposeWelcome
            sidebarNavigation={{
              personalProject: { threads: [] },
              projects: [],
            }}
            draft={draft}
            onSelectStarterPrompt={handleSelectStarter}
          />
          <input
            data-testid="mock-prompt-input"
            ref={inputRef}
            value={draft.text}
            onChange={(e) => setDraft({ text: e.target.value })}
          />
        </div>
      );
    }

    render(
      <Provider store={createStore()}>
        <StarterTestHarness />
      </Provider>,
    );

    const starterButton = screen.getByRole("button", {
      name: "Explain this codebase",
    });
    fireEvent.click(starterButton);

    const input = screen.getByTestId("mock-prompt-input") as HTMLInputElement;
    expect(input.value).toBe("Explain this codebase");
    expect(document.activeElement).toBe(input);
    // After draft gets text, the guide is hidden
    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();
  });

  it("renders in compact viewport without breaking the prompt box", () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <CompactViewportOverrideProvider isCompactViewport={true}>
          <div data-testid="compact-container">
            <RootComposeWelcome
              sidebarNavigation={{
                personalProject: { threads: [] },
                projects: [],
              }}
              draft={{ text: "" }}
              currentProjectName="My App"
              selectedProviderName="OpenCode"
              onSelectStarterPrompt={vi.fn()}
            />
            <div data-testid="prompt-box-surface">
              <textarea
                data-testid="composer-input"
                placeholder="Ask anything"
              />
            </div>
          </div>
        </CompactViewportOverrideProvider>
      </Provider>,
    );

    expect(screen.getByTestId("root-compose-welcome")).not.toBeNull();
    expect(screen.getByTestId("prompt-box-surface")).not.toBeNull();
    expect(screen.getByTestId("composer-input")).not.toBeNull();
    expect(screen.getByText("My App")).not.toBeNull();
    expect(screen.getByText("OpenCode")).not.toBeNull();
  });

  it("hides when fork is active, submitting, or starting thread", () => {
    const store = createStore();
    const { rerender } = render(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          isForkActive={true}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );
    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();

    rerender(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          isSubmitting={true}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );
    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();

    rerender(
      <Provider store={store}>
        <RootComposeWelcome
          sidebarNavigation={{ personalProject: { threads: [] }, projects: [] }}
          draft={{ text: "" }}
          isStartingThread={true}
          onSelectStarterPrompt={vi.fn()}
        />
      </Provider>,
    );
    expect(screen.queryByTestId("root-compose-welcome")).toBeNull();
  });
});
