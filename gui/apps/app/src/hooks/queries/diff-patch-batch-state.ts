import type { QueryClient } from "@tanstack/react-query";
import { extractErrorMessage } from "@cloudroom/core-ui";
import type { WorkspaceDiffTarget } from "@cloudroom/domain";
import {
  DIFF_PATCH_MAX_PATHS_PER_REQUEST,
  type DiffPatchEntry,
  type EnvironmentDiffPatchResponse,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import {
  getDiffPatchEvictionGeneration,
  getDiffPatchFreshnessGeneration,
  isDiffPatchEntryFresh,
  pruneDiffPatchEntries,
  readDiffPatchEntry,
  removeDiffPatchEntry,
  writeDiffPatchEntry,
  type PatchQueryIdentity,
} from "../cache-owners/environment-diff-patch-cache-owner";
import { environmentDiffTargetKey } from "./query-keys";

const DEBOUNCE_MS = 80;
const FALLBACK_ERROR_TEXT = "Failed to load file diff";
const MISSING_ENTRY_ERROR_TEXT = "No diff was available for this file.";

export interface DiffPatchViewState {
  error?: string;
  patch?: string;
  status: "idle" | "loading" | "loaded" | "error";
  truncated?: boolean;
}

const IDLE_STATE: DiffPatchViewState = { status: "idle" };

interface PathErrorRecord {
  generation: number;
  message: string;
}

function dedupeWindowPaths(
  visible: readonly string[],
  overscan: readonly string[],
): string[] {
  const unique = new Set<string>();
  for (const path of visible) {
    unique.add(path);
  }
  for (const path of overscan) {
    unique.add(path);
  }
  return Array.from(unique);
}

function extractFailureReason(
  response: Exclude<EnvironmentDiffPatchResponse, { outcome: "available" }>,
): string {
  return response.outcome === "not_applicable"
    ? response.message
    : response.failure.message;
}

export class DiffPatchBatchSession {
  readonly identity: PatchQueryIdentity;
  private readonly listeners = new Set<() => void>();
  private readonly loadingByPath = new Map<string, number>();
  private readonly errorsByPath = new Map<string, PathErrorRecord>();
  private readonly inflightControllers = new Set<AbortController>();
  private pendingWindow: { overscan: string[]; visible: string[] } = {
    overscan: [],
    visible: [],
  };
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private version = 0;
  private disposed = false;

  constructor(
    private readonly queryClient: QueryClient,
    private readonly environmentId: string,
    private target: WorkspaceDiffTarget | undefined,
  ) {
    this.identity = {
      environmentId,
      targetKey: environmentDiffTargetKey(target),
      targetType: target?.type ?? null,
    };
  }

  syncTarget(target: WorkspaceDiffTarget | undefined): void {
    this.target = target;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const controller of this.inflightControllers) {
      controller.abort();
    }
    this.inflightControllers.clear();
    this.loadingByPath.clear();
    this.errorsByPath.clear();
  }

  getPatchState = (filePath: string): DiffPatchViewState => {
    const cached = readDiffPatchEntry({
      identity: this.identity,
      path: filePath,
      queryClient: this.queryClient,
    });
    if (cached !== undefined) {
      return {
        patch: cached.patch,
        status: "loaded",
        truncated: cached.truncated,
      };
    }
    const err = this.errorsByPath.get(filePath);
    if (
      err !== undefined &&
      err.generation === getDiffPatchFreshnessGeneration(this.environmentId)
    ) {
      return { error: err.message, status: "error" };
    }
    return this.loadingByPath.has(filePath)
      ? { status: "loading" }
      : IDLE_STATE;
  };

  requestPaths = (window: { overscan: string[]; visible: string[] }): void => {
    this.pendingWindow = {
      overscan: window.overscan,
      visible: window.visible,
    };
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushWindow();
    }, DEBOUNCE_MS);
  };

  loadPath = (filePath: string): void => {
    const generation = getDiffPatchFreshnessGeneration(this.environmentId);
    if (this.shouldSkipPath(filePath, generation)) {
      return;
    }
    this.dispatchPaths([filePath], generation);
  };

  retry = (filePath: string): void => {
    const removed = this.errorsByPath.delete(filePath);
    const generation = getDiffPatchFreshnessGeneration(this.environmentId);
    if (removed) {
      this.notify();
    }
    this.dispatchPaths([filePath], generation);
  };

  seedInitialPatches = (entries: DiffPatchEntry[]): void => {
    let changed = false;
    for (const entry of entries) {
      if (entry.error !== undefined) {
        continue;
      }
      const existing = readDiffPatchEntry({
        identity: this.identity,
        path: entry.path,
        queryClient: this.queryClient,
      });
      if (
        existing === undefined ||
        existing.patch !== entry.patch ||
        existing.truncated !== entry.truncated
      ) {
        changed = true;
      }
      writeDiffPatchEntry({
        entry,
        identity: this.identity,
        queryClient: this.queryClient,
      });
    }
    if (changed) {
      this.notify();
    }
  };

  prunePaths = (paths: readonly string[]): void => {
    pruneDiffPatchEntries({
      identity: this.identity,
      paths,
      queryClient: this.queryClient,
    });
  };

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private shouldSkipPath(filePath: string, generation: number): boolean {
    const cached = readDiffPatchEntry({
      identity: this.identity,
      path: filePath,
      queryClient: this.queryClient,
    });
    if (
      cached !== undefined &&
      isDiffPatchEntryFresh({
        identity: this.identity,
        path: filePath,
        queryClient: this.queryClient,
      })
    ) {
      return true;
    }
    const activeGen = this.loadingByPath.get(filePath);
    if (activeGen !== undefined && activeGen >= generation) {
      return true;
    }
    return this.errorsByPath.get(filePath)?.generation === generation;
  }

  private flushWindow(): void {
    if (this.disposed || !this.environmentId || this.target === undefined) {
      return;
    }
    const generation = getDiffPatchFreshnessGeneration(this.environmentId);
    const candidates = dedupeWindowPaths(
      this.pendingWindow.visible,
      this.pendingWindow.overscan,
    ).filter((filePath) => !this.shouldSkipPath(filePath, generation));
    if (candidates.length === 0) {
      return;
    }
    this.dispatchPaths(candidates, generation);
  }

  private dispatchPaths(paths: readonly string[], generation: number): void {
    if (this.disposed || !this.environmentId || this.target === undefined) {
      return;
    }
    for (const filePath of paths) {
      this.loadingByPath.set(filePath, generation);
      this.errorsByPath.delete(filePath);
    }
    this.notify();

    for (
      let start = 0;
      start < paths.length;
      start += DIFF_PATCH_MAX_PATHS_PER_REQUEST
    ) {
      const slice = paths.slice(
        start,
        start + DIFF_PATCH_MAX_PATHS_PER_REQUEST,
      );
      void this.fetchSlice(slice, generation);
    }
  }

  private releaseLoadingForGeneration(
    paths: readonly string[],
    generation: number,
  ): boolean {
    let changed = false;
    for (const filePath of paths) {
      if (this.loadingByPath.get(filePath) === generation) {
        this.loadingByPath.delete(filePath);
        changed = true;
      }
    }
    return changed;
  }

  private failSlice(
    paths: readonly string[],
    generation: number,
    message: string,
  ): void {
    this.releaseLoadingForGeneration(paths, generation);
    for (const filePath of paths) {
      this.errorsByPath.set(filePath, { generation, message });
    }
    this.notify();
  }

  private async fetchSlice(
    paths: string[],
    freshnessGen: number,
  ): Promise<void> {
    if (this.disposed || !this.environmentId || this.target === undefined) {
      return;
    }
    const evictionGen = getDiffPatchEvictionGeneration(this.environmentId);
    const controller = new AbortController();
    this.inflightControllers.add(controller);

    const isStaleGeneration = () =>
      getDiffPatchEvictionGeneration(this.environmentId) !== evictionGen ||
      getDiffPatchFreshnessGeneration(this.environmentId) !== freshnessGen;

    try {
      const response = await sdk.environments.diffPatch({
        environmentId: this.environmentId,
        paths,
        signal: controller.signal,
        target: this.target,
      });
      if (this.disposed || controller.signal.aborted) {
        return;
      }
      if (isStaleGeneration()) {
        if (this.releaseLoadingForGeneration(paths, freshnessGen)) {
          this.notify();
        }
        return;
      }
      if (response.outcome !== "available") {
        this.failSlice(paths, freshnessGen, extractFailureReason(response));
        return;
      }
      this.commitAvailableSlice(paths, response.patches, freshnessGen);
    } catch (error) {
      const isAbort =
        this.disposed ||
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (isAbort) {
        return;
      }
      if (isStaleGeneration()) {
        if (this.releaseLoadingForGeneration(paths, freshnessGen)) {
          this.notify();
        }
        return;
      }
      this.failSlice(
        paths,
        freshnessGen,
        extractErrorMessage(error) ?? FALLBACK_ERROR_TEXT,
      );
    } finally {
      this.inflightControllers.delete(controller);
    }
  }

  private commitAvailableSlice(
    requestedPaths: readonly string[],
    patches: readonly DiffPatchEntry[],
    freshnessGen: number,
  ): void {
    const succeeded = new Set<string>();
    const entryErrors = new Map<string, string>();
    for (const entry of patches) {
      if (entry.error !== undefined) {
        entryErrors.set(entry.path, entry.error);
        removeDiffPatchEntry({
          identity: this.identity,
          path: entry.path,
          queryClient: this.queryClient,
        });
      } else {
        writeDiffPatchEntry({
          entry,
          freshnessGeneration: freshnessGen,
          identity: this.identity,
          queryClient: this.queryClient,
        });
        succeeded.add(entry.path);
      }
    }

    this.releaseLoadingForGeneration(requestedPaths, freshnessGen);
    for (const filePath of requestedPaths) {
      if (succeeded.has(filePath)) {
        this.errorsByPath.delete(filePath);
      } else {
        this.errorsByPath.set(filePath, {
          generation: freshnessGen,
          message: entryErrors.get(filePath) ?? MISSING_ENTRY_ERROR_TEXT,
        });
      }
    }
    this.notify();
  }
}
