import { Command } from "commander";
import {
  queuedMessageWaitHolderSchema,
  type PromptInput,
  type QueuedMessageWaitHolder,
} from "@cloudroom/domain";
import type { ThreadQueuedMessagesResult } from "@cloudroom/sdk";
import { updateThreadTabsRequestSchema } from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import {
  columnWidths,
  printBorderlessTable,
  truncateCell,
} from "../../table.js";
import {
  collectOption,
  confirmDestructiveAction,
  outputJson,
  requireThreadIdOrSelf,
} from "../helpers.js";
import { describeQueueWait, resolveSenderThreadId } from "./actions.js";
import { buildPromptInputs, uploadClientAttachmentInputs } from "./helpers.js";
import { formatQueueSendCountdown } from "./send-time.js";

const SEARCH_MAX_PER_GROUP = 50;
const QUEUE_CELL_MAX = 40;

function parseLimitString(
  raw: string | undefined,
  flag: string,
  max?: number,
): string | undefined {
  if (raw === undefined) return undefined;
  const val = /^\d+$/u.test(raw) ? Number(raw) : 0;
  if (val < 1) throw new Error(`${flag} must be a positive integer.`);
  if (max !== undefined && val > max) {
    throw new Error(`${flag} must be at most ${max}.`);
  }
  return raw;
}

function parseWaitHolderFlag(raw: string): QueuedMessageWaitHolder {
  const res = queuedMessageWaitHolderSchema.safeParse(raw.trim());
  if (res.success) return res.data;
  throw new Error(
    `Invalid --wait-holder value '${raw}'. Expected 'plugin:<plugin-id>'.`,
  );
}

function extractTextPreview(blocks: PromptInput[]): string {
  const joined = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ");
  return joined.trim() ? joined : "(no text)";
}

function renderQueueTable(items: ThreadQueuedMessagesResult): void {
  const now = Date.now();
  const rows = items.map((item) => {
    const sender =
      item.initiator === "user"
        ? ""
        : item.initiator === "system"
          ? "System"
          : (item.senderThreadId ?? "Agent");
    return [
      item.id,
      item.threadId,
      sender,
      truncateCell(extractTextPreview(item.content), QUEUE_CELL_MAX),
      truncateCell(describeQueueWait(item), QUEUE_CELL_MAX),
      formatQueueSendCountdown(item.sendAt, now),
    ];
  });
  printBorderlessTable(
    {
      head: ["ID", "Thread", "Sender", "Message", "Waiting on", "Send at"],
      colWidths: columnWidths(rows, [2, 6, 6, 7, 10, 7]),
    },
    rows,
  );
  for (const item of items) {
    if (item.failureReason !== null) {
      console.log(`${item.id} failed: ${item.failureReason}`);
    }
  }
}

export function registerOrganizationCommands(
  parent: Command,
  getUrl: () => string,
): void {
  registerSectionSubcommands(parent, getUrl);

  parent
    .command("search <query>")
    .description("Search threads and messages")
    .option(
      "--limit <count>",
      `Maximum results per group (1-${SEARCH_MAX_PER_GROUP})`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (query: string, opts: { json?: boolean; limit?: string }) => {
          const res = await createCliRoomSdk(getUrl()).threads.search({
            query,
            limitPerGroup: parseLimitString(
              opts.limit,
              "--limit",
              SEARCH_MAX_PER_GROUP,
            ),
          });
          if (outputJson(opts, res)) return;
          console.log(JSON.stringify(res, null, 2));
        },
      ),
    );

  parent
    .command("history <id>")
    .description("List a thread's prompt history")
    .option("--limit <count>", "Maximum history entries")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean; limit?: string }) => {
        const res = await createCliRoomSdk(getUrl()).threads.promptHistory({
          threadId: id,
          limit: parseLimitString(opts.limit, "--limit"),
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  for (const [verb, isRead] of [
    ["read", true],
    ["unread", false],
  ] as const) {
    parent
      .command(`${verb} [id]`)
      .description(`Mark a thread ${verb} (prints no messages; use thread log)`)
      .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(
          async (
            id: string | undefined,
            opts: { json?: boolean; self?: boolean },
          ) => {
            const threadId = requireThreadIdOrSelf(id, opts);
            const sdk = createCliRoomSdk(getUrl());
            const res = isRead
              ? await sdk.threads.markRead({ threadId })
              : await sdk.threads.markUnread({ threadId });
            if (outputJson(opts, res)) return;
            console.log(`Thread ${threadId} marked ${verb}`);
          },
        ),
      );
  }

  parent
    .command("reorder-pinned <id>")
    .description("Move a pinned thread between adjacent pinned threads")
    .option("--after <id>", "Previous pinned thread, or omit for the start")
    .option("--before <id>", "Next pinned thread, or omit for the end")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: { after?: string; before?: string; json?: boolean },
        ) => {
          const res = await createCliRoomSdk(getUrl()).threads.reorderPinned({
            threadId: id,
            previousThreadId: opts.after ?? null,
            nextThreadId: opts.before ?? null,
          });
          if (outputJson(opts, res)) return;
          console.log(`Pinned thread ${id} reordered`);
        },
      ),
    );

  registerQueueSubcommands(parent, getUrl);
  registerTabsSubcommands(parent, getUrl);
}

function registerSectionSubcommands(
  parent: Command,
  getUrl: () => string,
): void {
  const section = parent
    .command("section")
    .description("Manage thread sections");

  section
    .command("list")
    .description("List thread sections")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean }) => {
        const items = await createCliRoomSdk(getUrl()).threadSections.list();
        if (outputJson(opts, items)) return;
        if (items.length === 0) {
          console.log("No thread sections found");
          return;
        }
        for (const s of items) console.log(`${s.id}\t${s.name}`);
      }),
    );

  section
    .command("create <name>")
    .description("Create a thread section")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: { json?: boolean }) => {
        const created = await createCliRoomSdk(getUrl()).threadSections.create({
          name,
        });
        if (outputJson(opts, created)) return;
        console.log(`Thread section ${created.id} created: ${created.name}`);
      }),
    );

  section
    .command("rename <id> <name>")
    .description("Rename a thread section")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, name: string, opts: { json?: boolean }) => {
        const updated = await createCliRoomSdk(getUrl()).threadSections.update({
          id,
          name,
        });
        if (outputJson(opts, updated)) return;
        console.log(`Thread section ${updated.id} renamed: ${updated.name}`);
      }),
    );

  section
    .command("delete <id>")
    .description("Delete a thread section and remove its thread assignments")
    .option("--yes", "Skip the confirmation prompt")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (id: string, opts: { json?: boolean; yes?: boolean }) => {
        if (
          !opts.yes &&
          !(await confirmDestructiveAction(`Delete thread section ${id}?`))
        ) {
          return;
        }
        const deleted = await createCliRoomSdk(getUrl()).threadSections.delete({
          id,
        });
        if (outputJson(opts, deleted)) return;
        console.log(
          `Thread section ${deleted.id} deleted; ${deleted.updatedThreadCount} thread(s) unsectioned`,
        );
      }),
    );
}

function registerQueueSubcommands(
  parent: Command,
  getUrl: () => string,
): void {
  const queue = parent
    .command("queue")
    .description("Manage queued thread messages");

  queue
    .command("list [threadId]")
    .description("List queued messages; omit the thread to list every one")
    .option(
      "--wait-holder <holder>",
      "Filter to rows one plugin is holding: plugin:<plugin-id>",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string | undefined,
          opts: { json?: boolean; waitHolder?: string },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const rows =
            threadId !== undefined
              ? await sdk.threads.queuedMessages.list({ threadId })
              : await sdk.threads.queue.list({
                  ...(opts.waitHolder
                    ? { waitHolder: parseWaitHolderFlag(opts.waitHolder) }
                    : {}),
                });
          if (outputJson(opts, rows)) return;
          if (rows.length === 0) {
            console.log("No queued messages found");
            return;
          }
          renderQueueTable(rows);
        },
      ),
    );

  queue
    .command("create <threadId> <message>")
    .description("Create a queued text message")
    .option("--model <model>", "Model override for the queued message")
    .option(
      "--hard",
      "Hard Queue: wait until the thread and all its child threads are idle",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          message: string,
          opts: { hard?: boolean; json?: boolean; model?: string },
        ) => {
          const sender = resolveSenderThreadId(threadId);
          const created = await createCliRoomSdk(
            getUrl(),
          ).threads.queuedMessages.create({
            threadId,
            input: [{ type: "text", text: message, mentions: [] }],
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.hard ? { hardQueue: true } : {}),
            ...(sender !== undefined ? { senderThreadId: sender } : {}),
          });
          if (outputJson(opts, created)) return;
          console.log(
            `Queued message ${created.id} created for thread ${threadId}`,
          );
        },
      ),
    );

  queue
    .command("update <threadId> <messageId> <message>")
    .description("Update a queued message in place")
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
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          messageId: string,
          message: string,
          opts: { file?: string[]; image?: string[]; json?: boolean },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const allQueued = await sdk.threads.queuedMessages.list({ threadId });
          const current = allQueued.find((m) => m.id === messageId);
          if (!current) {
            throw new Error(
              `Queued message ${messageId} not found on thread ${threadId}.`,
            );
          }
          const input = await uploadClientAttachmentInputs({
            input: buildPromptInputs({
              message,
              files: opts.file,
              images: opts.image,
            }),
            resolveProjectId: async () =>
              (await sdk.threads.get({ threadId })).projectId,
            sdk,
          });
          const updated = await sdk.threads.queuedMessages.update({
            threadId,
            queuedMessageId: messageId,
            expectedUpdatedAt: current.updatedAt,
            input,
          });
          if (outputJson(opts, updated)) return;
          console.log(`Queued message ${messageId} updated`);
        },
      ),
    );

  queue
    .command("send <threadId> <messageId>")
    .description("Send and remove a queued message")
    .option("--mode <mode>", "Delivery mode: auto or steer", "auto")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          messageId: string,
          opts: { json?: boolean; mode?: string },
        ) => {
          if (opts.mode !== "auto" && opts.mode !== "steer") {
            throw new Error("--mode must be auto or steer.");
          }
          const res = await createCliRoomSdk(
            getUrl(),
          ).threads.queuedMessages.send({
            threadId,
            queuedMessageId: messageId,
            mode: opts.mode,
          });
          if (outputJson(opts, res)) return;
          if (res.delivery === "queued") {
            console.log(
              `Queued message ${messageId} is still queued (${describeQueueWait(res.queuedMessage)})`,
            );
            return;
          }
          console.log(`Queued message ${messageId} sent`);
        },
      ),
    );

  queue
    .command("delete <threadId> <messageId>")
    .description("Delete a queued message")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          messageId: string,
          opts: { json?: boolean },
        ) => {
          if (!threadId.trim() || !messageId.trim()) {
            throw new Error("Provide both a thread ID and a queued message ID.");
          }
          const res = await createCliRoomSdk(
            getUrl(),
          ).threads.queuedMessages.delete({
            threadId,
            queuedMessageId: messageId,
          });
          if (outputJson(opts, res)) return;
          console.log(`Queued message ${messageId} deleted`);
        },
      ),
    );

  queue
    .command("clear <threadId>")
    .description("Delete all queued messages on a thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (threadId: string, opts: { json?: boolean }) => {
        if (!threadId.trim()) throw new Error("Provide a thread ID.");
        const sdk = createCliRoomSdk(getUrl());
        const rows = await sdk.threads.queuedMessages.list({ threadId });
        const deleted = rows.map((row) => row.id);
        if (deleted.some((id) => !id?.trim())) {
          throw new Error("A queued message is missing its ID. Refresh the queue and try again.");
        }
        // Cancelling a held Hard Queue head can immediately start its successor.
        for (const queuedMessageId of [...deleted].reverse()) {
          await sdk.threads.queuedMessages.delete({ threadId, queuedMessageId });
        }
        if (outputJson(opts, { threadId, deleted, count: deleted.length }))
          return;
        console.log(
          deleted.length === 0
            ? "No queued messages to clear"
            : `Cleared ${deleted.length} queued ${deleted.length === 1 ? "message" : "messages"}`,
        );
      }),
    );

  queue
    .command("reorder <threadId> <messageId>")
    .description("Move a queued message between adjacent messages")
    .option("--after <id>", "Previous queued message, or omit for the start")
    .option("--before <id>", "Next queued message, or omit for the end")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          messageId: string,
          opts: { after?: string; before?: string; json?: boolean },
        ) => {
          const res = await createCliRoomSdk(
            getUrl(),
          ).threads.queuedMessages.reorder({
            threadId,
            queuedMessageId: messageId,
            previousQueuedMessageId: opts.after ?? null,
            nextQueuedMessageId: opts.before ?? null,
          });
          if (outputJson(opts, res)) return;
          console.log(`Queued message ${messageId} reordered`);
        },
      ),
    );
}

function registerTabsSubcommands(parent: Command, getUrl: () => string): void {
  const tabs = parent
    .command("tabs")
    .description("Inspect and update persisted thread panel tabs");

  tabs
    .command("show <threadId>")
    .description("Show persisted panel tabs")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (threadId: string, opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(getUrl()).threads.tabs.get({
          threadId,
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  tabs
    .command("set <threadId>")
    .description("Replace persisted panel tabs with revision checking")
    .requiredOption("--expected-revision <number>", "Current tab revision")
    .requiredOption("--tabs-json <json>", "JSON array of tab descriptors")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          threadId: string,
          opts: { expectedRevision: string; json?: boolean; tabsJson: string },
        ) => {
          const parsed = updateThreadTabsRequestSchema.parse({
            expectedRevision: Number(opts.expectedRevision),
            tabs: JSON.parse(opts.tabsJson),
          });
          const res = await createCliRoomSdk(getUrl()).threads.tabs.update({
            threadId,
            ...parsed,
          });
          if (outputJson(opts, res)) return;
          console.log(
            `Thread ${threadId} tabs updated to revision ${res.revision}`,
          );
        },
      ),
    );
}
