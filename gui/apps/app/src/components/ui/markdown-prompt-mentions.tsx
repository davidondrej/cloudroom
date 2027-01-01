import { normalizePromptTextMentions } from "@cloudroom/client-core";
import type { PromptTextMention } from "@cloudroom/domain";
import { PromptMentionPill } from "@/components/thread/timeline/ConversationMessageMentions.js";
import { useLiveThreadName } from "@/components/thread/ThreadTitleMentions.js";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { TimelineTitleLinkResolver } from "@/components/thread/timeline/TimelineTitleView.js";
import type { Processor, Tokenizer } from "./markdown-gfm.js";
import { normalizeLocalFileMarkdownLinks } from "./markdown-local-file-link-normalize.js";
import { normalizeMathFences } from "./markdown-math-fences.js";
import {
  composeMarkdownOffsetMaps,
  markdownOffsetMaps,
  type MarkdownOffsetMaps,
  type MarkdownTextEdit,
} from "./markdown-normalization-edits.js";
import { normalizePromptBlockquoteBoundaries } from "./markdown-prompt-blockquote-boundaries.js";

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Maps unchanged saved mention text into the final preprocessed Markdown body. */
export function markdownNormalizationOffsets(
  source: string,
  normalizeLinks: boolean,
  normalizeBlockquotes: boolean,
  normalizeBody = true,
): MarkdownOffsetMaps {
  // Stages without edits are identity maps, so skip allocating them.
  let maps: MarkdownOffsetMaps | null = null;
  const apply = (stageSource: string, edits: readonly MarkdownTextEdit[]) => {
    if (edits.length === 0) return;
    const stage = markdownOffsetMaps(stageSource, edits);
    maps = maps ? composeMarkdownOffsetMaps(maps, stage) : stage;
  };

  const linkEdits: MarkdownTextEdit[] = [];
  const linked = normalizeLinks
    ? normalizeLocalFileMarkdownLinks(source, linkEdits)
    : source;
  apply(source, linkEdits);

  const blockquoteEdits: MarkdownTextEdit[] = [];
  const bounded = normalizeBlockquotes
    ? normalizePromptBlockquoteBoundaries(linked, blockquoteEdits)
    : linked;
  apply(linked, blockquoteEdits);

  if (normalizeBody) {
    const frontmatter = FRONTMATTER_RE.exec(bounded)?.[0].length ?? 0;
    if (frontmatter) {
      apply(bounded, [{ start: 0, end: frontmatter, replacement: "" }]);
    }
    const bodySource = bounded.slice(frontmatter);
    const mathEdits: MarkdownTextEdit[] = [];
    normalizeMathFences(bodySource, mathEdits);
    apply(bodySource, mathEdits);
  }
  return maps ?? markdownOffsetMaps(source, []);
}

interface PromptMention {
  resource: PromptTextMention["resource"];
  serializedText: string;
}

export type PromptMentionIndex = ReadonlyMap<number, PromptMention>;

export interface MarkdownPromptMentions<T = readonly PromptTextMention[]> {
  mentions: T;
  resolveLinkHref?: TimelineTitleLinkResolver;
  resolveMentionLink?: PromptMentionLinkResolver;
}

export interface PromptMentionElementProps {
  "data-mention-start"?: number;
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "room-prompt-mention": PromptMentionElementProps;
    }
  }
}

export function indexPromptMentions(
  text: string,
  mentions: readonly PromptTextMention[],
  body: string,
  /** Called lazily, only when there is a mention to map. */
  normalizedOffsets: () => MarkdownOffsetMaps,
  bodyStart = 0,
): PromptMentionIndex {
  const indexed = new Map<number, PromptMention>();
  let offsets: MarkdownOffsetMaps | null = null;
  let cursor = bodyStart;
  for (const { start, end, resource } of normalizePromptTextMentions(
    mentions,
    text.length,
  )) {
    if (start < cursor || !Number.isInteger(start) || !Number.isInteger(end)) {
      continue;
    }
    const serializedText = text.slice(start, end);
    offsets ??= normalizedOffsets();
    let mappedStart = -1;
    let mappedEnd = -1;
    for (let offset = start; offset < end; offset++) {
      const mapped = offsets.characters[offset] ?? -1;
      if (mapped < 0 || (mappedEnd >= 0 && mapped !== mappedEnd)) {
        mappedStart = -1;
        break;
      }
      if (offset === start) mappedStart = mapped;
      mappedEnd = mapped + 1;
    }
    cursor = end;
    if (mappedStart >= 0 && body.startsWith(serializedText, mappedStart)) {
      indexed.set(mappedStart, { resource, serializedText });
    }
  }
  return indexed;
}

interface Compiler {
  enter(node: object, token: object): void;
  exit(token: object): void;
}

const LESS_THAN = 60;
const BACKSLASH = 92;

// Keep standalone prompt tags separate. CommonMark still owns raw HTML blocks.
const PROMPT_TAG =
  /^<\/?(?!(?:pre|script|style|textarea)(?:[ \t]|>))[a-z][\w.:-]*(?:[ \t][^<>]*)?>[ \t]*$/i;
const tokenizePromptTag: Tokenizer = function (effects, ok, nok) {
  const self = this;
  // The outer token keeps a following --- from turning the tag into a heading.
  effects.enter("promptTag");
  effects.enter("paragraph");
  effects.enter("data");
  return function line(code) {
    if (code !== null && code >= -2) {
      effects.consume(code);
      return line;
    }
    effects.exit("data");
    effects.exit("paragraph");
    const tag = self.sliceSerialize(effects.exit("promptTag"));
    return PROMPT_TAG.test(tag) ? ok(code) : nok(code);
  };
};

// Tokenize only inline prose, so code and link destinations stay literal and
// Markdown punctuation inside a file name cannot break up a mention.
export function remarkPromptMentions(
  this: unknown,
  mentions: PromptMentionIndex,
) {
  const data = (this as Processor).data();
  const extensions = (data.micromarkExtensions ??= []);
  extensions.push({ flow: { [LESS_THAN]: { tokenize: tokenizePromptTag } } });
  if (!mentions.size) return;
  const tokenize: Tokenizer = function (effects, ok, nok) {
    const { offset } = this.now();
    const mention = mentions.get(offset);
    if (!mention) {
      // Preserve a literal backslash immediately before a saved mention.
      return (code) => {
        if (code !== BACKSLASH || !mentions.has(offset + 1)) return nok(code);
        effects.enter("data");
        effects.consume(code);
        effects.exit("data");
        return ok;
      };
    }
    let remaining = mention.serializedText.length;
    effects.enter("promptMention");
    return function consume(code) {
      if (!remaining) {
        effects.exit("promptMention");
        return ok(code);
      }
      if (code === null || code < 0) return nok(code);
      effects.consume(code);
      remaining--;
      return consume;
    };
  };

  const text: Record<number, { tokenize: Tokenizer }> = {
    [BACKSLASH]: { tokenize },
  };
  for (const { serializedText } of mentions.values()) {
    text[serializedText.charCodeAt(0)] = { tokenize };
  }
  extensions.push({ text, autolinkBoundary: { null: mentions } });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      promptMention(this: Compiler, token: { start: { offset: number } }) {
        this.enter(
          {
            type: "promptMention",
            value: mentions.get(token.start.offset)?.serializedText,
            data: {
              hName: "room-prompt-mention",
              hProperties: { dataMentionStart: token.start.offset },
            },
          },
          token,
        );
        this.exit(token);
      },
    },
  });
}

export function PromptMentionView({
  mentions,
  resolveLinkHref,
  resolveMentionLink,
  ...props
}: PromptMentionElementProps & MarkdownPromptMentions<PromptMentionIndex>) {
  const mention = mentions.get(props["data-mention-start"] ?? -1);
  const saved = mention?.resource;
  const label = useLiveThreadName(
    saved?.kind === "thread" ? saved.threadId : null,
    saved?.label ?? "",
  );
  if (mention === undefined) return null;
  const { serializedText } = mention;
  const resource = { ...mention.resource, label };
  return (
    <PromptMentionPill
      resource={resource}
      resolveMentionLink={resolveMentionLink}
      serializedText={serializedText}
      linkHref={
        resource.kind === "thread"
          ? (resolveLinkHref?.({
              kind: "thread",
              threadId: resource.threadId,
            }) ?? undefined)
          : undefined
      }
    />
  );
}
