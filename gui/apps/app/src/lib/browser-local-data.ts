import { clearPromptDraftStorage } from "@/hooks/usePromptDraftStorage";
import { clearVoiceRecordings } from "@/lib/voice-recording-backup";

export const SERVER_IDENTITY_STORAGE_KEY = "room.server-identity.1";

const SIDEBAR_CACHE_PREFIX = "room.sidebar-bootstrap";
const THREAD_EDIT_PREFIX = "cloudroom-draft-edit:";
const SERVER_IDENTITY_TIMEOUT_MS = 2_000;

function isSidebarCacheKey(key: string): boolean {
  return (
    key === SIDEBAR_CACHE_PREFIX ||
    key.startsWith(`${SIDEBAR_CACHE_PREFIX}.`)
  );
}

function isOwnedThreadDataKey(key: string): boolean {
  return isSidebarCacheKey(key) || key.startsWith(THREAD_EDIT_PREFIX);
}

function removeLocalStorageKeys(predicate: (key: string) => boolean): void {
  if (typeof window === "undefined") return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key !== null && predicate(key)) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {}
}

/** Drops thread rows and thread text copied into browser storage. UI preferences stay. */
export function clearCachedThreadData(): void {
  removeLocalStorageKeys(isOwnedThreadDataKey);
}

/** Drops only the old sidebar rows; local drafts and voice recordings stay. */
export function clearCachedSidebarData(): void {
  removeLocalStorageKeys(isSidebarCacheKey);
}

/**
 * Clears Cloudroom-owned browser data without touching the server database:
 * sidebar rows, prompt drafts, failed-send copies, thread draft edits, and voice recordings.
 * Theme, layout, and other UI preferences are kept.
 */
export async function clearCloudroomLocalData(): Promise<void> {
  clearCachedThreadData();
  clearPromptDraftStorage();
  await clearVoiceRecordings();
}

/**
 * Binds this browser to one server launch. A different launch (or the first
 * launch after this feature shipped) clears old unscoped drafts, voice, and rows.
 */
export async function applyServerIdentity(launchId: string): Promise<boolean> {
  const nextIdentity = launchId.trim();
  if (!nextIdentity || typeof window === "undefined") return false;

  let previousIdentity: string | null;
  try {
    previousIdentity = window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY);
  } catch {
    return false;
  }
  if (previousIdentity === nextIdentity) return false;

  await clearCloudroomLocalData();
  try {
    window.localStorage.setItem(SERVER_IDENTITY_STORAGE_KEY, nextIdentity);
  } catch {}
  return true;
}

/** Reads the current server launch id from /health and applies it as the identity. */
export async function syncServerIdentityFromHealth(
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const controller =
    typeof AbortController === "undefined" ? null : new AbortController();
  const timeout =
    controller === null
      ? null
      : setTimeout(() => controller.abort(), SERVER_IDENTITY_TIMEOUT_MS);
  try {
    const response = await fetchImpl("/health", {
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(controller === null ? {} : { signal: controller.signal }),
    });
    if (!response.ok) return false;
    const payload = (await response.json()) as { launchId?: unknown };
    return typeof payload.launchId === "string"
      ? await applyServerIdentity(payload.launchId)
      : false;
  } catch {
    return false;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}
