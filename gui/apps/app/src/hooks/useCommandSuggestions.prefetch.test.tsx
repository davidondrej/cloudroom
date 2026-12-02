// @vitest-environment jsdom

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POINTER_COARSE_QUERY } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import {
  clearCachedCommandCatalogs,
  commandCatalogCacheKey,
  writeCachedCommandCatalog,
} from "@/lib/command-catalog-cache";
import { sdk } from "@/lib/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { useCommandSuggestions } from "./useCommandSuggestions";

vi.mock("@/lib/sdk", () => ({
  sdk: {
    projects: {
      commands: vi.fn(),
    },
  },
}));

vi.mock("@/hooks/useRealtimeSubscription", () => ({
  useProjectDetailRealtimeSubscription: vi.fn(),
}));

function mockPointer(coarse: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: coarse && query === POINTER_COARSE_QUERY,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

const BASE_ARGS = {
  projectId: "project-1",
  providerId: "codex",
  commandScope: "thread" as const,
  skillsTrigger: "/" as const,
  environmentId: "env-1",
  query: null,
};

beforeEach(() => {
  vi.mocked(sdk.projects.commands).mockResolvedValue({ commands: [] });
});

afterEach(() => {
  cleanup();
  clearCachedCommandCatalogs();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("useCommandSuggestions catalog prefetch", () => {
  it("warms the command catalog when a coarse-pointer composer gains focus", async () => {
    mockPointer(true);
    const { wrapper } = createQueryClientTestHarness();

    const { result, rerender } = renderHook(
      (props: { composerFocused: boolean }) =>
        useCommandSuggestions({ ...BASE_ARGS, ...props }),
      { wrapper, initialProps: { composerFocused: false } },
    );
    expect(sdk.projects.commands).not.toHaveBeenCalled();

    rerender({ composerFocused: true });
    await waitFor(() => {
      expect(sdk.projects.commands).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(sdk.projects.commands).mock.calls[0]?.[0]).toEqual({
      projectId: "project-1",
      provider: "codex",
      environmentId: "env-1",
      signal: expect.any(AbortSignal),
    });
    expect(result.current.suggestions).toEqual([]);
    expect(result.current.isLoading).toBe(false);
  });

  it("shows the saved list instantly before the fresh one loads", () => {
    mockPointer(false);
    writeCachedCommandCatalog(commandCatalogCacheKey("project-1", "codex"), {
      commands: [
        {
          name: "review",
          description: "Review code",
          argumentHint: null,
          source: "command",
          origin: "user",
        },
      ],
    });
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useCommandSuggestions({
          ...BASE_ARGS,
          composerFocused: true,
          query: "rev",
        }),
      { wrapper },
    );

    expect(result.current.isLoading).toBe(false);
    expect(result.current.suggestions.map((s) => s.name)).toContain("review");
  });

  it("warms an empty list when a fine-pointer composer gains focus", async () => {
    mockPointer(false);
    const { wrapper } = createQueryClientTestHarness();

    renderHook(
      () => useCommandSuggestions({ ...BASE_ARGS, composerFocused: true }),
      { wrapper },
    );

    await waitFor(() => {
      expect(sdk.projects.commands).toHaveBeenCalledTimes(1);
    });
  });

  it("still fetches on the first trigger without any focus signal", async () => {
    mockPointer(true);
    const { wrapper } = createQueryClientTestHarness();

    renderHook(() => useCommandSuggestions({ ...BASE_ARGS, query: "" }), {
      wrapper,
    });

    await waitFor(() => {
      expect(sdk.projects.commands).toHaveBeenCalledTimes(1);
    });
  });
});

it("keeps a user's /plan command reachable over the Plan action (#2156)", async () => {
  mockPointer(false);
  const own = {
    name: "plan",
    source: "command",
    origin: "user",
    description: "Mine",
    argumentHint: null,
  } as const;
  vi.mocked(sdk.projects.commands).mockResolvedValue({ commands: [own] });
  const plan = {
    text: "/plan ",
    command: { trigger: "/", name: "plan", trailingText: " " },
  } as const;
  const { result } = renderHook(
    () =>
      useCommandSuggestions({
        ...BASE_ARGS,
        query: "plan",
        promptActions: [plan],
      }),
    { wrapper: createQueryClientTestHarness().wrapper },
  );
  await waitFor(() => {
    expect(result.current.suggestions).toEqual([
      { kind: "command", ...own, insertAsText: true },
    ]);
  });
});

it.each(["thread", "new-thread"] as const)(
  "leaves /loop and /delete to Cloudroom's own rows in a %s composer, not the Loop action or a command",
  async (commandScope) => {
    mockPointer(false);
    vi.mocked(sdk.projects.commands).mockResolvedValue({
      commands: ["loop", "delete"].map((name) => ({ name, source: "command" as const, origin: "user" as const, description: "Mine", argumentHint: null })),
    });
    const loop = { text: "/loop ", command: { trigger: "/", name: "loop", trailingText: " " } } as const;
    const { result } = renderHook(
      () => useCommandSuggestions({ ...BASE_ARGS, commandScope, query: "loop", promptActions: [loop] }),
      { wrapper: createQueryClientTestHarness().wrapper },
    );
    await waitFor(() => expect(vi.mocked(sdk.projects.commands)).toHaveBeenCalled());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.catalog.filter(({ name }) => name === "loop" || name === "delete")).toEqual([]);
  },
);
