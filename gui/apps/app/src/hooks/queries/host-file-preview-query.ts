import { useQuery } from "@tanstack/react-query";
import {
  getMediaFilePreviewType,
  isHtmlFilePreviewPath,
  type FilePreview,
} from "@cloudroom/client-core";
import { appToast } from "@/components/ui/app-toast";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import {
  buildPreviewWithDataUrlFallback,
  isInlineMediaKind,
} from "./preview-payload";
import type { QueryOptions } from "./query-helpers";
import { hostFilePreviewQueryKey } from "./query-keys";
import { HEAVY_PAYLOAD_QUERY_POLICY } from "./query-policies";

const HOST_FILE_PREVIEW_STALE_MS = 30_000;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:$/u;

function parseHostFilePath(fullPath: string): {
  fileName: string;
  parentRoot: string;
} {
  const sepIdx = Math.max(
    fullPath.lastIndexOf("/"),
    fullPath.lastIndexOf("\\"),
  );
  const fileName = fullPath.slice(sepIdx + 1);
  let parentRoot = sepIdx === 0 ? "/" : fullPath.slice(0, sepIdx);
  if (WINDOWS_DRIVE_PATTERN.test(parentRoot)) {
    parentRoot = `${parentRoot}${fullPath[sepIdx] ?? "\\"}`;
  }
  return { fileName, parentRoot };
}

async function resolveLeaseUrl(args: {
  fileName: string;
  hostId: string;
  parentRoot: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  try {
    const lease = await sdk.files.createPreview({
      hostId: args.hostId,
      rootPath: args.parentRoot,
      signal: args.signal,
    });
    return `${lease.baseUrl}/${encodeURIComponent(args.fileName)}`;
  } catch {
    return null;
  }
}

/** Opens a host file in the external browser via a short-lived preview lease (#4686). */
export async function openHostFileInBrowser(
  hostId: string,
  path: string,
): Promise<void> {
  const { fileName, parentRoot } = parseHostFilePath(path);
  try {
    const lease = await sdk.files.createPreview({
      hostId,
      rootPath: parentRoot,
    });
    const resolved = new URL(
      `${lease.baseUrl}/${encodeURIComponent(fileName)}`,
      window.location.origin,
    ).toString();
    if (await openUrlInExternalBrowser(resolved)) {
      return;
    }
  } catch {
    // Fall through to error toast.
  }
  appToast.error("Couldn't open the file in your browser", {
    description: "Try again, or open it from Finder or your editor.",
  });
}

export function useHostFilePreview(
  hostId: string | null,
  path: string | null,
  options?: QueryOptions,
) {
  const isEnabled =
    (options?.enabled ?? true) && hostId !== null && path !== null;
  const scopedHostId = isEnabled ? hostId : null;
  const scopedPath = isEnabled ? path : null;

  return useQuery<FilePreview>({
    ...HEAVY_PAYLOAD_QUERY_POLICY,
    enabled: isEnabled,
    queryFn: async ({ signal }) => {
      if (scopedHostId === null || scopedPath === null) {
        throw new Error("Host file preview target is incomplete");
      }
      const { fileName, parentRoot } = parseHostFilePath(scopedPath);
      const leasedUrl = await resolveLeaseUrl({
        fileName,
        hostId: scopedHostId,
        parentRoot,
        signal,
      });
      signal.throwIfAborted();

      const directMedia = getMediaFilePreviewType(fileName);
      if (leasedUrl !== null && directMedia !== null) {
        return {
          ...directMedia,
          name: fileName,
          path: scopedPath,
          url: leasedUrl,
        };
      }

      const filePayload = await sdk.files.read({
        hostId: scopedHostId,
        path: scopedPath,
        signal,
      });
      return buildPreviewWithDataUrlFallback({
        fallbackToDataUrl: (preview) =>
          leasedUrl === null &&
          (isInlineMediaKind(preview.kind) ||
            isHtmlFilePreviewPath(scopedPath)),
        name: fileName,
        path: scopedPath,
        payload: filePayload,
        url: leasedUrl ?? scopedPath,
      });
    },
    queryKey: hostFilePreviewQueryKey(scopedHostId, scopedPath),
    staleTime: HOST_FILE_PREVIEW_STALE_MS,
  });
}
