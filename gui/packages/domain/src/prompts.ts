import { z } from "zod";
import { jsonObjectSchema } from "./json.js";
import {
  permissionModeRank,
  permissionModeValues,
  supportedPermissionMode,
} from "./permission-modes.js";
import { count, nonEmpty, text } from "./shapes.js";

export const reasoningLevelValues = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
  "persistent",
] as const;
export const reasoningLevelSchema = z.enum(reasoningLevelValues);
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;

export const serviceTierSchema = z.enum(["fast", "ultrafast", "default"]);
export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const instructionModeValues = ["append", "replace"] as const;
export const instructionModeSchema = z.enum(instructionModeValues);
export type InstructionMode = z.infer<typeof instructionModeSchema>;

export const permissionModeSchema = z.enum(permissionModeValues);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const permissionModeInputSchema = z.union([
  permissionModeSchema,
  z.literal("workspace-write").transform(() => "accept-edits" as const),
]);

/** Old records still hold modes we no longer offer. */
const recordedPermissionMode = z.enum([
  ...permissionModeValues,
  "workspace-write",
  "readonly",
]);
export type RecordedPermissionMode = z.infer<typeof recordedPermissionMode>;

export function clampPermissionModeToCeiling({
  ceiling,
  permissionMode,
  permissionModes = permissionModeValues,
}: {
  ceiling: PermissionMode;
  permissionMode: PermissionMode;
  permissionModes?: readonly PermissionMode[];
}): PermissionMode | null {
  const allowed =
    permissionModeRank(permissionMode) <= permissionModeRank(ceiling);
  return allowed
    ? permissionMode
    : supportedPermissionMode(ceiling, permissionModes);
}

export const permissionEscalationValues = ["ask", "deny"] as const;
export type PermissionEscalation = (typeof permissionEscalationValues)[number];
export const runtimePermissionScopeValues = ["workspace", "full"] as const;
export type RuntimePermissionScope =
  (typeof runtimePermissionScopeValues)[number];

const permissionEscalation = z.enum(permissionEscalationValues);
export const runtimePermissionPolicySchema = z.discriminatedUnion(
  "permissionMode",
  [
    z.object({
      permissionMode: z.literal("accept-edits"),
      permissionScope: z.literal("workspace"),
      approvalReviewer: z.literal("user"),
      permissionEscalation,
    }),
    z.object({
      permissionMode: z.literal("auto"),
      permissionScope: z.literal("workspace"),
      approvalReviewer: z.literal("automatic"),
      permissionEscalation,
    }),
    z.object({
      permissionMode: z.literal("full"),
      permissionScope: z.literal("full"),
      approvalReviewer: z.null(),
      permissionEscalation: z.null(),
    }),
  ],
);
export type RuntimePermissionPolicy = z.infer<
  typeof runtimePermissionPolicySchema
>;

export const promptMentionCommandTriggerValues = ["/"] as const;
export const promptMentionCommandTriggerSchema = z.enum(
  promptMentionCommandTriggerValues,
);
export type PromptMentionCommandTrigger = z.infer<
  typeof promptMentionCommandTriggerSchema
>;

export const promptMentionResourceSchema = z.preprocess(
  // Old saved prompts call a section a folder.
  (value) => {
    const old = value as { kind?: unknown; folderId?: unknown } | null;
    return old?.kind === "folder" && typeof old.folderId === "string"
      ? { ...old, kind: "section", sectionId: old.folderId }
      : value;
  },
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("thread"),
      threadId: text,
      projectId: text.optional(),
      label: text,
    }),
    z.object({ kind: z.literal("project"), projectId: text, label: text }),
    z.object({ kind: z.literal("section"), sectionId: text, label: text }),
    z.object({
      kind: z.literal("path"),
      source: z.enum(["workspace", "thread-storage"]),
      entryKind: z.enum(["file", "directory"]),
      path: text,
      label: text,
    }),
    z.object({
      kind: z.literal("command"),
      trigger: promptMentionCommandTriggerSchema,
      name: text,
      source: z.enum(["skill", "command"]),
      origin: z.enum(["builtin", "project", "user"]),
      label: text,
      argumentHint: text.nullable(),
      /** The provider that runs its own command, like Antigravity's `/swarm`. */
      harness: nonEmpty.optional(),
    }),
    z.object({
      kind: z.literal("plugin"),
      pluginId: text,
      icon: text.nullish(),
      itemId: text,
      label: text,
    }),
  ]),
);
export type PromptMentionResource = z.infer<typeof promptMentionResourceSchema>;
export type PromptMentionCommandOrigin = Extract<
  PromptMentionResource,
  { kind: "command" }
>["origin"];

export const promptTextMentionSchema = z.object({
  start: count,
  end: count,
  resource: promptMentionResourceSchema,
});
export type PromptTextMention = z.infer<typeof promptTextMentionSchema>;

const visibility = z.enum(["agent-only"]).optional();
export const promptInputSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text,
    mentions: z.array(promptTextMentionSchema).default([]),
    visibility,
  }),
  z.object({ type: z.literal("image"), url: z.string().url(), visibility }),
  z.object({ type: z.literal("localImage"), path: text, visibility }),
  z.object({
    type: z.literal("localFile"),
    path: text,
    name: text.optional(),
    sizeBytes: count.optional(),
    mimeType: text.optional(),
    visibility,
  }),
]);
export type PromptInput = z.infer<typeof promptInputSchema>;

/** How a click on a review button starts its message (docs/scopes/review-offers.md). */
export const REVIEW_WITH = "Review with ";
/** Whether a message asks for a code review: a `/…review` skill (not `/…preview`), or a click on a review button. Quoted messages don't count. */
export function asksForReview(message: string): boolean {
  const own = message.replace(/<context(?: message="[^"]*")?>\n[\s\S]*?\n<\/context>/gu, "");
  return /(?:^|\s)\/(?:[\w:-]*[a-oq-z\d_:-])?review\b/iu.test(own) || own.startsWith(REVIEW_WITH);
}
type TextPromptInput = Extract<PromptInput, { type: "text" }>;

// Agents get only a file's path, so files can be large. Images reach the model.
export const PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES = 10 * 1024 * 1024;
export const PROMPT_FILE_ATTACHMENT_LIMIT_BYTES = 100 * 1024 * 1024;
/** The most cloud storage takes in one file (web/lib/user-storage.ts). */
export const STORED_FILE_LIMIT_BYTES = 50_000_000_000;

/**
 * A file too big to attach goes to the account's cloud storage
 * (docs/scopes/storage-offering.md#too-big-to-attach). Its message carries a
 * `localFile` whose path is this plus the storage key. The slash keeps a key
 * without a folder readable as a path.
 */
const STORED_FILE_SCHEME = "cloud-storage:/";

export function storedFilePath(key: string): string {
  return `${STORED_FILE_SCHEME}${key}`;
}

/** Null for a path that is not in cloud storage. */
export function storedFileKey(path: string): string | null {
  return path.startsWith(STORED_FILE_SCHEME)
    ? path.slice(STORED_FILE_SCHEME.length)
    : null;
}

export function isStoredFile(
  part: { type?: unknown; path?: unknown } | null | undefined,
): boolean {
  return (
    part?.type === "localFile" &&
    typeof part.path === "string" &&
    storedFileKey(part.path) !== null
  );
}

/** Like the website: 1 GB is 1,000 MB. */
export function formatStoredSize(bytes: number): string {
  let unit = 0;
  for (; bytes >= 1000 && unit < 4; unit += 1) bytes /= 1000;
  return `${bytes.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${["B", "KB", "MB", "GB", "TB"][unit]}`;
}

/** What the agent is told about a file in cloud storage. Null for other parts. */
export function storedFileNote(part: PromptInput): string | null {
  const key = part.type === "localFile" ? storedFileKey(part.path) : null;
  if (part.type !== "localFile" || key === null) return null;
  const name = part.name ?? key.split("/").at(-1);
  const size = part.sizeBytes ? ` (${formatStoredSize(part.sizeBytes)})` : "";
  const quoted = `'${key.replaceAll("'", "'\\''")}'`;
  return `[Cloudroom] The user attached "${name}"${size}. It was too big to send, so it is in their cloud storage. Check free space, then download it outside the repo: \`room-cli storage get ${quoted} --out PATH\`. Or read it from the link \`room-cli storage link ${quoted}\` prints.`;
}

/** Untrusted text made safe for prompt data in `<tag>`: every opening or closing tag of it, in any case or spacing,
 *  becomes `<_tag`. As `defuse` in web/lib/model.ts; safe text comes back unchanged. */
export const defuse = (tag: string, text: string): string =>
  text.replace(new RegExp(`<\\s*(?:/\\s*)?${tag}`, "gi"), `<_${tag}`);

/** Headings only Cloudroom writes: who sent a message (an agent takes its user's Director as the user's go-ahead), and
 *  the note after a first message, which the app hides to its end (cloud-timeline.ts). */
const SENDER = /(\[\s*(?:bb\s+)?)message(?=\s+from\s+thread:)/gi;
const NOTE = /(\[\s*cloud)\s+(?=(?:workspace\s+context|fork)\])/gi;

/** Words from another agent, a person or a page for a thread's prompt: they never open or close the envelope
 *  Cloudroom's own instructions come in, since agents trust it and every chat hides it. A heading of ours in them reads
 *  `[quote from thread:X]` or `[Cloud-fork]`, never longer. Add a real one after this, never before. As `agentText` in
 *  web/lib/model.ts. */
export const defuseInstructions = (text: string): string =>
  defuse("cloudroom_custom_instructions", text)
    .replace(SENDER, "$1quote")
    .replace(NOTE, "$1-");

export const flattenPromptInputGroups = (
  groups: readonly PromptInput[][],
): PromptInput[] =>
  groups.flatMap((group, index) => {
    const gap: PromptInput = { type: "text", text: "\n\n", mentions: [] };
    return index > 0 ? [gap, ...group] : group;
  });

interface PromptCommandSelector {
  trigger: PromptMentionCommandTrigger;
  name: string;
}

const mentions =
  ({ trigger, name }: PromptCommandSelector) =>
  ({ resource }: PromptTextMention): boolean =>
    resource.kind === "command" &&
    resource.trigger === trigger &&
    resource.name === name;

export const promptInputHasCommandMention = (
  input: readonly PromptInput[],
  command: PromptCommandSelector,
): boolean =>
  input.some(
    (part) => part.type === "text" && part.mentions.some(mentions(command)),
  );

function withoutCommand(
  part: TextPromptInput,
  command: PromptCommandSelector,
): TextPromptInput {
  const isCommand = mentions(command);
  const cuts = part.mentions
    .filter(isCommand)
    .map(({ start, end }) => ({
      start,
      end: part.text[end] === " " ? end + 1 : end,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (cuts.length === 0) return part;

  let text = "";
  let position = 0;
  for (const cut of cuts) {
    text += part.text.slice(position, cut.start);
    position = cut.end;
  }
  const moved = (index: number) =>
    cuts.reduce(
      (at, cut) => (cut.end <= index ? at - (cut.end - cut.start) : at),
      index,
    );
  return {
    ...part,
    text: text + part.text.slice(position),
    mentions: part.mentions
      .filter(
        (mention) =>
          !isCommand(mention) &&
          cuts.every(
            (cut) => mention.end <= cut.start || mention.start >= cut.end,
          ),
      )
      .map((mention) => ({
        ...mention,
        start: moved(mention.start),
        end: moved(mention.end),
      })),
  };
}

export const removeCommandMentionsFromPromptInput = (
  input: readonly PromptInput[],
  command: PromptCommandSelector,
): PromptInput[] =>
  input.map((part) =>
    part.type === "text" ? withoutCommand(part, command) : part,
  );

const isStandaloneBuiltin =
  (name: string) =>
  (input: readonly PromptInput[]): boolean => {
    const command = { trigger: "/", name } as const;
    const texts = input.filter((part) => part.type === "text");
    const [found, ...others] = texts.flatMap(({ text, mentions: all }) =>
      all.filter(mentions(command)).map(({ start, end, resource }) => ({
        resource,
        covered: text.slice(start, end),
      })),
    );
    return (
      texts.length === input.length &&
      others.length === 0 &&
      found?.covered === `/${name}` &&
      found.resource.kind === "command" &&
      found.resource.source === "command" &&
      found.resource.origin === "builtin" &&
      texts.every((part) => withoutCommand(part, command).text.trim() === "")
    );
  };
export const isStandaloneBuiltinCompactCommand = isStandaloneBuiltin("compact");
export const isStandaloneBuiltinClearCommand = isStandaloneBuiltin("clear");
export const isStandaloneBuiltinTeleportCommand =
  isStandaloneBuiltin("teleport");
export const isStandaloneBuiltinContextCommand = isStandaloneBuiltin("context");

function builtinCommandInput(name: string, argument = ""): TextPromptInput {
  const command = `/${name}`;
  return {
    type: "text",
    text: argument ? `${command} ${argument}` : command,
    mentions: [
      {
        start: 0,
        end: command.length,
        resource: {
          kind: "command",
          trigger: "/",
          name,
          source: "command",
          origin: "builtin",
          label: name,
          argumentHint: null,
        },
      },
    ],
  };
}

export const createStandaloneBuiltinCompactCommandInput = (): PromptInput[] => [
  builtinCommandInput("compact"),
];
export const createStandaloneBuiltinClearCommandInput = (): PromptInput[] => [
  builtinCommandInput("clear"),
];
export const createBuiltinPlanCommandTextInput = (text: string) =>
  builtinCommandInput("plan", text);

const threadExecutionSourceSchema = z.enum([
  "client/thread/start",
  "client/turn/requested",
  "client/turn/start",
]);
export type ThreadExecutionSource = z.infer<typeof threadExecutionSourceSchema>;

export const callerExecutionInputSourceSchema = z.enum([
  "explicit",
  "client-preference",
]);
export type CallerExecutionInputSource = z.infer<
  typeof callerExecutionInputSourceSchema
>;

const modelChoice = {
  model: nonEmpty,
  serviceTier: serviceTierSchema,
  reasoningLevel: reasoningLevelSchema,
};
const execution = {
  ...modelChoice,
  permissionMode: permissionModeSchema,
  source: threadExecutionSourceSchema,
  seq: z.number().int().optional(),
};

export const resolvedThreadExecutionOptionsSchema = z.object(execution);
export type ResolvedThreadExecutionOptions = z.infer<
  typeof resolvedThreadExecutionOptionsSchema
>;
export type ThreadExecutionOptions = {
  [Option in keyof ResolvedThreadExecutionOptions]?:
    | ResolvedThreadExecutionOptions[Option]
    | undefined;
};

export const recordedThreadExecutionOptionsSchema = z.object({
  ...execution,
  permissionMode: recordedPermissionMode,
});
export type RecordedThreadExecutionOptions = z.infer<
  typeof recordedThreadExecutionOptionsSchema
>;

export const promptModeSchema = z.literal("plan");
export type PromptMode = z.infer<typeof promptModeSchema>;

export type SessionOptionSelections = Record<string, string | boolean>;

export const runtimeThreadExecutionOptionsSchema = z
  .object({
    ...modelChoice,
    promptMode: promptModeSchema.optional(),
    providerOptions: jsonObjectSchema,
  })
  .and(runtimePermissionPolicySchema);
export type RuntimeThreadExecutionOptions = z.infer<
  typeof runtimeThreadExecutionOptionsSchema
>;

export const projectExecutionDefaultsSchema = z.object({
  providerId: nonEmpty,
  ...modelChoice,
  permissionMode: permissionModeSchema,
});
export type ProjectExecutionDefaults = z.infer<
  typeof projectExecutionDefaultsSchema
>;

export const PROMPT_HISTORY_ENTRY_LIMIT = 50;
export type PromptHistoryScope = "project" | "thread";

export type PromptHistoryEntry = {
  id: string;
  createdAt: number;
  input: PromptInput[];
};

type Input = readonly PromptInput[];
export const arePromptHistoryInputsEqual = (left: Input, right: Input) =>
  JSON.stringify(left) === JSON.stringify(right);

/** Without repeats that follow each other. */
export function takeVisiblePromptHistoryEntries<
  Entry extends { input: Input },
>({ entries, limit }: { entries: readonly Entry[]; limit: number }): Entry[] {
  const visible: Entry[] = [];
  for (const entry of entries) {
    if (visible.length >= limit) break;
    const last = visible.at(-1);
    if (last && arePromptHistoryInputsEqual(last.input, entry.input)) continue;
    visible.push(entry);
  }
  return visible;
}
