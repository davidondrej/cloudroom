import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { CALLER_PROOF_REQUIRED_CODE } from "@cloudroom/config/caller-proof";
import {
  threadVisibilitySchema,
  type PermissionMode,
  type QueuedMessageWaitingOn,
  type ReasoningLevel,
  type ServiceTier,
  type ThreadVisibility,
} from "@cloudroom/domain";
import {
  RoomHttpError,
  type ThreadRetryResult,
  type ThreadSendResult,
} from "@cloudroom/sdk";
import {
  RoomRequestTimeoutError,
  DEFAULT_ROOM_REQUEST_TIMEOUT_MS,
} from "@cloudroom/sdk/node";
import { action } from "../../action.js";
import { CLI_READ_TIMEOUT_MS, createCliRoomSdk } from "../../client.js";
import {
  resolveContextThreadId,
  resolveExplicitIdFlag,
} from "../../context-env.js";
import {
  collectOption,
  confirmDestructiveAction,
  getErrorMessage,
  outputJson,
  parseReasoningLevel,
  prependErrorContext,
  readTextFileOrStdin,
  requireThreadIdOrSelf,
} from "../helpers.js";
import { archiveMany } from "./archive-many.js";
import { registerTeleportSubcommand } from "../cloudroom.js";
import {
  buildPromptInputs,
  parsePermissionMode,
  parseServiceTier,
  PERMISSION_MODE_HELP,
  PLAN_HELP,
  requirePromptContent,
  uploadClientAttachmentInputs,
} from "./helpers.js";
import { parseSendAt, SEND_AT_HELP } from "./send-time.js";

const DEFAULT_COMPACT_FOLLOWUP =
  "Keep going with your task. If it's done, say what we should do next.";

const PRE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

type DeliveryMode = "auto" | "queue" | "steer";
type PostMessageResult = ThreadSendResult & { mode: DeliveryMode };

class SendUnconfirmedError extends Error {
  constructor(
    message: string,
    readonly requestId: string | undefined,
  ) {
    super(message);
  }
}

export function resolveSenderThreadId(
  targetThreadId: string,
): string | undefined {
  const caller = resolveContextThreadId();
  return caller && caller !== targetThreadId ? caller : undefined;
}

function parseDeliveryMode(raw?: string): DeliveryMode | undefined {
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === "steer" || val === "steer-if-active") return "steer";
  if (val === "queue" || val === "queue-if-active") return "queue";
  if (val === "auto") return "auto";
  throw new Error(
    `Invalid message mode '${raw}'. Expected 'queue', 'steer', or 'auto'.`,
  );
}

function failedBeforeConnecting(err: unknown): boolean {
  let cursor = err;
  while (cursor instanceof Error) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === "string" && PRE_CONNECT_CODES.has(code)) return true;
    cursor = cursor.cause;
  }
  return false;
}

async function classifySendFailure(
  threadId: string,
  err: unknown,
  lookupRetryId: () => Promise<string | undefined>,
): Promise<unknown> {
  const clearlyNotSent =
    err instanceof RoomHttpError
      ? err.code === CALLER_PROOF_REQUIRED_CODE
      : failedBeforeConnecting(err);
  if (clearlyNotSent) {
    return new Error(
      `The message was not sent; sending it again is safe. ${getErrorMessage(err)}`,
    );
  }
  if (err instanceof RoomHttpError && err.status < 500) {
    // Surface server errorId on 4xx replies so users can match the failure in app logs (#2755).
    const errId = (err.body as { errorId?: unknown } | null)?.errorId;
    if (typeof errId === "string") {
      err.message += ` (error ID ${errId}, in the Cloudroom app's log)`;
    }
    return err;
  }

  const reqId = await lookupRetryId();
  const resendTip = reqId
    ? ` To resend it, run \`room-cli thread tell ${threadId}\` with the same message, options, and \`--request-id ${reqId}\`; Cloudroom won't add it twice.`
    : "";
  // Include server errorId on 5xx unconfirmed sends (#1341) and warn about server-side lag after timeouts (#1832).
  const errId =
    err instanceof RoomHttpError
      ? (err.body as { errorId?: unknown } | null)?.errorId
      : undefined;
  const timedOut = err instanceof RoomRequestTimeoutError;
  const detail = timedOut
    ? `no answer within ${DEFAULT_ROOM_REQUEST_TIMEOUT_MS / 1000} seconds; it may be busy`
    : `${getErrorMessage(err)}${typeof errId === "string" ? `, error ID ${errId}` : ""}`;
  const lagTip = timedOut
    ? " The server may still be handling it, so an empty log and queue don't prove it wasn't sent: wait a minute and check again before resending."
    : "";
  return new SendUnconfirmedError(
    `Cloudroom did not confirm the message, so it may already have been sent (${detail}). Check \`room-cli thread log ${threadId}\` and \`room-cli thread queue list ${threadId}\` before sending it again.${lagTip}${resendTip}`,
    reqId,
  );
}

export async function postThreadMessage(args: {
  files?: readonly string[];
  getUrl: () => string;
  images?: readonly string[];
  message: string;
  mode?: DeliveryMode;
  model?: string;
  permissionMode?: PermissionMode;
  plan?: boolean;
  reasoningLevel?: ReasoningLevel;
  requestId?: string;
  sendAt?: number;
  senderThreadId?: string;
  serviceTier?: ServiceTier;
  threadId: string;
}): Promise<PostMessageResult> {
  requirePromptContent(args);
  const url = args.getUrl();
  const sdk = createCliRoomSdk(url, DEFAULT_ROOM_REQUEST_TIMEOUT_MS);

  const thread =
    args.mode === undefined || args.requestId !== undefined
      ? await (args.requestId !== undefined
          ? createCliRoomSdk(url, CLI_READ_TIMEOUT_MS)
          : sdk
        ).threads.get({ threadId: args.threadId })
      : undefined;

  if (args.requestId !== undefined && thread?.executionTarget !== "cloud") {
    throw new Error(
      `--request-id works only for Cloud threads. Check \`room-cli thread log ${args.threadId}\` and \`room-cli thread queue list ${args.threadId}\` before sending again.`,
    );
  }

  const requestId = args.requestId ?? randomUUID();
  const mode: DeliveryMode =
    args.mode ?? (thread?.executionTarget === "cloud" ? "queue" : "steer");
  const input = await uploadClientAttachmentInputs({
    input: buildPromptInputs({
      message: args.message,
      plan: args.plan,
      files: args.files,
      images: args.images,
    }),
    resolveProjectId: async () =>
      (thread ?? (await sdk.threads.get({ threadId: args.threadId })))
        .projectId,
    sdk: createCliRoomSdk(url),
  });

  const apiMode =
    mode === "steer"
      ? "steer-if-active"
      : mode === "auto"
        ? "auto"
        : "queue-if-active";

  const res = await sdk.threads
    .send({
      threadId: args.threadId,
      requestId,
      input,
      mode: apiMode,
      ...(args.model ? { model: args.model } : {}),
      ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
      ...(args.reasoningLevel ? { reasoningLevel: args.reasoningLevel } : {}),
      ...(args.serviceTier ? { serviceTier: args.serviceTier } : {}),
      ...(args.senderThreadId ? { senderThreadId: args.senderThreadId } : {}),
      ...(args.sendAt !== undefined ? { sendAt: args.sendAt } : {}),
    })
    .catch(async (err: unknown) => {
      if (
        args.requestId !== undefined &&
        err instanceof RoomHttpError &&
        err.code === "request_conflict"
      ) {
        throw new Error(
          `Request ID ${args.requestId} was already used, so this message was not added again. If you are resending an unconfirmed message, it is already saved: check \`room-cli thread show ${args.threadId}\` and don't send it again.`,
        );
      }
      throw await classifySendFailure(args.threadId, err, async () => {
        const target =
          thread ??
          (await createCliRoomSdk(url, 5_000)
            .threads.get({ threadId: args.threadId })
            .catch(() => null));
        return target?.executionTarget === "cloud" ? requestId : undefined;
      });
    });

  return { ...res, mode };
}

export function describeQueueWait(row: {
  failureReason?: string | null;
  hardQueue?: boolean;
  pausedByStop?: boolean;
  sendAt: number | null;
  waitingOn: QueuedMessageWaitingOn | null;
}): string {
  if (typeof row.failureReason === "string") {
    return `failed, \`queue send\` retries: ${row.failureReason}`;
  }
  if (row.pausedByStop === true) {
    return "paused by Stop; a new message or `queue send` releases it";
  }
  const wait = row.waitingOn ?? { kind: "thread-busy" as const };
  if (row.hardQueue === true && wait.kind === "thread-busy") {
    return "hard queue: waiting for the thread and its child threads";
  }
  switch (wait.kind) {
    case "time":
      return row.sendAt === null
        ? "scheduled"
        : `scheduled for ${new Date(row.sendAt).toLocaleString()}`;
    case "thread-busy":
      return "waiting for the current turn to finish";
    case "stopping":
      return "sending once the thread finishes stopping";
    case "provisioning":
      return "waiting for the workspace";
    case "host-offline":
      return `waiting for ${wait.hostName} to reconnect`;
    case "interaction":
      return "waiting for a pending interaction";
    case "repeated-message":
      return "held: this exact message already ran 5 times in a row; a person must send or delete it";
    case "plugin":
      return `${wait.pluginId}: ${wait.reason}`;
  }
}

export function describeThreadTellOutcome(
  threadId: string,
  res: PostMessageResult,
): string {
  if (res.delivery === "queued") {
    const qm = res.queuedMessage;
    if (qm.pausedByStop) {
      return `Thread ${threadId} was stopped by the user; message ${qm.id} waits until the user messages that thread. Do not resend it or \`queue send\` it.`;
    }
    const prefix = `Thread ${threadId} message queued (${describeQueueWait(qm)})`;
    const sendCmd = `\`room-cli thread queue send ${threadId} ${qm.id}\``;
    // Tailor queue hints so callers don't bypass scheduled send times (#999) or miss pending interactions (#1400).
    if (qm.waitingOn?.kind === "interaction") {
      return `${prefix}; it dispatches once that is resolved. \`room-cli thread interactions list ${threadId}\` shows it, and \`show\` prints how to answer.`;
    }
    if (qm.waitingOn?.kind === "time") {
      return `${prefix}; it dispatches at that time on its own. Do not run ${sendCmd}: it sends the message now.`;
    }
    if (qm.waitingOn?.kind === "repeated-message") {
      return `${prefix}. Leave it for a person to send or delete: don't resend it or run ${sendCmd}.`;
    }
    // An agent that ran `queue send` as the drain sent it saw "not found", then resent it (#2755).
    return `${prefix}; it dispatches on its own when that clears, so don't resend it. Run ${sendCmd} only if \`room-cli thread queue list ${threadId}\` shows it paused by Stop.`;
  }
  // Clarify that delivery succeeded at the server, not yet confirmed by the agent runtime (#1536).
  return `Thread ${threadId} message sent; the agent has not confirmed it yet. Don't resend it: a sleeping sandbox can take a minute to wake. If it fails, \`room-cli thread show ${threadId}\` shows status error and why.`;
}

function formatRetrySummary(threadId: string, res: ThreadRetryResult): string {
  const label = `turn ${res.turnRequestId} (attempt ${res.attempt})`;
  if (res.delivery === "queued") {
    return `Thread ${threadId} retry of ${label} queued (${describeQueueWait(res)}); it dispatches when that clears`;
  }
  return `Thread ${threadId} retrying ${label}`;
}

async function lookupCallerParentId(getUrl: () => string): Promise<string> {
  const selfId = resolveContextThreadId();
  if (!selfId) {
    throw new Error(
      "--parent needs ROOM_THREAD_ID: run it inside a Cloudroom thread, or pass a thread ID.",
    );
  }
  const self = await createCliRoomSdk(
    getUrl(),
    CLI_READ_TIMEOUT_MS,
  ).threads.get({ threadId: selfId });
  if (!self.parentThreadId) {
    throw new Error(
      `Thread ${selfId} has no parent that \`thread tell --parent\` can reach.`,
    );
  }
  return self.parentThreadId;
}

export function registerActionsCommands(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("update [id]")
    .description("Update a thread")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .option("--title <title>", "Set the thread title")
    .option("--parent-thread <id>", "Set the parent thread id")
    .option("--clear-parent-thread", "Clear the parent thread id")
    .option("--section <id>", "Move the thread into a section")
    .option("--clear-section", "Remove the thread from its section")
    .option(
      "--provider <id>",
      "Switch the thread to another agent harness in place; needs --model. The next turn gets the conversation so far",
    )
    .option(
      "--model <model>",
      "Set the model for the thread's next turn. In Cloud, or with --provider, this switches the thread in place",
    )
    .option(
      "--reasoning-level <level>",
      "Set the sticky reasoning level applied on the thread's next turn: low, medium, high, xhigh, max, ultra, persistent (model-dependent)",
    )
    .option("--service-tier <tier>", "Set the thread's speed: fast or default")
    .option("--visibility <visibility>", "Thread visibility: visible or hidden")
    .option(
      "--resend",
      "With --provider: the new agent continues the conversation right away, e.g. after a plan limit",
    )
    .action(
      action(
        async (
          id: string | undefined,
          opts: {
            clearParentThread?: boolean;
            clearSection?: boolean;
            json?: boolean;
            model?: string;
            parentThread?: string;
            provider?: string;
            reasoningLevel?: string;
            resend?: boolean;
            section?: string;
            self?: boolean;
            serviceTier?: string;
            title?: string;
            visibility?: string;
          },
        ) => {
          if (opts.parentThread && opts.clearParentThread) {
            throw new Error(
              "Cannot combine --parent-thread with --clear-parent-thread.",
            );
          }
          if (opts.section && opts.clearSection) {
            throw new Error("Cannot combine --section with --clear-section.");
          }
          const reasoningLevel = parseReasoningLevel(opts.reasoningLevel);
          const serviceTier = parseServiceTier(opts.serviceTier);
          const visibility: ThreadVisibility | undefined =
            opts.visibility !== undefined
              ? threadVisibilitySchema.parse(opts.visibility)
              : undefined;
          if (opts.provider && !opts.model) {
            throw new Error("--provider needs --model.");
          }
          if (opts.resend && !opts.provider) {
            throw new Error("--resend needs --provider.");
          }
          if (
            !opts.parentThread &&
            !opts.clearParentThread &&
            !opts.section &&
            !opts.clearSection &&
            !opts.title &&
            !opts.model &&
            !reasoningLevel &&
            !serviceTier &&
            !visibility
          ) {
            throw new Error(
              "No changes requested. Provide --title, --parent-thread, --clear-parent-thread, --section, --clear-section, --model, --reasoning-level, --service-tier, or --visibility.",
            );
          }

          const threadId = requireThreadIdOrSelf(id, opts);
          const parentThreadId = resolveExplicitIdFlag({
            flagName: "--parent-thread",
            value: opts.parentThread,
          });
          const sectionId = opts.section
            ? resolveExplicitIdFlag({
                flagName: "--section",
                value: opts.section,
              })
            : undefined;

          const updated = await createCliRoomSdk(getUrl()).threads.update({
            threadId,
            ...(opts.title ? { title: opts.title } : {}),
            ...(parentThreadId
              ? { parentThreadId }
              : opts.clearParentThread
                ? { parentThreadId: null }
                : {}),
            ...(sectionId
              ? { sectionId }
              : opts.clearSection
                ? { sectionId: null }
                : {}),
            ...(opts.provider ? { providerId: opts.provider } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(reasoningLevel ? { reasoningLevel } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(visibility ? { visibility } : {}),
            ...(opts.resend ? { resend: true } : {}),
          });

          if (outputJson(opts, updated)) return;
          console.log(`Thread ${updated.id} updated`);
          if (opts.title) console.log(`Title: ${updated.title ?? "<untitled>"}`);
          if (opts.parentThread || opts.clearParentThread) {
            console.log(
              updated.parentThreadId
                ? `Parent: ${updated.parentThreadId}`
                : "No parent thread",
            );
          }
          if (opts.section || opts.clearSection) {
            console.log(
              updated.sectionId ? `Section: ${updated.sectionId}` : "No section",
            );
          }
          if (opts.provider) console.log(`Provider: ${updated.providerId}`);
          if (opts.model) console.log(`Model: ${opts.model}`);
          if (reasoningLevel) console.log(`Reasoning level: ${reasoningLevel}`);
          if (serviceTier) console.log(`Speed: ${serviceTier}`);
          if (visibility) console.log(`Visibility: ${visibility}`);
          if (updated.resend) {
            const resendNotes = {
              started: "Resend: the new agent started its first turn.",
              starting: `Resend: sent, but the new agent hasn't confirmed its first turn yet. Check \`room-cli thread show ${updated.id}\`.`,
              queued: `Resend: queued; it starts when the thread can run. See \`room-cli thread queue list ${updated.id}\`.`,
            };
            console.log(resendNotes[updated.resend]);
          }
        },
      ),
    );

  parent
    .command("move [id]")
    .description(
      "Move a thread to another project. It keeps its ID and chat, and continues in a fresh session in that project's folder. The old folder stays as it is",
    )
    .requiredOption("--project <project>", "Target project ID or name")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: { json?: boolean; project: string; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const res = await createCliRoomSdk(getUrl()).threads.move({
            threadId,
            projectId: opts.project,
          });
          if (outputJson(opts, res)) return;
          console.log(
            res.moved
              ? `Thread ${threadId} is in ${opts.project}.`
              : `Thread ${threadId} moves to ${opts.project} when its current turn ends. End this turn now; the next one runs there.`,
          );
          if (res.previousPath) {
            console.log(`The old folder stays at ${res.previousPath}.`);
          }
        },
      ),
    );

  registerTeleportSubcommand(parent, getUrl, { autoTarget: true });

  parent
    .command("archive [ids...]")
    .description("Archive a thread, or several at once")
    .addHelpText(
      "after",
      "\nArchiving the last Local thread on a Cloudroom-managed worktree commits its unfinished work to its branch, then removes the folder; unarchive rebuilds it. Dependencies and caches (node_modules, .venv, tagged caches) are dropped. A worktree with over 200 MB of its own other ignored files is kept instead.",
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          ids: string[],
          opts: { json?: boolean; self?: boolean },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          if (ids.length > 1) {
            await archiveMany({ sdk, ids, self: opts.self, json: opts.json });
            return;
          }
          const threadId = requireThreadIdOrSelf(ids[0], opts);
          const res = await sdk.threads.archive({ threadId }).catch((err: unknown) => {
            throw prependErrorContext(`Failed to archive thread ${threadId}`, err);
          });
          const archivedThreadIds = res.archivedThreadIds;
          const keptLiveThreadIds = res.keptLiveThreadIds ?? [];
          if (
            outputJson(opts, {
              ok: true,
              threadId,
              archivedThreadIds,
              keptLiveThreadIds,
            })
          ) {
            return;
          }
          if (keptLiveThreadIds.length > 0) {
            console.log(
              `Left ${keptLiveThreadIds.length} live child thread(s) open: ${keptLiveThreadIds.join(", ")}`,
            );
          }
          const extra = archivedThreadIds.filter((x) => x !== threadId).length;
          console.log(
            extra === 0
              ? `Thread ${threadId} archived`
              : `Thread ${threadId} archived (${extra} related thread${extra === 1 ? "" : "s"} also archived)`,
          );
        },
      ),
    );

  parent
    .command("unarchive [id]")
    .description("Unarchive a thread")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--keep-parent",
      "Keep the thread under its parent, even an archived one",
    )
    .option(
      "--with-children",
      "Also unarchive the threads under it that were archived with it",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: {
            json?: boolean;
            keepParent?: boolean;
            self?: boolean;
            withChildren?: boolean;
          },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const { unarchivedThreadIds } = await createCliRoomSdk(
            getUrl(),
          ).threads.unarchive({
            threadId,
            keepParent: opts.keepParent,
            withChildren: opts.withChildren,
          });
          if (outputJson(opts, { ok: true, threadId, unarchivedThreadIds })) {
            return;
          }
          const extra = (unarchivedThreadIds?.length ?? 1) - 1;
          console.log(
            extra > 0
              ? `Thread ${threadId} unarchived (${extra} related thread${extra === 1 ? "" : "s"} also unarchived)`
              : `Thread ${threadId} unarchived`,
          );
        },
      ),
    );

  for (const [cmdName, desc, past] of [
    ["pin", "Pin a thread", "pinned"],
    ["unpin", "Unpin a thread", "unpinned"],
  ] as const) {
    parent
      .command(`${cmdName} [id]`)
      .description(desc)
      .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(
          async (
            id: string | undefined,
            opts: { json?: boolean; self?: boolean },
          ) => {
            const threadId = requireThreadIdOrSelf(id, opts);
            const t = await createCliRoomSdk(getUrl()).threads[cmdName]({
              threadId,
            });
            if (outputJson(opts, t)) return;
            console.log(`Thread ${t.id} ${past}`);
          },
        ),
      );
  }

  parent
    .command("delete <id>")
    .description("Delete a thread permanently")
    .option("--yes", "Skip the confirmation prompt")
    .option(
      "--confirm-child-threads",
      "Confirm deleting a thread with child threads",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: {
            confirmChildThreads?: boolean;
            json?: boolean;
            yes?: boolean;
          },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          try {
            const existing = await sdk.threads.get({ threadId: id });
            if (!opts.yes) {
              const title =
                existing.title ?? existing.titleFallback ?? existing.id;
              const ok = await confirmDestructiveAction(
                `Delete thread "${title}" permanently? This cannot be undone.`,
              );
              if (!ok) {
                console.log(`Thread ${id} deletion cancelled`);
                return;
              }
            }
            await sdk.threads.delete({
              threadId: id,
              childThreadsConfirmed: opts.confirmChildThreads === true,
            });
          } catch (err: unknown) {
            throw prependErrorContext(`Failed to delete thread ${id}`, err);
          }
          if (outputJson(opts, { ok: true, threadId: id })) return;
          console.log(`Thread ${id} deleted`);
        },
      ),
    );

  parent
    .command("edit-message [id]")
    .description("Replace an accepted user message and rerun from that point")
    .requiredOption("--message <text>", "Replacement message text")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--expected-request-sequence <sequence>",
      "Edit the message at this event sequence (default: the latest editable message)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: {
            expectedRequestSequence?: string;
            json?: boolean;
            message: string;
            self?: boolean;
          },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const seq =
            opts.expectedRequestSequence !== undefined
              ? Number(opts.expectedRequestSequence)
              : undefined;
          if (seq !== undefined && (!Number.isInteger(seq) || seq < 0)) {
            throw new Error(
              "--expected-request-sequence must be a non-negative integer.",
            );
          }
          const sender = resolveSenderThreadId(threadId);
          const res = await createCliRoomSdk(getUrl()).threads.editMessage({
            threadId,
            operationId: randomUUID(),
            ...(seq !== undefined ? { expectedRequestSequence: seq } : {}),
            input: buildPromptInputs({ message: opts.message }),
            ...(sender !== undefined ? { senderThreadId: sender } : {}),
          });
          if (outputJson(opts, { threadId, ...res })) return;
          console.log(
            `Thread ${threadId} message replaced; workspace changes were kept`,
          );
        },
      ),
    );

  parent
    .command("tell [id] [message]")
    .description(
      "Send a follow-up message to a thread, or with --parent to the thread that started this one",
    )
    .option(
      "--parent",
      "Send to this thread's saved parent instead of <id> (needs ROOM_THREAD_ID)",
    )
    .option(
      "--message-file <path>",
      "Read the message from a UTF-8 file, or - for stdin (use it for long messages)",
    )
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--model <model>",
      "Model ID for this message. Cloud threads keep their model: switch with thread update --model first",
    )
    .option("--service-tier <tier>", "Service tier: fast or default")
    .option(
      "--reasoning-level <level>",
      "Reasoning level: low, medium, high, xhigh, max, ultra, persistent (model-dependent)",
    )
    .option("--permission-mode <mode>", PERMISSION_MODE_HELP)
    .option(
      "--mode <mode>",
      "Message mode: steer, queue, or auto. Default: steer for Local, queue for Cloud",
    )
    .option("--send-at <when>", SEND_AT_HELP)
    .option("--plan", PLAN_HELP)
    .option(
      "--file <path>",
      "Upload an absolute path or file: URL from this CLI machine or pass an uploaded attachment path (repeatable)",
      collectOption,
      [],
    )
    .option(
      "--image <path>",
      "Upload an absolute path or file: URL from this CLI machine or pass an uploaded attachment path (repeatable)",
      collectOption,
      [],
    )
    .option(
      "--request-id <id>",
      "Cloud only: resend an unconfirmed message with the request ID it printed, so it isn't added twice",
    )
    .action(
      action(
        async (
          firstArg: string | undefined,
          secondArg: string | undefined,
          opts: {
            file?: string[];
            image?: string[];
            json?: boolean;
            messageFile?: string;
            mode?: string;
            model?: string;
            parent?: boolean;
            permissionMode?: string;
            plan?: boolean;
            reasoningLevel?: string;
            requestId?: string;
            sendAt?: string;
            serviceTier?: string;
          },
        ) => {
          if (opts.parent && secondArg !== undefined) {
            throw new Error("Pass either a thread ID or --parent, not both.");
          }
          const explicitId = opts.parent ? null : firstArg;
          if (explicitId === undefined || explicitId === "") {
            throw new Error("Missing thread ID. Pass <id> or use --parent.");
          }
          const inlineMsg = opts.parent ? firstArg : secondArg;
          if (inlineMsg !== undefined && opts.messageFile !== undefined) {
            throw new Error(
              "Choose only one of a message argument and --message-file.",
            );
          }
          const message =
            opts.messageFile !== undefined
              ? await readTextFileOrStdin(opts.messageFile).catch(
                  (err: unknown) => {
                    throw new Error(
                      `--message-file ${opts.messageFile}: ${getErrorMessage(err)}`,
                    );
                  },
                )
              : inlineMsg;
          if (message === undefined) {
            throw new Error(
              "Missing message: pass it as an argument or with --message-file PATH (- reads stdin).",
            );
          }

          const targetId = explicitId ?? (await lookupCallerParentId(getUrl));
          const res = await postThreadMessage({
            getUrl,
            threadId: targetId,
            message,
            mode: parseDeliveryMode(opts.mode),
            model: opts.model,
            permissionMode: parsePermissionMode(opts.permissionMode),
            reasoningLevel: parseReasoningLevel(opts.reasoningLevel),
            serviceTier: parseServiceTier(opts.serviceTier),
            senderThreadId: resolveSenderThreadId(targetId),
            plan: opts.plan,
            files: opts.file,
            images: opts.image,
            ...(opts.sendAt !== undefined
              ? { sendAt: parseSendAt(opts.sendAt) }
              : {}),
            ...(opts.requestId !== undefined
              ? { requestId: opts.requestId }
              : {}),
          }).catch((err: unknown) => {
            if (err instanceof SendUnconfirmedError) {
              outputJson(opts, {
                ok: false,
                unconfirmed: true,
                threadId: targetId,
                ...(err.requestId ? { requestId: err.requestId } : {}),
                error: err.message,
              });
            }
            // Emit structured JSON for non-writable threads so callers see the exact thread and reason (#1276).
            if (
              err instanceof RoomHttpError &&
              err.code === "thread_not_writable"
            ) {
              outputJson(opts, {
                ok: false,
                threadId: targetId,
                code: err.code,
                error: err.message,
                details: (err.body as { details?: unknown } | null)?.details,
              });
            }
            throw err;
          });

          if (outputJson(opts, { threadId: targetId, ...res })) return;
          console.log(describeThreadTellOutcome(targetId, res));
        },
      ),
    );

  parent
    .command("take <id>")
    .description(
      "Merge a Cloud subagent's edits into its parent's folder on this computer, which is saved first",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean }) => {
        const result = await createCliRoomSdk(getUrl()).cloudroom.takeEdits(id);
        if (!outputJson(opts, result)) console.log(result.message);
      }),
    );

  parent
    .command("retry [id]")
    .description("Retry the failed turn on a Local thread")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--turn <requestId>",
      "Retry this turn request id specifically; fails when it is not the thread's failed turn",
    )
    .option("--send-at <when>", SEND_AT_HELP)
    .option(
      "--reason <text>",
      "Why it is being retried, shown on the queued row",
    )
    .option(
      "--fresh-session",
      "Run it in a new session that keeps the transcript but drops earlier tool output; only for a Local Codex thread whose latest failure is a lost session (no rollout found)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: {
            freshSession?: boolean;
            json?: boolean;
            reason?: string;
            self?: boolean;
            sendAt?: string;
            turn?: string;
          },
        ) => {
          // The server replaces the session as soon as it accepts the retry, so a later --send-at would leave it replaced early.
          if (opts.freshSession && opts.sendAt !== undefined) {
            throw new Error(
              "--fresh-session can't be combined with --send-at: it replaces the lost session right away. Run it when you want the retry.",
            );
          }
          const threadId = requireThreadIdOrSelf(id, opts);
          const reason =
            opts.reason ?? (opts.freshSession ? "Start fresh" : undefined);
          const res = await createCliRoomSdk(getUrl()).threads.retry({
            threadId,
            ...(opts.turn !== undefined ? { turnRequestId: opts.turn } : {}),
            ...(opts.sendAt !== undefined
              ? { sendAt: parseSendAt(opts.sendAt) }
              : {}),
            ...(reason !== undefined ? { reason } : {}),
            ...(opts.freshSession ? { freshSession: true as const } : {}),
          });
          if (outputJson(opts, { threadId, ...res })) return;
          console.log(formatRetrySummary(threadId, res));
        },
      ),
    );

  parent
    .command("compact [id]")
    .description(
      "Compact a thread's context now, or once its running turn ends, then send a follow-up so the agent keeps going",
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option(
      "--then <text>",
      "Follow-up message after compaction (default: keep going)",
    )
    .option("--no-then", "Send no follow-up message")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: { json?: boolean; self?: boolean; then?: string | false },
          cmd: Command,
        ) => {
          let root = cmd;
          while (root.parent) root = root.parent;
          const argv = (root as Command & { rawArgs?: string[] }).rawArgs ?? [];
          if (
            argv.includes("--no-then") &&
            argv.some((a) => a === "--then" || a.startsWith("--then="))
          ) {
            throw new Error("Choose only one of --then and --no-then.");
          }
          if (typeof opts.then === "string" && !opts.then.trim()) {
            throw new Error(
              "--then needs a message. To send none, use --no-then.",
            );
          }
          const threadId = requireThreadIdOrSelf(id, opts);
          const followUp =
            opts.then === false ? undefined : (opts.then ?? DEFAULT_COMPACT_FOLLOWUP);
          await createCliRoomSdk(getUrl()).threads.compact({
            threadId,
            ...(followUp ? { then: followUp } : {}),
          });
          // Clarify that compaction is queued/requested rather than already finished (#2424).
          const note = `Thread ${threadId} compacts now, or once its running turn ends${followUp ? ". Then it gets the follow-up, saying whether compaction worked" : ""}. If it is your own thread, end your turn now.`;
          if (outputJson(opts, { ok: true, threadId, note })) return;
          console.log(note);
        },
      ),
    );

  const lifecycleCommands = [
    {
      name: "stop",
      desc: "Stop work and release the loaded agent runtime",
      method: "stop",
      done: "stopped",
    },
    {
      name: "clear",
      desc: "Clear model context for an idle or failed thread",
      method: "clearContext",
      done: "context cleared",
    },
    {
      name: "cancel-plan",
      desc: "Ask the provider to exit the active Plan mode",
      method: "cancelPlan",
      done: "exited Plan mode",
    },
    {
      name: "clear-goal",
      desc: "Ask the provider to clear the active Goal (Codex threads only)",
      method: "clearGoal",
      done: "cleared its Goal",
    },
  ] as const;

  for (const spec of lifecycleCommands) {
    parent
      .command(`${spec.name} [id]`)
      .description(spec.desc)
      .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(
          async (
            id: string | undefined,
            opts: { json?: boolean; self?: boolean },
          ) => {
            const threadId = requireThreadIdOrSelf(id, opts);
            const res: { cancelledRetries?: number; ok: true } =
              await createCliRoomSdk(getUrl())
                .threads[spec.method]({
                  threadId,
                  // Explicitly stop child processes when stopping a thread from the CLI (#607).
                  ...(spec.method === "stop" ? { endProcesses: true } : {}),
                })
                .catch((err: unknown) => {
                  if (
                    err instanceof RoomHttpError &&
                    err.code === "thread_stop_unconfirmed"
                  ) {
                    throw new Error(`${err.message} (${err.code})`);
                  }
                  throw err;
                });
            if (outputJson(opts, { ...res, threadId })) return;
            const cancelled = res.cancelledRetries ?? 0;
            console.log(
              cancelled > 0
                ? `Thread ${threadId} ${spec.done}; cancelled ${cancelled} pending automatic ${cancelled === 1 ? "retry" : "retries"}`
                : `Thread ${threadId} ${spec.done}`,
            );
          },
        ),
      );
  }

  for (const [cmdName, desc, status, done] of [
    [
      "pause-goal",
      "Pause the active Goal (Codex threads only)",
      "paused",
      "paused its Goal",
    ],
    [
      "resume-goal",
      "Resume a paused or blocked Goal (Codex threads only)",
      "active",
      "resumed its Goal",
    ],
  ] as const) {
    parent
      .command(`${cmdName} [id]`)
      .description(desc)
      .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(
          async (
            id: string | undefined,
            opts: { json?: boolean; self?: boolean },
          ) => {
            const threadId = requireThreadIdOrSelf(id, opts);
            await createCliRoomSdk(getUrl()).threads.setGoal({
              threadId,
              status,
            });
            if (outputJson(opts, { ok: true, threadId })) return;
            console.log(`Thread ${threadId} ${done}`);
          },
        ),
      );
  }

  parent
    .command("set-goal <objective> [id]")
    .description(
      "Start a Goal, or replace the current Goal's objective (Codex threads only)",
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          objective: string,
          id: string | undefined,
          opts: { json?: boolean; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          await createCliRoomSdk(getUrl()).threads.setGoal({
            threadId,
            objective,
          });
          if (outputJson(opts, { ok: true, threadId })) return;
          console.log(`Thread ${threadId} set its Goal`);
        },
      ),
    );
}
