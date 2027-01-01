import type { QueryClient } from "@tanstack/react-query";
import type {
  ProviderCliInstallActionKind,
  ProviderCliInstallEvent,
  ProviderCliKey,
} from "@cloudroom/host-daemon-contract";
import type { ProviderCliInstallLogDialogState } from "@/components/dialogs/ProviderCliInstallLogDialog";
import type { ProviderCliInstallTarget } from "@/components/provider-cli/provider-cli-install";
import { appToast } from "@/components/ui/app-toast";
import { invalidateSystemExecutionOptions } from "@/hooks/cache-owners/system-cache-effects";
import {
  allSystemProviderStatesQueryKeyPrefix,
  hostProviderCliStatusQueryKey,
} from "@/hooks/queries/query-keys";
import { sdk } from "@/lib/net/sdk";

type ProviderCliInstallCompletedEvent = Extract<
  ProviderCliInstallEvent,
  { type: "completed" }
>;

type ProviderCliTitlePhase = "failure" | "log";
type ProviderCliTitleTemplate = (displayName: string) => string;

export const PROVIDER_CLI_FAILURE_LOG_MAX_BYTES = 128 * 1024;
export const PROVIDER_CLI_FAILURE_MAX_ENTRIES = 32;
/** Longest a row waits for its status after a successful install: query retries pause in a background tab. */
export const PROVIDER_CLI_STATUS_REFRESH_TIMEOUT_MS = 15_000;
const PROVIDER_CLI_FAILURE_LOG_TRUNCATION_MARKER =
  "\n\n… provider update output truncated …\n\n";

interface ProviderCliInstallJob {
  hostId: string;
  issue: ProviderCliInstallTarget;
  onInstalled?: () => void;
}

export interface ProviderCliInstallFailure {
  action: ProviderCliInstallActionKind;
  issueFingerprint: string;
  logDialogState: ProviderCliInstallLogDialogState;
}

/** What the running job does and since when: a slow download needs more than a bare spinner. */
export interface ProviderCliRunningJob {
  action: ProviderCliInstallActionKind;
  startedAt: number;
}

interface ProviderCliInstallSnapshot {
  runningJobKey: string | null;
  runningJob: ProviderCliRunningJob | null;
  queuedJobKeys: ReadonlySet<string>;
  /** Rows that wait on a job: queued, running, or refreshing their status after success. */
  busyJobKeys: ReadonlySet<string>;
  logDialogState: ProviderCliInstallLogDialogState | null;
  failuresByJobKey: ReadonlyMap<string, ProviderCliInstallFailure>;
}

const PROVIDER_CLI_TITLE_TEMPLATES = {
  failure: {
    install: (displayName) => `${displayName} install failed`,
    update: (displayName) => `${displayName} update failed`,
  },
  log: {
    install: (displayName) => `${displayName} install log`,
    update: (displayName) => `${displayName} update log`,
  },
} satisfies Record<
  ProviderCliTitlePhase,
  Record<ProviderCliInstallActionKind, ProviderCliTitleTemplate>
>;

const EMPTY_JOB_KEYS: ReadonlySet<string> = new Set();
const EMPTY_FAILURES_BY_JOB_KEY: ReadonlyMap<
  string,
  ProviderCliInstallFailure
> = new Map();

const INITIAL_SNAPSHOT: ProviderCliInstallSnapshot = {
  runningJobKey: null,
  runningJob: null,
  queuedJobKeys: EMPTY_JOB_KEYS,
  busyJobKeys: EMPTY_JOB_KEYS,
  logDialogState: null,
  failuresByJobKey: EMPTY_FAILURES_BY_JOB_KEY,
};

let snapshot: ProviderCliInstallSnapshot = INITIAL_SNAPSHOT;
let queuedJobs: ProviderCliInstallJob[] = [];
let queryClient: QueryClient | null = null;
const listeners = new Set<() => void>();
const autoStartedIssueKeys = new Set<string>();

function setSnapshot(patch: Partial<ProviderCliInstallSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) {
    listener();
  }
}

export function providerCliJobKey(
  hostId: string,
  provider: ProviderCliKey,
): string {
  return `${hostId}:${provider}`;
}

export function subscribeProviderCliInstalls(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getProviderCliInstallSnapshot(): ProviderCliInstallSnapshot {
  return snapshot;
}

export function registerProviderCliInstallQueryClient(
  client: QueryClient,
): void {
  queryClient = client;
}

export function openProviderCliInstallLog(
  logDialogState: ProviderCliInstallLogDialogState,
): void {
  setSnapshot({ logDialogState });
}

export function closeProviderCliInstallLog(): void {
  setSnapshot({ logDialogState: null });
}

function setJobKey(
  field: "busyJobKeys" | "queuedJobKeys",
  jobKey: string,
  present: boolean,
): void {
  if (present === snapshot[field].has(jobKey)) {
    return;
  }
  const next = new Set(snapshot[field]);
  if (present) {
    next.add(jobKey);
  } else {
    next.delete(jobKey);
  }
  setSnapshot({ [field]: next });
}

/**
 * The row stays busy until its status refetch lands, so it never flashes "not installed". The refetch joins the one
 * the realtime "provider-cli-status-changed" event started instead of a second read; the harness lists are left to
 * that event. The queue never waits on this, and a refetch that hangs frees the row after the timeout.
 */
function settleInstalledJob(hostId: string, jobKey: string): void {
  if (queryClient === null) {
    setJobKey("busyJobKeys", jobKey, false);
    return;
  }
  void invalidateSystemExecutionOptions({ queryClient, hostId });
  void queryClient.invalidateQueries({
    queryKey: allSystemProviderStatesQueryKeyPrefix(),
  });
  void queryClient.invalidateQueries({ queryKey: ["claude-connection"] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  void Promise.race([
    queryClient.invalidateQueries(
      { queryKey: hostProviderCliStatusQueryKey(hostId) },
      { cancelRefetch: false },
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PROVIDER_CLI_STATUS_REFRESH_TIMEOUT_MS);
    }),
  ])
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      setJobKey("busyJobKeys", jobKey, false);
    });
}

function exitDescription(event: ProviderCliInstallCompletedEvent): string {
  if (event.exitCode !== null) {
    return `Command exited with code ${event.exitCode}`;
  }
  return `Command exited after signal ${event.signal ?? "unknown"}`;
}

function getProviderCliTitle(args: {
  issue: ProviderCliInstallTarget;
  phase: ProviderCliTitlePhase;
}): string {
  return PROVIDER_CLI_TITLE_TEMPLATES[args.phase][args.issue.action.kind](
    args.issue.status.displayName,
  );
}

function truncateProviderCliFailureLog(log: string): string {
  const encoder = new TextEncoder();
  const encodedLog = encoder.encode(log);
  if (encodedLog.byteLength <= PROVIDER_CLI_FAILURE_LOG_MAX_BYTES) {
    return log;
  }

  const encodedMarker = encoder.encode(
    PROVIDER_CLI_FAILURE_LOG_TRUNCATION_MARKER,
  );
  const outputBudget =
    PROVIDER_CLI_FAILURE_LOG_MAX_BYTES - encodedMarker.byteLength;
  const headBudget = Math.floor(outputBudget / 2);
  const tailBudget = outputBudget - headBudget;
  const head = new TextDecoder()
    .decode(encodedLog.slice(0, headBudget))
    .replace(/\uFFFD$/u, "");
  const tail = new TextDecoder()
    .decode(encodedLog.slice(-tailBudget))
    .replace(/^\uFFFD/u, "");
  return `${head}${PROVIDER_CLI_FAILURE_LOG_TRUNCATION_MARKER}${tail}`;
}

function setProviderCliInstallFailure(args: {
  failure: ProviderCliInstallFailure;
  jobKey: string;
}): void {
  const failuresByJobKey = new Map(snapshot.failuresByJobKey);
  failuresByJobKey.delete(args.jobKey);
  failuresByJobKey.set(args.jobKey, args.failure);
  while (failuresByJobKey.size > PROVIDER_CLI_FAILURE_MAX_ENTRIES) {
    const oldest = failuresByJobKey.keys().next();
    if (oldest.done) {
      break;
    }
    failuresByJobKey.delete(oldest.value);
  }
  setSnapshot({ failuresByJobKey });
}

function showProviderCliInstallFailureToast(args: {
  jobKey: string;
  issue: ProviderCliInstallTarget;
  log: string;
  message: string;
  toastId: string;
}): void {
  const logDialogState: ProviderCliInstallLogDialogState = {
    displayName: args.issue.status.displayName,
    log: truncateProviderCliFailureLog(args.log),
    message: args.message,
    title: getProviderCliTitle({ issue: args.issue, phase: "log" }),
  };
  setProviderCliInstallFailure({
    jobKey: args.jobKey,
    failure: {
      action: args.issue.action.kind,
      issueFingerprint: args.issue.fingerprint,
      logDialogState,
    },
  });

  appToast.error(getProviderCliTitle({ issue: args.issue, phase: "failure" }), {
    id: args.toastId,
    description: args.message,
    action: {
      label: "View log",
      onClick: () => openProviderCliInstallLog(logDialogState),
    },
  });
}

function runInstall(job: ProviderCliInstallJob): void {
  const { hostId, issue } = job;
  const { action, provider } = issue;
  const jobKey = providerCliJobKey(hostId, provider);

  const failuresByJobKey = new Map(snapshot.failuresByJobKey);
  failuresByJobKey.delete(jobKey);
  setSnapshot({
    failuresByJobKey,
    runningJobKey: jobKey,
    runningJob: { action: action.kind, startedAt: Date.now() },
  });
  const failureToastId = `provider-cli-install-failure:${jobKey}`;
  let installLogChunks = [`$ ${action.command}\n`];
  let started = 0;
  let completedEvent: ProviderCliInstallCompletedEvent | null = null;
  let errorMessage: string | null = null;
  let settling = false;

  void sdk.hosts
    .installProviderCli({ hostId, provider, actionKind: action.kind })
    .then((events) => {
      for (const event of events) {
        if (event.provider !== provider) {
          continue;
        }
        switch (event.type) {
          case "started":
            // A second start is the provider's fallback installer: keep both logs.
            if (started++ === 0) installLogChunks = [`$ ${event.command}\n`];
            else installLogChunks.push(`\n$ ${event.command}\n`);
            break;
          case "output":
            if (event.text.length > 0) {
              // The install runs in a terminal: drop color codes and npm's spinner.
              installLogChunks.push(
                event.text.replace(
                  /\x1b\[[0-9;?]*[A-Za-z]|[\u2800-\u28ff]/gu,
                  "",
                ),
              );
            }
            break;
          case "completed":
            completedEvent = event;
            break;
          case "error":
            errorMessage = event.message;
            installLogChunks.push(`\n${event.message}\n`);
            break;
        }
      }

      if (completedEvent?.success) {
        settling = true;
        settleInstalledJob(hostId, jobKey);
        job.onInstalled?.();
        return;
      }

      const failureMessage =
        errorMessage ??
        (completedEvent
          ? exitDescription(completedEvent)
          : "Command finished without reporting success.");
      showProviderCliInstallFailureToast({
        jobKey,
        issue,
        log: installLogChunks.join(""),
        message: failureMessage,
        toastId: failureToastId,
      });
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      installLogChunks.push(`\n${message}\n`);
      showProviderCliInstallFailureToast({
        jobKey,
        issue,
        log: installLogChunks.join(""),
        message,
        toastId: failureToastId,
      });
    })
    .finally(() => {
      // The installer exited: free the queue now, whatever the row still waits on.
      if (snapshot.runningJobKey === jobKey) {
        setSnapshot({ runningJobKey: null, runningJob: null });
      }
      if (!settling) setJobKey("busyJobKeys", jobKey, false);
      processNextInstall();
    });
}

function processNextInstall(): void {
  if (snapshot.runningJobKey !== null) {
    return;
  }
  const nextJob = queuedJobs.shift();
  if (nextJob === undefined) {
    return;
  }
  setJobKey(
    "queuedJobKeys",
    providerCliJobKey(nextJob.hostId, nextJob.issue.provider),
    false,
  );
  runInstall(nextJob);
}

export function startProviderCliInstall(job: ProviderCliInstallJob): void {
  const jobKey = providerCliJobKey(job.hostId, job.issue.provider);
  // Queued, running, or still refreshing its status after success.
  if (snapshot.busyJobKeys.has(jobKey)) {
    return;
  }
  setJobKey("busyJobKeys", jobKey, true);
  if (snapshot.runningJobKey !== null) {
    queuedJobs.push(job);
    setJobKey("queuedJobKeys", jobKey, true);
    return;
  }

  runInstall(job);
}

export function autoStartProviderCliInstall(job: ProviderCliInstallJob): void {
  const issueKey = `${providerCliJobKey(job.hostId, job.issue.provider)}:${job.issue.fingerprint}`;
  if (autoStartedIssueKeys.has(issueKey)) {
    return;
  }
  autoStartedIssueKeys.add(issueKey);
  startProviderCliInstall(job);
}

export function resetProviderCliInstallStoreForTests(): void {
  snapshot = INITIAL_SNAPSHOT;
  queuedJobs = [];
  queryClient = null;
  listeners.clear();
  autoStartedIssueKeys.clear();
}
