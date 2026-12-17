import {
  sidebarBootstrapResponseSchema,
  type SidebarBootstrapResponse,
} from "@cloudroom/server-contract";
import { currentBootMac, isPhoneApp } from "@/cloud/cloud-mode";
import { createLastKnownCache } from "@/lib/last-known-cache";

const sidebarBootstrapCache = createLastKnownCache({
  prefix: "room.sidebar-bootstrap",
  version: "1",
  schema: sidebarBootstrapResponseSchema,
  maxEntries: 4,
});

export const SIDEBAR_BOOTSTRAP_CACHE_KEY = sidebarBootstrapCache.key();

export const MAX_CACHED_SIDEBAR_THREADS_PER_PROJECT = 30;

const SIDEBAR_BOOTSTRAP_WRITE_IDLE_TIMEOUT_MS = 5_000;
const SIDEBAR_BOOTSTRAP_WRITE_FALLBACK_DELAY_MS = 1_000;

let clearedLegacyPhoneKey = false;

function activeCacheKey(): string | null {
  if (typeof window !== "undefined" && isPhoneApp()) {
    if (!clearedLegacyPhoneKey) {
      clearedLegacyPhoneKey = true;
      try {
        window.localStorage.removeItem(SIDEBAR_BOOTSTRAP_CACHE_KEY);
      } catch {}
    }
    const mac = currentBootMac();
    return mac ? sidebarBootstrapCache.key(mac) : null;
  }
  return SIDEBAR_BOOTSTRAP_CACHE_KEY;
}

type SidebarProject = SidebarBootstrapResponse["projects"][number];

function boundProject(project: SidebarProject): SidebarProject {
  return project.threads.length <= MAX_CACHED_SIDEBAR_THREADS_PER_PROJECT
    ? project
    : {
        ...project,
        threads: project.threads.slice(
          0,
          MAX_CACHED_SIDEBAR_THREADS_PER_PROJECT,
        ),
      };
}

function boundSidebarBootstrapForCache(
  response: SidebarBootstrapResponse,
): SidebarBootstrapResponse {
  return {
    sections: response.sections,
    projects: response.projects.map(boundProject),
    personalProject: boundProject(response.personalProject),
    ...(response.mentionableHiddenThreads !== undefined
      ? { mentionableHiddenThreads: response.mentionableHiddenThreads }
      : {}),
  };
}

let replayKey: string | null | undefined;
let replay: SidebarBootstrapResponse | null | undefined;

export function readCachedSidebarBootstrap(): SidebarBootstrapResponse | null {
  const key = activeCacheKey();
  if (key === null) return null;
  if (replay === undefined || replayKey !== key) {
    replayKey = key;
    replay = sidebarBootstrapCache.read(key);
  }
  return replay;
}

let pendingWrite: { key: string; value: SidebarBootstrapResponse } | null = null;

function flushPendingWrite(): void {
  const entry = pendingWrite;
  pendingWrite = null;
  if (entry === null) return;
  sidebarBootstrapCache.write(entry.key, entry.value);
}

export function writeCachedSidebarBootstrap(
  response: SidebarBootstrapResponse,
): void {
  const key = activeCacheKey();
  if (key === null) return;
  let bounded: SidebarBootstrapResponse;
  try {
    bounded = boundSidebarBootstrapForCache(response);
  } catch {
    return;
  }
  replayKey = key;
  replay = bounded;
  const alreadyScheduled = pendingWrite !== null;
  pendingWrite = { key, value: bounded };
  if (alreadyScheduled || typeof window === "undefined") return;
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(flushPendingWrite, {
      timeout: SIDEBAR_BOOTSTRAP_WRITE_IDLE_TIMEOUT_MS,
    });
    return;
  }
  window.setTimeout(
    flushPendingWrite,
    SIDEBAR_BOOTSTRAP_WRITE_FALLBACK_DELAY_MS,
  );
}

export function resetSidebarBootstrapCacheForTest(): void {
  replayKey = undefined;
  replay = undefined;
  pendingWrite = null;
  clearedLegacyPhoneKey = false;
}
