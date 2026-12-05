import { normalizePromptTextMentions } from "@cloudroom/client-core";
import type { ComponentType } from "react";
import type { Nodes, Parent, PhrasingContent } from "mdast";
import type { PromptTextMention } from "@cloudroom/domain";
import { PromptMentionPill } from "@/components/thread/timeline/ConversationMessageMentions.js";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type { TimelineTitleLinkResolver } from "@/components/thread/timeline/TimelineTitleView.js";

const SENTINEL_OPEN = "\uE000";
const SENTINEL_CLOSE = "\uE001";
const SENTINEL_RE = /\uE000(\d+)\uE001/gu;
const NON_NEGATIVE_INT_RE = /^\d+$/u;

export interface IndexedPromptMention {
  resource: PromptTextMention["resource"];
  serializedText: string;
}

export interface MarkdownPromptMentions {
  mentions: readonly PromptTextMention[];
  resolveLinkHref?: TimelineTitleLinkResolver;
  resolveMentionLink?: PromptMentionLinkResolver;
}

export interface PromptMentionElementProps {
  "data-mention-index"?: string;
}

export type PromptMentionViewProps = PromptMentionElementProps & {
  mentions: readonly IndexedPromptMention[];
  resolveLinkHref?: TimelineTitleLinkResolver;
  resolveMentionLink?: PromptMentionLinkResolver;
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "room-prompt-mention": PromptMentionElementProps;
    }
  }
}

export function substitutePromptMentions(
  text: string,
  mentions: readonly PromptTextMention[],
): { content: string; mentions: IndexedPromptMention[] } {
  const ordered = normalizePromptTextMentions(mentions, text.length);
  if (ordered.length === 0) return { content: text, mentions: [] };

  const indexed: IndexedPromptMention[] = [];
  let content = "";
  let cursor = 0;
  for (const mention of ordered) {
    if (mention.start < cursor) continue;
    content += `${text.slice(cursor, mention.start)}${SENTINEL_OPEN}${indexed.length}${SENTINEL_CLOSE}`;
    indexed.push({
      resource: mention.resource,
      serializedText: text.slice(mention.start, mention.end),
    });
    cursor = mention.end;
  }
  return { content: content + text.slice(cursor), mentions: indexed };
}

function splitSentinelText(value: string): PhrasingContent[] | null {
  const parts: PhrasingContent[] = [];
  let cursor = 0;
  for (const match of value.matchAll(SENTINEL_RE)) {
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index)) continue;
    const start = match.index;
    if (start > cursor) {
      parts.push({ type: "text", value: value.slice(cursor, start) });
    }
    parts.push({
      type: "text",
      value: "",
      data: {
        hName: "room-prompt-mention",
        hProperties: { dataMentionIndex: index },
      },
    });
    cursor = start + match[0].length;
  }
  if (parts.length === 0) return null;
  if (cursor < value.length) {
    parts.push({ type: "text", value: value.slice(cursor) });
  }
  return parts;
}

function rewritePromptMentions(parent: Parent): void {
  const children = parent.children;
  let next: Parent["children"] | null = null;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (
      child.type === "text" &&
      child.data?.hName === undefined &&
      child.value.includes(SENTINEL_OPEN)
    ) {
      const parts = splitSentinelText(child.value);
      if (parts !== null) {
        next ??= children.slice(0, i);
        next.push(...(parts as Parent["children"]));
        continue;
      }
    } else if ("children" in child && Array.isArray(child.children)) {
      rewritePromptMentions(child as Parent);
    }
    if (next !== null) next.push(child);
  }
  if (next !== null) parent.children = next;
}

export function remarkPromptMentions() {
  return (tree: Nodes): void => {
    if ("children" in tree && Array.isArray(tree.children)) {
      rewritePromptMentions(tree as Parent);
    }
  };
}

function parseMentionIndex(raw: unknown): number | null {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && NON_NEGATIVE_INT_RE.test(raw)
        ? Number(raw)
        : -1;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function PromptMentionView({
  mentions,
  resolveLinkHref,
  resolveMentionLink,
  ...props
}: PromptMentionViewProps) {
  const index = parseMentionIndex(props["data-mention-index"]);
  const mention = index === null ? undefined : mentions[index];
  if (mention === undefined) return null;
  const { resource, serializedText } = mention;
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

export function buildPromptMentionComponent(
  args: Omit<PromptMentionViewProps, keyof PromptMentionElementProps>,
): ComponentType<PromptMentionElementProps> {
  return function PromptMentionElement(props: PromptMentionElementProps) {
    return <PromptMentionView {...props} {...args} />;
  };
}
