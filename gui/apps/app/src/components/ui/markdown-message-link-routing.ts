import type {
  MarkdownLinkRouting,
  MarkdownLocalFileLinkRouting,
} from "./markdown-link-routing.js";
import type { MarkdownPreviewLinkHandler } from "./markdown-link.js";
import type { MarkdownPreviewLocalFileLinkHandler } from "./markdown-local-file-link.js";
import { buildThreadHostFileContentUrl } from "@/lib/links/content-urls";

interface BuildMarkdownMessageLinkRoutingArgs {
  messageId?: string;
  onOpenLink?: MarkdownPreviewLinkHandler;
  onOpenLocalFileLink?: MarkdownPreviewLocalFileLinkHandler;
  threadId?: string;
  workspaceRootPath?: string;
}

export function buildMarkdownMessageLinkRouting({
  messageId,
  onOpenLink,
  onOpenLocalFileLink,
  threadId,
  workspaceRootPath,
}: BuildMarkdownMessageLinkRoutingArgs): MarkdownLinkRouting | undefined {
  if (
    onOpenLink === undefined &&
    onOpenLocalFileLink === undefined &&
    threadId === undefined
  ) {
    return undefined;
  }

  const routing: MarkdownLinkRouting = {};
  if (onOpenLink !== undefined) {
    routing.onOpenLink = onOpenLink;
  }
  if (threadId !== undefined) {
    // Both Markdown and the browser cache images that an agent may overwrite between replies.
    const version =
      messageId === undefined ? "" : `&${new URLSearchParams({ message: messageId })}`;
    routing.localImage = {
      absolutePaths: { kind: "trusted-host" },
      cacheKey: threadId + version,
      resolveSrc: ({ path }) =>
        buildThreadHostFileContentUrl(threadId, path) + version,
      ...(workspaceRootPath === undefined
        ? {}
        : {
            relativePaths: {
              baseDir: workspaceRootPath,
              rootPath: workspaceRootPath,
            },
          }),
    };
  }
  if (onOpenLocalFileLink !== undefined) {
    const localFile: MarkdownLocalFileLinkRouting = {
      absoluteLinks: { kind: "trusted-host" },
      onOpenLink: onOpenLocalFileLink,
      ...(threadId === undefined ? {} : { threadId }),
    };
    if (workspaceRootPath !== undefined) {
      localFile.relativeLinks = {
        baseDir: workspaceRootPath,
        rootPath: workspaceRootPath,
      };
    }
    routing.localFile = localFile;
  }
  return routing;
}

interface BuildMarkdownPreviewLinkRoutingArgs {
  baseDir: string | undefined;
  onOpenLink: MarkdownPreviewLinkHandler;
  onOpenLocalFileLink: MarkdownPreviewLocalFileLinkHandler;
  rootPath: string | null | undefined;
}

// A file preview opens only links inside its root. Without one it opens none; the anchor blocks their navigation.
export function buildMarkdownPreviewLinkRouting({
  baseDir,
  onOpenLink,
  onOpenLocalFileLink,
  rootPath,
}: BuildMarkdownPreviewLinkRoutingArgs): MarkdownLinkRouting {
  if (rootPath === null || rootPath === undefined) {
    return { onOpenLink };
  }

  const localFileRouting: MarkdownLocalFileLinkRouting = {
    absoluteLinks: {
      kind: "contained",
      rootPath,
    },
    onOpenLink: onOpenLocalFileLink,
  };
  if (baseDir !== undefined) {
    localFileRouting.relativeLinks = {
      baseDir,
      rootPath,
    };
  }

  return {
    localFile: localFileRouting,
    onOpenLink,
  };
}
