import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import {
  storedFileKey,
  type PromptInput,
} from "@cloudroom/domain";
import type { CloudroomStatus } from "@cloudroom/sdk";
import type { SystemConfigResponse } from "@cloudroom/server-contract";
import { macIsOff } from "@/cloud/cloud-mode";
import { systemConfigQueryKey } from "@/hooks/queries/query-keys";
import { getLocalStorage } from "@/lib/browser-storage";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/sdk";

// Post-send auto-save to Cloud Storage (docs/scopes/storage-offering.md#auto-save-uploads).
// Auto-save starts off. When off, a real-file upload (non-image, >5 MB, or 2+ files) shows
// a small card right under the sent message, backing off 14d -> 45d -> stop forever (3 tries max).

const PROMPT_STORAGE_KEY = "cloudroom.autosaveUploads.prompt";
const DAY_MS = 86_400_000;
const REAL_FILE_BYTES = 5_000_000;
const BACKOFF_MS = [14 * DAY_MS, 45 * DAY_MS] as const;
const MAX_DISMISSES = 3;
const MAX_RECORDED_SIZES = 200;
const POLL_MS = 500;

interface PromptRecord {
  dismisses: number;
  nextAt: number;
}

export interface SentAttachmentPart {
  kind: "image" | "file";
  path: string;
  sizeBytes?: number;
}

export type SentAttachmentSaveState =
  | { kind: "offer"; signature: string; projectId: string; paths: string[] }
  | {
      kind: "saving";
      signature: string;
      projectId: string;
      paths: string[];
      percent: number;
      turnedOnHere: boolean;
    }
  | {
      kind: "saved";
      signature: string;
      projectId: string;
      paths: string[];
      turnedOnHere: boolean;
    }
  | {
      kind: "error";
      signature: string;
      projectId: string;
      paths: string[];
      error: string;
      turnedOnHere: boolean;
    };

const uploadedSizes = new Map<string, number>();
const entries = new Map<string, SentAttachmentSaveState>();
const generations = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function recordUploadedAttachmentSize(path: string, sizeBytes: number): void {
  if (!path || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return;
  uploadedSizes.delete(path);
  uploadedSizes.set(path, sizeBytes);
  while (uploadedSizes.size > MAX_RECORDED_SIZES) {
    const oldest = uploadedSizes.keys().next().value;
    if (oldest === undefined) break;
    uploadedSizes.delete(oldest);
  }
}

export function isProjectUploadedAttachmentPath(path: string): boolean {
  if (!path || storedFileKey(path) !== null) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (/^[a-zA-Z]:[\\/]/u.test(path)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(path)) return false;
  return true;
}

export function attachmentSaveSignature(
  projectId: string | undefined,
  paths: readonly string[],
): string | null {
  if (!projectId) return null;
  const uploadable = [...new Set(paths.filter(isProjectUploadedAttachmentPath))];
  if (uploadable.length === 0) return null;
  return `${projectId}\0${uploadable.sort().join("\0")}`;
}

/** True when a sent message holds a real file worth offering Cloud Storage for (skips single pasted screenshots). */
export function isRealFileUpload(parts: readonly SentAttachmentPart[]): boolean {
  const uploadable = parts.filter((part) => isProjectUploadedAttachmentPath(part.path));
  if (uploadable.length === 0) return false;
  if (uploadable.length >= 2) return true;
  return uploadable.some(
    (part) =>
      part.kind === "file" ||
      (part.sizeBytes ?? uploadedSizes.get(part.path) ?? 0) > REAL_FILE_BYTES,
  );
}

function readPromptRecord(): PromptRecord {
  try {
    const raw = getLocalStorage()?.getItem(PROMPT_STORAGE_KEY);
    if (!raw) return { dismisses: 0, nextAt: 0 };
    const parsed = JSON.parse(raw) as Partial<PromptRecord>;
    const dismisses =
      typeof parsed.dismisses === "number" && Number.isFinite(parsed.dismisses) && parsed.dismisses >= 0
        ? Math.floor(parsed.dismisses)
        : 0;
    const nextAt =
      typeof parsed.nextAt === "number" && Number.isFinite(parsed.nextAt) && parsed.nextAt >= 0
        ? parsed.nextAt
        : 0;
    return { dismisses, nextAt };
  } catch {
    return { dismisses: 0, nextAt: 0 };
  }
}

function writePromptRecord(record: PromptRecord): void {
  try {
    getLocalStorage()?.setItem(PROMPT_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage errors in private mode.
  }
}

export function canShowAutoSaveOffer(now = Date.now()): boolean {
  const { dismisses, nextAt } = readPromptRecord();
  return dismisses < MAX_DISMISSES && now >= nextAt;
}

export function dismissAutoSaveOffer(signature: string, now = Date.now()): void {
  const current = readPromptRecord();
  const dismisses = current.dismisses + 1;
  const wait = BACKOFF_MS[dismisses - 1];
  writePromptRecord({
    dismisses,
    nextAt: wait !== undefined ? now + wait : Number.MAX_SAFE_INTEGER,
  });
  if (entries.get(signature)?.kind === "offer") {
    entries.delete(signature);
    emit();
  }
}

export function clearAutoSaveOffers(): void {
  let changed = false;
  for (const [key, value] of entries) {
    if (value.kind === "offer") {
      entries.delete(key);
      changed = true;
    }
  }
  if (changed) emit();
}

function setEntry(signature: string, next: SentAttachmentSaveState): void {
  entries.set(signature, next);
  emit();
}

export async function runAttachmentCloudSave(
  signature: string,
  projectId: string,
  paths: readonly string[],
  options: { turnedOnHere: boolean },
): Promise<void> {
  const gen = (generations.get(signature) ?? 0) + 1;
  generations.set(signature, gen);
  const list = [...new Set(paths.filter(isProjectUploadedAttachmentPath))];
  if (list.length === 0) return;

  setEntry(signature, {
    kind: "saving",
    signature,
    projectId,
    paths: list,
    percent: 0,
    turnedOnHere: options.turnedOnHere,
  });

  try {
    let state = await sdk.cloudroom.saveAttachments(projectId, list);
    if (generations.get(signature) !== gen) return;

    while (state.percent !== null) {
      setEntry(signature, {
        kind: "saving",
        signature,
        projectId,
        paths: list,
        percent: state.percent,
        turnedOnHere: options.turnedOnHere,
      });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (generations.get(signature) !== gen) return;
      state = await sdk.cloudroom.attachmentSaveState(state.id);
      if (generations.get(signature) !== gen) return;
    }

    if (state.error) {
      setEntry(signature, {
        kind: "error",
        signature,
        projectId,
        paths: list,
        error: state.error,
        turnedOnHere: options.turnedOnHere,
      });
      return;
    }

    setEntry(signature, {
      kind: "saved",
      signature,
      projectId,
      paths: list,
      turnedOnHere: options.turnedOnHere,
    });
  } catch (error) {
    if (generations.get(signature) !== gen) return;
    setEntry(signature, {
      kind: "error",
      signature,
      projectId,
      paths: list,
      error: getMutationErrorMessage({
        error,
        fallbackMessage: "The files did not upload. Try again.",
      }),
      turnedOnHere: options.turnedOnHere,
    });
  }
}

function canAccountStore(status: CloudroomStatus | undefined): boolean {
  if (!status?.account || inNativeApp() || macIsOff()) return false;
  const hosts = Boolean(status.plan && status.plan !== "free");
  return hosts || (status.planUsage?.extraCreditsTotal ?? 0) > 0;
}

function extractAttachmentParts(input: readonly PromptInput[]): SentAttachmentPart[] {
  const parts: SentAttachmentPart[] = [];
  for (const part of input) {
    if (part.type === "localImage" && isProjectUploadedAttachmentPath(part.path)) {
      parts.push({ kind: "image", path: part.path });
    } else if (part.type === "localFile" && isProjectUploadedAttachmentPath(part.path)) {
      parts.push({ kind: "file", path: part.path });
    }
  }
  return parts;
}

/** Called right after a user message with attachments is sent. Either auto-saves or queues the post-send offer card. */
export function noteSentPromptAttachments(
  queryClient: QueryClient,
  projectId: string | null | undefined,
  input: readonly PromptInput[],
): void {
  if (!projectId) return;
  const parts = extractAttachmentParts(input);
  if (parts.length === 0) return;

  const account = queryClient.getQueryData<CloudroomStatus>(["cloudroom-account"]);
  if (!canAccountStore(account)) return;

  const paths = [...new Set(parts.map((part) => part.path))];
  const signature = attachmentSaveSignature(projectId, paths);
  if (!signature) return;

  const config = queryClient.getQueryData<SystemConfigResponse>(systemConfigQueryKey());
  const autoSaveOn = config?.generalSettings.autoSaveUploadsToCloud === true;

  if (autoSaveOn) {
    const existing = entries.get(signature);
    if (existing?.kind === "saving" || existing?.kind === "saved") return;
    void runAttachmentCloudSave(signature, projectId, paths, { turnedOnHere: false });
    return;
  }

  if (!isRealFileUpload(parts) || !canShowAutoSaveOffer()) return;

  // Respect the shared 3-cards/week account budget when known.
  const popups = queryClient.getQueryData<{ cardsLeft?: number } | null>(["cloudroom-popups"]);
  if (popups && typeof popups.cardsLeft === "number" && popups.cardsLeft <= 0) return;

  clearAutoSaveOffers();
  setEntry(signature, { kind: "offer", signature, projectId, paths });
}

export function useSentAttachmentSave(
  projectId: string | undefined,
  paths: readonly string[],
): SentAttachmentSaveState | null {
  const signature = attachmentSaveSignature(projectId, paths);
  return useSyncExternalStore(
    subscribe,
    () => (signature ? (entries.get(signature) ?? null) : null),
    () => null,
  );
}

export function resetAutoSaveUploadsForTests(): void {
  uploadedSizes.clear();
  entries.clear();
  generations.clear();
  emit();
}
