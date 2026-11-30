import { Command } from "commander";
import { threadStatusSchema, threadStatusValues } from "@cloudroom/domain";
import {
  DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS,
  ThreadWaitTimeoutError,
  ThreadWaitUnreachableError,
  type ThreadWaitTarget,
} from "@cloudroom/sdk";
import { action, CliExitError } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { resolveContextThreadId } from "../../context-env.js";
import { outputJson, requireThreadId } from "../helpers.js";
import {
  DEFAULT_THREAD_WAIT_TIMEOUT_SECONDS,
  parseThreadWaitPollIntervalMs,
  parseThreadWaitTimeoutSeconds,
  THREAD_WAIT_EXIT_CODE_INVALID_REQUEST,
  THREAD_WAIT_EXIT_CODE_TIMEOUT,
  THREAD_WAIT_EXIT_CODE_UNREACHABLE,
} from "./helpers.js";
import {
  DEFAULT_CHILDREN_WAIT_POLL_INTERVAL_MS,
  DEFAULT_CHILDREN_WAIT_TIMEOUT_SECONDS,
  shortWarning,
  waitForChildren,
} from "./wait-children.js";

interface WaitFlags {
  children?: boolean;
  event?: string;
  json?: boolean;
  pollInterval?: string;
  status?: string;
  timeout?: string;
}

function resolveParentForChildren(
  id: string | undefined,
  opts: WaitFlags,
): string {
  if (opts.status || opts.event) {
    throw new CliExitError(
      "--children cannot be combined with --status or --event.",
      THREAD_WAIT_EXIT_CODE_INVALID_REQUEST,
    );
  }
  const parentId = id ? requireThreadId(id) : resolveContextThreadId();
  if (!parentId) {
    throw new CliExitError(
      "Pass the parent thread ID: this shell has no ROOM_THREAD_ID.",
      THREAD_WAIT_EXIT_CODE_INVALID_REQUEST,
    );
  }
  return parentId;
}

function parseWaitTarget(opts: WaitFlags): ThreadWaitTarget {
  if (opts.status && opts.event) {
    throw new CliExitError(
      "Provide only one of --status or --event.",
      THREAD_WAIT_EXIT_CODE_INVALID_REQUEST,
    );
  }
  if (opts.event) {
    return { kind: "event", eventType: opts.event };
  }
  const desired = opts.status ?? "idle";
  const parsed = threadStatusSchema.safeParse(desired);
  if (!parsed.success) {
    throw new CliExitError(
      `Invalid thread status '${desired}'. Expected one of ${threadStatusValues.join(", ")}.`,
      THREAD_WAIT_EXIT_CODE_INVALID_REQUEST,
    );
  }
  return { kind: "status", status: parsed.data };
}

export function registerWaitCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("wait [id]")
    .description(
      "Wait for a thread status or event (defaults to --status idle), or with --children for all of a thread's children",
    )
    .option(
      "--children",
      `Wait until every open child of the thread (default: this one) is done, failed, or needs input, then print one line per child. Times out after ${DEFAULT_CHILDREN_WAIT_TIMEOUT_SECONDS} seconds by default: run it again to keep waiting`,
    )
    .option("--status <status>", "Wait until the thread reaches this status")
    .option(
      "--event <type>",
      "Wait until the thread log includes this event type; matches past events too, so an earlier turn's turn/completed returns at once",
    )
    .option(
      "--timeout <seconds>",
      `Timeout in seconds (default: ${DEFAULT_THREAD_WAIT_TIMEOUT_SECONDS})`,
    )
    .option(
      "--poll-interval <ms>",
      `Polling interval in milliseconds (default: ${DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS})`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string | undefined, opts: WaitFlags) => {
        const sdk = createCliRoomSdk(getUrl());
        if (opts.children) {
          const timeoutSec =
            opts.timeout !== undefined
              ? parseThreadWaitTimeoutSeconds(opts.timeout)
              : DEFAULT_CHILDREN_WAIT_TIMEOUT_SECONDS;
          const pollMs =
            opts.pollInterval !== undefined
              ? parseThreadWaitPollIntervalMs(opts.pollInterval)
              : DEFAULT_CHILDREN_WAIT_POLL_INTERVAL_MS;
          await waitForChildren({
            sdk,
            parentThreadId: resolveParentForChildren(id, opts),
            timeoutMs: timeoutSec * 1000,
            pollIntervalMs: pollMs,
            json: opts.json,
          });
          return;
        }

        const threadId = requireThreadId(id);
        const target = parseWaitTarget(opts);
        const timeoutMs = parseThreadWaitTimeoutSeconds(opts.timeout) * 1000;
        const pollIntervalMs = parseThreadWaitPollIntervalMs(opts.pollInterval);

        let waited: Awaited<ReturnType<typeof sdk.threads.wait>>;
        try {
          waited = await sdk.threads.wait({
            threadId,
            timeoutMs,
            pollIntervalMs,
            ...(target.kind === "status"
              ? { status: target.status }
              : { event: target.eventType }),
          });
        } catch (err) {
          if (err instanceof ThreadWaitTimeoutError) {
            // Append any stall warning on timeout, stripping HTML from upstream error pages (#977, #2601).
            const note = await sdk.threads
              .output({ threadId })
              .then((o) => (o.error ? shortWarning(o.error) : null))
              .catch(() => null);
            throw new CliExitError(
              note ? `${err.message}\n${note}` : err.message,
              THREAD_WAIT_EXIT_CODE_TIMEOUT,
            );
          }
          if (err instanceof ThreadWaitUnreachableError) {
            throw new CliExitError(
              err.message,
              THREAD_WAIT_EXIT_CODE_UNREACHABLE,
            );
          }
          throw err;
        }

        if (outputJson(opts, { threadId, matched: true, target })) return;
        if ("event" in waited) {
          console.log(
            `Thread ${threadId} observed event ${waited.target.eventType} at seq ${waited.event.seq}.`,
          );
          return;
        }
        console.log(
          `Thread ${threadId} reached status ${waited.target.status}.`,
        );
      }),
    );
}
