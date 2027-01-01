import { prependOlderTimelineRows } from "@cloudroom/client-core";
import {
  cloudGitEnvironmentId,
  describeThreadInterruption,
  resolveEnvironmentMergeBaseBranch,
  type Environment,
  type SystemThreadInterruptedEventData,
  type Thread,
  type ThreadEventRow,
  type ThreadGitDiffResponse,
  type ThreadPullRequest,
  type WorkspaceStatus,
} from "@cloudroom/domain";
import {
  RoomHttpError,
  RoomRequestTimeoutError,
  type RoomSdk,
  type CloudroomThreadCredits,
} from "@cloudroom/sdk";
import {
  THREAD_EVENT_LIST_PAGE_SIZE,
  type EnvironmentDiffQuery,
  type ThreadTimelineResponse,
} from "@cloudroom/server-contract";
import {
  formatThreadTimelineText,
  type ThreadTimelineTextFormat,
} from "@cloudroom/thread-view";
import { Command } from "commander";
import { action } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import { resolveExplicitIdFlag } from "../../context-env.js";
import {
  fetchEnvironmentInfo,
  printEnvironmentInfo,
  type ThreadEnvironmentInfo,
} from "../environment-helpers.js";
import {
  getErrorMessage,
  outputJson,
  requireThreadIdOrSelf,
} from "../helpers.js";
import {
  cloudIssue,
  cloudIssueText,
  fetchLocalExecution,
  type CloudIssue,
  type ExecutionSummary,
} from "./helpers.js";
import { fetchThreadPendingTodos, printPendingTodos } from "./pending-todos.js";

const DEFAULT_JSON_EVENT_LIMIT = 100;
const MAX_TIMELINE_SEGMENTS = 100;
// Bound optional interruption (#1159), PR/detail (#2446), and 7-day Cloud Credits (#2223) lookups so `thread show` stays responsive.
const INTERRUPTION_TIMEOUT_MS = 3_000;
const PR_LOOKUP_TIMEOUT_MS = 10_000;
const DETAIL_TIMEOUT_MS = 10_000;
const CREDITS_TIMEOUT_MS = 30_000;

interface ShowFlags {
  credits?: boolean;
  diffMergeBase?: string;
  diffSha?: string;
  diffTarget?: string;
  gitDiff?: boolean;
  json?: boolean;
  pr?: boolean;
  project?: string;
  requestId?: string;
  self?: boolean;
  workStatus?: boolean;
}

interface LogFlags {
  afterSeq?: string;
  all?: boolean;
  format?: string;
  json?: boolean;
  limit?: string;
  self?: boolean;
}

interface PullRequestOutcome {
  message?: string;
  pullRequest: ThreadPullRequest | null;
  status: "available" | "none" | "unavailable" | "skipped";
}

type WorkStatusOutcome =
  | { available: true; status: WorkspaceStatus }
  | { available: false; message: string };

type GitDiffOutcome =
  | { available: true; diff: ThreadGitDiffResponse }
  | { available: false; message: string };

type CreditsOutcome =
  | ({ status: "available" } & CloudroomThreadCredits & { credits: number })
  | { status: "unavailable"; message: string };

const PR_SKIPPED: PullRequestOutcome = { status: "skipped", pullRequest: null };

async function loadExecutionInfo(
  sdk: RoomSdk,
  thread: Thread,
  signal: AbortSignal,
): Promise<{
  cloud: CloudIssue | null;
  execution: ExecutionSummary;
  executionError?: string;
}> {
  try {
    if (thread.executionTarget === "cloud") {
      const st = await sdk.cloudroom.threadStatus(thread.id, signal);
      return {
        execution: st ? { model: st.model, reasoningLevel: st.reasoning, serviceTier: st.serviceTier } : null,
        cloud: cloudIssue(st),
      };
    }
    return {
      execution: await fetchLocalExecution(sdk, thread.id, signal),
      cloud: null,
    };
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    // Say why instead of a bare null, which reads like a thread with no model (#3764).
    return {
      execution: null,
      cloud: null,
      executionError: getErrorMessage(err),
    };
  }
}

async function loadCredits(
  sdk: RoomSdk,
  threadId: string,
): Promise<CreditsOutcome> {
  try {
    const res = await sdk.cloudroom.threadCredits(
      threadId,
      AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    );
    if (res.credits === null) {
      return {
        status: "unavailable",
        message:
          "Not available yet. Check room-cli cloud status, then try again.",
      };
    }
    return { status: "available", ...res, credits: res.credits };
  } catch (err) {
    return { status: "unavailable", message: getErrorMessage(err) };
  }
}

async function loadWorkStatus(
  sdk: RoomSdk,
  environmentId: string,
  mergeBaseBranch: string,
): Promise<WorkStatusOutcome> {
  const res = await sdk.environments.status({
    environmentId,
    mergeBaseBranch,
  });
  if (res.outcome === "available") {
    return { available: true, status: res.workspace };
  }
  return {
    available: false,
    message: res.outcome === "not_applicable" ? res.message : res.failure.message,
  };
}

async function loadGitDiff(
  sdk: RoomSdk,
  environmentId: string,
  query: EnvironmentDiffQuery,
): Promise<GitDiffOutcome> {
  const res = await sdk.environments.diff({ environmentId, ...query });
  if (res.outcome === "available") {
    return { available: true, diff: res.diff };
  }
  return {
    available: false,
    message: res.outcome === "not_applicable" ? res.message : res.failure.message,
  };
}

async function loadPullRequest(
  sdk: RoomSdk,
  environmentId: string,
): Promise<PullRequestOutcome> {
  try {
    const res = await sdk.environments.pullRequest({
      environmentId,
      signal: AbortSignal.timeout(PR_LOOKUP_TIMEOUT_MS),
    });
    if (res.outcome === "available") {
      return { status: "available", pullRequest: res.pullRequest };
    }
    if (res.outcome === "unavailable") {
      return { status: "unavailable", pullRequest: null, message: res.message };
    }
    return { status: "none", pullRequest: null };
  } catch (err) {
    if (err instanceof RoomRequestTimeoutError) throw err;
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      status: "unavailable",
      pullRequest: null,
      message: isTimeout
        ? `No answer within ${PR_LOOKUP_TIMEOUT_MS / 1000} seconds; --no-pr skips the lookup.`
        : getErrorMessage(err),
    };
  }
}

function buildDiffQuery(
  opts: ShowFlags,
  getMergeBase: (override?: string) => Promise<string>,
): Promise<EnvironmentDiffQuery> {
  const target = (opts.diffTarget ?? "all").trim();
  if (target === "uncommitted") {
    return Promise.resolve({ target: "uncommitted" });
  }
  if (target === "branch_committed" || target === "all") {
    return getMergeBase(opts.diffMergeBase).then((mergeBaseBranch) => ({
      target,
      mergeBaseBranch,
    }));
  }
  if (target === "commit") {
    if (!opts.diffSha) {
      throw new Error(
        "--diff-sha is required when --diff-target commit is used",
      );
    }
    return Promise.resolve({ target: "commit", sha: opts.diffSha });
  }
  throw new Error(
    "Unsupported --diff-target. Use uncommitted, branch_committed, all, or commit.",
  );
}

function renderPullRequest(prState: PullRequestOutcome | null): void {
  if (!prState || prState.status === "skipped") return;
  if (prState.status === "unavailable") {
    console.log("    Pull request: unavailable");
    if (prState.message) console.log(`      ${prState.message}`);
    return;
  }
  if (prState.status === "none" || !prState.pullRequest) {
    console.log("    Pull request: none");
    return;
  }
  const pr = prState.pullRequest;
  console.log(`    Pull request: #${pr.number} ${pr.state} - ${pr.title}`);
  console.log(`    URL:          ${pr.url}`);
  console.log(`    Branch:       ${pr.headRefName} -> ${pr.baseRefName}`);
  console.log(`    Attention:    ${pr.attention}`);
  console.log(
    `    Checks:       ${pr.checks.state} (${pr.checks.passedCount} passed, ${pr.checks.failedCount} failed, ${pr.checks.pendingCount} pending, ${pr.checks.totalCount} total)`,
  );
  console.log(
    `    Review:       ${pr.review.state} (${pr.review.reviewRequestCount} requested)`,
  );
  console.log(`    Merge:        ${pr.mergeability.state}`);
}

function renderThreadHeader(
  thread: Thread,
  execution: ExecutionSummary,
  executionError: string | undefined,
  envInfo: ThreadEnvironmentInfo | null,
  prState: PullRequestOutcome | null,
  cloudNote: string | null,
): void {
  console.log(`Thread: @thread:${thread.id}`);
  console.log(`  Status: ${thread.status}`);
  if (cloudNote) console.log(`  Cloud: ${cloudNote}`);
  if (thread.title) console.log(`  Title: ${thread.title}`);
  if (thread.purpose) {
    console.log(
      `  Purpose: ${thread.purpose.text} (${thread.purpose.percent}% done)`,
    );
  }
  console.log(`  Project: ${thread.projectId}`);
  if (execution) {
    console.log(
      `  Model: ${execution.model} (effort: ${execution.reasoningLevel}, speed: ${execution.serviceTier ?? "default"})`,
    );
    if (execution.permissionMode) {
      console.log(`  Permission mode: ${execution.permissionMode}`);
    }
  } else if (executionError) {
    console.log(`  Model: unavailable (${executionError})`);
  }
  if (thread.parentThreadId) console.log(`  Parent: ${thread.parentThreadId}`);
  if (thread.archivedAt !== null) {
    console.log(`  Archived: ${new Date(thread.archivedAt).toLocaleString()}`);
  }
  if (thread.pinnedAt !== null) {
    console.log(`  Pinned: ${new Date(thread.pinnedAt).toLocaleString()}`);
  }
  if (envInfo) {
    printEnvironmentInfo(envInfo);
    renderPullRequest(prState);
  } else if (thread.environmentId) {
    console.log(`  Environment: ${thread.environmentId}`);
    renderPullRequest(prState);
  }
  console.log(`  Created: ${new Date(thread.createdAt).toLocaleString()}`);
  console.log(`  Updated: ${new Date(thread.updatedAt).toLocaleString()}`);
  if (thread.lastActivityAt != null) {
    console.log(
      `  Last activity: ${new Date(thread.lastActivityAt).toLocaleString()}`,
    );
  }
}

function renderWorkStatus(ws: WorkStatusOutcome): void {
  console.log("");
  if (!ws.available) {
    console.log(`Work status: ${ws.message}`);
    return;
  }
  const s = ws.status;
  console.log("Work status:");
  console.log(`  State:    ${s.workingTree.state}`);
  if (s.branch.currentBranch) console.log(`  Branch:   ${s.branch.currentBranch}`);
  console.log(`  Changed files: ${s.workingTree.files.length}`);
  if (s.workingTree.lineStatsComplete) {
    console.log(`  Insertions:    +${s.workingTree.insertions}`);
    console.log(`  Deletions:     -${s.workingTree.deletions}`);
  } else {
    console.log("  Line stats: unavailable for untracked files");
  }
  if (s.mergeBase) {
    console.log(`  Merge base:   ${s.mergeBase.mergeBaseBranch}`);
    console.log(
      `  Ahead: ${s.mergeBase.aheadCount}  Behind: ${s.mergeBase.behindCount}`,
    );
  }
}

function renderGitDiff(diffOutcome: GitDiffOutcome): void {
  console.log("");
  if (!diffOutcome.available) {
    console.log(`Git diff: ${diffOutcome.message}`);
    return;
  }
  const d = diffOutcome.diff;
  console.log("Git diff:");
  if (d.files.trim()) console.log(`  Files:\n${d.files.trimEnd()}`);
  if (d.shortstat.trim()) console.log(`  Summary: ${d.shortstat.trim()}`);
  if (d.diff) {
    console.log("");
    console.log(d.diff);
  }
  if (d.truncated) console.log("  (diff truncated)");
}

function parseLogLimit<D extends number | null>(
  raw: string | undefined,
  fallback: D,
): number | D {
  if (raw === undefined) return fallback;
  const n = /^\d+$/u.test(raw) ? Number(raw) : 0;
  if (n < 1) throw new Error("--limit must be a positive integer.");
  return n;
}

function resolveLogFormat(opts: LogFlags): ThreadTimelineTextFormat {
  if (opts.json) return "json";
  const fmt = (opts.format ?? "minimal").trim().toLowerCase();
  if (fmt === "json" || fmt === "verbose") return fmt;
  return "minimal";
}

/** A spawn's request ID, looked up without spawning, so a lost spawn answer can be checked before another provider is
 *  tried (#3556). */
async function showRequestLookup(
  sdk: RoomSdk,
  id: string | undefined,
  opts: ShowFlags & { requestId: string },
): Promise<void> {
  if (id !== undefined || opts.self) {
    throw new Error("Cannot combine --request-id with a thread ID or --self.");
  }
  const projectId = resolveExplicitIdFlag({
    flagName: "--project flag",
    value: opts.project,
  });
  if (!projectId) throw new Error("--request-id requires --project <id>.");
  const { requestId } = opts;
  const found = await sdk.threads.experimental_findByRequestId({
    projectId,
    requestId,
  });
  if (outputJson(opts, { requestId, projectId, ...found })) return;
  if (found.state === "created") {
    console.log(
      `Request ID ${requestId} made thread @thread:${found.threadId} (${found.thread?.status}). Details: room-cli thread show ${found.threadId}`,
    );
  } else if (found.state === "creating") {
    console.log(
      `Cloudroom is still creating the thread for request ID ${requestId}${found.threadId ? ` (${found.threadId})` : ""}. Check again in a few seconds.`,
    );
  } else if (found.state === "deleted") {
    console.log(
      `Request ID ${requestId} made thread ${found.threadId}, which was deleted. A spawn with this request ID is refused; give the next one a new ID.`,
    );
  } else {
    console.log(
      `Request ID ${requestId} made no thread in project ${projectId}, and Cloudroom is not making one.`,
    );
  }
}

async function fetchEventChunk(
  sdk: RoomSdk,
  threadId: string,
  limit: number,
  afterSeq: string | undefined,
): Promise<{ pageSize: number; rows: ThreadEventRow[] }> {
  let size = limit;
  while (true) {
    try {
      const rows = await sdk.threads.events.list({
        threadId,
        limit: String(size),
        ...(afterSeq !== undefined ? { afterSeq } : {}),
      });
      return { pageSize: size, rows };
    } catch (err) {
      const tooLarge =
        err instanceof RoomHttpError &&
        err.status === 413 &&
        err.code === "event_data_too_large";
      if (!tooLarge || size === 1) throw err;
      size = Math.max(1, Math.ceil(size / 2));
    }
  }
}

async function fetchEvents(
  sdk: RoomSdk,
  threadId: string,
  limit: number | null,
  afterSeq: string | undefined,
): Promise<{ hasMore: boolean; rows: ThreadEventRow[] }> {
  const rows: ThreadEventRow[] = [];
  let cursor = afterSeq;
  let batchSize = THREAD_EVENT_LIST_PAGE_SIZE;
  const target = limit !== null ? limit + 1 : null;

  while (target === null || rows.length < target) {
    const reqSize =
      target !== null ? Math.min(batchSize, target - rows.length) : batchSize;
    const chunk = await fetchEventChunk(sdk, threadId, reqSize, cursor);
    rows.push(...chunk.rows);
    const tail = chunk.rows.at(-1);
    if (!tail || chunk.rows.length < chunk.pageSize) {
      break;
    }
    cursor = String(tail.seq);
    batchSize = Math.min(THREAD_EVENT_LIST_PAGE_SIZE, chunk.pageSize * 2);
  }

  if (limit === null) return { rows, hasMore: false };
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export function registerShowCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("show [id]")
    .description("Show thread details and pull request status")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--request-id <id>",
      "Instead of a thread ID: say whether a spawn with this request ID made a thread, without spawning (needs --project)",
    )
    .option("--project <id>", "Project of the --request-id spawn")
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
      action(async (id: string | undefined, opts: ShowFlags) => {
        if (opts.requestId !== undefined) {
          return showRequestLookup(
            createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS),
            id,
            { ...opts, requestId: opts.requestId },
          );
        }
        if (opts.project !== undefined) {
          throw new Error("--project is only used with --request-id.");
        }
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
        const thread = await sdk.threads.get({ threadId });

        let cachedEnv: Environment | null | undefined;
        const getEnv = async (signal?: AbortSignal): Promise<Environment | null> => {
          if (!thread.environmentId) return null;
          if (cachedEnv === undefined) {
            cachedEnv = await sdk.environments.get({
              environmentId: thread.environmentId,
              signal,
            });
          }
          return cachedEnv;
        };

        // A Cloud thread's Git answers under an ID made from its own, and it compares with its default branch.
        const cloudGitId =
          thread.executionTarget === "cloud"
            ? cloudGitEnvironmentId(threadId)
            : null;
        const cloudBase = async (environmentId: string): Promise<string> => {
          const res = await sdk.environments.status({ environmentId });
          return res.outcome === "available"
            ? res.workspace.branch.defaultBranch
            : "main";
        };

        const resolveMergeBase = async (override?: string): Promise<string> => {
          const branch =
            override ??
            (cloudGitId
              ? await cloudBase(cloudGitId)
              : resolveEnvironmentMergeBaseBranch(await getEnv()));
          if (!branch) {
            throw new Error(
              "Thread environment does not have a merge base branch",
            );
          }
          return branch;
        };

        let workStatus: WorkStatusOutcome | undefined;
        if (opts.workStatus && thread.environmentId) {
          workStatus = await loadWorkStatus(
            sdk,
            thread.environmentId,
            await resolveMergeBase(),
          );
        }

        let gitDiff: GitDiffOutcome | undefined;
        const gitId = cloudGitId ?? thread.environmentId;
        if (opts.gitDiff && gitId) {
          const query = await buildDiffQuery(opts, resolveMergeBase);
          gitDiff = await loadGitDiff(sdk, gitId, query);
        }

        const envId = thread.environmentId;
        const detail = AbortSignal.timeout(DETAIL_TIMEOUT_MS);
        const [
          prOutcome,
          envInfo,
          pendingTodos,
          execInfo,
          output,
          credits,
          jsonEnv,
        ] = await Promise.all([
          !envId
            ? null
            : opts.pr === false
              ? PR_SKIPPED
              : loadPullRequest(sdk, envId),
          envId && !opts.json
            ? fetchEnvironmentInfo({ environmentId: envId, sdk, signal: detail })
            : null,
          fetchThreadPendingTodos({ sdk, threadId, signal: detail }),
          loadExecutionInfo(sdk, thread, detail),
          // Optional error (#2446), active stall warning (#977), or idle interruption (#1159).
          thread.status === "error" ||
          thread.status === "active" ||
          thread.status === "idle"
            ? sdk.threads
                .output({
                  threadId,
                  signal:
                    thread.status === "idle"
                      ? AbortSignal.timeout(INTERRUPTION_TIMEOUT_MS)
                      : detail,
                })
                .catch(() => null)
            : null,
          opts.credits ? loadCredits(sdk, threadId) : null,
          opts.json
            ? getEnv(detail).catch((err: unknown) => {
                if (err instanceof RoomRequestTimeoutError) throw err;
                return null;
              })
            : null,
        ]);

        const lastError =
          thread.status === "idle" ? null : (output?.error ?? null);
        const lastInterruption: SystemThreadInterruptedEventData | null =
          thread.status === "active" ? null : (output?.interruption ?? null);

        if (opts.json) {
          const payload: Record<string, unknown> = {
            thread,
            execution: execInfo.execution,
            ...(execInfo.executionError
              ? { executionError: execInfo.executionError }
              : {}),
            ...(execInfo.cloud ? { cloud: execInfo.cloud } : {}),
            environment: jsonEnv
              ? {
                  ...jsonEnv,
                  pullRequest: prOutcome ?? {
                    status: "unavailable",
                    pullRequest: null,
                    message: "Pull request lookup was not run.",
                  },
                }
              : null,
            pendingTodos,
            ...(thread.status === "error" || lastError ? { lastError } : {}),
            ...(lastInterruption ? { lastInterruption } : {}),
            ...(credits ? { credits } : {}),
          };
          if (workStatus !== undefined) {
            payload.workStatus = workStatus.available ? workStatus.status : null;
          }
          if (gitDiff !== undefined) {
            payload.gitDiff = gitDiff.available ? gitDiff.diff : null;
          }
          outputJson(opts, payload);
          return;
        }

        // Suppress duplicate Cloud error text when an errored thread already prints its own lastError (#2513).
        const effectiveCloud =
          execInfo.cloud && thread.status === "error" && lastError
            ? { ...execInfo.cloud, error: null }
            : execInfo.cloud;
        renderThreadHeader(
          thread,
          execInfo.execution,
          execInfo.executionError,
          envInfo,
          prOutcome,
          cloudIssueText(effectiveCloud),
        );

        if (credits?.status === "unavailable") {
          console.log(`  Cloud Credits: unavailable (${credits.message})`);
        } else if (credits) {
          console.log(
            `  Cloud Credits: ${credits.credits} in the last 7 days${credits.pending ? " (breakdown not ready yet)" : ""}`,
          );
          for (const r of credits.rows) {
            console.log(`    ${String(r.credits).padStart(6)}  ${r.name}`);
          }
        }

        // Active threads may carry a stall/delivery warning in output.error (#977).
        if (lastError) {
          console.log(
            `  ${thread.status === "error" ? "Error" : "Warning"}: ${lastError}`,
          );
        }
        if (lastInterruption) {
          console.log(
            `  Interrupted: ${describeThreadInterruption(lastInterruption)}`,
          );
        }

        printPendingTodos(pendingTodos);
        if (workStatus) renderWorkStatus(workStatus);
        if (gitDiff) renderGitDiff(gitDiff);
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
      `Maximum entries to print: events for json (oldest first, default ${DEFAULT_JSON_EVENT_LIMIT}); user-message turns for minimal/verbose (newest first, default 20, max ${MAX_TIMELINE_SEGMENTS})`,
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
      action(async (id: string | undefined, opts: LogFlags) => {
        const threadId = requireThreadIdOrSelf(id, opts);
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS, "room-cli");
        const fmt = resolveLogFormat(opts);

        if (opts.all && opts.limit !== undefined) {
          throw new Error("--all cannot be combined with --limit");
        }
        if (fmt !== "json" && opts.afterSeq !== undefined) {
          throw new Error("--after-seq is only supported with --format json");
        }

        if (fmt === "json") {
          const page = await fetchEvents(
            sdk,
            threadId,
            opts.all ? null : parseLogLimit(opts.limit, DEFAULT_JSON_EVENT_LIMIT),
            opts.afterSeq,
          );
          console.log(JSON.stringify(page.rows, null, 2));
          if (page.hasMore) {
            const lastSeq = page.rows.at(-1)?.seq;
            const afterNote =
              opts.afterSeq === undefined ? "" : ` after seq ${opts.afterSeq}`;
            console.error(
              `Showing the oldest ${page.rows.length} events${afterNote}; more exist. Use --after-seq ${lastSeq} for the next page or --all for the whole thread.`,
            );
          }
          return;
        }

        const segLimit = opts.all
          ? MAX_TIMELINE_SEGMENTS
          : parseLogLimit(opts.limit, null);
        if (segLimit !== null && segLimit > MAX_TIMELINE_SEGMENTS) {
          throw new Error(
            `--limit must be at most ${MAX_TIMELINE_SEGMENTS} for minimal/verbose formats; use --all for the whole thread.`,
          );
        }

        const baseQuery = {
          threadId,
          ...(fmt === "verbose" ? { includeNestedRows: "true" as const } : {}),
          ...(segLimit !== null ? { segmentLimit: String(segLimit) } : {}),
        };
        const firstPage: ThreadTimelineResponse =
          await sdk.threads.timeline(baseQuery);
        let rows = firstPage.rows;
        let pageInfo = firstPage.timelinePage;

        while (opts.all && pageInfo.hasOlderRows && pageInfo.olderCursor) {
          const older: ThreadTimelineResponse = await sdk.threads.timeline({
            ...baseQuery,
            beforeAnchorSeq: String(pageInfo.olderCursor.anchorSeq),
            beforeAnchorId: pageInfo.olderCursor.anchorId,
          });
          rows = prependOlderTimelineRows({
            olderRows: older.rows,
            loadedRows: rows,
          });
          pageInfo = older.timelinePage;
        }

        const rendered = formatThreadTimelineText(rows, {
          verbose: fmt === "verbose",
          color: process.stdout.isTTY === true && !process.env.NO_COLOR,
        });
        if (pageInfo.hasOlderRows) {
          console.log(
            `${rendered}\n\n(Showing the newest ${pageInfo.returnedSegmentCount} user-message turns; older history omitted. Use --limit <n> (max ${MAX_TIMELINE_SEGMENTS}) or --all to see more.)`,
          );
          return;
        }
        console.log(rendered);
      }),
    );

  parent
    .command("output [id]")
    .description(
      "Get a thread's latest output (marked while the thread is busy)",
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: { json?: boolean; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const res = await createCliRoomSdk(
            getUrl(),
            CLI_READ_TIMEOUT_MS,
            "room-cli",
          ).threads.output({ threadId });
          if (outputJson(opts, res)) return;
          console.log(res.output || "(no output)");
          if (res.output && res.outputInProgress) {
            console.log("\n(The thread is still busy: this may be progress, not the final answer.)");
          }
          if (res.partialOutput) {
            console.log(
              `\n(Still writing a newer message:)\n${res.partialOutput}`,
            );
          }
        },
      ),
    );
}
