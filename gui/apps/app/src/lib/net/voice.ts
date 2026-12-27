import type {
  SystemVoiceTranscriptionJobResponse,
  SystemVoiceTranscriptionJobStartResponse,
  SystemVoiceTranscriptionResponse,
} from "@cloudroom/server-contract";
import { isPhoneRelay, macIsOff } from "@/cloud/cloud-mode";
import { retryTransient } from "@/lib/retry-transient";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { apiClient, toRelativeUrl } from "./api-client";
import { HttpError, request } from "./http";

const POLL_MS = 1_500;
// The server's worst case for clips over 4 MB: two 3-minute tries, plus about 3 minutes of backup.
const JOB_LIMIT_MS = 600_000;
const MAX_FAILED_POLLS = 5;
const CLOUD_ROUTE = "/__cloud/transcribe";
const MAX_CLOUD_REQUEST_BYTES = 4 * 1024 * 1024;
const CLOUD_PART_BYTES = 3 * 1024 * 1024;

const routes = apiClient.system["voice-transcription"];

function upload<T>(
  url: string,
  file: File,
  signal?: AbortSignal,
  fields: Record<string, string | undefined> = {},
): Promise<T> {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value?.trim()) body.set(name, value.trim());
  }
  body.set("file", file);
  return request(fetchWithAppSurface(url, { method: "POST", body, signal }));
}

/** After a 504 the audio did arrive. Marked as final, or the caller would upload the clip again. */
function finalTimeout(error: unknown): never {
  if (!(error instanceof HttpError && error.status === 504)) throw error;
  const message = error.message.replace("HTTP 504: ", "");
  throw new HttpError({ ...error, message, retryable: false });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

const isShortOutage = (error: unknown) =>
  error instanceof HttpError ? error.status >= 502 : error instanceof TypeError;

/** Only the phone has a second way, over the cloud, for when the computer can't do it. */
const needsCloud = (error: unknown) =>
  isPhoneRelay() &&
  error instanceof HttpError &&
  (error.tunnelUnavailable === true ||
    (error.status === 422 && error.code === "needs_mac"));

async function waitForJob(
  id: string,
  signal?: AbortSignal,
): Promise<SystemVoiceTranscriptionResponse> {
  const url = toRelativeUrl(routes.jobs[":id"].$url({ param: { id } }));
  const deadline = Date.now() + JOB_LIMIT_MS;
  let failedPolls = 0;
  while (Date.now() < deadline) {
    await wait(POLL_MS, signal);
    let job: SystemVoiceTranscriptionJobResponse;
    try {
      job = await request(fetchWithAppSurface(url, { signal }));
      failedPolls = 0;
    } catch (error) {
      failedPolls += 1;
      if (
        needsCloud(error) ||
        !isShortOutage(error) ||
        failedPolls > MAX_FAILED_POLLS
      )
        return finalTimeout(error);
      continue;
    }
    if (job.status === "completed") {
      const { text, source, warn } = job;
      return { text, source, ...(warn && { warn }) };
    }
    if (job.status === "failed") {
      const { code, message } = job.error;
      // The server already ran its own retries and backup: uploading again can't help.
      throw new HttpError({
        status: code === "transcription_timeout" ? 504 : 502,
        message,
        code,
        body: job.error,
        retryable: false,
      });
    }
  }
  throw new HttpError({
    status: 504,
    message: "Voice transcription timed out",
    code: "transcription_timeout",
    retryable: false,
  });
}

async function transcribeOnComputer(
  file: File,
  prompt?: string,
  signal?: AbortSignal,
  clientId?: string,
): Promise<SystemVoiceTranscriptionResponse> {
  let job: SystemVoiceTranscriptionJobStartResponse;
  try {
    const url = toRelativeUrl(routes.jobs.$url());
    job = await upload(url, file, signal, { prompt, clientId });
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404))
      return finalTimeout(error);
    // An older desktop server has no jobs yet.
    const url = toRelativeUrl(routes.$url());
    return upload<SystemVoiceTranscriptionResponse>(url, file, signal, {
      prompt,
    }).catch(finalTimeout);
  }
  return waitForJob(job.id, signal);
}

async function uploadInParts(
  file: File,
  signal?: AbortSignal,
): Promise<{ text: string }> {
  const key = crypto.randomUUID();
  const parts = Math.ceil(file.size / CLOUD_PART_BYTES);
  for (let part = 0; part < parts; part += 1) {
    const start = part * CLOUD_PART_BYTES;
    const chunk = file.slice(start, start + CLOUD_PART_BYTES);
    const body = new Uint8Array(await chunk.arrayBuffer());
    await retryTransient(() =>
      request(
        fetchWithAppSurface(`${CLOUD_ROUTE}?key=${key}&part=${part}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body,
          signal,
        }),
      ),
    );
  }
  return request(
    fetchWithAppSurface(CLOUD_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "transcribe",
        key,
        parts,
        filename: file.name || "recording.webm",
        mimeType: file.type || "audio/webm",
      }),
      signal,
    }),
  );
}

async function transcribeInCloud(
  file: File,
  signal?: AbortSignal,
): Promise<SystemVoiceTranscriptionResponse> {
  const { text } = await (
    file.size <= MAX_CLOUD_REQUEST_BYTES
      ? upload<{ text: string }>(CLOUD_ROUTE, file, signal)
      : uploadInParts(file, signal)
  ).catch(finalTimeout);
  return { text, source: "backup" };
}

export async function transcribeVoiceInput(
  file: File,
  prompt?: string,
  signal?: AbortSignal,
  clientId?: string,
): Promise<SystemVoiceTranscriptionResponse> {
  if (isPhoneRelay() && macIsOff()) return transcribeInCloud(file, signal);
  try {
    return await transcribeOnComputer(file, prompt, signal, clientId);
  } catch (error) {
    if (!needsCloud(error)) throw error;
    return transcribeInCloud(file, signal);
  }
}
