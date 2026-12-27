import type { EnvironmentDiffFileQuery } from "@cloudroom/server-contract";
import { macIsOff } from "@/cloud/cloud-mode";
import { apiClient, toRelativeUrl } from "@/lib/net/api-client";

// Endpoints are looked up when a URL is built: doing it on load costs start time.
const thread = () => apiClient.threads[":id"];
const project = () => apiClient.projects[":id"];

interface PathEndpoint {
  $url(args: { param: { id: string }; query: { path: string } }): URL;
}

interface FileEndpoint {
  $url(args: { param: { id: string; filePath: string } }): URL;
}

const pathUrl = (endpoint: () => PathEndpoint) => (id: string, path: string) =>
  toRelativeUrl(endpoint().$url({ param: { id }, query: { path } }));

const encodeSegments = (path: string) =>
  path.replace(/[^/]+/gu, encodeURIComponent);

/** Keeps the file's folders in the URL, so relative links inside a page work. */
const fileUrl = (endpoint: () => FileEndpoint) => (id: string, path: string) =>
  toRelativeUrl(
    endpoint().$url({ param: { id, filePath: encodeSegments(path) } }),
  );

export const buildProjectAttachmentContentUrl = pathUrl(
  () => project().attachments.content,
);
export const buildThreadStorageContentUrl = pathUrl(
  () => thread()["thread-storage"].content,
);
export const buildRawFilesystemHtmlContentUrl = pathUrl(
  () => thread().files.raw,
);
const buildHostFileContentUrl = pathUrl(() => thread()["host-files"].content);

export const buildThreadStorageRawContentUrl = fileUrl(
  () => thread()["thread-storage"].files[":filePath{.+}"],
);
export const buildThreadWorktreeRawContentUrl = fileUrl(
  () => thread().worktree.files[":filePath{.+}"],
);

export const buildProjectLogoUrl = (id: string): string =>
  toRelativeUrl(project().logo.$url({ param: { id } }));

export const buildProjectFileContentUrl = (
  id: string,
  path: string,
  routing?: { environmentId?: string; hostId?: string },
): string =>
  toRelativeUrl(
    project().files.content.$url({
      param: { id },
      query: { path, ...routing },
    }),
  );

export function buildEnvironmentDiffFileContentUrl(
  id: string,
  query: EnvironmentDiffFileQuery,
): string {
  const { file } = apiClient.environments[":id"].diff;
  return toRelativeUrl(file.$url({ param: { id }, query }));
}

export const buildThreadHostFileContentUrl = (
  threadId: string,
  path: string,
): string =>
  // With the computer off, an <img> never reaches the in-page stand-in: that only answers fetch.
  macIsOff()
    ? `/__cloud/threads/${encodeURIComponent(threadId)}/image?${new URLSearchParams({ path })}`
    : buildHostFileContentUrl(threadId, path);

/** The part of a file preview URL that every file of the lease shares. */
export const getFilePreviewLeaseBaseUrl = (url: string): string | null =>
  /^(?:https?:\/\/[^/]+)?\/api\/v1\/file-previews\/[^/?#]+(?=\/|$)/u.exec(
    url,
  )?.[0] ?? null;

export const buildFilePreviewLeaseContentUrl = (
  baseUrl: string,
  path: string,
): string => [baseUrl.replace(/\/+$/u, ""), encodeSegments(path)].join("/");

/** The image source for a file a user attached to a message. */
export function toUserAttachmentImageSrc(
  pathOrUrl: string,
  projectId?: string,
  threadId?: string,
): string {
  if (/^(?:https?:|data:|blob:)/iu.test(pathOrUrl)) return pathOrUrl;
  // A photo sent from the phone lives in its Cloud thread, never in the project's attachments.
  const isPhonePhoto =
    pathOrUrl.startsWith("/") && pathOrUrl.includes("/.cloudroom/attachments/");
  if (threadId && isPhonePhoto) {
    return buildThreadHostFileContentUrl(threadId, pathOrUrl);
  }
  if (projectId) return buildProjectAttachmentContentUrl(projectId, pathOrUrl);
  const path = pathOrUrl.replaceAll("\\", "/");
  if (path.startsWith("/")) return `file://${encodeURI(path)}`;
  return /^[a-z]:\//iu.test(path) ? `file:///${encodeURI(path)}` : pathOrUrl;
}
