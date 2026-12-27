// @vitest-environment jsdom

import type { ReactNode } from "react";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ProviderCliInstallEvent } from "@cloudroom/host-daemon-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { appToast } from "@/components/ui/app-toast";
import {
  allSystemExecutionOptionsQueryKeyPrefix,
  allSystemInstallableProvidersQueryKeyPrefix,
  allSystemProvidersQueryKeyPrefix,
  hostProviderCliStatusQueryKey,
  systemInstallableProvidersQueryKey,
} from "@/hooks/queries/query-keys";
import type { ProviderCliActionableIssue } from "./provider-cli-install";
import {
  buildProviderCliIssue,
  useProviderCliInstallRunner,
} from "./provider-cli-install";
import {
  PROVIDER_CLI_FAILURE_LOG_MAX_BYTES,
  PROVIDER_CLI_FAILURE_MAX_ENTRIES,
  PROVIDER_CLI_STATUS_REFRESH_TIMEOUT_MS,
  registerProviderCliInstallQueryClient,
  resetProviderCliInstallStoreForTests,
} from "./provider-cli-install-store";

interface DeferredInstall {
  args: Parameters<typeof sdk.hosts.installProviderCli>[0];
  reject: (error: unknown) => void;
  resolve: (events: ProviderCliInstallEvent[]) => void;
}

vi.mock("@/components/dialogs/ProviderCliInstallLogDialog", () => ({
  ProviderCliInstallLogDialog: () => null,
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: {
    dismiss: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    message: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("@/lib/net/sdk", () => {
  return {
    sdk: {
      hosts: {
        installProviderCli: vi.fn(),
      },
    },
  };
});

const installHostProviderCliMock = vi.mocked(sdk.hosts.installProviderCli);
const appToastMock = vi.mocked(appToast);

let pendingInstalls: DeferredInstall[] = [];
let queryClient: QueryClient;

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function renderRunner() {
  return renderHook(() => useProviderCliInstallRunner(), { wrapper: Wrapper });
}

function issueForProvider(
  provider: "codex" | "claude-code",
): ProviderCliActionableIssue {
  const displayName = provider === "codex" ? "Codex" : "Claude Code";
  const executableName = provider === "codex" ? "codex" : "claude";
  const action = {
    kind: "update" as const,
    label: "Update" as const,
    command: `${executableName} update`,
  };

  return {
    provider,
    status: {
      displayName,
      executableName,
      executablePath: `/usr/local/bin/${executableName}`,
      installed: true,
      installSource: "npmGlobal",
      currentVersion: "1.0.0",
      latestVersion: "1.0.1",
      minimumSupportedVersion: null,
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: action,
      needsUpdate: true,
      versionUnsupported: false,
    },
    action,
    title: `${displayName} update available`,
    description: "1.0.0 -> 1.0.1",
    fingerprint: `${provider}:outdated`,
  };
}

function completeInstall(
  install: DeferredInstall,
  event: ProviderCliInstallEvent,
): void {
  install.resolve([event]);
}

function installAt(index: number): DeferredInstall {
  const install = pendingInstalls[index];
  if (install === undefined) {
    throw new Error(`Expected pending install at index ${index}`);
  }
  return install;
}

beforeEach(() => {
  pendingInstalls = [];
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  resetProviderCliInstallStoreForTests();
  registerProviderCliInstallQueryClient(queryClient);
  installHostProviderCliMock.mockImplementation(
    (args) =>
      new Promise<ProviderCliInstallEvent[]>((resolve, reject) => {
        pendingInstalls.push({ args, reject, resolve });
      }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("buildProviderCliIssue", () => {
  it("keeps an external update visible when bb cannot apply it", () => {
    const actionable = issueForProvider("claude-code");
    const issue = buildProviderCliIssue({
      provider: "claude-code",
      status: {
        ...actionable.status,
        installSource: "external",
        installAction: null,
      },
    });

    expect(issue).toMatchObject({
      provider: "claude-code",
      action: null,
      title: "Claude Code update available",
    });
  });

  it("describes an update without inventing a target for an unknown channel", () => {
    const actionable = issueForProvider("claude-code");
    const issue = buildProviderCliIssue({
      provider: "claude-code",
      status: {
        ...actionable.status,
        latestVersion: null,
      },
    });

    expect(issue).toMatchObject({
      description: "1.0.0; newer release available",
      title: "Claude Code update available",
    });
  });
});

describe("useProviderCliInstallRunner", () => {
  it("queues a second provider CLI setup behind the active one", async () => {
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const { result } = renderRunner();

    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("codex"),
      });
    });

    expect(installHostProviderCliMock).toHaveBeenCalledTimes(1);
    expect(installHostProviderCliMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "codex",
        actionKind: "update",
      }),
    );

    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("claude-code"),
      });
    });

    expect(installHostProviderCliMock).toHaveBeenCalledTimes(1);
    expect(appToastMock.message).not.toHaveBeenCalled();
    expect(appToastMock.loading).not.toHaveBeenCalled();
    expect(result.current.queuedJobKeys.has("host_1:claude-code")).toBe(true);

    await act(async () => {
      completeInstall(installAt(0), {
        type: "completed",
        provider: "codex",
        success: true,
        exitCode: 0,
        signal: null,
      });
    });

    await waitFor(() => {
      expect(installHostProviderCliMock).toHaveBeenCalledTimes(2);
    });
    expect(installHostProviderCliMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "claude-code",
        actionKind: "update",
      }),
    );
    expect(result.current.queuedJobKeys.has("host_1:claude-code")).toBe(false);

    await act(async () => {
      completeInstall(installAt(1), {
        type: "completed",
        provider: "claude-code",
        success: true,
        exitCode: 0,
        signal: null,
      });
    });

    expect(invalidateQueries).toHaveBeenCalledWith(
      { queryKey: hostProviderCliStatusQueryKey("host_1") },
      { cancelRefetch: false },
    );
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: allSystemExecutionOptionsQueryKeyPrefix(),
      predicate: expect.any(Function),
    });
    expect(appToastMock.success).not.toHaveBeenCalled();
  });

  it("keeps draining the queue after every consumer unmounts", async () => {
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
    const { result, unmount } = renderRunner();

    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("codex"),
      });
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("claude-code"),
      });
    });
    expect(installHostProviderCliMock).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      completeInstall(installAt(0), {
        type: "completed",
        provider: "codex",
        success: true,
        exitCode: 0,
        signal: null,
      });
    });

    await waitFor(() => {
      expect(installHostProviderCliMock).toHaveBeenCalledTimes(2);
    });
    expect(installHostProviderCliMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "claude-code" }),
    );
    expect(invalidateQueries).toHaveBeenCalledWith(
      { queryKey: hostProviderCliStatusQueryKey("host_1") },
      { cancelRefetch: false },
    );

    const remounted = renderRunner();
    expect(remounted.result.current.runningJobKey).toBe("host_1:claude-code");
  });

  it("keeps the row busy until the CLI status refetch lands", async () => {
    let refetched = () => {};
    vi.spyOn(queryClient, "invalidateQueries").mockImplementation((filters) =>
      JSON.stringify(filters?.queryKey) ===
      JSON.stringify(hostProviderCliStatusQueryKey("host_1"))
        ? new Promise<void>((resolve) => (refetched = resolve))
        : Promise.resolve(),
    );
    const { result } = renderRunner();
    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("codex"),
      });
    });

    await act(async () => {
      completeInstall(installAt(0), {
        type: "completed",
        provider: "codex",
        success: true,
        exitCode: 0,
        signal: null,
      });
    });
    expect(result.current.runningJobKey).toBeNull();
    expect(result.current.busyJobKeys.has("host_1:codex")).toBe(true);

    await act(async () => refetched());
    expect(result.current.busyJobKeys.has("host_1:codex")).toBe(false);
  });

  it("starts the next install when the installer exits, and frees a row whose status refetch hangs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // A failed refetch in a background tab pauses its retries until focus.
      vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(
        new Promise<void>(() => {}),
      );
      const { result } = renderRunner();
      const before = Date.now();
      act(() => {
        result.current.startInstall({
          hostId: "host_1",
          issue: {
            ...issueForProvider("codex"),
            action: {
              kind: "install",
              label: "Install",
              command: "install Codex",
            },
          },
        });
        result.current.startInstall({
          hostId: "host_1",
          issue: issueForProvider("claude-code"),
        });
      });
      expect(result.current.runningJob).toEqual({
        action: "install",
        startedAt: expect.any(Number),
      });
      expect(result.current.runningJob?.startedAt).toBeGreaterThanOrEqual(
        before,
      );

      await act(async () => {
        completeInstall(installAt(0), {
          type: "completed",
          provider: "codex",
          success: true,
          exitCode: 0,
          signal: null,
        });
      });
      expect(installHostProviderCliMock).toHaveBeenCalledTimes(2);
      expect(result.current.runningJobKey).toBe("host_1:claude-code");
      expect(result.current.runningJob?.action).toBe("update");
      expect(result.current.queuedJobKeys.size).toBe(0);
      expect([...result.current.busyJobKeys]).toEqual([
        "host_1:codex",
        "host_1:claude-code",
      ]);

      await act(async () => {
        vi.advanceTimersByTime(PROVIDER_CLI_STATUS_REFRESH_TIMEOUT_MS);
      });
      expect([...result.current.busyJobKeys]).toEqual(["host_1:claude-code"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the CLI status and harness lists once per install, sharing the realtime refetch", async () => {
    const reads = new Map<string, number>();
    const finishReads: Array<() => void> = [];
    const unsubscribers = [
      hostProviderCliStatusQueryKey("host_1"),
      allSystemProvidersQueryKeyPrefix(),
      systemInstallableProvidersQueryKey("host_1"),
    ].map((queryKey) =>
      new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => {
          const key = JSON.stringify(queryKey);
          reads.set(key, (reads.get(key) ?? 0) + 1);
          return new Promise<null>((resolve) =>
            finishReads.push(() => resolve(null)),
          );
        },
        staleTime: Infinity,
      }).subscribe(() => {}),
    );
    await act(async () => finishReads.splice(0).forEach((finish) => finish()));
    reads.clear();
    const { result } = renderRunner();
    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue: issueForProvider("codex"),
      });
    });

    // The server sends "provider-cli-status-changed" just before the install answers.
    act(() => {
      for (const queryKey of [
        hostProviderCliStatusQueryKey("host_1"),
        allSystemProvidersQueryKeyPrefix(),
        allSystemInstallableProvidersQueryKeyPrefix(),
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    });
    await act(async () => {
      completeInstall(installAt(0), {
        type: "completed",
        provider: "codex",
        success: true,
        exitCode: 0,
        signal: null,
      });
    });
    expect(Object.fromEntries(reads)).toEqual({
      [JSON.stringify(hostProviderCliStatusQueryKey("host_1"))]: 1,
      [JSON.stringify(allSystemProvidersQueryKeyPrefix())]: 1,
      [JSON.stringify(systemInstallableProvidersQueryKey("host_1"))]: 1,
    });
    expect(result.current.busyJobKeys.has("host_1:codex")).toBe(true);

    await act(async () => finishReads.splice(0).forEach((finish) => finish()));
    expect(result.current.busyJobKeys.has("host_1:codex")).toBe(false);
    for (const unsubscribe of unsubscribers) unsubscribe();
  });

  it("keeps a failed install and its stderr available for a retry", async () => {
    const { result } = renderRunner();
    const issue = issueForProvider("codex");

    act(() => {
      result.current.startInstall({
        hostId: "host_1",
        issue,
      });
    });

    await act(async () => {
      installAt(0).resolve([
        {
          type: "started",
          provider: "codex",
          command: "codex update",
        },
        {
          type: "output",
          provider: "codex",
          stream: "stderr",
          text: "permission denied\n",
        },
        {
          type: "completed",
          provider: "codex",
          success: false,
          exitCode: 1,
          signal: null,
        },
      ]);
    });

    expect(appToastMock.error).toHaveBeenCalledWith(
      "Codex update failed",
      expect.objectContaining({
        description: "Command exited with code 1",
        action: expect.objectContaining({ label: "View log" }),
      }),
    );
    expect(result.current.failuresByJobKey.get("host_1:codex")).toMatchObject({
      issueFingerprint: issue.fingerprint,
      logDialogState: {
        message: "Command exited with code 1",
        log: "$ codex update\npermission denied\n",
      },
    });

    act(() => {
      result.current.startInstall({ hostId: "host_1", issue });
    });
    expect(result.current.failuresByJobKey.has("host_1:codex")).toBe(false);
  });

  it("bounds retained failures by entry count and log bytes", async () => {
    const { result } = renderRunner();
    const issue = issueForProvider("codex");

    for (let index = 0; index <= PROVIDER_CLI_FAILURE_MAX_ENTRIES; index += 1) {
      const hostId = `host_${index}`;
      act(() => {
        result.current.startInstall({ hostId, issue });
      });
      const output =
        index === PROVIDER_CLI_FAILURE_MAX_ENTRIES
          ? `first line\n${"x".repeat(PROVIDER_CLI_FAILURE_LOG_MAX_BYTES * 2)}\nlast line\n`
          : "failed\n";
      await act(async () => {
        installAt(index).resolve([
          {
            type: "started",
            provider: "codex",
            command: "codex update",
          },
          {
            type: "output",
            provider: "codex",
            stream: "stderr",
            text: output,
          },
          {
            type: "completed",
            provider: "codex",
            success: false,
            exitCode: 1,
            signal: null,
          },
        ]);
      });
    }

    expect(result.current.failuresByJobKey.size).toBe(
      PROVIDER_CLI_FAILURE_MAX_ENTRIES,
    );
    expect(result.current.failuresByJobKey.has("host_0:codex")).toBe(false);
    const newestFailure = result.current.failuresByJobKey.get(
      `host_${PROVIDER_CLI_FAILURE_MAX_ENTRIES}:codex`,
    );
    if (newestFailure === undefined) {
      throw new Error("Expected the newest provider failure to be retained");
    }
    expect(newestFailure.logDialogState.log).toContain(
      "provider update output truncated",
    );
    expect(newestFailure.logDialogState.log).toContain("$ codex update");
    expect(newestFailure.logDialogState.log).toContain("last line");
    expect(
      new TextEncoder().encode(newestFailure.logDialogState.log).byteLength,
    ).toBeLessThanOrEqual(PROVIDER_CLI_FAILURE_LOG_MAX_BYTES);
  });
});
