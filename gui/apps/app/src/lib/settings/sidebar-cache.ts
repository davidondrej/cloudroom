import {
  sidebarBootstrapResponseSchema,
  type SidebarBootstrapResponse,
} from "@cloudroom/server-contract";
import { currentBootMac, isPhoneApp } from "@/cloud/cloud-mode";
import { createLastKnownCache } from "@/lib/settings/caches";
import { withLocalStorage } from "@/lib/settings/storage";

export const MAX_CACHED_SIDEBAR_THREADS_PER_PROJECT = 30;
const WRITE_TIMEOUT_MS = 5_000;
const WRITE_DELAY_WITHOUT_IDLE_MS = 1_000;

const cache = createLastKnownCache({
  prefix: "room.sidebar-bootstrap",
  version: "1",
  schema: sidebarBootstrapResponseSchema,
  maxEntries: 4,
});

export const SIDEBAR_BOOTSTRAP_CACHE_KEY = cache.key();

type Entry = { key: string; value: SidebarBootstrapResponse | null };
let known: Entry | null = null;
let unsaved: Entry | null = null;
let removedSharedKey = false;

/** On the phone each computer has its own sidebar. Without a paired computer nothing is cached. */
function currentKey(): string | null {
  if (!isPhoneApp()) return SIDEBAR_BOOTSTRAP_CACHE_KEY;
  if (!removedSharedKey) {
    removedSharedKey = true;
    withLocalStorage(
      (s) => s.removeItem(SIDEBAR_BOOTSTRAP_CACHE_KEY),
      undefined,
    );
  }
  const computer = currentBootMac();
  return computer && cache.key(computer);
}

export function readCachedSidebarBootstrap(): SidebarBootstrapResponse | null {
  const key = currentKey();
  if (!key) return null;
  if (known?.key !== key) known = { key, value: cache.read(key) };
  return known.value;
}

const trimThreads = <Project extends { threads: readonly unknown[] }>(
  project: Project,
): Project => ({
  ...project,
  threads: project.threads.slice(0, MAX_CACHED_SIDEBAR_THREADS_PER_PROJECT),
});

function saveNow(): void {
  if (unsaved?.value) cache.write(unsaved.key, unsaved.value);
  unsaved = null;
}

/** Turning the sidebar into text is slow, so it waits for an idle moment. Only the newest value is written. */
export function writeCachedSidebarBootstrap(
  response: SidebarBootstrapResponse,
): void {
  const key = currentKey();
  if (!key) return;
  let value: SidebarBootstrapResponse;
  try {
    value = {
      ...response,
      projects: response.projects.map(trimThreads),
      personalProject: trimThreads(response.personalProject),
    };
  } catch {
    // An older server can leave out a field. The sidebar must still show, so only the cache goes without.
    return;
  }
  const waiting = unsaved !== null;
  known = unsaved = { key, value };
  if (waiting) return;
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(saveNow, { timeout: WRITE_TIMEOUT_MS });
  } else {
    setTimeout(saveNow, WRITE_DELAY_WITHOUT_IDLE_MS);
  }
}

export function resetSidebarBootstrapCacheForTest(): void {
  known = unsaved = null;
  removedSharedKey = false;
}
