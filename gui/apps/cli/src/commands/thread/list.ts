import { Command } from "commander";
import { CALLER_PROOF_TIMED_OUT_MESSAGE } from "@cloudroom/config/caller-proof";
import { threadStatusValues } from "@cloudroom/domain";
import { RoomRequestTimeoutError } from "@cloudroom/sdk";
import { action } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import { resolveExplicitIdFlag } from "../../context-env.js";
import { getErrorMessage, joinValues, outputJson } from "../helpers.js";
import { parseStatus } from "./count.js";
import { pickFields, printJsonLines, printThreadTable } from "./list-output.js";

const TABLE_PAGE_LIMIT = 50;
const JSON_TIP_THRESHOLD = 100;
const VALID_SORTS = ["updated", "created"] as const;
const VALID_MACHINES = ["local", "cloud"] as const;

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

export function registerListCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("list")
    .description(
      `List open (unarchived) threads, most recently updated first. The table shows ${TABLE_PAGE_LIMIT}; --json prints every match`,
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
    .option("--section <id>", "Filter by thread section ID")
    .option("--unsectioned", "Show only threads outside sections")
    .option("--archived", "Show only archived threads")
    .option("--include-archived", "Include archived threads with open ones")
    .option("--include-hidden", "Include hidden threads")
    .option("--sort <order>", "Newest first by: updated or created", "updated")
    .option("--limit <count>", "Maximum threads to print")
    .option("--all", `Print every thread, not just ${TABLE_PAGE_LIMIT}`)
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
          else if (!wantJson) cap = TABLE_PAGE_LIMIT;
        }

        const fetched = await sdk.threads.list({
          ...(projectId ? { projectId } : {}),
          ...(environmentId ? { environmentId } : {}),
          ...(parentThreadId ? { parentThreadId } : {}),
          ...(opts.includeArchived ? {} : { archived: opts.archived === true }),
          ...(sectionId ? { sectionId } : {}),
          ...(opts.unsectioned ? { unsectioned: true } : {}),
          ...(opts.includeHidden ? { includeHidden: true } : {}),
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
          ...(cap !== undefined ? { limit: cap + 1 } : {}),
        });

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
        const projects = await sdk.projects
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
        const namesByProjectId = new Map(projects.map((p) => [p.id, p.name]));
        printThreadTable(rows, namesByProjectId);
        if (truncated) console.log(notice);
      }),
    );
}
