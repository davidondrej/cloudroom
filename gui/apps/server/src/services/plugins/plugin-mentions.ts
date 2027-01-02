import {
  EXPERIMENT_RULES,
  storedFileNote,
  type PromptInput,
} from "@cloudroom/domain";
import {
  CLOUDROOM_COMMANDS,
  findStandaloneSlashCommands,
  isCloudroomCommand,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { resolvePluginMention } from "./plugin-agent-contributions.js";

type PluginMentionRef = Extract<
  Extract<PromptInput, { type: "text" }>["mentions"][number]["resource"],
  { kind: "plugin" }
>;

function extractUniquePluginMentions(
  inputs: readonly PromptInput[],
): PluginMentionRef[] {
  const seenKeys = new Set<string>();
  const unique: PluginMentionRef[] = [];

  for (const part of inputs) {
    if (part.type !== "text") continue;
    for (const mention of part.mentions) {
      if (mention.resource.kind !== "plugin") continue;
      const dedupeKey = `${mention.resource.pluginId}::${mention.resource.itemId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      unique.push(mention.resource);
    }
  }
  return unique;
}

/** How the agent gets the message's files that are in cloud storage. A retry already carries this. */
function storedFileInputs(input: readonly PromptInput[]): PromptInput[] {
  const sent = new Set(
    input.map((part) => (part.type === "text" ? part.text : null)),
  );
  return input.flatMap((part): PromptInput[] => {
    const text = storedFileNote(part);
    return text === null || sent.has(text)
      ? []
      : [{ type: "text", text, mentions: [], visibility: "agent-only" }];
  });
}

/** What the agent alone reads after the message: its plugin mentions' context, then how to get its stored files. */
export async function resolvePluginMentionContextInputs(
  input: readonly PromptInput[],
  threadId?: string,
): Promise<PromptInput[]> {
  const refs = extractUniquePluginMentions(input);
  if (refs.length === 0) return storedFileInputs(input);

  const resolvedParts: PromptInput[] = [];
  for (const ref of refs) {
    const outcome = await resolvePluginMention({
      pluginId: ref.pluginId,
      itemId: ref.itemId,
      ...(threadId ? { threadId } : {}),
    });
    if (!outcome.ok) {
      throw new ApiError(
        422,
        "plugin_mention_resolve_failed",
        `Could not resolve @${ref.label} (plugin "${ref.pluginId}"): ${outcome.error}`,
      );
    }

    resolvedParts.push({
      type: "text",
      text: `Context for @${ref.label} (resolved by plugin "${ref.pluginId}"):\n\n${outcome.context}`,
      mentions: [],
      visibility: "agent-only",
    });

    for (const img of outcome.images) {
      if (img.context !== undefined && img.context.trim().length > 0) {
        resolvedParts.push({
          type: "text",
          text: img.context,
          mentions: [],
          visibility: "agent-only",
        });
      }
      if (img.type === "image") {
        resolvedParts.push({
          type: "image",
          url: img.url,
          visibility: "agent-only",
        });
      } else {
        resolvedParts.push({
          type: "localImage",
          path: img.path,
          visibility: "agent-only",
        });
      }
    }
  }
  return [...resolvedParts, ...storedFileInputs(input)];
}

/** Leads a command's rules, so a failed message's rules are never carried to the next one. */
const rulesHead = (name: string) =>
  `[Cloudroom] The user sent /${name}. Rules for this message:\n\n`;

export const isCommandRules = (part: PromptInput): boolean =>
  part.type === "text" &&
  part.visibility === "agent-only" &&
  CLOUDROOM_COMMANDS.some(({ name }) => part.text.startsWith(rulesHead(name)));

/** Whether a message uses a Cloudroom command: it has the command's chip, or `typed` finds it in its text. A skill or
 *  the user's own command of the same name, picked as a chip, stays theirs. */
function uses(
  input: readonly PromptInput[],
  name: string,
  typed: (text: string) => boolean,
): boolean {
  const texts = input.flatMap((part) =>
    part.type === "text" && part.visibility !== "agent-only" ? [part] : [],
  );
  const named = texts
    .flatMap((part) => part.mentions.map(({ resource }) => resource))
    .filter((chip) => chip.kind === "command" && chip.name === name);
  return named.length
    ? named.some(isCloudroomCommand)
    : texts.some((part) => typed(part.text));
}

/** Whether a new thread's first message makes it an experiment. Typed, only at its start: a prompt can also be about
 *  the command. */
export const asksForExperiment = (input: readonly PromptInput[]): boolean =>
  uses(input, "experiment", (text) => /^\s*\/experiment(?!\S)/.test(text));

/**
 * Cloudroom's own slash commands (`/swarm`): the rules their plugin holds, as hidden text.
 * They go first, so no harness runs the typed `/swarm` as a command of its own.
 * A message is one when it has the command's chip, or contains it as a standalone typed `/command`.
 * `toCloud`: a Local thread whose agents go to Cloud, which has rules of its own.
 */
export async function resolvePluginCommandInputs(
  input: readonly PromptInput[],
  toCloud = false,
  senderThreadId?: string | null,
): Promise<PromptInput[]> {
  // A retry already carries the rules.
  if (input.some(isCommandRules)) return [];
  const rules: PromptInput[] = [];
  for (const command of CLOUDROOM_COMMANDS) {
    // Another thread can mention a command in prose without the user invoking it.
    const typed = (text: string) =>
      !senderThreadId &&
      findStandaloneSlashCommands(text).some(
        ({ name }) => name === command.name,
      );
    if (!uses(input, command.name, typed)) continue;
    const outcome =
      "pluginId" in command
        ? await resolvePluginMention({
            pluginId: command.pluginId,
            itemId: `command:${command.name}${toCloud ? "-cloud" : ""}`,
          })
        : { ok: true as const, context: EXPERIMENT_RULES };
    // Plugin off: the message goes as typed.
    if (!outcome.ok) continue;
    rules.push({
      type: "text",
      text: rulesHead(command.name) + outcome.context,
      mentions: [],
      visibility: "agent-only",
    });
  }
  return rules;
}

/** A message with its plugins' hidden text: a command's rules first, mention context last. */
export async function withPluginContext(
  input: PromptInput[],
  threadId?: string,
  senderThreadId?: string | null,
): Promise<PromptInput[]> {
  const [rules, context] = await Promise.all([
    resolvePluginCommandInputs(input, false, senderThreadId === threadId ? null : senderThreadId),
    resolvePluginMentionContextInputs(input, threadId),
  ]);
  return rules.length + context.length
    ? [...rules, ...input, ...context]
    : input;
}
