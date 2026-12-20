import type { QueryKey } from "@tanstack/react-query";

/**
 * Root query-key tags whose cached entries are maintained by realtime push events
 * and therefore need reconnect / initial-connect reconciliation.
 */
const REALTIME_OWNED_ROOT_GROUPS = {
  environment: [
    "environment",
    "environmentWorkStatus",
    "environmentMergeBaseBranches",
    "environmentDiffFiles",
    "environmentFilePreview",
  ],
  host: ["hosts", "host", "hostPathExistence"],
  project: ["projects", "sidebarNavigation", "projectPaths"],
  system: ["systemProviders", "systemExecutionOptions"],
  terminal: ["terminals"],
  thread: [
    "threads",
    "threadSearch",
    "thread",
    "threadDetailBootstrap",
    "threadTimeline",
    "threadConversationOutline",
    "threadTimelineTurnSummaryDetails",
    "threadQueuedMessages",
    "threadPromptHistory",
    "threadPendingInteractions",
    "threadDefaultExecutionOptions",
    "threadStorageFiles",
    "threadStorageLocation",
    "threadStoragePaths",
    "threadStorageFilePreview",
    "threadHostFilePreview",
  ],
} as const;

const REALTIME_OWNED_PREFIXES: readonly QueryKey[] = Object.values(
  REALTIME_OWNED_ROOT_GROUPS,
).flatMap((roots) => roots.map((root) => [root] as const));

export function collectRealtimeOwnedQueryPrefixes(): readonly QueryKey[] {
  return REALTIME_OWNED_PREFIXES;
}
