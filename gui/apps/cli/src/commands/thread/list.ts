import { Command } from "commander";
import { CALLER_PROOF_TIMED_OUT_MESSAGE } from "@cloudroom/config/caller-proof";
import { threadStatusValues, type ThreadListEntry } from "@cloudroom/domain";
import {
  RoomHttpError,
  RoomRequestTimeoutError,
  type RoomSdk,
} from "@cloudroom/sdk";
import { action } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import { resolveExplicitIdFlag } from "../../context-env.js";
import { cloudStartWait, getErrorMessage, joinValues, outputJson } from "../helpers.js";
import { parseStatus } from "./count.js";
import { pickFields, printJsonLines, printThreadTable } from "./list-output.js";

const TABLE_PAGE_LIMIT = 50;
const JSON_PAGE_LIMIT = 1000;
const JSON_TIP_THRESHOLD = 100;
const VALID_SORTS = ["updated", "created"] as const;
const VALID_MACHINES = ["local", "cloud"] as const;
// Each request lists at most this many threads, so a large account never waits on one request for all (#3674).
const LIST_PAGE_SIZE = 500;
const LIST_PAGE_OVERLAP = 50;

type ListQuery = NonNullable<Parameters<RoomSdk["threads"]["list"]>[0]> & {
  sort: (typeof VALID_SORTS)[number];
};

interface ListFlags {
  all?: boolean;
  archived?: boolean;
  environment?: string;
  fields?: string;
  includeArchived?: boolean;
  includeHidden?: boolean;
  json?: boolean;
  limit?: string;
  machine?: string;
  parentThread?: string;
  pinned?: boolean;
  project?: string;
  provider?: string;
  section?: string;
  sort: string;
  sourceThread?: string;
  status?: string;
  unsectioned?: boolean;
}

function parsePositiveWholeNumber(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      `Invalid --limit value '${raw}'. Expected a positive whole number.`,
    );
  }
  return n;
}

function parseEnumFlag<T extends string>(
  flag: string,
  raw: string,
  allowed: readonly T[],
): T {
  const trimmed = raw.trim();
  const match = allowed.find((item) => item === trimmed);
  if (match !== undefined) return match;
  throw new Error(
    `Invalid ${flag} value '${raw}'. Expected ${joinValues(allowed)}.`,
  );
}

/** Whether `a` comes after `b` in the server's created order: newest first, then ID descending. */
function createdAfter(a: ThreadListEntry, b: ThreadListEntry): boolean {
  return (
    a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id)
  );
}

/**
 * The pager for a server older than ID pages (#3674): pages go by creation time, which never changes, so a thread that
 * updates meanwhile can't jump over a page boundary, and a new thread only repeats a row (dropped by ID). Threads that
 * leave the list shift later pages forward: if a page no longer reaches back to the last thread seen, step back.
 */
async function listEveryThreadByOffset(
  sdk: RoomSdk,
  query: ListQuery,
): Promise<ThreadListEntry[]> {
  const byId = new Map<string, ThreadListEntry>();
  let last: ThreadListEntry | undefined;
  let offset = 0;
  for (;;) {
    const page = await sdk.threads.list({
      ...query,
      sort: "created",
      limit: LIST_PAGE_SIZE,
      offset,
    });
    const first = page[0];
    if (last && offset > 0 && (!first || createdAfter(first, last))) {
      offset = Math.max(0, offset - (LIST_PAGE_SIZE - LIST_PAGE_OVERLAP));
      continue;
    }
    for (const thread of page) byId.set(thread.id, thread);
    if (page.length < LIST_PAGE_SIZE) break;
    last = page[page.length - 1];
    offset += LIST_PAGE_SIZE - LIST_PAGE_OVERLAP;
  }
  return [...byId.values()];
}

// What a server older than ID pages answers to `sort=id`: its query validator's rejection of the sort value.
const OLD_SORT_REJECTION = 'Invalid option: expected one of "updated"|"created"';

function rejectsIdSort(err: unknown): boolean {
  return (
    err instanceof RoomHttpError &&
    err.status === 400 &&
    err.code === "invalid_request" &&
    (err.body as { message?: unknown } | null)?.message === OLD_SORT_REJECTION
  );
}

/**
 * Every matching thread, a page at a time by ID. Each page starts after the last ID seen, a primary-key seek, so the
 * whole list costs the same per thread however many there are (#4656). IDs never change, so a thread that updates or
 * leaves the list meanwhile can't shift a later page: none is skipped or repeated.
 */
async function listEveryThread(
  sdk: RoomSdk,
  query: ListQuery,
): Promise<ThreadListEntry[]> {
  let all: ThreadListEntry[] = [];
  let beforeId: string | undefined;
  for (;;) {
    const page = await sdk.threads
      .list({
        ...query,
        sort: "id",
        limit: LIST_PAGE_SIZE,
        ...(beforeId ? { beforeId } : {}),
      })
      .catch((err: unknown) => {
        if (beforeId === undefined && rejectsIdSort(err)) return null;
        throw err;
      });
    if (page === null) {
      all = await listEveryThreadByOffset(sdk, query);
      break;
    }
    all.push(...page);
    if (page.length < LIST_PAGE_SIZE) break;
    const lastId = page[page.length - 1]!.id;
    if (beforeId !== undefined && lastId >= beforeId) {
      throw new Error("Cloudroom returned thread pages out of order.");
    }
    beforeId = lastId;
  }
  // The order one request for every thread would have: the sort's time, newest first, then ID descending.
  const key = query.sort === "created" ? "createdAt" : "updatedAt";
  return all.sort(
    (a, b) => b[key] - a[key] || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

export function registerListCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("list")
    .description(
      `List open (unarchived) threads, most recently updated first. The table shows ${TABLE_PAGE_LIMIT} and --json shows ${JSON_PAGE_LIMIT} unless you pass --limit or --all`,
    )
    .option("--project <id>", "Filter by project ID (defaults to all projects)")
    .option(
      "--status <status>",
      `Filter by status: ${joinValues(threadStatusValues)}`,
    )
    .option("--provider <id>", "Filter by provider ID, such as claude-code")
    .option("--machine <target>", "Filter by where threads run: local or cloud")
    .option("--pinned", "Show only pinned threads")
    .option("--environment <id>", "Filter by environment ID")
    .option("--parent-thread <id>", "Filter by parent thread ID")
    .option(
      "--source-thread <id>",
      "Show threads forked from this thread, hidden side chats included",
    )
    .option("--section <id>", "Filter by thread section ID")
    .option("--unsectioned", "Show only threads outside sections")
    .option("--archived", "Show only archived threads")
    .option("--include-archived", "Include archived threads with open ones")
    .option("--include-hidden", "Include hidden threads")
    .option("--sort <order>", "Newest first by: updated or created", "updated")
    .option("--limit <count>", "Maximum threads to print")
    .option(
      "--all",
      `Print every thread, not just ${TABLE_PAGE_LIMIT} (${JSON_PAGE_LIMIT} for --json)`,
    )
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--fields <keys>",
      "Print only these comma-separated JSON keys, one thread per line (implies --json)",
    )
    .action(
      action(async (opts: ListFlags) => {
        const sdk = createCliRoomSdk(getUrl(), CLI_READ_TIMEOUT_MS);
        const projectId = resolveExplicitIdFlag({
          flagName: "--project flag",
          value: opts.project,
        });
        const parentThreadId = resolveExplicitIdFlag({
          flagName: "--parent-thread",
          value: opts.parentThread,
        });
        const sourceThreadId = resolveExplicitIdFlag({
          flagName: "--source-thread",
          value: opts.sourceThread,
        });
        const environmentId = resolveExplicitIdFlag({
          flagName: "--environment",
          value: opts.environment,
        });
        const sectionId = resolveExplicitIdFlag({
          flagName: "--section",
          value: opts.section,
        });

        if (opts.section && opts.unsectioned) {
          throw new Error("Cannot combine --section with --unsectioned.");
        }
        if (opts.archived && opts.includeArchived) {
          throw new Error("Cannot combine --archived with --include-archived.");
        }
        if (opts.all && opts.limit !== undefined) {
          throw new Error("Cannot combine --all with --limit.");
        }

        const wantJson = opts.json === true || opts.fields !== undefined;
        let cap: number | undefined;
        if (!opts.all) {
          if (opts.limit !== undefined) cap = parsePositiveWholeNumber(opts.limit);
          else cap = wantJson ? JSON_PAGE_LIMIT : TABLE_PAGE_LIMIT;
        }

        const query: ListQuery = {
          ...(projectId ? { projectId } : {}),
          ...(environmentId ? { environmentId } : {}),
          ...(parentThreadId ? { parentThreadId } : {}),
          ...(sourceThreadId ? { sourceThreadId } : {}),
          ...(opts.includeArchived ? {} : { archived: opts.archived === true }),
          ...(sectionId ? { sectionId } : {}),
          ...(opts.unsectioned ? { unsectioned: true } : {}),
          // Side chats are hidden forks, so a thread's forks include them (#4095).
          ...(opts.includeHidden || sourceThreadId
            ? { includeHidden: true }
            : {}),
          ...(opts.status ? { status: parseStatus(opts.status) } : {}),
          ...(opts.provider ? { providerId: opts.provider } : {}),
          ...(opts.machine
            ? {
                executionTarget: parseEnumFlag(
                  "--machine",
                  opts.machine,
                  VALID_MACHINES,
                ),
              }
            : {}),
          ...(opts.pinned ? { pinned: true } : {}),
          sort: parseEnumFlag("--sort", opts.sort, VALID_SORTS),
        };
        const fetched =
          cap === undefined
            ? await listEveryThread(sdk, query)
            : await sdk.threads.list({ ...query, limit: cap + 1 });

        const truncated = cap !== undefined && fetched.length > cap;
        const rows = truncated ? fetched.slice(0, cap) : fetched;
        const notice = `Showing the first ${cap} threads; more exist. Filter with --status, --provider, --machine, --pinned, or --project, or pass --limit <count> or --all.`;

        if (wantJson) {
          if (opts.fields !== undefined) {
            printJsonLines(pickFields(rows, opts.fields));
          } else {
            outputJson({ json: true }, rows);
            if (rows.length > JSON_TIP_THRESHOLD) {
              console.error(
                `Tip: ${rows.length} full thread records. For smaller output add --fields id,title,status, a filter (--status, --provider, --machine, --pinned, --project), or --limit <count>.`,
              );
            }
          }
          if (truncated) console.error(notice);
          return;
        }

        if (rows.length === 0) {
          console.log("No threads found");
          return;
        }

        // Preserve rows when project-name lookup is denied, while still failing on timeouts (#1688).
        const projects = sdk.projects
          .list({ includePersonal: false })
          .catch((err: unknown) => {
            if (
              err instanceof RoomRequestTimeoutError ||
              getErrorMessage(err).includes(CALLER_PROOF_TIMED_OUT_MESSAGE)
            ) {
              throw err;
            }
            return [];
          });
        const pending = rows.filter((row) =>
          row.executionTarget === "cloud" && row.archivedAt == null &&
          (row.status === "pending" || row.status === "starting"),
        );
        const waits = Promise.all(pending.map(async ({ id }) => {
          const status = await sdk.cloudroom.threadStatus(id, AbortSignal.timeout(5_000)).catch(() => null);
          const notice = cloudStartWait(status);
          return notice ? { id, notice } : null;
        }));

        const namesByProjectId = new Map((await projects).map((p) => [p.id, p.name]));
        printThreadTable(rows, namesByProjectId);
        for (const item of await waits) {
          if (item) console.log(`@thread:${item.id} ${item.notice}`);
        }
        if (truncated) console.log(notice);
      }),
    );
}
