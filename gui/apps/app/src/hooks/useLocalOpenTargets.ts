import { useCallback, useMemo } from "react";
import type {
  OpenInTargetContext,
  WorkspaceOpenTarget,
  WorkspaceOpenTargetId,
} from "@cloudroom/host-daemon-contract";
import { appToast } from "@/components/ui/app-toast";
import {
  resolvePreferredWorkspaceOpenFileTarget,
  resolvePreferredWorkspaceOpenTarget,
  supportsWorkspaceOpenTargetCapability,
  type StoredWorkspaceOpenTargetPreference,
  type WorkspaceOpenTargetContextKind,
  useFileOpenTargetPreference,
  useWorkspaceOpenTargetPreference,
} from "@/lib/workspace-open-target-preference";
import { useHostDaemon } from "./useHostDaemon";
import { useWorkspaceOpenTargets } from "./useWorkspaceOpenTargets";

const LOCAL_OPEN_FAILURE_TITLE = "Failed to open file locally";
const LOCAL_DAEMON_UNAVAILABLE_OPEN_DESCRIPTION =
  "Local host daemon is unavailable.";
const LOCAL_NO_FILE_OPEN_TARGETS_DESCRIPTION = "No local app can open files.";
const LOCAL_NO_DIRECTORY_OPEN_TARGETS_DESCRIPTION =
  "No local app can open directories.";

interface UseLocalOpenTargetsArgs {
  enabled: boolean;
  openContext?: OpenInTargetContext;
}

interface OpenLocalPathRequest {
  columnNumber?: number | null;
  lineNumber: number | null;
  path: string;
}

interface OpenPathInTargetArgs extends OpenLocalPathRequest {
  rememberTarget: boolean;
  targetId: WorkspaceOpenTargetId;
}

interface OpenPathInAvailableTargetArgs {
  rememberTarget: boolean;
  request: OpenLocalPathRequest;
  target: WorkspaceOpenTarget | null;
  targetKind: OpenUnavailableTargetKind;
}

interface UseLocalOpenTargetsResult {
  canOpenPreferredDirectoryTarget: boolean;
  canOpenPreferredFileTarget: boolean;
  canRevealInFinder: boolean;
  directoryOpenTargets: WorkspaceOpenTarget[];
  fileOpenTargets: WorkspaceOpenTarget[];
  isLoading: boolean;
  openPathInDirectoryTarget: (args: OpenPathInTargetArgs) => Promise<boolean>;
  openPathInFileTarget: (args: OpenPathInTargetArgs) => Promise<boolean>;
  openPathInPreferredDirectoryTarget: (
    args: OpenLocalPathRequest,
  ) => Promise<boolean>;
  openPathInPreferredFileTarget: (
    args: OpenLocalPathRequest,
  ) => Promise<boolean>;
  preferredDirectoryTarget: WorkspaceOpenTarget | null;
  preferredFileTarget: WorkspaceOpenTarget | null;
  revealPathInFinder: (args: OpenLocalPathRequest) => Promise<boolean>;
}

type OpenUnavailableTargetKind = "file-open-target" | "directory-open-target";

interface OpenUnavailableDescriptionArgs {
  hasDaemon: boolean;
  targetKind: OpenUnavailableTargetKind;
}

interface DispatchOpenFailureToastArgs {
  description?: string;
}

interface SupportedLineNumberArgs {
  columnNumber: number | null;
  contextKind: WorkspaceOpenTargetContextKind;
  lineNumber: number | null;
  target: WorkspaceOpenTarget;
}

interface SupportedLocation {
  columnNumber: number | null;
  lineNumber: number | null;
}

function getOpenUnavailableDescription(
  args: OpenUnavailableDescriptionArgs,
): string {
  if (!args.hasDaemon) {
    return LOCAL_DAEMON_UNAVAILABLE_OPEN_DESCRIPTION;
  }

  if (args.targetKind === "file-open-target") {
    return LOCAL_NO_FILE_OPEN_TARGETS_DESCRIPTION;
  }

  return LOCAL_NO_DIRECTORY_OPEN_TARGETS_DESCRIPTION;
}

function dispatchOpenFailureToast(args: DispatchOpenFailureToastArgs): void {
  appToast.error(LOCAL_OPEN_FAILURE_TITLE, {
    ...(args.description ? { description: args.description } : {}),
  });
}

function getSupportedLocation(
  args: SupportedLineNumberArgs,
): SupportedLocation {
  const lineNumber = supportsWorkspaceOpenTargetCapability({
    capability: "openFileAtLine",
    contextKind: args.contextKind,
    target: args.target,
  })
    ? args.lineNumber
    : null;
  const columnNumber =
    lineNumber !== null &&
    supportsWorkspaceOpenTargetCapability({
      capability: "openFileAtColumn",
      contextKind: args.contextKind,
      target: args.target,
    })
      ? args.columnNumber
      : null;
  return { columnNumber, lineNumber };
}

function useCapabilityOpenTargets(
  workspaceOpenTargets: WorkspaceOpenTarget[],
  contextKind: WorkspaceOpenTargetContextKind,
  capability: "openDirectory" | "openFile",
  preferredTargetId: StoredWorkspaceOpenTargetPreference,
): {
  preferredTarget: WorkspaceOpenTarget | null;
  targets: WorkspaceOpenTarget[];
} {
  const targets = useMemo(
    () =>
      workspaceOpenTargets.filter((target) =>
        supportsWorkspaceOpenTargetCapability({
          capability,
          contextKind,
          target,
        }),
      ),
    [capability, contextKind, workspaceOpenTargets],
  );
  const preferredTarget = useMemo(
    () =>
      resolvePreferredWorkspaceOpenTarget({
        capability,
        contextKind,
        preferredTargetId,
        targets,
      }),
    [capability, contextKind, preferredTargetId, targets],
  );
  return { preferredTarget, targets };
}

export function useLocalOpenTargets(
  args: UseLocalOpenTargetsArgs,
): UseLocalOpenTargetsResult {
  const openContextKind = args.openContext?.kind ?? "local";
  const openContextHostId =
    args.openContext?.kind === "remote-ssh" ? args.openContext.hostId : null;
  const openContextServerOrigin =
    args.openContext?.kind === "remote-ssh"
      ? args.openContext.serverOrigin
      : null;
  const openContext = useMemo<OpenInTargetContext>(
    () =>
      openContextKind === "remote-ssh" &&
      openContextHostId !== null &&
      openContextServerOrigin !== null
        ? {
            kind: "remote-ssh",
            hostId: openContextHostId,
            serverOrigin: openContextServerOrigin,
          }
        : { kind: "local" },
    [openContextHostId, openContextKind, openContextServerOrigin],
  );
  const contextKind = openContext.kind;
  const { hasDaemon } = useHostDaemon();
  const {
    fetchWorkspaceOpenTargetsForPath,
    isLoading,
    openWorkspace,
    workspaceOpenTargets,
  } = useWorkspaceOpenTargets(args);
  const [preferredDirectoryTargetId, setPreferredDirectoryTargetId] =
    useWorkspaceOpenTargetPreference(workspaceOpenTargets);
  const [preferredFileTargetId, setPreferredFileTargetId] =
    useFileOpenTargetPreference(workspaceOpenTargets);
  const {
    preferredTarget: preferredDirectoryTarget,
    targets: directoryOpenTargets,
  } = useCapabilityOpenTargets(
    workspaceOpenTargets,
    contextKind,
    "openDirectory",
    preferredDirectoryTargetId,
  );
  const { preferredTarget: preferredFileTarget, targets: fileOpenTargets } =
    useCapabilityOpenTargets(
      workspaceOpenTargets,
      contextKind,
      "openFile",
      preferredFileTargetId,
    );
  const rememberPreferredOpenTarget = useCallback(
    (target: WorkspaceOpenTarget) => {
      if (
        supportsWorkspaceOpenTargetCapability({
          capability: "openDirectory",
          contextKind,
          target,
        })
      ) {
        setPreferredDirectoryTargetId(target.id);
      }
      if (
        supportsWorkspaceOpenTargetCapability({
          capability: "openFile",
          contextKind,
          target,
        })
      ) {
        setPreferredFileTargetId(target.id);
      }
    },
    [contextKind, setPreferredDirectoryTargetId, setPreferredFileTargetId],
  );

  const openPathInAvailableTarget = useCallback(
    async ({
      rememberTarget,
      request,
      target,
      targetKind,
    }: OpenPathInAvailableTargetArgs) => {
      if (!openWorkspace || !target) {
        dispatchOpenFailureToast({
          description: getOpenUnavailableDescription({
            hasDaemon,
            targetKind,
          }),
        });
        return false;
      }

      if (rememberTarget) {
        rememberPreferredOpenTarget(target);
      }

      try {
        const location = getSupportedLocation({
          columnNumber: request.columnNumber ?? null,
          contextKind,
          lineNumber: request.lineNumber,
          target,
        });
        await openWorkspace({
          columnNumber: location.columnNumber,
          context: openContext,
          lineNumber: location.lineNumber,
          path: request.path,
          targetId: target.id,
        });
        return true;
      } catch (error) {
        const description = error instanceof Error ? error.message : undefined;
        dispatchOpenFailureToast({ ...(description ? { description } : {}) });
        return false;
      }
    },
    [
      hasDaemon,
      contextKind,
      openWorkspace,
      openContext,
      rememberPreferredOpenTarget,
    ],
  );

  const openPathInTargetById = useCallback(
    (
      targets: WorkspaceOpenTarget[],
      targetKind: OpenUnavailableTargetKind,
      request: OpenPathInTargetArgs,
    ) =>
      openPathInAvailableTarget({
        rememberTarget: request.rememberTarget,
        request,
        target:
          targets.find((candidate) => candidate.id === request.targetId) ??
          null,
        targetKind,
      }),
    [openPathInAvailableTarget],
  );

  const openPathInDirectoryTarget = useCallback(
    (request: OpenPathInTargetArgs) =>
      openPathInTargetById(
        directoryOpenTargets,
        "directory-open-target",
        request,
      ),
    [directoryOpenTargets, openPathInTargetById],
  );
  const openPathInFileTarget = useCallback(
    (request: OpenPathInTargetArgs) =>
      openPathInTargetById(fileOpenTargets, "file-open-target", request),
    [fileOpenTargets, openPathInTargetById],
  );

  const openPathInPreferredDirectoryTarget = useCallback(
    (request: OpenLocalPathRequest) =>
      openPathInAvailableTarget({
        rememberTarget: false,
        request,
        target: preferredDirectoryTarget,
        targetKind: "directory-open-target",
      }),
    [openPathInAvailableTarget, preferredDirectoryTarget],
  );
  const openPathInPreferredFileTarget = useCallback(
    async (request: OpenLocalPathRequest) => {
      const fileTargets =
        contextKind === "local" && fetchWorkspaceOpenTargetsForPath !== null
          ? await fetchWorkspaceOpenTargetsForPath(request.path).catch(
              () => workspaceOpenTargets,
            )
          : workspaceOpenTargets;

      return openPathInAvailableTarget({
        rememberTarget: false,
        request,
        target: resolvePreferredWorkspaceOpenFileTarget({
          contextKind,
          lineNumber: request.lineNumber,
          path: request.path,
          preferredTargetId: preferredFileTargetId,
          targets: fileTargets,
        }),
        targetKind: "file-open-target",
      });
    },
    [
      contextKind,
      fetchWorkspaceOpenTargetsForPath,
      openPathInAvailableTarget,
      preferredFileTargetId,
      workspaceOpenTargets,
    ],
  );

  // Finder on macOS, File Explorer on Windows, the file manager on Linux.
  const revealTargetId =
    fileOpenTargets.find((target) => target.kind === "file-manager")?.id ??
    null;
  const canRevealInFinder = revealTargetId !== null;
  const revealPathInFinder = useCallback(
    (request: OpenLocalPathRequest) =>
      openPathInFileTarget({
        ...request,
        rememberTarget: false,
        targetId: revealTargetId ?? "file-manager",
      }),
    [openPathInFileTarget, revealTargetId],
  );

  return {
    canOpenPreferredDirectoryTarget: preferredDirectoryTarget !== null,
    canOpenPreferredFileTarget: preferredFileTarget !== null,
    canRevealInFinder,
    directoryOpenTargets,
    fileOpenTargets,
    isLoading,
    openPathInDirectoryTarget,
    openPathInFileTarget,
    openPathInPreferredDirectoryTarget,
    openPathInPreferredFileTarget,
    preferredDirectoryTarget,
    preferredFileTarget,
    revealPathInFinder,
  };
}
