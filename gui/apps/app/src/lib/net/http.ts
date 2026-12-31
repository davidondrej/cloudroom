import {
  buildDirectMediaFilePreview,
  buildFilePreview,
  normalizeFilePreviewMimeType,
  type FilePreview,
  type FilePreviewTarget,
} from "@cloudroom/client-core";
import { extractErrorMessage, toRecord } from "@cloudroom/core-ui";
import { tunnelOffline, tunnelTimedOut } from "@/cloud/cloud-mode";
import {
  buildThreadHostFileContentUrl,
  buildThreadStorageContentUrl,
} from "@/lib/links/content-urls";
import { fetchWithAppSurface } from "@/lib/shell/surface";

interface HttpErrorArgs {
  status: number;
  message: string;
  code?: string;
  body?: unknown;
  retryable?: boolean;
  /** The relay says the computer is offline or timed out. */
  tunnelUnavailable?: boolean;
}

export class HttpError extends Error {
  override readonly name = "HttpError";
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;
  readonly retryable: boolean | undefined;
  readonly tunnelUnavailable: boolean | undefined;

  constructor({ message, ...details }: HttpErrorArgs) {
    super(`HTTP ${details.status}: ${message}`);
    this.status = details.status;
    this.code = details.code;
    this.body = details.body;
    this.retryable = details.retryable;
    this.tunnelUnavailable = details.tunnelUnavailable;
  }
}

const HTML_PAGE = /<!doctype html|<html[\s>]/i;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorCode(body: unknown): string | undefined {
  const record = toRecord(body);
  return [record?.code, toRecord(record?.error)?.code].find(
    (code): code is string => typeof code === "string" && code.trim() !== "",
  );
}

/** The text a person should see. Never a whole HTML page. */
function errorMessage(response: Response, text: string, body: unknown) {
  const isPage = HTML_PAGE.test(text);
  return (
    extractErrorMessage(body) ??
    ((!isPage && text) ||
      (isPage && [401, 403].includes(response.status)
        ? "Authentication failed"
        : response.statusText || "Request failed"))
  );
}

async function parseErrorResponse(response: Response): Promise<{
  body: unknown;
  message: string;
}> {
  const raw = await response.text().catch(() => "");
  const text = raw.replace(/\s+/g, " ").trim();
  const isJson =
    /^[{[]/.test(text) ||
    response.headers.get("content-type")?.includes("application/json");
  const body = isJson ? parseJson(text) : undefined;
  return { body, message: errorMessage(response, text, body) };
}

async function toHttpError(response: Response): Promise<HttpError> {
  const { body, message } = await parseErrorResponse(response);
  return new HttpError({
    status: response.status,
    message,
    code: errorCode(body),
    body,
    tunnelUnavailable: tunnelOffline(response) || tunnelTimedOut(response),
  });
}

/** Probes a media URL after `<video>`/`<audio>`/`<img>` fails so server errors like 413 size caps surface cleanly. */
export async function readMediaErrorMessage(
  url: string,
  fallback: string,
  signal?: AbortSignal,
): Promise<string> {
  if (/^(?:blob|data):/iu.test(url)) return fallback;
  try {
    const response = await fetchWithAppSurface(url, {
      headers: { Range: "bytes=0-0" },
      signal,
    });
    if (response.ok || response.status === 206) {
      void response.body?.cancel();
      return fallback;
    }
    const { message } = await parseErrorResponse(response);
    return message || fallback;
  } catch {
    return fallback;
  }
}

export async function request<T>(
  responsePromise: Promise<Response>,
): Promise<T> {
  const response = await responsePromise;
  if (!response.ok) throw await toHttpError(response);
  return response.json();
}

export function requestOptions(signal?: AbortSignal) {
  return signal && { init: { signal } };
}

async function loadFilePreview(
  target: FilePreviewTarget,
  signal?: AbortSignal,
): Promise<FilePreview> {
  const direct = buildDirectMediaFilePreview(target);
  if (direct) return direct;
  const response = await fetchWithAppSurface(target.url, { signal });
  if (!response.ok) throw await toHttpError(response);
  return buildFilePreview({
    ...target,
    contentBytes: new Uint8Array(await response.arrayBuffer()),
    mimeType: normalizeFilePreviewMimeType(
      response.headers.get("content-type"),
    ),
  });
}

export const getThreadStorageFilePreview = (
  threadId: string,
  path: string,
  signal?: AbortSignal,
) =>
  loadFilePreview(
    { path, url: buildThreadStorageContentUrl(threadId, path) },
    signal,
  );

export const getThreadHostFilePreview = (
  threadId: string,
  path: string,
  signal?: AbortSignal,
) =>
  loadFilePreview(
    {
      name: path.split("/").at(-1),
      path,
      url: buildThreadHostFileContentUrl(threadId, path),
    },
    signal,
  );
