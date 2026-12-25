// Queued messages: their one-line preview, and turning one back into a draft.
import type { PromptInput } from "@cloudroom/domain";
import { promptInputToDraft } from "./draft.js";
import { splitMessageContextSegments } from "./message-context.js";

const PREVIEW_MAX_CHARS = 140;

const attachmentsOf = (input: readonly PromptInput[]) =>
  input.flatMap((part) =>
    (part.type === "localImage" || part.type === "localFile") &&
    part.visibility !== "agent-only"
      ? [part]
      : [],
  );

export const countQueuedMessageAttachments = (
  input: readonly PromptInput[],
): number => attachmentsOf(input).length;

export const queuedInputToDraft = promptInputToDraft;

/** Quotes shrink to `[#7]` or `[Quote]`; a message that is only quotes shows what they say. */
function withShortQuotes(text: string): string {
  const segments = splitMessageContextSegments(text);
  const hasOwnText = segments.some(
    ({ kind, text: part }) => kind === "text" && part.trim(),
  );
  return segments
    .map((segment) => {
      if (segment.kind === "text") return segment.text;
      const ref = `[${segment.messageNumber === null ? "Quote" : `#${segment.messageNumber}`}]`;
      return hasOwnText ? ref : `${ref} ${segment.text}`;
    })
    .join(" ");
}

export function formatQueuedMessagePreview(
  input: readonly PromptInput[],
  options: { parseContextBlocks?: boolean; truncate?: boolean } = {},
): string {
  const { parseContextBlocks = true, truncate = true } = options;
  const texts = input.flatMap((part) =>
    part.type === "text" && part.visibility !== "agent-only" ? [part.text] : [],
  );
  const preview = (parseContextBlocks ? texts.map(withShortQuotes) : texts)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  if (preview) {
    return preview.length > PREVIEW_MAX_CHARS && truncate
      ? `${preview.slice(0, PREVIEW_MAX_CHARS - 1)}...`
      : preview;
  }
  const attachments = attachmentsOf(input);
  const [first] = attachments;
  if (!first) return "(empty message)";
  const path = first.path.trim();
  const name =
    (first.type === "localFile" && first.name) ||
    path.split(/[\\/]/u).at(-1) ||
    path ||
    "Attachment";
  return `Attachment only (${attachments.length === 1 ? name : `${attachments.length} files`})`;
}
