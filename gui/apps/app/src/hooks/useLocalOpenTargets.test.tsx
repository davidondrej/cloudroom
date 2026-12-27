// @vitest-environment jsdom

import { cleanup, renderHook } from "@testing-library/react";
import type {
  OpenInTargetContext,
  OpenInTargetRequest,
  WorkspaceOpenTarget,
} from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLocalOpenTargets } from "./useLocalOpenTargets";

const daemonTargets = vi.hoisted(() => ({
  current: null as WorkspaceOpenTarget[] | null,
  openWorkspace: vi.fn<(request: OpenInTargetRequest) => Promise<void>>(),
}));
vi.mock("./useWorkspaceOpenTargets", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./useWorkspaceOpenTargets")>();
  return {
    useWorkspaceOpenTargets: (args: { enabled: boolean }) =>
      daemonTargets.current === null
        ? actual.useWorkspaceOpenTargets(args)
        : {
            fetchWorkspaceOpenTargetsForPath: null,
            isLoading: false,
            openWorkspace: daemonTargets.openWorkspace,
            workspaceOpenTargets: daemonTargets.current,
          },
  };
});

afterEach(() => {
  cleanup();
  daemonTargets.current = null;
  daemonTargets.openWorkspace.mockReset();
});

const contextCases: Array<{
  createContext: () => OpenInTargetContext;
  kind: OpenInTargetContext["kind"];
}> = [
  {
    kind: "local",
    createContext: () => ({ kind: "local" }),
  },
  {
    kind: "remote-ssh",
    createContext: () => ({
      kind: "remote-ssh",
      hostId: "host-1",
      serverOrigin: "https://bb.example.test",
    }),
  },
];

describe("useLocalOpenTargets", () => {
  it.each(contextCases)(
    "keeps file-open callbacks stable for equal $kind contexts",
    ({ createContext }) => {
      const { result, rerender } = renderHook(() =>
        useLocalOpenTargets({
          enabled: false,
          openContext: createContext(),
        }),
      );
      const initialOpenPathInFileTarget = result.current.openPathInFileTarget;

      rerender();

      expect(result.current.openPathInFileTarget).toBe(
        initialOpenPathInFileTarget,
      );
    },
  );

  // macOS lists Finder as "finder", Windows and Linux their file manager as "file-manager".
  it.each(["finder", "file-manager"])(
    "reveals paths in the %s target",
    async (fileManagerId) => {
      const target = (
        id: string,
        kind: WorkspaceOpenTarget["kind"],
      ): WorkspaceOpenTarget => ({
        id,
        label: id,
        kind,
        icon: { kind: "symbol", name: "app" },
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: false,
          openFileAtLine: false,
        },
      });
      daemonTargets.current = [
        target("default-app", "default-app"),
        target(fileManagerId, "file-manager"),
      ];
      const { result } = renderHook(() =>
        useLocalOpenTargets({ enabled: true }),
      );

      expect(result.current.canRevealInFinder).toBe(true);
      await result.current.revealPathInFinder({
        lineNumber: null,
        path: "C:\\Users\\me\\exports",
      });
      expect(daemonTargets.openWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ targetId: fileManagerId }),
      );
    },
  );
});
