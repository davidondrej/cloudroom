import { useSyncExternalStore } from "react";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import { storedFilePath } from "@cloudroom/domain";
import { appToast } from "@/components/ui/app-toast";
import {
  getMutationErrorMessage,
  getUploadErrorMessage,
} from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

// Files too big to attach, on their way to cloud storage (docs/scopes/storage-offering.md#too-big-to-attach). They can
// take minutes, so they live outside the chat boxes: one goes on while another thread is open, then joins its own draft.

export interface StoredUpload {
  id: number;
  /** The draft it goes into, by its storage key. */
  draft: string;
  projectId: string;
  file: File;
  percent: number;
  /** Why it failed. Null while it uploads. */
  error: string | null;
  add: (attachment: PromptDraftAttachment) => void;
  stop: AbortController;
}

let uploads: readonly StoredUpload[] = [];
let lastId = 0;
const listeners = new Set<() => void>();
const save = (next: readonly StoredUpload[]) => {
  uploads = next;
  for (const listener of listeners) listener();
};
const change = (id: number, next: Partial<StoredUpload>) => save(uploads.map((upload) => (upload.id === id ? { ...upload, ...next } : upload)));
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

async function run({ id, projectId, file, add, stop }: StoredUpload): Promise<void> {
  try {
    const { key } = await sdk.cloudroom.storeFile({
      projectId, file, name: file.name, changedAt: file.lastModified, signal: stop.signal,
      onPercent: (percent) => {
        const whole = Math.floor(percent), now = uploads.find((upload) => upload.id === id);
        if (now && now.percent !== whole) change(id, { percent: whole });
      },
    });
    if (stop.signal.aborted) return;
    save(uploads.filter((upload) => upload.id !== id));
    add({ type: "localFile", path: storedFilePath(key), name: file.name, sizeBytes: file.size, ...(file.type ? { mimeType: file.type } : {}) });
  } catch (error) {
    if (!stop.signal.aborted) change(id, { error: getUploadErrorMessage(error, "The file did not upload") });
  }
}

/** Uploads the file, then adds it to the draft. */
export function storeForDraft(input: Pick<StoredUpload, "draft" | "projectId" | "file" | "add">): void {
  const upload = { ...input, id: ++lastId, percent: 0, error: null, stop: new AbortController() };
  save([...uploads, upload]);
  void run(upload);
}

export function retryStoredUpload(upload: StoredUpload): void {
  const again = { ...upload, percent: 0, error: null, stop: new AbortController() };
  change(upload.id, again);
  void run(again);
}

/** Ends an upload, or puts a failed one away. Storage keeps nothing of a file that didn't arrive whole. */
export function dropStoredUpload({ id, stop }: StoredUpload): void {
  stop.abort();
  save(uploads.filter((upload) => upload.id !== id));
}

/** Puts a draft's failed uploads away, as sending does with its other failed files. */
export function dropFailedUploads(draft: string): void {
  if (uploads.some((upload) => upload.draft === draft && upload.error !== null)) {
    save(uploads.filter((upload) => upload.draft !== draft || upload.error === null));
  }
}

export function useStoredUploads(draft: string): StoredUpload[] {
  return useSyncExternalStore(subscribe, () => uploads).filter((upload) => upload.draft === draft);
}

/** Whether the draft still waits for a file. Its chat box re-renders only when that changes, not on every percent. */
export function useWaitsForUpload(draft: string | null): boolean {
  return useSyncExternalStore(subscribe, () => uploads.some((upload) => upload.draft === draft && upload.error === null));
}

/** The website's price (web/lib/credits.ts). */
export const CREDITS_PER_GB_MONTH = 60;

/** "138 credits a month". */
export function monthlyPrice(bytes: number): string {
  const credits = (bytes / 1e9) * CREDITS_PER_GB_MONTH, whole = Math.round(credits);
  return credits < 1 ? "Under 1 credit a month" : `${whole.toLocaleString("en-US")} ${whole === 1 ? "credit" : "credits"} a month`;
}

/** The website ends some refusals with a link to billing, like "Storage needs Cloud Credits: https://…". */
export function splitBillingLink(message: string): { text: string; url: string | null } {
  const url = message.match(/https:\/\/\S+$/)?.[0];
  return url ? { text: `${message.slice(0, -url.length).replace(/[:\s]+$/, "")}.`, url } : { text: message, url: null };
}

const failed = (title: string) => (error: unknown) => {
  appToast.error(title, { description: getMutationErrorMessage({ error, fallbackMessage: "Try again." }) });
};

export function openStoredFile(key: string): void {
  sdk.cloudroom.storedFileLink(key).then(({ url }) => openUrlInExternalBrowser(url), failed("The file could not be opened"));
}

/** Taking a stored file out of a message leaves it in storage, where it costs credits. So this says so, and can delete it. */
export function noteStillStored(key: string, name: string): void {
  appToast.message(`${name} is still in Cloud Storage`, {
    duration: 10_000,
    action: { label: "Delete it", onClick: () => { sdk.cloudroom.deleteStoredFile(key).then(() => appToast.success(`${name} is deleted`), failed("The file could not be deleted")); } },
  });
}
