import {
  buildProjectAttachmentContentUrl,
  buildThreadHostFileContentUrl,
} from "./file-content-urls";

export function toUserAttachmentImageSrc(
  pathOrUrl: string,
  projectId?: string,
  threadId?: string,
): string {
  if (/^(https?:|data:|blob:)/i.test(pathOrUrl)) {
    return pathOrUrl;
  }
  // A photo sent to a Cloud thread from the phone with the Mac off lives in the sandbox (Core's
  // `.cloudroom/attachments/`), which the project's attachment folder never holds. The thread's file route reads it.
  if (
    threadId &&
    pathOrUrl.startsWith("/") &&
    pathOrUrl.includes("/.cloudroom/attachments/")
  ) {
    return buildThreadHostFileContentUrl(threadId, pathOrUrl);
  }
  if (projectId) {
    return buildProjectAttachmentContentUrl(projectId, pathOrUrl);
  }

  if (/^file:/i.test(pathOrUrl)) {
    return pathOrUrl;
  }
  const normalized = pathOrUrl.replaceAll("\\", "/");
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  if (normalized.startsWith("/")) {
    return `file://${encodeURI(normalized)}`;
  }
  return pathOrUrl;
}
