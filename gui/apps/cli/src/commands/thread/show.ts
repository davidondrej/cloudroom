import { prependOlderTimelineRows } from "@cloudroom/client-core";
import { Command } from "commander";
import {
  formatThreadTimelineText,
  type ThreadTimelineTextFormat,
} from "@cloudroom/thread-view";
import {
  describeThreadInterruption,
  resolveEnvironmentMergeBaseBranch,
  type Environment,
  type SystemThreadInterruptedEventData,
  type Thread,
  type ThreadEventRow,
  type ThreadGitDiffResponse,
  type ThreadPullRequest,
  type ThreadTimelinePendingTodos,
  type WorkspaceStatus,
} from "@cloudroom/domain";
import {
  BbHttpError,
  BbRequestTimeoutError,
  type BbSdk,
  type CloudroomThreadCredits,
} from "@cloudroom/sdk";
import type {
  EnvironmentDiffQuery,
  ThreadTimelineResponse,
} from "@cloudroom/server-contract";
import { THREAD_EVENT_LIST_PAGE_SIZE } from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import {
  getErrorMessage,
  outputJson,
  requireThreadIdOrSelf,
} from "../helpers.js";
import {
  type ThreadEnvironmentInfo,
  fetchEnvironmentInfo,
  printEnvironmentInfo,
} from "../environment-helpers.js";
import { fetchThreadPendingTodos, printPendingTodos } from "./pending-todos.js";
import { cloudIssue, cloudIssueText, type CloudIssue } from "./helpers.js";

interface ThreadShowCommandOptions {
  self?: boolean;
  workStatus?: boolean;
  gitDiff?: boolean;
  diffTarget?: string;
  diffSha?: string;
  diffMergeBase?: string;
  json?: boolean;
  pr?: boolean;
  credits?: boolean;
}

interface ThreadLogCommandOptions {
  self?: boolean;
  json?: boolean;
  format?: string;
  limit?: string;
  afterSeq?: string;
  all?: boolean;
}

const THREAD_LOG_DEFAULT_EVENT_LIMIT = 100;
const THREAD_SHOW_INTERRUPTION_TIMEOUT_MS = 3_000;
// The GitHub lookup can take 10-20 s on a busy host; past this, show prints the rest (#2446).
const THREAD_SHOW_PULL_REQUEST_TIMEOUT_MS = 10_000;
// Once the thread is read, the rest is detail: past this, show prints the thread with its status anyway, well under a
// caller's 30 s budget and Connect's 30 s deadline (#2446).
const THREAD_SHOW_DETAIL_TIMEOUT_MS = 10_000;
const THREAD_SHOW_CREDITS_TIMEOUT_MS = 30_000;
const THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX = 100;

interface ThreadOutputCommandOptions {
  json?: boolean;
  self?: boolean;
  all?: boolean;
}

interface ThreadStatusPayload {
  thread: Thread;
}

type ThreadShowEnvironmentJsonPayload = Environment & {
  pullRequest: ThreadShowPullRequestPayload;
};

type ThreadExecution = { model: string; reasoningLevel: string } | null;

interface ThreadShowJsonPayload extends ThreadStatusPayload {
  execution: ThreadExecution;
  /** Why a Cloud thread's start or messages aren't going through; absent when nothing is wrong and for Local threads. */
  cloud?: CloudIssue;
  environment: ThreadShowEnvironmentJsonPayload | null;
  pendingTodos: ThreadTimelinePendingTodos | null;
  workStatus?: WorkspaceStatus | null;
  gitDiff?: ThreadGitDiffResponse | null;
  lastError?: string | null;
  /** The recorded stop, when the last turn was interrupted (#1159). */
  lastInterruption?: SystemThreadInterruptedEventData;
  /** With --credits only. */
  credits?: FetchedCredits;
}

interface ThreadShowPullRequestPayload {
  status: "available" | "none" | "unavailable" | "skipped";
  pullRequest: ThreadPullRequest | null;
  message?: string;
}

type FetchedWorkStatus =
  | { available: true; status: WorkspaceStatus }
  | { available: false; message: string };

type FetchedGitDiff =
  | { available: true; diff: ThreadGitDiffResponse }
  | { available: false; message: string };

type FetchedPullRequest = ThreadShowPullRequestPayload;

type FetchedCredits =
  | ({ status: "available" } & CloudroomThreadCredits & { credits: number })
  | { status: "unavailable"; message: string };

const SKIPPED_PULL_REQUEST: FetchedPullRequest = {
  status: "skipped",
  pullRequest: null,
};

type CliEnvironmentDiffQuery =
  | { target: "uncommitted" }
  | { mergeBaseBranch?: string; target: "branch_committed" }
  | { mergeBaseBranch?: string; target: "all" }
  | { sha: string; target: "commit" };

async function fetchExecution(
  sdk: BbSdk,
  thread: Thread,
  signal: AbortSignal,
): Promise<{ execution: ThreadExecution; cloud: CloudIssue | null }> {
  try {
    if (thread.executionTarget === "cloud") {
      const status = await sdk.cloudroom.threadStatus(thread.id, signal);
      return { execution: status && { model: status.model, reasoningLevel: status.reasoning }, cloud: cloudIssue(status) };
    }
    const options = await sdk.threads.defaultExecutionOptions({
      threadId: thread.id,
      signal,
    });
    return { execution: options && { model: options.model, reasoningLevel: options.reasoningLevel }, cloud: null };
  } catch (error) {
    if (error instanceof BbRequestTimeoutError) throw error;
    return { execution: null, cloud: null };
  }
}

/** The thread's Cloud Credits, last 7 days, for a coordinator checking its children (#2223). Never 0 when unknown. */
async function fetchCredits(
  sdk: BbSdk,
  threadId: string,
): Promise<FetchedCredits> {
  try {
    // The thread was just read, so a failure here is the website's: show the rest anyway.
    const found = await sdk.cloudroom.threadCredits(
      threadId,
      AbortSignal.timeout(THREAD_SHOW_CREDITS_TIMEOUT_MS),
    );
    return found.credits === null
      ? {
          status: "unavailable",
          message:
            "Not available yet. Check room-cli cloud status, then try again.",
        }
      : { status: "available", ...found, credits: found.credits };
  } catch (error) {
    return { status: "unavailable", message: getErrorMessage(error) };
  }
}

async function fetchWorkStatus(args: {
  environmentId: string;
  mergeBaseBranch: string;
  sdk: BbSdk;
}): Promise<FetchedWorkStatus> {
  const environmentStatus = await args.sdk.environments.status({
    environmentId: args.environmentId,
    mergeBaseBranch: args.mergeBaseBranch,
  });
  if (environmentStatus.outcome === "available") {
    return { available: true, status: environmentStatus.workspace };
  }
  if (environmentStatus.outcome === "not_applicable") {
    return { available: false, message: environmentStatus.message };
  }
  return { available: false, message: environmentStatus.failure.message };
}

async function fetchGitDiff(args: {
  environmentId: string;
  query: EnvironmentDiffQuery;
  sdk: BbSdk;
}): Promise<FetchedGitDiff> {
  const environmentDiff = await args.sdk.environments.diff({
    environmentId: args.environmentId,
    ...args.query,
  });
  if (environmentDiff.outcome === "available") {
    return { available: true, diff: environmentDiff.diff };
  }
  if (environmentDiff.outcome === "not_applicable") {
    return { available: false, message: environmentDiff.message };
  }
  return { available: false, message: environmentDiff.failure.message };
}

async function fetchPullRequest(args: {
  environmentId: string;
  sdk: BbSdk;
}): Promise<FetchedPullRequest> {
  try {
    const response = await args.sdk.environments.pullRequest({
      environmentId: args.environmentId,
      signal: AbortSignal.timeout(THREAD_SHOW_PULL_REQUEST_TIMEOUT_MS),
    });
    if (response.outcome === "available") {
      return {
        status: "available",
        pullRequest: response.pullRequest,
      };
    }
    if (response.outcome === "unavailable") {
      return {
        status: "unavailable",
        pullRequest: null,
        message: response.message,
      };
    }
    return {
      status: "none",
      pullRequest: null,
    };
  } catch (err) {
    if (err instanceof BbRequestTimeoutError) throw err;
    return {
      status: "unavailable",
      pullRequest: null,
      message:
        err instanceof Error && err.name === "TimeoutError"
          ? `No answer within ${THREAD_SHOW_PULL_REQUEST_TIMEOUT_MS / 1000} seconds; --no-pr skips the lookup.`
          : getErrorMessage(err),
    };
  }
}

function threadShowEnvironmentJson(
  environment: Environment | null,
  pullRequest: FetchedPullRequest | null,
): ThreadShowEnvironmentJsonPayload | null {
  if (!environment) {
    return null;
  }
  return {
    ...environment,
    pullRequest: pullRequest ?? {
      status: "unavailable",
      pullRequest: null,
      message: "Pull request lookup was not run.",
    },
  };
}

export function registerShowCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("show [id]")
    .description("Show thread details and pull request status")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .option("--work-status", "Include work status (git state) in output")
    .option("--git-diff", "Include git diff in output")
    .option("--no-pr", "Skip the GitHub pull request lookup")
    .option(
      "--credits",
      "Include the thread's Cloud Credits from the last 7 days (billed each minute; a --shared-sandbox child's count under the thread whose sandbox it shares)",
    )
    .option(
      "--diff-target <type>",
      "Diff target: uncommitted, branch_committed, all, or commit (used with --git-diff)",
      "all",
    )
    .option("--diff-sha <sha>", "Commit SHA for --diff-target commit")
    .option(
      "--diff-merge-base <branch>",
      "Merge base branch for --diff-target branch_committed or all",
    )
    .action(
      action(async (id: string | undefined, opts: ThreadShowCommandOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
        const thread = await sdk.threads.get({ threadId });

        const statusPayload: ThreadStatusPayload = { thread };
        let environment: Environment | null | undefined;
        const getEnvironment = async (signal?: AbortSignal) => {
          if (!thread.environmentId) {
            return null;
          }
          if (environment !== undefined) {
            return environment;
          }
          environment = await sdk.environments.get({
            environmentId: thread.environmentId,
            signal,
          });
          return environment;
        };
        const requireMergeBaseBranch = async (override?: string) => {
          const environment = await getEnvironment();
          const mergeBaseBranch =
            override ?? resolveEnvironmentMergeBaseBranch(environment);
          if (!mergeBaseBranch) {
            throw new Error(
              "Thread environment does not have a merge base branch",
            );
          }
          return mergeBaseBranch;
        };

        let fetchedWorkStatus: FetchedWorkStatus | undefined;
        if (opts.workStatus && thread.environmentId) {
          const mergeBaseBranch = await requireMergeBaseBranch();
          fetchedWorkStatus = await fetchWorkStatus({
            environmentId: thread.environmentId,
            mergeBaseBranch,
            sdk,
          });
        }

        let fetchedGitDiff: FetchedGitDiff | undefined;
        if (opts.gitDiff && thread.environmentId) {
          const diffTarget = (opts.diffTarget ?? "all").trim();
          const query: CliEnvironmentDiffQuery = (() => {
            switch (diffTarget) {
              case "uncommitted":
                return { target: "uncommitted" };
              case "branch_committed":
                return {
                  target: "branch_committed",
                  mergeBaseBranch: opts.diffMergeBase,
                };
              case "all":
                return {
                  target: "all",
                  mergeBaseBranch: opts.diffMergeBase,
                };
              case "commit":
                if (!opts.diffSha) {
                  throw new Error(
                    "--diff-sha is required when --diff-target commit is used",
                  );
                }
                return {
                  target: "commit",
                  sha: opts.diffSha,
                };
              default:
                throw new Error(
                  "Unsupported --diff-target. Use uncommitted, branch_committed, all, or commit.",
                );
            }
          })();
          const resolvedQuery: EnvironmentDiffQuery =
            query.target === "branch_committed" || query.target === "all"
              ? {
                  target: query.target,
                  mergeBaseBranch: await requireMergeBaseBranch(
                    query.mergeBaseBranch,
                  ),
                }
              : query;
          fetchedGitDiff = await fetchGitDiff({
            environmentId: thread.environmentId,
            query: resolvedQuery,
            sdk,
          });
        }

        const environmentId = thread.environmentId;
        const detail = AbortSignal.timeout(THREAD_SHOW_DETAIL_TIMEOUT_MS);
        const [
          fetchedPullRequest,
          environmentInfo,
          pendingTodos,
          { execution, cloud },
          output,
          credits,
          jsonEnvironment,
        ] = await Promise.all([
          !environmentId
            ? null
            : opts.pr === false
              ? SKIPPED_PULL_REQUEST
              : fetchPullRequest({ environmentId, sdk }),
          environmentId && !opts.json
            ? fetchEnvironmentInfo({ environmentId, sdk, signal: detail })
            : null,
          fetchThreadPendingTodos({ sdk, threadId, signal: detail }),
          fetchExecution(sdk, thread, detail),
          // Why a thread failed, an active thread's stall warning (#977), or why an idle one was stopped (#1159):
          // optional, so a slow or failed lookup never fails `show` (#2446).
          thread.status === "error" ||
          thread.status === "active" ||
          thread.status === "idle"
            ? sdk.threads
                .output({
                  threadId,
                  signal:
                    thread.status === "idle"
                      ? AbortSignal.timeout(THREAD_SHOW_INTERRUPTION_TIMEOUT_MS)
                      : detail,
                })
                .catch(() => null)
            : null,
          // One website read, so only when asked: coordinators run `show` often.
          opts.credits ? fetchCredits(sdk, threadId) : null,
          // The thread is known: a failed environment read leaves it out instead of failing show (#2446).
          opts.json
            ? getEnvironment(detail).catch((error: unknown) => {
                if (error instanceof BbRequestTimeoutError) throw error;
                return null;
              })
            : null,
        ]);
        const lastError = thread.status === "idle" ? null : (output?.error ?? null);
        const lastInterruption = thread.status === "active" ? null : (output?.interruption ?? null);

        if (opts.json) {
          const jsonPayload: ThreadShowJsonPayload = {
            ...statusPayload,
            execution,
            ...(cloud ? { cloud } : {}),
            environment: threadShowEnvironmentJson(
              jsonEnvironment,
              fetchedPullRequest,
            ),
            pendingTodos,
            ...(thread.status === "error" || lastError ? { lastError } : {}),
            ...(lastInterruption ? { lastInterruption } : {}),
            ...(credits ? { credits } : {}),
          };
          if (fetchedWorkStatus !== undefined) {
            jsonPayload.workStatus = fetchedWorkStatus.available
              ? fetchedWorkStatus.status
              : null;
          }
          if (fetchedGitDiff !== undefined) {
            jsonPayload.gitDiff = fetchedGitDiff.available
              ? fetchedGitDiff.diff
              : null;
          }
          outputJson(opts, jsonPayload);
          return;
        }

        // An errored thread prints its own error below; without one, the Cloud error is the only reason (#2513).
        const cloudNote = cloudIssueText(cloud && thread.status === "error" && lastError ? { ...cloud, error: null } : cloud);
        printThreadStatus(statusPayload, execution, environmentInfo, fetchedPullRequest, cloudNote);
        if (credits?.status === "unavailable")
          console.log(`  Cloud Credits: unavailable (${credits.message})`);
        else if (credits) {
          console.log(
            `  Cloud Credits: ${credits.credits} in the last 7 days${credits.pending ? " (breakdown not ready yet)" : ""}`,
          );
          for (const row of credits.rows)
            console.log(`    ${String(row.credits).padStart(6)}  ${row.name}`);
        }
        if (lastError) console.log(`  ${thread.status === "error" ? "Error" : "Warning"}: ${lastError}`);
        if (lastInterruption) console.log(`  Interrupted: ${describeThreadInterruption(lastInterruption)}`);

        printPendingTodos(pendingTodos);

        if (fetchedWorkStatus !== undefined) {
          if (fetchedWorkStatus.available) {
            const ws = fetchedWorkStatus.status;
            console.log("");
            console.log("Work status:");
            console.log(`  State:    ${ws.workingTree.state}`);
            if (ws.branch.currentBranch) {
              console.log(`  Branch:   ${ws.branch.currentBranch}`);
            }
            console.log(`  Changed files: ${ws.workingTree.files.length}`);
            if (ws.workingTree.lineStatsComplete) {
              console.log(`  Insertions:    +${ws.workingTree.insertions}`);
              console.log(`  Deletions:     -${ws.workingTree.deletions}`);
            } else {
              console.log("  Line stats: unavailable for untracked files");
            }
            if (ws.mergeBase) {
              console.log(`  Merge base:   ${ws.mergeBase.mergeBaseBranch}`);
              console.log(
                `  Ahead: ${ws.mergeBase.aheadCount}  Behind: ${ws.mergeBase.behindCount}`,
              );
            }
          } else {
            console.log("");
            console.log(`Work status: ${fetchedWorkStatus.message}`);
          }
        }

        if (fetchedGitDiff) {
          console.log("");
          if (fetchedGitDiff.available) {
            const gitDiff = fetchedGitDiff.diff;
            console.log("Git diff:");
            if (gitDiff.files.trim().length > 0) {
              console.log(`  Files:\n${gitDiff.files.trimEnd()}`);
            }
            if (gitDiff.shortstat.trim().length > 0) {
              console.log(`  Summary: ${gitDiff.shortstat.trim()}`);
            }
            if (gitDiff.diff) {
              console.log("");
              console.log(gitDiff.diff);
            }
            if (gitDiff.truncated) {
              console.log("  (diff truncated)");
            }
          } else {
            console.log(`Git diff: ${fetchedGitDiff.message}`);
          }
        }
      }),
    );

  parent
    .command("log [id]")
    .description("Show thread event log")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--json",
      "Print machine-readable JSON output (alias for --format json)",
    )
    .option(
      "--format <format>",
      "Output format: json (raw events), minimal (compact timeline), verbose (expanded timeline)",
      "minimal",
    )
    .option(
      "--limit <count>",
      `Maximum entries to print: events for json (oldest first, default ${THREAD_LOG_DEFAULT_EVENT_LIMIT}); user-message turns for minimal/verbose (newest first, default 20, max ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX})`,
    )
    .option(
      "--after-seq <seq>",
      "Return events after this sequence number; json format only",
    )
    .option(
      "--all",
      "Print the whole thread by paging through every entry (cannot be combined with --limit)",
    )
    .action(
      action(async (id: string | undefined, opts: ThreadLogCommandOptions) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
        await printThreadLog(sdk, threadId, opts);
      }),
    );

  parent
    .command("output [id]")
    .description("Get the final output of a thread")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--all",
      "Print the whole thread by paging through every entry (same as thread log --all)",
    )
    .action(
      action(
        async (id: string | undefined, opts: ThreadOutputCommandOptions) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
          if (opts.all) {
            await printThreadLog(sdk, threadId, {
              all: true,
              json: opts.json,
            });
            return;
          }
          const result = await sdk.threads.output({ threadId });
          if (outputJson(opts, result)) return;
          if (result.output) {
            console.log(result.output);
          } else {
            console.log("(no output)");
          }
          if (result.partialOutput) {
            console.log(
              `\n(Still writing a newer message:)\n${result.partialOutput}`,
            );
          }
        },
      ),
    );
}

async function printThreadLog(
  sdk: BbSdk,
  threadId: string,
  opts: ThreadLogCommandOptions,
): Promise<void> {
  const format = resolveThreadTimelineTextFormat(opts);

  if (opts.all && opts.limit !== undefined) {
    throw new Error("--all cannot be combined with --limit");
  }
  if (format !== "json" && opts.afterSeq !== undefined) {
    throw new Error("--after-seq is only supported with --format json");
  }

  if (format === "json") {
    const events = opts.all
      ? await listAllThreadLogEvents(sdk, threadId, opts.afterSeq)
      : await listThreadLogEventsPage(sdk, {
          threadId,
          limit: parseThreadLogLimit(
            opts.limit,
            THREAD_LOG_DEFAULT_EVENT_LIMIT,
          ),
          afterSeq: opts.afterSeq,
        });
    console.log(JSON.stringify(events.rows, null, 2));
    if (events.hasMore) {
      const lastSeq = events.rows[events.rows.length - 1]?.seq;
      console.error(
        `Showing the oldest ${events.rows.length} events${
          opts.afterSeq === undefined ? "" : ` after seq ${opts.afterSeq}`
        }; more exist. Use --after-seq ${lastSeq} for the next page or --all for the whole thread.`,
      );
    }
    return;
  }

  const segmentLimit = opts.all
    ? THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX
    : parseThreadLogLimit(opts.limit, null);
  if (
    segmentLimit !== null &&
    segmentLimit > THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX
  ) {
    throw new Error(
      `--limit must be at most ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX} for minimal/verbose formats; use --all for the whole thread.`,
    );
  }
  const timelineQuery = {
    threadId,
    ...(format === "verbose" ? { includeNestedRows: "true" as const } : {}),
    ...(segmentLimit === null ? {} : { segmentLimit: String(segmentLimit) }),
  };
  const timeline: ThreadTimelineResponse =
    await sdk.threads.timeline(timelineQuery);
  let rows = timeline.rows;
  let page = timeline.timelinePage;
  while (opts.all && page.hasOlderRows && page.olderCursor !== null) {
    const older: ThreadTimelineResponse = await sdk.threads.timeline({
      ...timelineQuery,
      beforeAnchorSeq: String(page.olderCursor.anchorSeq),
      beforeAnchorId: page.olderCursor.anchorId,
    });
    rows = prependOlderTimelineRows({
      olderRows: older.rows,
      loadedRows: rows,
    });
    page = older.timelinePage;
  }
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  const text = formatThreadTimelineText(rows, {
    verbose: format === "verbose",
    color,
  });
  const notice = page.hasOlderRows
    ? `(Showing the newest ${page.returnedSegmentCount} user-message turns; older history omitted. Use --limit <n> (max ${THREAD_LOG_TIMELINE_SEGMENT_LIMIT_MAX}) or --all to see more.)`
    : null;
  console.log(notice === null ? text : `${text}\n\n${notice}`);
}

function printThreadStatus(
  payload: ThreadStatusPayload,
  execution: ThreadExecution,
  environmentInfo: ThreadEnvironmentInfo | null,
  pullRequest: FetchedPullRequest | null,
  cloudNote: string | null,
): void {
  const { thread } = payload;
  console.log(`Thread: @thread:${thread.id}`);
  console.log(`  Status: ${thread.status}`);
  if (cloudNote) console.log(`  Cloud: ${cloudNote}`);
  if (thread.title) {
    console.log(`  Title: ${thread.title}`);
  }
  if (thread.purpose) {
    console.log(`  Purpose: ${thread.purpose.text} (${thread.purpose.percent}% done)`);
  }
  console.log(`  Project: ${thread.projectId}`);
  if (execution) {
    console.log(`  Model: ${execution.model} (effort: ${execution.reasoningLevel})`);
  }
  if (thread.parentThreadId) {
    console.log(`  Parent: ${thread.parentThreadId}`);
  }
  if (thread.archivedAt !== null) {
    console.log(`  Archived: ${new Date(thread.archivedAt).toLocaleString()}`);
  }
  if (thread.pinnedAt !== null) {
    console.log(`  Pinned: ${new Date(thread.pinnedAt).toLocaleString()}`);
  }
  if (environmentInfo) {
    printEnvironmentInfo(environmentInfo);
    printEnvironmentPullRequest(pullRequest);
  } else if (thread.environmentId) {
    console.log(`  Environment: ${thread.environmentId}`);
    printEnvironmentPullRequest(pullRequest);
  }
  console.log(`  Created: ${new Date(thread.createdAt).toLocaleString()}`);
  console.log(`  Updated: ${new Date(thread.updatedAt).toLocaleString()}`);
}

function printEnvironmentPullRequest(
  pullRequest: FetchedPullRequest | null,
): void {
  if (!pullRequest || pullRequest.status === "skipped") {
    return;
  }

  if (pullRequest.status === "unavailable") {
    console.log("    Pull request: unavailable");
    if (pullRequest.message) {
      console.log(`      ${pullRequest.message}`);
    }
    return;
  }

  if (pullRequest.status === "none") {
    console.log("    Pull request: none");
    return;
  }

  const pr = pullRequest.pullRequest;
  if (!pr) {
    console.log("    Pull request: none");
    return;
  }
  console.log(`    Pull request: #${pr.number} ${pr.state} - ${pr.title}`);
  console.log(`    URL:          ${pr.url}`);
  console.log(`    Branch:       ${pr.headRefName} -> ${pr.baseRefName}`);
  console.log(`    Attention:    ${pr.attention}`);
  console.log(
    `    Checks:       ${pr.checks.state} (${pr.checks.passedCount} passed, ` +
      `${pr.checks.failedCount} failed, ${pr.checks.pendingCount} pending, ` +
      `${pr.checks.totalCount} total)`,
  );
  console.log(
    `    Review:       ${pr.review.state} (${pr.review.reviewRequestCount} requested)`,
  );
  console.log(`    Merge:        ${pr.mergeability.state}`);
}

function parseThreadLogLimit<TDefault extends number | null>(
  value: string | undefined,
  defaultLimit: TDefault,
): number | TDefault {
  if (value === undefined) return defaultLimit;
  if (!/^\d+$/u.test(value) || Number(value) < 1) {
    throw new Error("--limit must be a positive integer.");
  }
  return Number(value);
}

interface ThreadLogEventsPage {
  rows: ThreadEventRow[];
  hasMore: boolean;
}

interface ThreadLogEventBatch {
  pageSize: number;
  rows: ThreadEventRow[];
}

async function listThreadLogEventBatch(
  sdk: BbSdk,
  args: {
    threadId: string;
    limit: number;
    afterSeq: string | undefined;
  },
): Promise<ThreadLogEventBatch> {
  let pageSize = args.limit;
  for (;;) {
    try {
      const rows = await sdk.threads.events.list({
        threadId: args.threadId,
        limit: String(pageSize),
        ...(args.afterSeq === undefined ? {} : { afterSeq: args.afterSeq }),
      });
      return { pageSize, rows };
    } catch (error) {
      if (
        !(error instanceof BbHttpError) ||
        error.status !== 413 ||
        error.code !== "event_data_too_large" ||
        pageSize === 1
      ) {
        throw error;
      }
      pageSize = Math.max(1, Math.ceil(pageSize / 2));
    }
  }
}

function growThreadLogEventPageSize(pageSize: number): number {
  return Math.min(THREAD_EVENT_LIST_PAGE_SIZE, pageSize * 2);
}

async function listThreadLogEventsPage(
  sdk: BbSdk,
  args: { threadId: string; limit: number; afterSeq: string | undefined },
): Promise<ThreadLogEventsPage> {
  const requestedRows = args.limit + 1;
  const rows: ThreadEventRow[] = [];
  let cursor = args.afterSeq;
  let pageSize = THREAD_EVENT_LIST_PAGE_SIZE;
  while (rows.length < requestedRows) {
    const requestedPageSize = Math.min(pageSize, requestedRows - rows.length);
    const page = await listThreadLogEventBatch(sdk, {
      threadId: args.threadId,
      limit: requestedPageSize,
      afterSeq: cursor,
    });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (!last || page.rows.length < page.pageSize) {
      break;
    }
    cursor = String(last.seq);
    pageSize = growThreadLogEventPageSize(page.pageSize);
  }
  const hasMore = rows.length > args.limit;
  return { rows: hasMore ? rows.slice(0, args.limit) : rows, hasMore };
}

async function listAllThreadLogEvents(
  sdk: BbSdk,
  threadId: string,
  afterSeq: string | undefined,
): Promise<ThreadLogEventsPage> {
  const rows: ThreadEventRow[] = [];
  let cursor = afterSeq;
  let pageSize = THREAD_EVENT_LIST_PAGE_SIZE;
  for (;;) {
    const page = await listThreadLogEventBatch(sdk, {
      threadId,
      limit: pageSize,
      afterSeq: cursor,
    });
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (last === undefined || page.rows.length < page.pageSize) {
      return { rows, hasMore: false };
    }
    cursor = String(last.seq);
    pageSize = growThreadLogEventPageSize(page.pageSize);
  }
}

function resolveThreadTimelineTextFormat(
  opts: ThreadLogCommandOptions,
): ThreadTimelineTextFormat {
  if (opts.json) {
    return "json";
  }
  const normalized = (opts.format ?? "minimal").trim().toLowerCase();
  if (normalized === "json") {
    return "json";
  }
  if (normalized === "verbose") {
    return "verbose";
  }
  return "minimal";
}
