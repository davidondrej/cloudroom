import {
  getMediaFilePreviewType,
  type FilePreviewLineRange,
} from "@cloudroom/client-core";
import { getRelativeHostPath } from "@cloudroom/domain";
import { macIsOff } from "@/cloud/cloud-mode";
import type { MarkdownPreviewLocalFileLink } from "@/components/ui/markdown-local-file-link";
import {
  normalizeAbsoluteFilePath,
  resolveAbsoluteFilePath,
} from "@/lib/links/paths";
import { isRoutePath } from "@/lib/links/routes";
import { apiClient } from "@/lib/net/api-client";
import { HttpError, request } from "@/lib/net/http";

interface OpenRequest {
  path: string;
  lineRange: FilePreviewLineRange | null;
}

type OpenResolution =
  | {
      kind: "open-workspace-path";
      request: OpenRequest & {
        relativePath: string;
        workspaceRootPath: string;
      };
    }
  | {
      kind: "open-thread-storage-path";
      request: OpenRequest & {
        relativePath: string;
        threadStorageRootPath: string;
      };
    }
  | { kind: "open-host-path"; request: OpenRequest };

export type ThreadLocalFileLinkResolution =
  | OpenResolution
  | { kind: "app-route" }
  | { kind: "error"; description: string }
  | { kind: "reveal-folder"; path: string };

interface FileLinkArgs {
  link: MarkdownPreviewLocalFileLink;
  workspaceRootPath: string | null;
  threadStorageRootPath: string | null;
  hostFileLinksAvailable: boolean;
}

/** Null for the root folder itself: that isn't a file inside it. */
function locateInRoot(candidatePath: string, root: string | null) {
  const rootPath = root && normalizeAbsoluteFilePath({ path: root });
  if (!rootPath) return null;
  const relativePath = getRelativeHostPath({ rootPath, candidatePath });
  return relativePath ? { rootPath, relativePath } : null;
}

function resolveOpen(path: string, args: FileLinkArgs): OpenResolution | null {
  const file = { path, lineRange: args.link.lineRange };
  const workspace = locateInRoot(path, args.workspaceRootPath);
  if (workspace) {
    const { relativePath, rootPath: workspaceRootPath } = workspace;
    const request = { ...file, relativePath, workspaceRootPath };
    return { kind: "open-workspace-path", request };
  }
  const storage = locateInRoot(path, args.threadStorageRootPath);
  if (storage) {
    const { relativePath, rootPath: threadStorageRootPath } = storage;
    const request = { ...file, relativePath, threadStorageRootPath };
    return { kind: "open-thread-storage-path", request };
  }
  return args.hostFileLinksAvailable
    ? { kind: "open-host-path", request: file }
    : null;
}

/** What a click on a file link in a chat does. */
export function resolveThreadLocalFileLink(
  args: FileLinkArgs,
): ThreadLocalFileLinkResolution {
  const { link } = args;
  if (isRoutePath({ path: link.path })) return { kind: "app-route" };
  const path = normalizeAbsoluteFilePath({ path: link.path });
  if (path === null) {
    return {
      kind: "error",
      description: "Thread file links must use absolute file paths.",
    };
  }
  const open = resolveOpen(path, args);
  if (open === null) {
    return {
      kind: "error",
      description:
        "Thread file links are only available when the thread has an environment.",
    };
  }
  return link.folder ? { kind: "reveal-folder", path } : open;
}

/** Only a Local thread's host can tell if an extensionless `file://` link is a folder (#4190). */
export const asksHostIfFolder = (
  args: FileLinkArgs & { cloud: boolean; viewerChosen: boolean },
): boolean =>
  args.link.maybeFolder === true &&
  !args.cloud &&
  !args.viewerChosen &&
  resolveThreadLocalFileLink(args).kind.startsWith("open-");

/** A folder is a path the host refuses to read as a file, but does have. */
export async function isThreadHostFolder(
  threadId: string,
  path: string,
): Promise<boolean> {
  const hostFiles = apiClient.threads[":id"]["host-files"];
  const param = { id: threadId };
  try {
    await request(hostFiles.metadata.$get({ param, query: { path } }));
    return false;
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "invalid_path") {
      return false;
    }
  }
  try {
    const { existence } = await request<{ existence: Record<string, boolean> }>(
      hostFiles.exist.$post({ param, json: { paths: [path] } }),
    );
    return existence[path] === true;
  } catch {
    return false;
  }
}

/** The full path a "Read" row opens, or null when its name stays plain text. */
export function readRowFilePath(
  path: string,
  rootPath: string | undefined,
): string | null {
  // We don't know which folder `~` is.
  if (path.startsWith("~")) return null;
  // With the computer off, the website can only serve images.
  if (macIsOff() && getMediaFilePreviewType(path)?.kind !== "image")
    return null;
  return resolveAbsoluteFilePath({ path, rootPath });
}
