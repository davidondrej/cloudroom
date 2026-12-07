// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Host } from "@cloudroom/domain";
import { makeHost } from "@cloudroom/test-helpers/domain-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import { EnvironmentSlot } from "./NewThreadPromptBox";

const host = makeHost({
  id: "host_test",
  name: "Local host",
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("EnvironmentSlot", () => {
  const secondHost: Host = {
    ...host,
    id: "host_second",
    name: "Mac Studio",
  };

  const personalProvider: SystemEnvironmentProvider = {
    machineProviderId: null,
    id: "personal-workspace",
    displayName: "Personal workspace",
    description: "Prepare a workspace for this thread.",
    icon: "Folder",
    logoUrl: null,
    pluginId: "environment-personal-workspace",
    acceptsEmptyInputs: true,
    machineAvailability: {},
    availability: null,
    requires: {
      projectCheckout: false,
      gitCheckout: false,
      gitRemote: false,
      projectless: true,
    },
    inputs: null,
  };

  const sandboxProvider: SystemEnvironmentProvider = {
    machineProviderId: null,
    id: "modal-sandbox",
    displayName: "Modal sandbox",
    description: "Prepare a workspace for this thread.",
    icon: "Cloud",
    logoUrl: null,
    pluginId: "environment-modal-sandbox",
    acceptsEmptyInputs: true,
    machineAvailability: {},
    availability: null,
    requires: {
      projectCheckout: false,
      gitCheckout: false,
      gitRemote: false,
      projectless: false,
    },
    inputs: null,
  };

  function makeEnvironment(overrides: {
    isLoading?: boolean;
    value?: string;
    providers?: readonly SystemEnvironmentProvider[];
    multiMachinePickerEnabled?: boolean;
    onSelectProvider?: (
      provider: SystemEnvironmentProvider,
      hostId: string | null,
    ) => void;
  }) {
    return {
      value: overrides.value ?? "provider:personal-workspace",
      sources: [],
      host,
      isLocal: true,
      machines: {
        hosts: [host, secondHost],
        localDaemonHostId: host.id,
        primaryHostId: host.id,
      },
      isLoading: overrides.isLoading ?? false,
      providers: overrides.providers ?? [personalProvider],
      selectedProviderHostId: host.id,
      onSelectProvider: overrides.onSelectProvider ?? vi.fn(),
      multiMachinePickerEnabled: overrides.multiMachinePickerEnabled,
    };
  }

  function makeWorktree(value: string | null = null) {
    return {
      options: [
        {
          environmentId: "env_personal",
          branchName: null,
          name: "Scratch space",
          path: null,
          environmentProviderId: "personal-workspace",
          threads: [{ id: "thr_1", title: "Earlier personal thread" }],
        },
      ],
      value,
      onChange: vi.fn(),
      disabled: false,
    };
  }

  it.each([false, true])(
    "keeps one checkout picker and only shows local inputs when Cloud is selected: %s",
    (selected) => {
      render(
        <EnvironmentSlot
          projectless={false}
          environment={{
            ...makeEnvironment({
              value: "provider:git-worktree",
              providers: [
                {
                  ...sandboxProvider,
                  id: "git-worktree",
                  displayName: "Worktree",
                  inputs: { type: "object" },
                },
              ],
            }),
            cloud: { selected, unavailableReason: null, onSelect: vi.fn() },
          }}
          worktree={makeWorktree()}
          environmentProviderInputsSlot={<div>Local branch controls</div>}
        />,
      );
      expect(
        screen.getAllByRole("button", { name: "Environment" }),
      ).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Local" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Cloud" })).toBeNull();
      expect(Boolean(screen.queryByText("Local branch controls"))).toBe(
        !selected,
      );
      if (selected) {
        expect(
          screen.getByRole("button", { name: "Environment" }).textContent,
        ).toContain("Cloud");
      }
    },
  );

  it("omits project-only providers from the projectless picker", () => {
    render(
      <EnvironmentSlot
        projectless
        environment={makeEnvironment({
          value: "provider:personal-workspace",
          providers: [personalProvider, sandboxProvider],
        })}
        worktree={makeWorktree()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Environment" }));
    expect(screen.getAllByText("Personal workspace").length).toBeGreaterThan(0);
    expect(screen.queryByText("Modal sandbox")).toBeNull();
  });

  it("shows the reused environment alongside the environment picker when a thread reuses one", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EnvironmentSlot
          projectless
          environment={makeEnvironment({
            value: "reuse:env_personal",
            providers: [personalProvider],
          })}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );

    const triggers = screen.getAllByRole("button", { name: "Environment" });
    expect(triggers).toHaveLength(2);
    expect(triggers[0]?.textContent).toContain("Reuse");
    expect(triggers[1]?.textContent).toContain("Scratch space");
  });

  it("keeps an open environment menu mounted while project scope replays", () => {
    const projectProvider = {
      ...sandboxProvider,
      requires: {
        ...sandboxProvider.requires,
        projectless: false,
      },
    };
    const environment = makeEnvironment({
      value: "reuse:env_personal",
      providers: [personalProvider, projectProvider],
    });
    const queryClient = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless={false}
          environment={environment}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );
    const trigger = screen.getAllByRole("button", { name: "Environment" })[0];
    fireEvent.click(trigger!);
    expect(screen.getByRole("dialog", { name: "Environment" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={environment}
          worktree={makeWorktree("env_personal")}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog", { name: "Environment" })).toBeTruthy();
    expect(document.querySelector('button[aria-label="Environment"]')).toBe(
      trigger,
    );
  });

  it("keeps an open environment menu mounted while projectless options settle", () => {
    const loadingEnvironment = makeEnvironment({
      providers: [personalProvider],
      isLoading: true,
    });
    const queryClient = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={loadingEnvironment}
          worktree={makeWorktree()}
        />
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Environment" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Environment" })).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <EnvironmentSlot
          projectless
          environment={{ ...loadingEnvironment, isLoading: false }}
          worktree={makeWorktree()}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("dialog", { name: "Environment" })).toBeTruthy();
    expect(document.querySelector('button[aria-label="Environment"]')).toBe(
      trigger,
    );
  });
});
