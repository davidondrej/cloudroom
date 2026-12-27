import {
  deepFreezePluginMetadata,
  DIRECTOR_PLUGIN_ID,
  isStandaloneBuiltinClearCommand,
  isStandaloneBuiltinCompactCommand,
  isStandaloneBuiltinContextCommand,
  isStandaloneBuiltinTeleportCommand,
  parsePersistedPluginMetadata,
  type JsonObject,
  type PromptInput,
} from "@cloudroom/domain";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { getAppSettings, getInstalledPlugin, latestContextResetSequence, listThreadPluginMetadataRows, threadCustomInstructions as sent, type DbConnection, type DbQueryConnection } from "@cloudroom/db";
import { renderTemplate } from "@cloudroom/templates";
import { ApiError } from "../../errors.js";
import { listPluginInstructionContributions } from "../plugins/plugin-agent-contributions.js";
import { appendTargetedSystemPromptRules } from "./targeted-system-prompts.js";

export const CUSTOM_INSTRUCTIONS_PLUGIN_ID = "custom-instructions";
const ORGANIZATION_PLUGIN_ID = "organization";
export const ORGANIZATION_PLUGIN_INSTRUCTIONS_HEADER = `The following instructions come from the Cloudroom plugin "${ORGANIZATION_PLUGIN_ID}":\n`;
export const PLUGIN_INSTRUCTION_MAX_CHARS = 4096;
/** The Organization plugin carries the team rules and one repo's rules, up to 4,000 characters each (ADR 0277). */
const ORG_INSTRUCTION_MAX_CHARS = 8_600;
export const pluginInstructionMaxChars = (pluginId: string) => (pluginId === ORGANIZATION_PLUGIN_ID ? ORG_INSTRUCTION_MAX_CHARS : PLUGIN_INSTRUCTION_MAX_CHARS);

type Context = import("@cloudroom/plugin-sdk").PluginInstructionContext;

/**
 * The system prompt for a Local or a Cloud thread: the shared lines plus that kind's own.
 * `vps`: the account has its own VPS connected (ADR 0319), so its Cloud threads may run there.
 * `uncensored`: the thread runs the Uncensored harness, which bills Cloud Credits (docs/scopes/uncensored.md).
 * `free`: the account is on the Free plan, so the agent asks before it starts a swarm in Cloud.
 */
export function cloudroomSystemPrompt(
  db: DbConnection,
  kind: "local" | "cloud",
  options: { vps?: boolean; ownCore?: boolean; uncensored?: boolean; free?: boolean; harness?: string; model?: string } = {},
): string | undefined {
  const settings = getAppSettings(db);
  if (!settings.systemPromptEnabled) return undefined;
  const base = renderTemplate("standardAgentAppendInstructions", {
    local: kind === "local" ? "on" : "",
    cloud: kind === "cloud" ? "on" : "",
    // A Cloud thread runs in a Cloudroom sandbox unless it runs on the user's own Core server (#3106).
    sandbox: kind === "cloud" && !options.ownCore ? "on" : "",
    ownCore: kind === "cloud" && options.ownCore ? "on" : "",
    bugReports: settings.bugReportsEnabled ? "on" : "",
    mac: process.platform === "win32" ? "" : "on",
    windows: process.platform === "win32" ? "on" : "",
    vps: options.vps ? "on" : "",
    director: getInstalledPlugin(db, DIRECTOR_PLUGIN_ID)?.enabled ? "on" : "",
    uncensored: options.uncensored ? "on" : "",
    free: options.free ? "on" : "",
  });
  // Cloud applies targeted rules in Core at spawn time so loops, snapshots, and cross-harness children stay exact.
  return kind === "local"
    ? appendTargetedSystemPromptRules(base, options.harness, options.model)
    : base;
}
type Input = { input: PromptInput[]; inputGroups?: PromptInput[][] };

export const EMPTY_PLUGIN_METADATA = deepFreezePluginMetadata({});

/** Frozen per-plugin metadata snapshots for one thread, keyed by plugin ID. */
export function pluginInstructionMetadata(
  db: DbQueryConnection,
  threadId: string,
  pluginIds: readonly string[],
): ReadonlyMap<string, JsonObject> {
  const byPlugin = new Map<string, JsonObject>();
  if (pluginIds.length === 0) return byPlugin;
  for (const row of listThreadPluginMetadataRows(db, threadId, pluginIds)) {
    const parsed = parsePersistedPluginMetadata(row.metadataJson);
    byPlugin.set(row.pluginId, parsed ? deepFreezePluginMetadata(parsed) : EMPTY_PLUGIN_METADATA);
  }
  return byPlugin;
}

/** A blank line before a plugin's header or one of Cloudroom's notes: where Core (children.rs `inherited_prompt`) and
 *  the website (source-threads.ts `SECTION`) end the Director's role in a prompt they pass on. An edited role's own such
 *  line gets a space on that blank line, so no part of the role reaches children (#5018). */
const SECTION_START =
  /(?<=^|\n)\n(?=The following instructions come from the Cloudroom plugin "|## Limited access(?:\n|$)|## Warm start(?:\n|$)|This project has no supported Git remote)/g;

/** Plugins whose instructions also reach Cloud threads, in their system prompt. Local threads get every plugin's
 *  (thread-runtime-config.ts); others, like Connect's remote-viewing hint, only fit Local threads. */
export function cloudPluginInstructions(
  db: DbQueryConnection,
  context: Context,
  { organization }: { organization: "include" | "exclude" | "only" },
): string | undefined {
  const contributions = listPluginInstructionContributions().filter(({ pluginId }) => {
    if (pluginId === ORGANIZATION_PLUGIN_ID) return organization !== "exclude";
    return organization !== "only" && pluginId === DIRECTOR_PLUGIN_ID;
  });
  const metadataByPlugin = pluginInstructionMetadata(db, context.threadId, contributions.map(({ pluginId }) => pluginId));
  const sections = contributions.flatMap(({ pluginId, provider }) => {
    let text: string | null = null;
    try { text = provider({ ...context, pluginMetadata: metadataByPlugin.get(pluginId) ?? EMPTY_PLUGIN_METADATA }); } catch { return []; }
    const body = text?.trim()
      ? text.slice(0, pluginInstructionMaxChars(pluginId))
      : "";
    return body
      ? [
          `The following instructions come from the Cloudroom plugin "${pluginId}":\n${pluginId === DIRECTOR_PLUGIN_ID ? body.replace(SECTION_START, " \n") : body}`,
        ]
      : [];
  });
  return sections.length ? sections.join("\n\n") : undefined;
}

export function resolveCustomInstructions(context: Context): string {
  const contribution = listPluginInstructionContributions().find(
    ({ pluginId }) => pluginId === CUSTOM_INSTRUCTIONS_PLUGIN_ID,
  );
  const text = contribution?.provider(context) ?? "";
  if (text.length > PLUGIN_INSTRUCTION_MAX_CHARS) {
    throw new ApiError(
      400,
      "invalid_request",
      "Custom instructions exceed 4096 characters. Shorten them in Settings.",
    );
  }
  return text.trim();
}

/** A thread gets its instructions again after this many messages, in case its agent drifted. */
const RESEND_AFTER_MESSAGES = 20;
const REMOVED = "None now. The user removed them, so the earlier ones no longer apply.";
const BLOCK = "<cloudroom_custom_instructions>";
/** Another agent's words for a thread's prompt: every opening or closing tag of the envelope these instructions come
 *  in, in any case or spacing, becomes `<_cloudroom_custom_instructions`, since agents trust it and every chat hides it.
 *  As `defuse` in web/lib/model.ts; safe text comes back unchanged. */
export const defuseInstructions = (text: string) => text.replace(/<\s*(?:\/\s*)?cloudroom_custom_instructions/gi, "<_cloudroom_custom_instructions");
const hashOf = (text: string) => (text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : "");

/**
 * The custom instructions this message must carry, or "" while the thread's agent still has the current ones.
 * A thread gets them on its first message, after they change, after its context is compacted or cleared, after the
 * copy it had may be lost (markCustomInstructionsLost), and every RESEND_AFTER_MESSAGES messages.
 * `fresh`: earlier messages may be gone (a new agent session, a rewind, an edited message), so send them again.
 * A thread that once had instructions and now has none is told so, the same way.
 */
export function dueCustomInstructions(db: DbQueryConnection, context: Context, fresh = false): string {
  const text = resolveCustomInstructions(context);
  const last = db.select().from(sent).where(eq(sent.threadId, context.threadId)).get();
  if (!text && !last) return "";
  const hash = hashOf(text);
  const resetAt = latestContextResetSequence(db, context.threadId);
  const has = last && !fresh && !last.resend && last.resetAt === resetAt && last.hash === hash;
  if (has && (!text || last.messages < RESEND_AFTER_MESSAGES)) {
    db.update(sent).set({ messages: last.messages + 1 }).where(eq(sent.threadId, context.threadId)).run();
    return "";
  }
  const row = { hash, resetAt, messages: 1, resend: false };
  db.insert(sent).values({ threadId: context.threadId, ...row }).onConflictDoUpdate({ target: sent.threadId, set: row }).run();
  return text || REMOVED;
}

/** The thread's copy may be gone: its message was cancelled or failed, or its agent got a new session. The next message carries one. */
export function markCustomInstructionsLost(db: DbQueryConnection, threadId: string): void {
  db.update(sent).set({ resend: true }).where(eq(sent.threadId, threadId)).run();
}

/** Whether a message carries the instructions block. */
export function carriesCustomInstructions(input: readonly PromptInput[]): boolean {
  return input.some((part) => part.type === "text" && part.text.includes(BLOCK));
}

/** Commands and empty messages never reach the agent as a message, so they carry no instructions. */
export function takesInstructions(input: PromptInput[]): boolean {
  return input.length > 0 &&
    !isStandaloneBuiltinCompactCommand(input) &&
    !isStandaloneBuiltinClearCommand(input) &&
    !isStandaloneBuiltinTeleportCommand(input) &&
    !isStandaloneBuiltinContextCommand(input);
}

export function appendCustomInstructions(
  input: PromptInput[],
  instructions: string,
): PromptInput[] {
  if (!instructions || !takesInstructions(input)) return input;
  return [
    ...input,
    {
      type: "text",
      text: `\n${BLOCK}\nThe user's custom instructions. They apply to this whole thread until replaced:\n${instructions}\n</cloudroom_custom_instructions>`,
      mentions: [],
      visibility: "agent-only",
    },
  ];
}

/** `fresh`: this message starts a new agent session, which may have nothing from before. */
export function prepareCustomInstructionInput(
  db: DbQueryConnection,
  context: Context,
  original: Input,
  fresh = false,
): Input {
  const takes = takesInstructions(original.input);
  // A new session that starts without a message gets them with its first one.
  if (fresh && !takes) markCustomInstructionsLost(db, context.threadId);
  const input = takes
    ? appendCustomInstructions(original.input, dueCustomInstructions(db, context, fresh))
    : original.input;
  return withInstructionInput(original, input);
}

/** Keep the flattened input and the last queued message in sync. */
export function withInstructionInput(original: Input, input: PromptInput[]): Input {
  const groups = original.inputGroups;
  if (input === original.input) {
    return { input, ...(groups === undefined ? {} : { inputGroups: groups }) };
  }
  return {
    input,
    ...(groups === undefined
      ? {}
      : {
          inputGroups:
            groups.length === 0
              ? [input]
              : [
                  ...groups.slice(0, -1),
                  [...groups[groups.length - 1]!, input[input.length - 1]!],
                ],
        }),
  };
}

export function prepareCloudInstructionInput(
  prompt: { text: string; content?: unknown },
  instructions: string,
  limit: number,
): { text: string; content?: unknown } {
  const input: PromptInput[] = [
    { type: "text", text: prompt.text, mentions: [] },
  ];
  const enriched = appendCustomInstructions(input, instructions);
  const block = enriched === input ? null : enriched[enriched.length - 1]!;
  const text = enriched
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > limit) {
    throw new ApiError(
      400,
      "invalid_request",
      `Message plus custom instructions is too long (${Math.ceil(bytes / 1024)} KB). Cloud messages can be up to ${limit / 1024} KB. Shorten the message or custom instructions.`,
    );
  }
  return {
    text,
    ...(prompt.content === undefined
      ? {}
      : {
          content:
            block && Array.isArray(prompt.content)
              ? [...prompt.content, block]
              : prompt.content,
        }),
  };
}
