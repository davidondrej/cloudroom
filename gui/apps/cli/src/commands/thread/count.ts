import { Command } from "commander";
import {
  threadStatusSchema,
  threadStatusValues,
  type ThreadStatus,
} from "@cloudroom/domain";
import type { ThreadCountResult } from "@cloudroom/sdk";
import {
  THREAD_COUNT_ANY_PARENT,
  THREAD_COUNT_ROOT_PARENT,
  threadCountGroupBySchema,
  type ThreadCountGroupBy,
} from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { columnWidths, printBorderlessTable } from "../../table.js";
import { joinValues, outputJson } from "../helpers.js";

const DIMENSION_LABELS: Record<ThreadCountGroupBy, string> = {
  host: "Machine",
  provider: "Provider",
  project: "Project",
};

export function parseStatus(raw: string): ThreadStatus {
  const res = threadStatusSchema.safeParse(raw.trim());
  if (res.success) return res.data;
  throw new Error(
    `Invalid --status value '${raw}'. Expected ${joinValues(threadStatusValues)}.`,
  );
}

function parseDimension(raw?: string): ThreadCountGroupBy | undefined {
  if (raw === undefined) return undefined;
  const res = threadCountGroupBySchema.safeParse(raw.trim());
  if (res.success) return res.data;
  throw new Error(
    `Invalid --by value '${raw}'. Expected 'host', 'provider', or 'project'.`,
  );
}

function sortNullableKey(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
}

function renderCounts(
  res: ThreadCountResult,
  groupBy?: ThreadCountGroupBy,
): void {
  if (!groupBy || res.groups === undefined) {
    console.log(String(res.total));
    return;
  }
  if (res.groups.length === 0) {
    console.log("No threads found");
    return;
  }
  const sorted = [...res.groups].sort(
    (a, b) => b.count - a.count || sortNullableKey(a.key, b.key),
  );
  const rows = sorted.map((g) => [g.key ?? "-", String(g.count)]);
  const headers = [DIMENSION_LABELS[groupBy], "Count"];
  printBorderlessTable(
    {
      head: headers,
      colWidths: columnWidths(rows, [headers[0].length, headers[1].length]),
    },
    rows,
  );
  console.log(`Total: ${res.total}`);
}

export function registerCountCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("count")
    .description(
      "Count threads without listing them; excludes hidden threads, and archived ones unless --archived",
    )
    .option("--archived", "Count archived threads only")
    .option(
      "--status <status>",
      `Count threads in this status: ${joinValues(threadStatusValues)}`,
    )
    .option("--host <id>", "Count threads whose environment is on this machine")
    .option("--provider <id>", "Count threads running on this provider")
    .option("--project <id>", "Count threads in this project")
    .option(
      "--parent <id|none|any>",
      `Count children of this thread, '${THREAD_COUNT_ROOT_PARENT}' for threads with no parent, or '${THREAD_COUNT_ANY_PARENT}' for every child thread`,
    )
    .option("--by <dimension>", "Group the count by host, provider, or project")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          archived?: boolean;
          by?: string;
          host?: string;
          json?: boolean;
          parent?: string;
          project?: string;
          provider?: string;
          status?: string;
        }) => {
          const groupBy = parseDimension(opts.by);
          const res = await createCliRoomSdk(getUrl()).threads.count({
            ...(opts.status ? { status: parseStatus(opts.status) } : {}),
            ...(opts.host ? { hostId: opts.host } : {}),
            ...(opts.provider ? { providerId: opts.provider } : {}),
            ...(opts.project ? { projectId: opts.project } : {}),
            ...(opts.parent ? { parentThreadId: opts.parent } : {}),
            ...(groupBy ? { groupBy } : {}),
            ...(opts.archived ? { archivedOnly: true } : {}),
          });
          if (outputJson(opts, res)) return;
          renderCounts(res, groupBy);
        },
      ),
    );
}
