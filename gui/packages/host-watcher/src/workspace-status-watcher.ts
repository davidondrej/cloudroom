import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  calculateExponentialBackoffDelay,
  createDebouncedCallbackScheduler,
} from "@cloudroom/domain";
import { isPathWithinDirectory } from "@cloudroom/process-utils";
import { repoConfigSafety } from "room-environment-provider-host/git";
import {
  RootSubscription,
  type ParcelWatcherEventBatch,
} from "./root-subscription.js";
import { pathExists } from "./path-exists.js";
import { toWatchErrorMessage } from "./watch-error.js";
import {
  canonicalizePath,
  collectWorkspaceStatusChanges,
  resolveMetadataWatchSpecs,
  type WatchSubscriptionSpec,
} from "./watch-specs.js";
import {
  WORKSPACE_STATUS_WATCH_CHANGE_KINDS,
  type WorkspaceStatusWatchChangeKind,
  type WorkspaceStatusWatchArgs,
  type WorkspaceStatusWatchError,
} from "./watch-status-types.js";

const WORKSPACE_STATUS_WATCH_DEBOUNCE_MS = 75;
const WORKSPACE_STATUS_WATCH_MAX_WAIT_MS = 500;
const WORKSPACE_STATUS_WATCH_RETRY_DELAY_MS = 250;
const WORKSPACE_STATUS_WATCH_MAX_RETRY_DELAY_MS = 30_000;
const WORKSPACE_STATUS_WATCH_MAX_SETUP_RETRY_ATTEMPTS = 10;
const WORKSPACE_ROOT_ALWAYS_IGNORED_PATHS = [".git"];
const WORKSPACE_ROOT_ALWAYS_IGNORED_GLOBS = [
  "*/**/.git/**",
  "**/node_modules/**",
  "**/.cache/**",
  "**/__pycache__/**",
];
const WORKSPACE_ROOT_IGNORE_STATUS_TIMEOUT_MS = 5_000;
const WORKSPACE_ROOT_IGNORE_STATUS_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

interface WorkspaceStatusWatcherArgs extends WorkspaceStatusWatchArgs {
  cwd: string;
  debounceMs: number;
  maxRetryDelayMs: number;
  maxWaitMs: number;
  retryDelayMs: number;
}

interface GitStatusCommandArgs {
  cwd: string;
}

interface GitStatusCommandResult {
  stdout: string;
}

interface WorkspaceRootWatchSpecArgs {
  cwd: string;
  rootPath: string;
}

async function runGitIgnoredMatchingStatus(
  args: GitStatusCommandArgs,
): Promise<GitStatusCommandResult> {
  const { env } = await repoConfigSafety(args.cwd, {
    // Never fetches a partial clone's missing objects, so the checkout's SSH or proxy program can't start (#2189).
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" },
    // Nor runs its clean filters or other programs (#3721).
    timeoutMs: WORKSPACE_ROOT_IGNORE_STATUS_TIMEOUT_MS,
  });
  return new Promise<GitStatusCommandResult>((resolve, reject) => {
    execFile(
      "git",
      [
        // A checkout's `core.fsmonitor` would run its program on every automatic status (#2189).
        "-c",
        "core.fsmonitor=false",
        // Only reads ignored directories; never spawn Git inside a submodule (whose own config repoConfigSafety does not read).
        "-c",
        "status.submoduleSummary=false",
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--ignored=matching",
        "--untracked-files=normal",
        "--ignore-submodules=all",
        "--no-renames",
      ],
      {
        cwd: args.cwd,
        encoding: "utf8",
        env,
        maxBuffer: WORKSPACE_ROOT_IGNORE_STATUS_MAX_BUFFER_BYTES,
        timeout: WORKSPACE_ROOT_IGNORE_STATUS_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout });
      },
    );
  });
}

function collectIgnoredDirectoryPaths(statusOutput: string): string[] {
  const ignoredDirectoryPaths = new Set<string>();
  for (const record of statusOutput.split("\0")) {
    if (!record.startsWith("!! ")) {
      continue;
    }
    const ignoredPath = record.slice("!! ".length);
    if (!ignoredPath.endsWith("/")) {
      continue;
    }
    ignoredDirectoryPaths.add(ignoredPath.replace(/\/+$/u, ""));
  }
  return Array.from(ignoredDirectoryPaths).sort();
}

function createGitWorkspaceRootIgnores(): string[] {
  return [
    ...WORKSPACE_ROOT_ALWAYS_IGNORED_PATHS,
    ...WORKSPACE_ROOT_ALWAYS_IGNORED_GLOBS,
  ];
}

function createPlainWorkspaceRootIgnores(): string[] {
  return [...WORKSPACE_ROOT_ALWAYS_IGNORED_GLOBS];
}

function mergeWorkspaceRootIgnores(gitIgnoredPaths: string[]): string[] {
  const ignoredPaths = new Set<string>();
  for (const ignoredPath of [
    ...createGitWorkspaceRootIgnores(),
    ...gitIgnoredPaths,
  ]) {
    ignoredPaths.add(ignoredPath);
  }
  return Array.from(ignoredPaths);
}

async function resolveWorkspaceRootIgnores(cwd: string): Promise<string[]> {
  const status = await runGitIgnoredMatchingStatus({ cwd });
  return mergeWorkspaceRootIgnores(collectIgnoredDirectoryPaths(status.stdout));
}

function createWorkspaceStatusCallbackError(
  cwd: string,
  error: unknown,
): WorkspaceStatusWatchError {
  return {
    message: `Workspace status callback failed: ${toWatchErrorMessage(error)}`,
    rootPath: cwd,
  };
}

async function createWorkspaceRootWatchSpec(
  args: WorkspaceRootWatchSpecArgs,
): Promise<WatchSubscriptionSpec> {
  return {
    kind: "workspace-root",
    options: {
      ignore: await resolveWorkspaceRootIgnores(args.cwd),
    },
    rootPath: args.rootPath,
  };
}

// Cloudroom's own data directory churns on every turn and can hold many folders (#3167).
async function resolveDataDirIgnore(
  rootPath: string,
  dataDir: string | undefined,
): Promise<string | null> {
  if (dataDir === undefined) {
    return null;
  }
  const dataDirPath = await canonicalizePath(dataDir);
  const relativePath = path.relative(rootPath, dataDirPath);
  // Parcel reads these characters as a glob, which could also skip a user's folder.
  if (
    relativePath === "" ||
    !isPathWithinDirectory(rootPath, dataDirPath) ||
    /[*?[\]{}()!]/u.test(relativePath)
  ) {
    return null;
  }
  return relativePath;
}

// Linux's inotify crawls and watches every folder under a root, so a home folder or one that holds it
// (`/`, `/home`) pegs a core for minutes (#4280). FSEvents and ReadDirectoryChangesW don't crawl.
async function holdsHomeFolderOnLinux(rootPath: string): Promise<boolean> {
  if (process.platform !== "linux") {
    return false;
  }
  if (path.parse(rootPath).root === rootPath) {
    return true;
  }
  let homePath: string;
  try {
    homePath = os.homedir();
  } catch {
    return false;
  }
  return (
    path.isAbsolute(homePath) &&
    isPathWithinDirectory(rootPath, await canonicalizePath(homePath))
  );
}

function isPathInsideDotGit(cwd: string, candidatePath: string): boolean {
  const relativePath = path.relative(cwd, candidatePath);
  return relativePath === ".git" || relativePath.startsWith(`.git${path.sep}`);
}

class WorkspaceStatusWatcher {
  private readonly changedPaths = new Set<string>();
  private readonly changeKinds = new Set<WorkspaceStatusWatchChangeKind>();
  private dataDirIgnore: string | null = null;
  private disposed = false;
  private gitWorkspace = false;
  private metadataRetryAttempt = 0;
  private metadataStartRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private gitWorkspacePromotion: Promise<void> | null = null;
  private readonly subscriptions = new Map<string, RootSubscription>();
  private readonly changeScheduler;

  constructor(private readonly args: WorkspaceStatusWatcherArgs) {
    this.changeScheduler = createDebouncedCallbackScheduler({
      debounceMs: args.debounceMs,
      maxWaitMs: args.maxWaitMs,
      onFlush: () => {
        if (this.disposed) {
          return;
        }
        try {
          const changedPaths = Array.from(this.changedPaths).sort();
          const changeKinds = Array.from(this.changeKinds);
          this.changedPaths.clear();
          this.changeKinds.clear();
          if (changedPaths.length === 0 || changeKinds.length === 0) {
            return;
          }
          this.args.onChange({
            changedPaths,
            changeKinds,
          });
        } catch (error) {
          this.args.onWatchError(
            createWorkspaceStatusCallbackError(this.args.cwd, error),
          );
        }
      },
    });
  }

  start(): void {
    void this.startAsync();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.changeScheduler.dispose();
    this.changedPaths.clear();
    this.changeKinds.clear();
    if (this.metadataStartRetryTimer !== null) {
      clearTimeout(this.metadataStartRetryTimer);
      this.metadataStartRetryTimer = null;
    }
    await Promise.all(
      [...this.subscriptions.values()].map((subscription) =>
        subscription.dispose(),
      ),
    );
    this.subscriptions.clear();
  }

  private async startAsync(): Promise<void> {
    const rootPath = await canonicalizePath(this.args.cwd);
    this.dataDirIgnore = await resolveDataDirIgnore(
      rootPath,
      this.args.dataDir,
    );
    const skipRootWatch = await holdsHomeFolderOnLinux(rootPath);
    if (this.disposed) {
      return;
    }
    if (skipRootWatch) {
      this.args.onWatchError({
        message: `Not watching ${rootPath} for file changes: it is a home folder or holds one, and Linux would watch every folder in it`,
        rootPath,
      });
    }
    if (!(await pathExists(path.join(this.args.cwd, ".git")))) {
      if (!skipRootWatch) {
        this.startWatchSubscription({
          kind: "workspace-root",
          options: { ignore: createPlainWorkspaceRootIgnores() },
          rootPath,
        });
      }
      return;
    }
    this.gitWorkspace = true;
    if (!skipRootWatch) {
      this.startWorkspaceRootWatchSubscription(rootPath);
    }
    this.startMetadataWatchSubscriptions();
  }

  private reportWorkspaceRootSetupError(
    rootPath: string,
    error: unknown,
  ): void {
    this.args.onWatchError({
      message: `Workspace root ignore discovery failed: ${toWatchErrorMessage(error)}`,
      rootPath,
    });
  }

  private startWorkspaceRootWatchSubscription(rootPath: string): void {
    void this.startWorkspaceRootWatchSubscriptionAsync(rootPath);
  }

  private async startWorkspaceRootWatchSubscriptionAsync(
    rootPath: string,
  ): Promise<void> {
    if (this.disposed || this.subscriptions.has(rootPath)) {
      return;
    }
    try {
      const spec = await createWorkspaceRootWatchSpec({
        cwd: this.args.cwd,
        rootPath,
      });
      if (this.disposed) {
        return;
      }
      this.startWatchSubscription(spec);
    } catch (error) {
      if (this.disposed) {
        return;
      }
      this.reportWorkspaceRootSetupError(rootPath, error);
      this.startWatchSubscription({
        kind: "workspace-root",
        options: { ignore: createGitWorkspaceRootIgnores() },
        rootPath,
      });
    }
  }

  private startWatchSubscription(spec: WatchSubscriptionSpec): void {
    if (this.disposed || this.subscriptions.has(spec.rootPath)) {
      return;
    }
    const subscription = new RootSubscription({
      rootPath: spec.rootPath,
      subscribeOptions:
        spec.kind === "workspace-root" && this.dataDirIgnore !== null
          ? {
              ...spec.options,
              ignore: [...(spec.options?.ignore ?? []), this.dataDirIgnore],
            }
          : spec.options,
      retryDelayMs: this.args.retryDelayMs,
      maxRetryDelayMs: this.args.maxRetryDelayMs,
      onEvents: (events) => {
        this.handleWorkspaceEvents(spec, events);
      },
      onReady: spec.kind === "workspace-root" ? this.args.onReady : undefined,
      onDroppedEvents: () => {
        this.queueConservativeWorkspaceStatusChange(spec);
      },
      onWatchError: (message) => {
        this.args.onWatchError({ message, rootPath: spec.rootPath });
      },
    });
    this.subscriptions.set(spec.rootPath, subscription);
    subscription.start();
  }

  private handleWorkspaceEvents(
    spec: WatchSubscriptionSpec,
    events: ParcelWatcherEventBatch,
  ): void {
    if (events.length === 0) {
      return;
    }
    const changeEvent = collectWorkspaceStatusChanges({ events, spec });
    if (!changeEvent) {
      return;
    }
    for (const changedPath of changeEvent.changedPaths) {
      this.changedPaths.add(changedPath);
    }
    for (const changeKind of changeEvent.changeKinds) {
      this.changeKinds.add(changeKind);
    }
    const repositoryCreated =
      spec.kind === "workspace-root" &&
      spec.options?.ignore?.includes(".git") !== true &&
      changeEvent.changedPaths.some((changedPath) =>
        isPathInsideDotGit(spec.rootPath, changedPath),
      );
    if (repositoryCreated) {
      this.changeKinds.add("workspace-git-repository-created");
      this.promoteToGitWorkspace(spec.rootPath);
    }
    this.changeScheduler.schedule();
  }

  private promoteToGitWorkspace(rootPath: string): void {
    if (
      this.disposed ||
      this.gitWorkspace ||
      this.gitWorkspacePromotion !== null
    ) {
      return;
    }
    const promotion = this.promoteToGitWorkspaceAsync(rootPath).finally(() => {
      if (this.gitWorkspacePromotion === promotion) {
        this.gitWorkspacePromotion = null;
      }
    });
    this.gitWorkspacePromotion = promotion;
  }

  private async promoteToGitWorkspaceAsync(rootPath: string): Promise<void> {
    if (!(await pathExists(path.join(this.args.cwd, ".git")))) {
      return;
    }
    const initialRootSubscription = this.subscriptions.get(rootPath);
    if (initialRootSubscription) {
      this.subscriptions.delete(rootPath);
      await initialRootSubscription.dispose();
    }
    if (this.disposed) {
      return;
    }
    this.gitWorkspace = true;
    this.startWorkspaceRootWatchSubscription(rootPath);
    this.startMetadataWatchSubscriptions();
  }

  private queueConservativeWorkspaceStatusChange(
    spec: WatchSubscriptionSpec,
  ): void {
    this.changedPaths.add(spec.rootPath);
    for (const changeKind of WORKSPACE_STATUS_WATCH_CHANGE_KINDS) {
      this.changeKinds.add(changeKind);
    }
    this.changeScheduler.schedule();
  }

  private scheduleMetadataWatchRetry(): void {
    if (this.disposed || this.metadataStartRetryTimer !== null) {
      return;
    }
    if (
      this.metadataRetryAttempt >=
      WORKSPACE_STATUS_WATCH_MAX_SETUP_RETRY_ATTEMPTS
    ) {
      this.args.onWatchError({
        message: `Workspace metadata watch setup failed ${this.metadataRetryAttempt} times (the worktree may have been deleted); giving up until the watch is reconfigured`,
        rootPath: this.args.cwd,
      });
      return;
    }
    this.metadataRetryAttempt += 1;
    this.metadataStartRetryTimer = setTimeout(
      () => {
        this.metadataStartRetryTimer = null;
        this.startMetadataWatchSubscriptions();
      },
      calculateExponentialBackoffDelay({
        attempt: this.metadataRetryAttempt,
        baseDelayMs: this.args.retryDelayMs,
        maxDelayMs: this.args.maxRetryDelayMs,
      }),
    );
  }

  private startMetadataWatchSubscriptions(
    metadataSpecs?: WatchSubscriptionSpec[] | null,
  ): void {
    void this.startMetadataWatchSubscriptionsAsync(metadataSpecs);
  }

  private async startMetadataWatchSubscriptionsAsync(
    metadataSpecs?: WatchSubscriptionSpec[] | null,
  ): Promise<void> {
    try {
      const resolvedMetadataSpecs =
        metadataSpecs ?? (await resolveMetadataWatchSpecs(this.args.cwd));
      if (this.disposed) {
        return;
      }
      if (!resolvedMetadataSpecs) {
        this.scheduleMetadataWatchRetry();
        return;
      }
      this.metadataRetryAttempt = 0;
      for (const spec of resolvedMetadataSpecs) {
        this.startWatchSubscription(spec);
      }
    } catch {
      if (this.disposed) {
        return;
      }
      this.scheduleMetadataWatchRetry();
    }
  }
}

export function createWorkspaceStatusWatcher(
  args: WorkspaceStatusWatchArgs & { cwd: string },
): WorkspaceStatusWatcher {
  return new WorkspaceStatusWatcher({
    cwd: args.cwd,
    dataDir: args.dataDir,
    debounceMs: WORKSPACE_STATUS_WATCH_DEBOUNCE_MS,
    maxRetryDelayMs: WORKSPACE_STATUS_WATCH_MAX_RETRY_DELAY_MS,
    maxWaitMs: WORKSPACE_STATUS_WATCH_MAX_WAIT_MS,
    onChange: args.onChange,
    onReady: args.onReady,
    onWatchError: args.onWatchError,
    retryDelayMs: WORKSPACE_STATUS_WATCH_RETRY_DELAY_MS,
  });
}
