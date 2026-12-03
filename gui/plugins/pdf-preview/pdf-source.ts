import type { PluginFileOpenerSource } from "@cloudroom/plugin-sdk/app";

const PDF_MIME_TYPE = "application/pdf";

export type PdfReadTarget = { kind: "raw" | "workspace-json"; url: string };

const enc = encodeURIComponent;
const encodePath = (path: string) => path.split("/").map(enc).join("/");
const qs = (params: Record<string, string>) =>
  new URLSearchParams(params).toString();
const raw = (url: string): PdfReadTarget => ({ kind: "raw", url });

export function resolvePdfReadTarget(
  path: string,
  source: PluginFileOpenerSource,
): PdfReadTarget | null {
  switch (source.kind) {
    case "host":
      return source.threadId === null
        ? null
        : raw(
            `/api/v1/threads/${enc(source.threadId)}/host-files/content?${qs({ path })}`,
          );
    case "thread-storage":
      return source.threadId === null
        ? null
        : raw(
            `/api/v1/threads/${enc(source.threadId)}/thread-storage/files/${encodePath(path)}`,
          );
    case "workspace": {
      if (source.threadId !== null) {
        return raw(
          `/api/v1/threads/${enc(source.threadId)}/worktree/files/${encodePath(path)}`,
        );
      }
      if (source.environmentId !== null) {
        return {
          kind: "workspace-json",
          url: `/api/v1/environments/${enc(source.environmentId)}/diff/file?${qs({ target: "uncommitted", path, side: "new" })}`,
        };
      }
      if (source.projectId !== null) {
        const params: Record<string, string> = { path };
        if (source.experimental_hostId)
          params.hostId = source.experimental_hostId;
        return raw(
          `/api/v1/projects/${enc(source.projectId)}/files/content?${qs(params)}`,
        );
      }
      return null;
    }
  }
}

function assertPdfMime(header: string | null): void {
  if (header?.split(";", 1)[0]?.trim().toLowerCase() !== PDF_MIME_TYPE) {
    throw new Error("The file response was not a PDF.");
  }
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function loadPdfBlob(
  target: PdfReadTarget,
  signal: AbortSignal,
): Promise<Blob> {
  const response = await fetch(target.url, {
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    throw new Error(`PDF request failed with status ${response.status}.`);
  }
  if (target.kind === "raw") {
    assertPdfMime(response.headers.get("content-type"));
    const blob = await response.blob();
    if (blob.type) assertPdfMime(blob.type);
    return new Blob([blob], { type: PDF_MIME_TYPE });
  }

  const body: unknown = await response.json();
  const data =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const content = data?.content;
  const encoding = data?.contentEncoding;
  const mimeType = data?.mimeType;
  if (
    typeof content !== "string" ||
    (encoding !== "base64" && encoding !== "utf8") ||
    typeof mimeType !== "string"
  ) {
    throw new Error("The workspace returned an invalid file response.");
  }

  assertPdfMime(mimeType);
  return new Blob([encoding === "base64" ? decodeBase64(content) : content], {
    type: PDF_MIME_TYPE,
  });
}
