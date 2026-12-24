import { fetchWithAppSurface } from "@/lib/shell/surface";

export type FeatureUsageKey =
  | "slash_skill" | "slash_fast" | "slash_reasoning" | "slash_model" | "slash_location"
  | "mention_file" | "mention_thread" | "mention_plugin" | "snippet" | "voice" | "attachment"
  | "cmd_k" | "panel_diff" | "panel_files" | "panel_terminal" | "panel_preview"
  | "thread_fork" | "thread_rewind" | "thread_stop" | "permission_switch" | "site_pill" | "site_pill_click" | "page_pill" | "page_pill_click";

export type FeatureUsageExecution = "local" | "cloud_sandbox" | "app";

const FLUSH_MS = 5 * 60_000;
const pending = new Map<FeatureUsageExecution, Partial<Record<FeatureUsageKey, number>>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let listenersBound = false;

export function flushFeatureUsage(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.size === 0 || typeof window === "undefined") return;
  const batches = [...pending.entries()];
  pending.clear();
  for (const [execution, counts] of batches) {
    void fetchWithAppSurface("/api/v1/cloudroom/feature-usage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ execution, counts }),
      keepalive: true,
    }).catch(() => {});
  }
}

export function recordFeatureUse(
  key: FeatureUsageKey,
  execution: FeatureUsageExecution = "app",
): void {
  if (typeof window === "undefined") return;
  const bucket = pending.get(execution) ?? {};
  bucket[key] = (bucket[key] ?? 0) + 1;
  pending.set(execution, bucket);
  if (!listenersBound) {
    listenersBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushFeatureUsage();
    });
    window.addEventListener("pagehide", flushFeatureUsage);
  }
  if (flushTimer === null) {
    flushTimer = setTimeout(flushFeatureUsage, FLUSH_MS);
  }
}

export function panelFeatureKey(kind: string): FeatureUsageKey | null {
  switch (kind) {
    case "git-diff": return "panel_diff";
    case "workspace-file-preview":
    case "host-file-preview":
    case "thread-storage-file-preview": return "panel_files";
    case "terminal": return "panel_terminal";
    case "browser": return "panel_preview";
    default: return null;
  }
}
