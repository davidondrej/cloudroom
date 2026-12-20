import { macIsOff } from "@/cloud/cloud-mode";
import type { ThreadTimelineLocalFileLink } from "@/components/thread/timeline";
import { getMediaFilePreviewType, type FilePreviewLineRange } from "@cloudroom/client-core";
import type { HostPathsExistResponse } from "@cloudroom/server-contract";
import {
  areHostPathsEqual,
  getRelativeHostPath,
  isWindowsHostPath,
} from "@cloudroom/domain";
import {
  isAbsoluteFilePathWithinRoot,
  normalizeAbsoluteFilePath,
  resolveAbsoluteFilePath,
} from "./absolute-file-path";
import { HttpError, request } from "./api";
import { apiClient } from "./api-server";
import { isRoutePath } from "./route-paths";

const THREAD_LOCAL_FILE_LINK_UNAVAILABLE_DESCRIPTION =
  "Thread file links are only available when the thread has an environment.";
const THREAD_LOCAL_FILE_LINK_INVALID_PATH_DESCRIPTION =
  "Thread file links must use absolute file paths.";

interface ResolveThreadLocalFileLinkArgs {
  hostFileLinksAvailable: boolean;
  link: ThreadTimelineLocalFileLink;
  threadStorageRootPath: string | null;
  workspaceRootPath: string | null;
}

interface ThreadWorkspaceFileLinkOpenRequest {
  lineRange: FilePreviewLineRange | null;
  path: string;
  relativePath: string;
  workspaceRootPath: string;
}

interface ThreadHostFileLinkOpenRequest {
  lineRange: FilePreviewLineRange | null;
  path: string;
}

interface ThreadStorageFileLinkOpenRequest {
  lineRange: FilePreviewLineRange | null;
  path: string;
  relativePath: string;
  threadStorageRootPath: string;
}

interface ThreadLocalFileLinkAppRouteResolution {
  kind: "app-route";
}

interface ThreadLocalFileLinkErrorResolution {
  description: string;
  kind: "error";
}

interface ThreadWorkspaceFileLinkOpenResolution {
  kind: "open-workspace-path";
  request: ThreadWorkspaceFileLinkOpenRequest;
}

interface ThreadHostFileLinkOpenResolution {
  kind: "open-host-path";
  request: ThreadHostFileLinkOpenRequest;
}

interface ThreadStorageFileLinkOpenResolution {
  kind: "open-thread-storage-path";
  request: ThreadStorageFileLinkOpenRequest;
}

interface ThreadLocalFolderRevealResolution {
  kind: "reveal-folder";
  path: string;
}

interface NormalizeLocalFilePathWithinRootArgs {
  linkPath: string;
  rootPath: string;
}

interface NormalizedLocalFilePathWithinRoot {
  path: string;
  relativePath: string;
  rootPath: string;
}

export type ThreadLocalFileLinkResolution =
  | ThreadLocalFileLinkAppRouteResolution
  | ThreadLocalFileLinkErrorResolution
  | ThreadWorkspaceFileLinkOpenResolution
  | ThreadHostFileLinkOpenResolution
  | ThreadStorageFileLinkOpenResolution
  | ThreadLocalFolderRevealResolution;

function normalizeLocalFilePathWithinRoot(
  args: NormalizeLocalFilePathWithinRootArgs,
): NormalizedLocalFilePathWithinRoot | null {
  const normalizedRootPath = normalizeAbsoluteFilePath({ path: args.rootPath });
  if (!normalizedRootPath) {
    return null;
  }

  const normalizedPath = normalizeAbsoluteFilePath({ path: args.linkPath });
  if (!normalizedPath) {
    return null;
  }

  const windows = isWindowsHostPath(normalizedRootPath);
  if (
    !isAbsoluteFilePathWithinRoot({
      candidatePath: normalizedPath,
      rootPath: normalizedRootPath,
    }) ||
    (windows
      ? areHostPathsEqual(normalizedPath, normalizedRootPath)
      : normalizedPath === normalizedRootPath)
  ) {
    return null;
  }

  const relativePath = windows
    ? (getRelativeHostPath({
        rootPath: normalizedRootPath,
        candidatePath: normalizedPath,
      }) ?? "")
    : normalizedRootPath === "/"
      ? normalizedPath.slice(1)
      : normalizedPath.slice(normalizedRootPath.length + 1);

  return {
    path: normalizedPath,
    relativePath,
    rootPath: normalizedRootPath,
  };
}

/** The full path a "Read" row opens, or null when it can't open, so its name stays plain text. */
export function readRowFilePath(path: string, rootPath: string | undefined): string | null {
  // Only the host knows where `~` is. With the computer off, the website serves images only.
  const opens = !path.startsWith("~") && (!macIsOff() || getMediaFilePreviewType(path)?.kind === "image");
  return opens ? resolveAbsoluteFilePath({ path, rootPath }) : null;
}

// A folder follows the same path rules as a file, then reveals instead of opening.
export function resolveThreadLocalFileLink(
  args: ResolveThreadLocalFileLinkArgs,
): ThreadLocalFileLinkResolution {
  const resolution = resolveThreadLocalFileOpen(args);
  return args.link.folder === true && "request" in resolution
    ? { kind: "reveal-folder", path: resolution.request.path }
    : resolution;
}

function resolveThreadLocalFileOpen(
  args: ResolveThreadLocalFileLinkArgs,
): ThreadLocalFileLinkResolution {
  if (isRoutePath({ path: args.link.path })) {
    return {
      kind: "app-route",
    };
  }

  const normalizedPath = normalizeAbsoluteFilePath({ path: args.link.path });
  if (!normalizedPath) {
    return {
      description: THREAD_LOCAL_FILE_LINK_INVALID_PATH_DESCRIPTION,
      kind: "error",
    };
  }

  const openRequest =
    args.workspaceRootPath === null
      ? null
      : normalizeLocalFilePathWithinRoot({
          linkPath: normalizedPath,
          rootPath: args.workspaceRootPath,
        });

  if (openRequest) {
    return {
      kind: "open-workspace-path",
      request: {
        lineRange: args.link.lineRange,
        path: openRequest.path,
        relativePath: openRequest.relativePath,
        workspaceRootPath: openRequest.rootPath,
      },
    };
  }

  const storageOpenRequest =
    args.threadStorageRootPath === null
      ? null
      : normalizeLocalFilePathWithinRoot({
          linkPath: normalizedPath,
          rootPath: args.threadStorageRootPath,
        });

  if (storageOpenRequest) {
    return {
      kind: "open-thread-storage-path",
      request: {
        lineRange: args.link.lineRange,
        path: storageOpenRequest.path,
        relativePath: storageOpenRequest.relativePath,
        threadStorageRootPath: storageOpenRequest.rootPath,
      },
    };
  }

  if (!args.hostFileLinksAvailable) {
    return {
      description: THREAD_LOCAL_FILE_LINK_UNAVAILABLE_DESCRIPTION,
      kind: "error",
    };
  }

  return {
    kind: "open-host-path",
    request: {
      lineRange: args.link.lineRange,
      path: normalizedPath,
    },
  };
}

// A click asks the host whether an extensionless file:// link is a folder only in a Local thread, for a
// link that would open, and with no "Open with" viewer chosen. Everything else opens as before (#4190).
export function asksHostIfFolder(
  args: ResolveThreadLocalFileLinkArgs & {
    cloud: boolean;
    viewerChosen: boolean;
  },
): boolean {
  return (
    args.link.maybeFolder === true &&
    !args.cloud &&
    !args.viewerChosen &&
    "request" in resolveThreadLocalFileLink(args)
  );
}

// A Local thread's host has `path` and refuses it as not a file: a folder. Any other answer, or a failed
// check, says no, so an extensionless file:// link opens its preview as before (#4190).
export async function isThreadHostFolder(
  threadId: string,
  path: string,
): Promise<boolean> {
  const param = { id: threadId };
  const notAFile = await request(
    apiClient.threads[":id"]["host-files"].metadata.$get({
      param,
      query: { path },
    }),
  ).then(
    () => false,
    (error: unknown) =>
      error instanceof HttpError && error.code === "invalid_path",
  );
  return (
    notAFile &&
    request<HostPathsExistResponse>(
      apiClient.threads[":id"]["host-files"].exist.$post({
        param,
        json: { paths: [path] },
      }),
    ).then(
      (result) => result.existence[path] === true,
      () => false,
    )
  );
}
