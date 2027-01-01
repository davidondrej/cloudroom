import { Command } from "commander";
import {
  assertNever,
  buildPendingInteractionApprovalResolution,
  formatPendingInteractionApprovalResolutionOutcome,
  formatPendingInteractionSubjectDetailLines,
  formatPendingInteractionSummary,
  formatPendingInteractionUserQuestionOptionLabel,
  summarizePendingInteractionRequestedPermissions,
} from "@cloudroom/core-ui";
import {
  isApprovalPendingInteraction,
  isApprovalPendingInteractionPayload,
  isApprovalPendingInteractionResolution,
  isPluginPendingInteraction,
  isPluginPendingInteractionPayload,
  isUserQuestionPendingInteraction,
  isUserQuestionPendingInteractionPayload,
  jsonValueSchema,
  parseExtensionKind,
  USER_ONLY_INTERACTION_PLUGINS,
  type ApprovalPendingInteraction,
  type JsonValue,
  type PendingInteraction,
  type PendingInteractionApprovalDecision,
  type PendingInteractionGrantablePermissionProfile,
  type PendingInteractionRequestedPermissionProfile,
  type PendingInteractionResolution,
  type PendingInteractionUserAnswer,
  type PluginExtensionPendingInteraction,
  type PluginPendingInteraction,
  type UserQuestionPendingInteraction,
  type UserQuestionPendingInteractionPayload,
} from "@cloudroom/domain";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { printBorderlessTable } from "../../table.js";
import {
  collectOption,
  outputJson,
  prependErrorContext,
  requireThreadIdOrSelf,
} from "../helpers.js";

type QuestionDef = UserQuestionPendingInteractionPayload["questions"][number];
type AnyPermissionProfile =
  | PendingInteractionGrantablePermissionProfile
  | PendingInteractionRequestedPermissionProfile;

function kindLabel(item: PendingInteraction): string {
  if (isUserQuestionPendingInteractionPayload(item.payload)) return "question";
  if (isPluginPendingInteractionPayload(item.payload)) return "plugin";
  if (!isApprovalPendingInteractionPayload(item.payload)) {
    return item.payload.kind;
  }
  switch (item.payload.subject.kind) {
    case "command":
      return "command";
    case "file_change":
      return "file-change";
    case "permission_grant":
      return "permission";
    case "plan":
      return "plan";
    case "tool_use":
      return "tool-use";
    default:
      return assertNever(item.payload.subject);
  }
}

const GRANT_SCOPE_DECISIONS = {
  turn: "allow_once",
  session: "allow_for_session",
} as const;
type GrantScope = keyof typeof GRANT_SCOPE_DECISIONS;

function parseScope(raw?: string): GrantScope | undefined {
  if (raw === undefined || raw === "session" || raw === "turn") return raw;
  throw new Error("Invalid --scope. Expected 'turn' or 'session'.");
}

function offeredGrantScopes(item: ApprovalPendingInteraction): GrantScope[] {
  return (["turn", "session"] as const).filter((scope) =>
    item.payload.availableDecisions.includes(GRANT_SCOPE_DECISIONS[scope]),
  );
}

// No --scope means session when offered, else Allow once.
function selectGrantDecision(
  item: ApprovalPendingInteraction,
  requested: GrantScope | undefined,
): PendingInteractionApprovalDecision {
  const offered = offeredGrantScopes(item);
  const scope = requested ?? (offered.includes("session") ? "session" : "turn");
  if (offered.includes(scope)) return GRANT_SCOPE_DECISIONS[scope];
  throw new Error(
    offered.length === 0
      ? `Interaction ${item.id} does not offer a grant decision.`
      : `Interaction ${item.id} does not offer --scope ${scope}. Offered scopes: ${offered.join(", ")}.`,
  );
}

function parseJsonValueFlag(raw: string): JsonValue {
  try {
    return jsonValueSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid --value. Expected a JSON value.");
  }
}

function assertApproval(item: PendingInteraction): ApprovalPendingInteraction {
  if (isApprovalPendingInteraction(item)) return item;
  throw new Error(
    `Interaction ${item.id} is ${kindLabel(item)} and cannot be resolved with this command.`,
  );
}

function assertQuestion(
  item: PendingInteraction,
): UserQuestionPendingInteraction {
  if (isUserQuestionPendingInteraction(item)) return item;
  throw new Error(
    `Interaction ${item.id} is ${kindLabel(item)} and cannot be answered with this command.`,
  );
}

function buildQuestionHint(item: UserQuestionPendingInteraction): string {
  const args = item.payload.questions.map((q) => {
    const vals = (q.options ?? []).map((o) => o.value);
    return vals.length > 0
      ? `--choice ${q.id}=<${vals.join("|")}>`
      : `--text ${q.id}='<text>'`;
  });
  return `room-cli thread interactions answer ${item.id} ${item.threadId} ${args.join(" ")}`;
}

function renderPermissions(perms: AnyPermissionProfile): void {
  const items = summarizePendingInteractionRequestedPermissions(perms);
  if (items.length === 0) return;
  console.log("  Permissions:");
  for (const s of items) console.log(`    - ${s}`);
}

function renderQuestionDetails(item: UserQuestionPendingInteraction): void {
  console.log("  Questions:");
  for (const q of item.payload.questions) {
    const prefix = q.shortLabel ? `${q.shortLabel}: ` : "";
    console.log(`    - ${prefix}${q.prompt}`);
    if (q.options && q.options.length > 0) {
      console.log(`      Options: ${q.options.map((o) => o.label).join(", ")}`);
    }
    if (q.allowFreeText) console.log("      Free text: allowed");
  }
  if (item.status === "pending") {
    console.log(`  Answer: ${buildQuestionHint(item)}`);
  }
  if (!item.resolution) return;

  console.log("");
  console.log("Answers:");
  for (const q of item.payload.questions) {
    const ans = item.resolution.answers[q.id];
    if (!ans) continue;
    const labels = ans.selected.map((v) =>
      formatPendingInteractionUserQuestionOptionLabel({
        question: q,
        value: v,
      }),
    );
    const parts = ans.freeText ? [...labels, ans.freeText] : labels;
    console.log(`  ${q.shortLabel ?? q.prompt}: ${parts.join(", ")}`);
  }
}

function renderApprovalDetails(item: ApprovalPendingInteraction): void {
  const subj = item.payload.subject;
  switch (subj.kind) {
    case "command":
    case "file_change":
    case "tool_use":
      for (const line of formatPendingInteractionSubjectDetailLines(item)) {
        console.log(`  ${line}`);
      }
      break;
    case "permission_grant":
      if (subj.toolName) console.log(`  Tool: ${subj.toolName}`);
      if (item.payload.sessionGrantLabel) {
        console.log("  Permissions:");
        console.log(`    - ${item.payload.sessionGrantLabel}`);
      } else {
        renderPermissions(subj.permissions);
      }
      break;
    case "plan":
      if (subj.planFilePath) console.log(`  Plan file: ${subj.planFilePath}`);
      console.log("  Plan:");
      for (const line of subj.plan.split("\n")) console.log(`    ${line}`);
      break;
    default:
      assertNever(subj);
  }

  if (item.payload.reason) console.log(`  Prompt: ${item.payload.reason}`);
  console.log(`  Decisions: ${item.payload.availableDecisions.join(", ")}`);

  if (item.status === "pending") {
    const target = `${item.id} ${item.threadId}`;
    const scopes = offeredGrantScopes(item);
    const allowCmd =
      subj.kind !== "permission_grant"
        ? `approve ${target}`
        : scopes.length > 0
          ? `grant ${target} [--scope ${scopes.join("|")}]`
          : `grant ${target}`;
    console.log(`  Answer: room-cli thread interactions ${allowCmd}`);
    console.log(`      or: room-cli thread interactions deny ${target}`);
  }

  if (item.resolution) {
    console.log("");
    console.log("Resolution:");
    console.log(`  Decision: ${item.resolution.decision}`);
    if (item.resolution.decision === "allow_for_session") {
      console.log("  Scope: session");
    } else if (item.resolution.decision === "allow_once") {
      console.log("  Scope: turn");
    }
  }
}

function renderPluginFormDetails(
  item: PluginPendingInteraction | PluginExtensionPendingInteraction,
): void {
  const meta = isPluginPendingInteraction(item)
    ? {
        pluginId: item.origin.pluginId,
        rendererId: item.origin.rendererId,
        by: "plugin",
      }
    : (() => {
        const ext = parseExtensionKind(item.payload.kind);
        return { pluginId: ext.pluginId, rendererId: ext.name, by: "agent" };
      })();
  console.log(`  Title: ${item.payload.title}`);
  console.log(
    `  Form: ${meta.pluginId}/${meta.rendererId} (raised by ${meta.by})`,
  );
  console.log(`  Data: ${JSON.stringify(item.payload.data)}`);
  console.log(
    isPluginPendingInteraction(item) &&
      USER_ONLY_INTERACTION_PLUGINS.has(item.origin.pluginId)
      ? "  Answer: only the user can answer this card, in the Cloudroom app."
      : `  Answer: room-cli thread interactions respond ${item.id} ${item.threadId} --value '<json>'`,
  );
}

function renderInteractionDetails(item: PendingInteraction): void {
  console.log(`Interaction: ${item.id}`);
  console.log(`  Thread: ${item.threadId}`);
  console.log(`  Kind: ${kindLabel(item)}`);
  console.log(`  Status: ${item.status}`);
  console.log(`  Created: ${new Date(item.createdAt).toLocaleString()}`);
  if (item.resolvedAt !== null) {
    console.log(`  Resolved: ${new Date(item.resolvedAt).toLocaleString()}`);
  }
  if (item.statusReason) console.log(`  Reason: ${item.statusReason}`);
  if (item.status === "resolving") {
    console.log("  Delivery: waiting for provider acknowledgement");
  }
  if (isUserQuestionPendingInteraction(item)) {
    renderQuestionDetails(item);
  } else if (isApprovalPendingInteraction(item)) {
    renderApprovalDetails(item);
  } else {
    renderPluginFormDetails(item);
  }
}

function buildUserAnswers(
  item: PendingInteraction,
  choices: readonly string[],
  texts: readonly string[],
): PendingInteractionResolution {
  const qItem = assertQuestion(item);
  const questions = qItem.payload.questions;
  const byId = new Map<string, QuestionDef>(questions.map((q) => [q.id, q]));
  const answers: Record<string, PendingInteractionUserAnswer> = {};

  const getOrInit = (qid: string): PendingInteractionUserAnswer => {
    const existing = answers[qid];
    if (existing) return existing;
    const fresh: PendingInteractionUserAnswer = { selected: [] };
    answers[qid] = fresh;
    return fresh;
  };

  for (const raw of choices) {
    const eq = raw.indexOf("=");
    let qid: string;
    let val: string;
    if (eq === -1) {
      if (questions.length !== 1) {
        throw new Error(
          "--choice shorthand can only be used for single-question interactions.",
        );
      }
      qid = questions[0].id;
      val = raw;
    } else {
      qid = raw.slice(0, eq);
      val = raw.slice(eq + 1);
      if (!qid || !val) {
        throw new Error(
          "Invalid --choice value. Expected questionId=value or a single-question shorthand value.",
        );
      }
    }

    const q = byId.get(qid);
    if (!q) throw new Error(`Answer references unknown question '${qid}'.`);

    const allowed = new Set((q.options ?? []).map((o) => o.value));
    if (!allowed.has(val)) {
      throw new Error(`Question '${q.id}' does not offer choice '${val}'.`);
    }
    const ans = getOrInit(qid);
    if (ans.selected.includes(val)) {
      throw new Error(`Question '${q.id}' includes duplicate choice '${val}'.`);
    }
    if (!q.multiSelect && ans.selected.length > 0) {
      throw new Error(`Question '${q.id}' accepts only one choice.`);
    }
    ans.selected = [...ans.selected, val];
  }

  for (const raw of texts) {
    const eq = raw.indexOf("=");
    let qid: string;
    let val: string;
    if (eq !== -1 && byId.has(raw.slice(0, eq))) {
      qid = raw.slice(0, eq);
      val = raw.slice(eq + 1);
    } else if (eq !== -1 && questions.length > 1) {
      throw new Error(
        `Answer references unknown question '${raw.slice(0, eq)}'.`,
      );
    } else if (questions.length === 1) {
      qid = questions[0].id;
      val = raw;
    } else {
      throw new Error(
        "Multiple-question interactions require --text questionId=text.",
      );
    }

    const q = byId.get(qid);
    if (!q) throw new Error(`Answer references unknown question '${qid}'.`);
    if (!q.allowFreeText) {
      throw new Error(`Question '${q.id}' does not accept free text.`);
    }
    const trimmed = val.trim();
    if (!trimmed) {
      throw new Error(`Question '${q.id}' free text cannot be empty.`);
    }
    const ans = getOrInit(qid);
    if (ans.freeText !== undefined) {
      throw new Error(`Question '${q.id}' has multiple free-text answers.`);
    }
    ans.freeText = trimmed;
  }

  for (const q of questions) {
    const ans = answers[q.id];
    if (!ans || (ans.selected.length === 0 && ans.freeText === undefined)) {
      throw new Error(`Missing answer for question '${q.id}'.`);
    }
  }
  return { kind: "user_answer", answers };
}

function selectApprovalDecision(
  item: ApprovalPendingInteraction,
  verb: "approve" | "deny",
): PendingInteractionApprovalDecision {
  const avail = item.payload.availableDecisions;
  if (verb === "approve") {
    if (avail.includes("allow_once")) return "allow_once";
    if (avail.includes("allow_for_session")) return "allow_for_session";
    throw new Error(
      `Interaction ${item.id} does not offer an approval decision.`,
    );
  }
  if (avail.includes("deny")) return "deny";
  throw new Error(`Interaction ${item.id} does not offer a deny decision.`);
}

function formatApprovalResult(
  interactionId: string,
  sent: PendingInteractionResolution,
  updated: PendingInteraction,
): string {
  const effective = updated.resolution ?? sent;
  if (!isApprovalPendingInteractionResolution(effective)) {
    throw new Error("Expected an approval resolution");
  }
  const outcome = formatPendingInteractionApprovalResolutionOutcome(
    effective.decision,
  );
  return updated.status === "resolving"
    ? `Interaction ${interactionId} submitted (${outcome}); delivering to provider`
    : `Interaction ${interactionId} ${outcome}`;
}

function formatAnswerResult(
  interactionId: string,
  updated: PendingInteraction,
): string {
  return updated.status === "resolving"
    ? `Interaction ${interactionId} submitted (answered); delivering to provider`
    : `Interaction ${interactionId} answered`;
}

async function submitResolution(args: {
  build: (item: PendingInteraction) => PendingInteractionResolution;
  format: (
    sent: PendingInteractionResolution,
    updated: PendingInteraction,
  ) => string;
  getUrl: () => string;
  interactionId: string;
  json?: boolean;
  threadId: string;
  verb: string;
}): Promise<void> {
  const sdk = createCliRoomSdk(args.getUrl());
  const item = await sdk.threads.interactions.get({
    interactionId: args.interactionId,
    threadId: args.threadId,
  });
  const resolution = args.build(item);
  const updated = await sdk.threads.interactions
    .resolve({
      interactionId: args.interactionId,
      resolution,
      threadId: args.threadId,
    })
    .catch((err: unknown) => {
      throw prependErrorContext(
        `Failed to ${args.verb} interaction ${args.interactionId}`,
        err,
      );
    });
  if (outputJson({ json: args.json }, updated)) return;
  console.log(args.format(resolution, updated));
}

export async function resolveBinaryInteraction(args: {
  action: "approve" | "deny";
  getUrl: () => string;
  interactionId: string;
  json?: boolean;
  threadId: string;
}): Promise<void> {
  await submitResolution({
    getUrl: args.getUrl,
    interactionId: args.interactionId,
    threadId: args.threadId,
    json: args.json,
    verb: args.action,
    build: (item) => {
      const approval = assertApproval(item);
      if (
        args.action === "approve" &&
        approval.payload.subject.kind === "permission_grant"
      ) {
        throw new Error(
          `Interaction ${item.id} is a permission grant; use room-cli thread interactions grant.`,
        );
      }
      return buildPendingInteractionApprovalResolution(
        approval,
        selectApprovalDecision(approval, args.action),
      );
    },
    format: (sent, updated) =>
      formatApprovalResult(args.interactionId, sent, updated),
  });
}

export function registerInteractionCommands(
  parent: Command,
  getUrl: () => string,
): void {
  const interactions = parent
    .command("interactions")
    .description("Inspect and resolve thread interactions");

  interactions
    .command("list [id]")
    .description("List interactions for a thread")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: { json?: boolean; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const items = await createCliRoomSdk(
            getUrl(),
          ).threads.interactions.list({ threadId });
          if (outputJson(opts, items)) return;
          if (items.length === 0) {
            console.log("No interactions found");
            return;
          }
          printBorderlessTable(
            {
              head: ["ID", "Kind", "Status", "Summary"],
              colWidths: [20, 12, 12, 70],
              trimTrailingWhitespace: true,
            },
            items.map((item) => [
              item.id,
              kindLabel(item),
              item.status,
              formatPendingInteractionSummary({ interaction: item }),
            ]),
          );
        },
      ),
    );

  interactions
    .command("show <interactionId> [id]")
    .description("Show an interaction")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          interactionId: string,
          id: string | undefined,
          opts: { json?: boolean; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const item = await createCliRoomSdk(
            getUrl(),
          ).threads.interactions.get({ interactionId, threadId });
          if (outputJson(opts, item)) return;
          renderInteractionDetails(item);
        },
      ),
    );

  const registerDecision = (verb: "approve" | "deny", desc: string) => {
    interactions
      .command(`${verb} <interactionId> [id]`)
      .description(desc)
      .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
      .option("--json", "Print machine-readable JSON output")
      .action(
        action(
          async (
            interactionId: string,
            id: string | undefined,
            opts: { json?: boolean; self?: boolean },
          ) => {
            await resolveBinaryInteraction({
              action: verb,
              getUrl,
              interactionId,
              json: opts.json,
              threadId: requireThreadIdOrSelf(id, opts),
            });
          },
        ),
      );
  };

  registerDecision(
    "approve",
    "Approve a command, file-change, or plan interaction for this turn",
  );

  interactions
    .command("grant <interactionId> [id]")
    .description("Grant a permission interaction")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--scope <scope>",
      "Grant scope: turn or session (default: session if offered, else turn)",
    )
    .action(
      action(
        async (
          interactionId: string,
          id: string | undefined,
          opts: { json?: boolean; scope?: string; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const scope = parseScope(opts.scope);
          await submitResolution({
            getUrl,
            interactionId,
            threadId,
            json: opts.json,
            verb: "grant",
            build: (item) => {
              const approval = assertApproval(item);
              if (approval.payload.subject.kind !== "permission_grant") {
                throw new Error(
                  `Interaction ${item.id} is ${kindLabel(item)} and cannot be granted with this command.`,
                );
              }
              return buildPendingInteractionApprovalResolution(
                approval,
                selectGrantDecision(approval, scope),
              );
            },
            format: (sent, updated) =>
              formatApprovalResult(interactionId, sent, updated),
          });
        },
      ),
    );

  interactions
    .command("answer <interactionId> [id]")
    .description("Answer a user-question interaction")
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--choice <questionId=value>",
      "Select an option value; repeat for multi-select answers",
      collectOption,
      [],
    )
    .option(
      "--text <questionId=text>",
      "Provide a free-text answer",
      collectOption,
      [],
    )
    .action(
      action(
        async (
          interactionId: string,
          id: string | undefined,
          opts: {
            choice?: string[];
            json?: boolean;
            self?: boolean;
            text?: string[];
          },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          await submitResolution({
            getUrl,
            interactionId,
            threadId,
            json: opts.json,
            verb: "answer",
            build: (item) =>
              buildUserAnswers(item, opts.choice ?? [], opts.text ?? []),
            format: (_sent, updated) =>
              formatAnswerResult(interactionId, updated),
          });
        },
      ),
    );

  interactions
    .command("respond <interactionId> [id]")
    .description(
      "Answer a plugin form (a plugin's request or a provider's plugin-defined request) with a JSON value",
    )
    .option("--self", "Target the current thread (from ROOM_THREAD_ID)")
    .option("--json", "Print machine-readable JSON output")
    .requiredOption(
      "--value <json>",
      "The form's answer as JSON, in the shape the plugin's form defines",
    )
    .action(
      action(
        async (
          interactionId: string,
          id: string | undefined,
          opts: { json?: boolean; self?: boolean; value: string },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const value = parseJsonValueFlag(opts.value);
          const updated = await createCliRoomSdk(getUrl())
            .threads.interactions.respond({ interactionId, threadId, value })
            .catch((err: unknown) => {
              throw prependErrorContext(
                `Failed to respond to interaction ${interactionId}`,
                err,
              );
            });
          if (outputJson(opts, updated)) return;
          console.log(formatAnswerResult(interactionId, updated));
        },
      ),
    );

  registerDecision(
    "deny",
    "Deny a command, file-change, plan, or permission interaction",
  );
}
