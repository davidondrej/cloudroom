// What the user is writing in a prompt box: text, mentions, files, quoted chat messages and page notes.
// A quote or a page note shows as a short chip; `contexts` holds the full text behind it until send.
import {
  promptTextMentionSchema,
  type PromptInput,
  type PromptMentionResource,
  type PromptTextMention,
} from "@cloudroom/domain";
import { z } from "zod";
import { CREATE_AUTOMATION_PROMPT } from "./create-resource-prompts.js";
import {
  formatSubmittedMessageContextParts,
  parseMessageContextNumber,
  splitMessageContextSegments,
  updateCodeFenceState,
  type CodeFenceState,
} from "./message-context.js";
import { PAGE_TAG, parsePageNote, type PageNote } from "./page-notes.js";

/** A list where one bad entry is dropped instead of losing the whole draft. */
const tolerantList = <T>(item: z.ZodType<T>) =>
  z
    .array(item.nullable().catch(null))
    .transform((entries) => entries.flatMap((entry) => entry ?? []));

const attachmentSchema = z.object({
  type: z.enum(["localImage", "localFile"]),
  path: z.string(),
  name: z.string(),
  sizeBytes: z.number(),
  mimeType: z.string().optional(),
  sourceProjectId: z.string().optional(),
});
const mentionsSchema = tolerantList(promptTextMentionSchema);
const contextSchema = z.object({
  label: z.string(),
  text: z.string(),
  mentions: mentionsSchema.optional(),
});
const draftSchema = z.object({
  text: z.string().default(""),
  mentions: mentionsSchema.default([]),
  attachments: tolerantList(attachmentSchema).default([]),
  contexts: tolerantList(contextSchema).default([]),
});

export type PromptDraftAttachment = z.infer<typeof attachmentSchema>;
export type PromptDraftContext = z.infer<typeof contextSchema>;
export interface PromptDraftState {
  text: string;
  mentions: PromptTextMention[];
  attachments: PromptDraftAttachment[];
  contexts?: PromptDraftContext[];
}

interface TextRange {
  start: number;
  end: number;
}
interface Replacement extends TextRange {
  text: string;
  /** Mentions inside the new text, counted from its start. */
  mentions?: readonly PromptTextMention[];
}

const byPosition = (left: TextRange, right: TextRange) =>
  left.start - right.start || left.end - right.end;

const shifted = (mentions: readonly PromptTextMention[], offset: number) =>
  mentions.map((mention) => ({
    ...mention,
    start: mention.start + offset,
    end: mention.end + offset,
  }));

const isInside =
  (textLength: number) =>
  ({ start, end }: TextRange) =>
    start >= 0 && end > start && end <= textLength;

/** Sorts mentions and drops ranges the text can't have. */
export const normalizePromptTextMentions = (
  mentions: readonly PromptTextMention[],
  textLength: number,
): PromptTextMention[] =>
  mentions.filter(isInside(textLength)).sort(byPosition);

/**
 * The one place that swaps parts of a text while its mentions keep pointing at the right words.
 * A replacement overlapping an earlier one is skipped; a mention overlapping a replaced part goes.
 */
function replaceRanges(
  source: { text: string; mentions: PromptTextMention[] },
  replacements: readonly Replacement[],
): { text: string; mentions: PromptTextMention[] } {
  const applied: Replacement[] = [];
  for (const replacement of [...replacements].sort(byPosition)) {
    if (replacement.start >= (applied.at(-1)?.end ?? 0))
      applied.push(replacement);
  }
  if (applied.length === 0) return source;
  /** Where a position of the old text sits in the new one. */
  const move = (position: number) =>
    applied.reduce(
      (moved, { start, end, text }) =>
        end <= position ? moved + text.length - (end - start) : moved,
      position,
    );
  const untouched = source.mentions.filter(
    (mention) =>
      !applied.some(
        ({ start, end }) => mention.start < end && mention.end > start,
      ),
  );
  return {
    text: applied.reduceRight(
      (text, { start, end, text: next }) =>
        text.slice(0, start) + next + text.slice(end),
      source.text,
    ),
    mentions: [
      ...untouched.flatMap((mention) =>
        shifted([mention], move(mention.start) - mention.start),
      ),
      ...applied.flatMap(({ start, mentions = [] }) =>
        shifted(mentions, move(start)),
      ),
    ],
  };
}

export const emptyPromptDraftState = (): PromptDraftState => ({
  text: "",
  mentions: [],
  attachments: [],
});

export const isPromptDraftEmpty = (draft: PromptDraftState): boolean =>
  !draft.text && !draft.mentions.length && !draft.attachments.length;

const contextsField = (contexts: PromptDraftContext[]) =>
  contexts.length > 0 ? { contexts } : {};

export function parsePromptDraftStorage(
  rawValue: string | null,
): PromptDraftState {
  try {
    const { contexts, ...draft } = draftSchema.parse(
      JSON.parse(rawValue ?? ""),
    );
    return {
      ...draft,
      ...contextsField(
        contexts.map(({ mentions, ...context }) =>
          mentions?.length ? { ...context, mentions } : context,
        ),
      ),
    };
  } catch {
    return emptyPromptDraftState();
  }
}

export function serializePromptDraftStorage(
  draft: PromptDraftState,
): string | null {
  if (isPromptDraftEmpty(draft)) return null;
  const { text, mentions, attachments, contexts } = draft;
  return JSON.stringify({
    text,
    mentions: mentions.length > 0 ? mentions : undefined,
    attachments,
    contexts: contexts?.length ? contexts : undefined,
  });
}

export const arePromptDraftStatesEqual = (
  left: PromptDraftState,
  right: PromptDraftState,
): boolean =>
  serializePromptDraftStorage(left) === serializePromptDraftStorage(right);

function mergeAttachments(
  existing: PromptDraftAttachment[],
  added: readonly PromptDraftAttachment[],
): PromptDraftAttachment[] {
  const paths = new Set(existing.map(({ path }) => path));
  const fresh = added.filter(({ path }) => !paths.has(path) && paths.add(path));
  return fresh.length > 0 ? [...existing, ...fresh] : existing;
}

function addAttachments(
  state: PromptDraftState,
  added: readonly PromptDraftAttachment[],
): PromptDraftState {
  const attachments = mergeAttachments(state.attachments, added);
  return attachments === state.attachments ? state : { ...state, attachments };
}

export function appendQuoteToDraftText(
  state: PromptDraftState,
  quotedText: string,
): PromptDraftState {
  const quote = quotedText
    .replace(/\r\n?/gu, "\n")
    .replace(/^(>.*)\n[^\S\n]*\n(?=>)/gmu, "$1\n")
    .trim();
  if (!quote) return state;
  const block = quote.replace(/^.*$/gmu, (line) => (line ? `> ${line}` : ">"));
  return { ...state, text: `${state.text && `${state.text}\n`}${block}\n` };
}

export const appendQuoteAndAttachmentsToDraft = (
  state: PromptDraftState,
  quotedText: string,
  attachments: readonly PromptDraftAttachment[],
): PromptDraftState =>
  addAttachments(appendQuoteToDraftText(state, quotedText), attachments);

export const messageContextLine = (label: string): string =>
  `<context> ${label} </context>`;

/** Visits each line outside fenced code. Returns true when the text ends inside an open fence. */
function visitLinesOutsideFences(
  text: string,
  visit: (start: number, end: number) => void,
): boolean {
  let fence: CodeFenceState | null = null;
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const lineEnd = newline < 0 ? text.length : newline;
    const end =
      text[lineEnd - 1] === "\r" && lineEnd > start ? lineEnd - 1 : lineEnd;
    const next = updateCodeFenceState(fence, text, start, end);
    if (!fence && !next) visit(start, end);
    fence = next;
    start = lineEnd + 1;
  }
  return fence !== null;
}

interface ChipRange extends TextRange {
  label: string;
}

const matchChips = (text: string, offset = 0): ChipRange[] =>
  [...text.matchAll(/<context> (\[[^\]\n]+\]) <\/context>/gu)].map((match) => {
    const start = offset + match.index;
    return { start, end: start + match[0].length, label: match[1] ?? "" };
  });

/** Every chip in the text, except inside fenced code. */
export function findMessageContextLines(text: string): ChipRange[] {
  const chips: ChipRange[] = [];
  if (!text.includes("<context> [")) return chips;
  visitLinesOutsideFences(text, (start, end) => {
    chips.push(...matchChips(text.slice(start, end), start));
  });
  return chips;
}

/** Points the chips of renamed contexts at their new labels. */
const relabelChips = (
  chips: readonly ChipRange[],
  labels: ReadonlyMap<string, string>,
): Replacement[] =>
  chips.flatMap(({ start, end, label }) => {
    const next = labels.get(label);
    return next === undefined
      ? []
      : [{ start, end, text: messageContextLine(next) }];
  });

function contextLabel(text: string, messageNumber: number | null): string {
  const note = parsePageNote(text);
  if (note)
    return note.kind === "comment"
      ? `[comment ${note.number}]`
      : "[page element]";
  const words = text.split(/\s+/u).filter(Boolean).length;
  const number = messageNumber === null ? "" : ` #${messageNumber}`;
  return `[message${number} - ${words} ${words === 1 ? "word" : "words"}]`;
}

const sameContent = (left: PromptDraftContext, right: PromptDraftContext) =>
  left.text === right.text &&
  JSON.stringify(left.mentions ?? []) === JSON.stringify(right.mentions ?? []);

/** The context under a label no other text uses: `[…]`, else `[… (2)]`, `[… (3)]`. */
function withUniqueLabel(
  context: PromptDraftContext,
  used: readonly PromptDraftContext[],
  reserved?: ReadonlySet<string>,
): PromptDraftContext {
  const base = context.label.replace(/\]$/u, "");
  const closing = context.label.slice(base.length);
  let { label } = context;
  const isTaken = () =>
    reserved?.has(label) ||
    used.some((other) => other.label === label && !sameContent(other, context));
  for (let count = 2; isTaken(); count += 1)
    label = `${base} (${count})${closing}`;
  return { ...context, label };
}

const putContext = (
  contexts: readonly PromptDraftContext[],
  context: PromptDraftContext,
) => [...contexts.filter(({ label }) => label !== context.label), context];

export function appendMessageContextToDraft(
  state: PromptDraftState,
  messageText: string,
  messageNumber: number | null,
  attachments: readonly PromptDraftAttachment[] = [],
): PromptDraftState {
  const text = messageText.trim();
  if (!text) return addAttachments(state, attachments);
  const used = state.contexts ?? [];
  const gap = !state.text || state.text.endsWith("\n") ? "" : "\n";
  const context = withUniqueLabel(
    { label: contextLabel(text, messageNumber), text },
    used,
  );
  return addAttachments(
    {
      ...state,
      text: `${state.text}${gap}${messageContextLine(context.label)}\n`,
      contexts: putContext(used, context),
    },
    attachments,
  );
}

/** Adds a comment on its own line, or a tag right where the text ends. */
export function appendPageNoteToDraft(
  state: PromptDraftState,
  text: string,
): PromptDraftState {
  const used = state.contexts ?? [];
  const context = withUniqueLabel(
    { label: contextLabel(text, null), text },
    used,
  );
  const [space, hasSpace] =
    parsePageNote(text)?.kind === "element"
      ? [" ", /(?:^|\s)$/u]
      : ["\n", /(?:^|\n)$/u];
  const gap = hasSpace.test(state.text) ? "" : space;
  return {
    ...state,
    text: `${state.text}${gap}${messageContextLine(context.label)}${space}`,
    contexts: putContext(used, context),
  };
}

/** The comments whose chips are still in the text. */
export function pageCommentsInDraft({
  text,
  contexts = [],
}: PromptDraftState): Extract<PageNote, { kind: "comment" }>[] {
  const shown = new Set(findMessageContextLines(text).map(({ label }) => label));
  return contexts.flatMap((context) => {
    const note = shown.has(context.label) ? parsePageNote(context.text) : null;
    return note?.kind === "comment" ? [note] : [];
  });
}

/** In a sent message, a tag reads as one word of its sentence again. */
export function showPageElementsInline(
  text: string,
  mentions: readonly PromptTextMention[],
): { text: string; mentions: PromptTextMention[] } {
  const tags = splitMessageContextSegments(text).flatMap((segment) => {
    const note =
      segment.kind === "context" ? parsePageNote(segment.text) : null;
    if (note?.kind !== "element") return [];
    const word = `@${note.name}`;
    const resource = {
      kind: "plugin" as const,
      pluginId: PAGE_TAG,
      icon: "Cursor",
      itemId: note.selector || note.name,
      label: note.name,
    };
    return [
      {
        start: segment.start,
        end: segment.end,
        text: word,
        mentions: [{ start: 0, end: word.length, resource }],
      },
    ];
  });
  return replaceRanges({ text, mentions: [...mentions] }, tags);
}

/** A quote can land before its message number is known; this fills the number in later. */
export function numberMessageContextInDraft(
  state: PromptDraftState,
  messageText: string,
  messageNumber: number,
): PromptDraftState {
  const text = messageText.trim();
  const contexts = state.contexts ?? [];
  const target = contexts.find(
    (context) =>
      context.text === text &&
      parseMessageContextNumber(context.label) === null,
  );
  if (!target) return state;
  const others = contexts.filter(({ label }) => label !== target.label);
  const numbered = withUniqueLabel(
    { ...target, label: contextLabel(text, messageNumber) },
    others,
  );
  // Also inside fenced code: a fence above the chip may only be open until the user closes it.
  return {
    ...state,
    ...replaceRanges(
      state,
      relabelChips(
        matchChips(state.text),
        new Map([[target.label, numbered.label]]),
      ),
    ),
    contexts: contexts
      .filter(({ label }) => label !== numbered.label)
      .map((context) =>
        context.label === target.label
          ? { ...context, label: numbered.label }
          : context,
      ),
  };
}

/** Puts a draft that failed to send above what the user typed since. Null when that would swallow it. */
export function prependPromptDraft(
  failed: PromptDraftState,
  current: PromptDraftState,
): PromptDraftState | null {
  // Below an unclosed code fence the current text would turn into code.
  if (visitLinesOutsideFences(failed.text, () => {})) return null;
  const contexts = new Map(
    failed.contexts?.map((context) => [context.label, context]),
  );
  const labels = new Map<string, string>();
  for (const context of current.contexts ?? []) {
    const others = current.contexts
      ?.map(({ label }) => label)
      .filter((label) => label !== context.label);
    const unique = withUniqueLabel(
      context,
      [...contexts.values()],
      new Set(others),
    );
    labels.set(context.label, unique.label);
    contexts.set(unique.label, unique);
  }
  const below = replaceRanges(
    current,
    relabelChips(findMessageContextLines(current.text), labels),
  );
  const above = `${failed.text}\n\n`;
  return {
    text: above + below.text,
    mentions: [...failed.mentions, ...shifted(below.mentions, above.length)],
    attachments: [
      ...failed.attachments,
      ...current.attachments.filter(
        ({ path }) => !failed.attachments.some((sent) => sent.path === path),
      ),
    ],
    ...contextsField([...contexts.values()]),
  };
}

function isAutomationCommand(resource: PromptMentionResource): boolean {
  if (resource.kind !== "command") return false;
  const { trigger, name, source, origin } = resource;
  return (
    trigger === "/" &&
    source === "command" &&
    origin === "user" &&
    ["automation", "loop"].includes(name)
  );
}

export function promptDraftToInput(draft: PromptDraftState): PromptInput[] {
  const text = draft.text.trim();
  const trimmedStart = draft.text.length - draft.text.trimStart().length;
  const mentions = normalizePromptTextMentions(
    shifted(draft.mentions, -trimmedStart).map((mention) => ({
      ...mention,
      start: Math.max(mention.start, 0),
      end: Math.min(mention.end, text.length),
    })),
    text.length,
  );
  const contexts = new Map(
    draft.contexts?.map((context) => [context.label, context]),
  );
  const automations = mentions
    .filter(({ resource }) => isAutomationCommand(resource))
    .map(({ start, end }) => ({
      start,
      end,
      text: CREATE_AUTOMATION_PROMPT.trimEnd(),
    }));
  const quotes = findMessageContextLines(text).flatMap(
    ({ start, end, label }) => {
      const context = contexts.get(label);
      if (!context) return [];
      const block = formatSubmittedMessageContextParts(context.text, label);
      const inner = shifted(context.mentions ?? [], block.bodyOffset);
      return [{ start, end, text: block.text, mentions: inner }];
    },
  );
  const input: PromptInput[] = [];
  if (text) {
    const sent = replaceRanges({ text, mentions }, [...automations, ...quotes]);
    const sentMentions = normalizePromptTextMentions(
      sent.mentions,
      sent.text.length,
    );
    input.push({ type: "text", text: sent.text, mentions: sentMentions });
  }
  for (const { type, path, name, sizeBytes, mimeType } of draft.attachments) {
    input.push(
      type === "localImage"
        ? { type, path }
        : {
            type,
            path,
            name,
            ...(sizeBytes > 0 ? { sizeBytes } : {}),
            ...(mimeType ? { mimeType } : {}),
          },
    );
  }
  return input;
}

/** The way back, for editing a sent or queued message. */
export function promptInputToDraft(
  input: readonly PromptInput[],
): PromptDraftState {
  const visible = input.filter(({ visibility }) => visibility !== "agent-only");
  const typed = visible.flatMap((part) =>
    part.type === "text" && part.text.trim() ? [part] : [],
  );
  // Chips the user typed by hand must not start pointing at a real quote. A quote's own text can't clash.
  const reserved = new Set(
    typed
      .flatMap(({ text }) => splitMessageContextSegments(text))
      .flatMap(({ kind, text }) =>
        kind === "text" ? findMessageContextLines(text) : [],
      )
      .map(({ label }) => label),
  );
  const draft = emptyPromptDraftState();
  let contexts: PromptDraftContext[] = [];
  for (const { text: source, mentions: found } of typed) {
    const part = {
      text: source,
      mentions: found.filter(isInside(source.length)),
    };
    const chips = splitMessageContextSegments(source).flatMap((block) => {
      if (block.kind !== "context") return [];
      const { bodyStart, bodyEnd, start, end, text, messageNumber } = block;
      const inside = shifted(
        part.mentions.filter(
          (mention) => mention.start >= bodyStart && mention.end <= bodyEnd,
        ),
        -bodyStart,
      );
      const context = withUniqueLabel(
        {
          label: contextLabel(text, messageNumber),
          text,
          ...(inside.length > 0 ? { mentions: inside } : {}),
        },
        contexts,
        reserved,
      );
      contexts = putContext(contexts, context);
      return [{ start, end, text: messageContextLine(context.label) }];
    });
    const { text, mentions } = replaceRanges(part, chips);
    if (draft.text) draft.text += "\n\n";
    draft.mentions.push(...shifted(mentions, draft.text.length));
    draft.text += text;
  }
  for (const part of visible) {
    if (part.type !== "localImage" && part.type !== "localFile") continue;
    const file = part.type === "localFile" ? part : null;
    const path = part.path.trim();
    draft.attachments.push({
      type: part.type,
      path: part.path,
      name: file?.name ?? (path.split("/").at(-1) || path || "Attachment"),
      sizeBytes: file?.sizeBytes ?? 0,
      ...(file?.mimeType ? { mimeType: file.mimeType } : {}),
    });
  }
  return { ...draft, ...contextsField(contexts) };
}

/** Attachments kept in the project's own store: not absolute paths, drive paths or URLs. */
export const getProjectStoredPromptAttachmentPaths = (
  attachments: readonly PromptDraftAttachment[],
): string[] => [
  ...new Set(
    attachments
      .map(({ path }) => path)
      .filter((path) => !/^(?:[\\/]|[a-z][a-z\d+.-]*:)/iu.test(path)),
  ),
];
