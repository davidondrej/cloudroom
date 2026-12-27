import type { InlineCode, Nodes, Parent, PhrasingContent, Text } from "mdast";
import {
  isRawThreadId,
  RAW_THREAD_ID_PATTERN_SOURCE,
  type PromptTextMention,
} from "@cloudroom/domain";
import {
  PromptMentionPill,
  resolveThreadMentionResource,
} from "@/components/thread/timeline/ConversationMessageMentions.js";
import {
  isMentionBoundary,
  isMentionEndBoundary,
  isRawThreadIdBoundary,
  isRawThreadIdEndBoundary,
  useRawThreadMentionResource,
  useSidebarThreadMentionResource,
  useThreadMentionResource,
} from "@/components/thread/ThreadTitleMentions.js";
import type { TimelineTitleLinkResolver } from "@/components/thread/timeline/TimelineTitleView.js";

const MENTION_PREFIX = "@thread";
const MENTION_ID_RE = /^[A-Za-z0-9_-]+$/u;
const CHAR_REF_RE = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/iu;
const RAW_THREAD_ID_TEST_RE = new RegExp(RAW_THREAD_ID_PATTERN_SOURCE, "u");
const RAW_THREAD_ID_GLOBAL_RE = new RegExp(RAW_THREAD_ID_PATTERN_SOURCE, "gu");
const TEXT_MENTION_GLOBAL_RE = new RegExp(
  `@thread:([A-Za-z0-9_-]+)|(${RAW_THREAD_ID_PATTERN_SOURCE})`,
  "gu",
);

export interface ThreadMentionElementProps {
  "data-raw-thread-id"?: string;
  "data-raw-thread-inline-code"?: string;
  "data-thread-id"?: string;
}

export type ThreadMentionViewProps = ThreadMentionElementProps & {
  mentions: readonly PromptTextMention[];
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "room-thread-mention": ThreadMentionElementProps;
    }
  }
}

interface PhrasingContext {
  offsets: Map<object, number>;
  text: string;
}

function makeThreadMentionNode(
  threadId: string,
  raw = false,
  inlineCode = false,
): Text {
  return {
    type: "text",
    value: "",
    data: {
      hName: "room-thread-mention",
      hProperties: {
        dataThreadId: threadId,
        ...(raw ? { dataRawThreadId: threadId } : {}),
        ...(inlineCode ? { dataRawThreadInlineCode: "true" } : {}),
      },
    },
  };
}

function isPlainTextNode(node: unknown): node is Text {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as Text).type === "text" &&
    (node as Text).data?.hName === undefined
  );
}

type PhrasingContainer = Extract<
  Nodes,
  { type: "paragraph" | "heading" | "tableCell" }
>;

function isPhrasingContainer(node: Nodes): node is PhrasingContainer {
  return (
    node.type === "paragraph" ||
    node.type === "heading" ||
    node.type === "tableCell"
  );
}

function mayHaveCandidateInText(text: string): boolean {
  return text.includes(MENTION_PREFIX) || RAW_THREAD_ID_TEST_RE.test(text);
}

function mayHaveCandidateInMarkdown(markdown: string): boolean {
  if (CHAR_REF_RE.test(markdown)) return true;
  return mayHaveCandidateInText(
    markdown.includes("\\") ? markdown.replaceAll("\\", "") : markdown,
  );
}

function collectPhrasingContext(root: PhrasingContainer): PhrasingContext {
  const offsets = new Map<object, number>();
  let text = "";
  const append = (node: Nodes): void => {
    if (node.type === "text" || node.type === "inlineCode") {
      offsets.set(node, text.length);
      text += node.value;
    } else if (node.type === "image" || node.type === "imageReference") {
      text += node.alt ?? "";
    } else if (node.type === "break") {
      text += "\n";
    } else if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) append(child);
    }
  };
  append(root);
  return { offsets, text };
}

function undecoratedDirectiveName(node: unknown): string | null {
  if (typeof node !== "object" || node === null) return null;
  const candidate = node as {
    type?: unknown;
    name?: unknown;
    children?: unknown;
    attributes?: unknown;
  };
  return candidate.type === "textDirective" &&
    typeof candidate.name === "string" &&
    MENTION_ID_RE.test(candidate.name) &&
    Array.isArray(candidate.children) &&
    candidate.children.length === 0 &&
    typeof candidate.attributes === "object" &&
    candidate.attributes !== null &&
    !Array.isArray(candidate.attributes) &&
    Object.keys(candidate.attributes).length === 0
    ? candidate.name
    : null;
}

function scanTextMatches<T>(
  text: string,
  pattern: RegExp,
  onMatch: (match: RegExpExecArray, start: number, end: number) => T | null,
  onPlain: (slice: string) => T,
): T[] | null {
  const out: T[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    const item = onMatch(match, start, end);
    if (item === null) continue;
    if (start > cursor) out.push(onPlain(text.slice(cursor, start)));
    out.push(item);
    cursor = end;
  }
  if (out.length === 0) return null;
  if (cursor < text.length) out.push(onPlain(text.slice(cursor)));
  return out;
}

function splitTextMentions(
  node: Text,
  phrasing: PhrasingContext | null,
): PhrasingContent[] | null {
  const { value } = node;
  if (!mayHaveCandidateInText(value)) return null;
  const baseOffset = phrasing?.offsets.get(node) ?? 0;
  const rawContext = phrasing?.text ?? value;
  return scanTextMatches<PhrasingContent>(
    value,
    TEXT_MENTION_GLOBAL_RE,
    (match, start, end) => {
      const rawId = match[2];
      const threadId = match[1] ?? rawId;
      if (threadId === undefined) return null;
      const valid =
        rawId !== undefined
          ? isRawThreadIdBoundary(rawContext, baseOffset + start) &&
            isRawThreadIdEndBoundary(rawContext, baseOffset + end)
          : isMentionBoundary(value, start) && isMentionEndBoundary(value, end);
      return valid
        ? makeThreadMentionNode(threadId, rawId !== undefined)
        : null;
    },
    (slice) => ({ type: "text", value: slice }),
  );
}

export function splitRawThreadIdsInText(
  text: string,
): Array<{ rawThreadId: string | null; text: string }> {
  return (
    scanTextMatches<{ rawThreadId: string | null; text: string }>(
      text,
      RAW_THREAD_ID_GLOBAL_RE,
      (match, start, end) =>
        isRawThreadIdBoundary(text, start) &&
        isRawThreadIdEndBoundary(text, end)
          ? { rawThreadId: match[0], text: match[0] }
          : null,
      (slice) => ({ rawThreadId: null, text: slice }),
    ) ?? [{ rawThreadId: null, text }]
  );
}

function isRawThreadInlineCode(
  node: InlineCode,
  phrasing: PhrasingContext | null,
): boolean {
  if (!isRawThreadId(node.value)) return false;
  const offset = phrasing?.offsets.get(node) ?? 0;
  const ctxText = phrasing?.text ?? node.value;
  return (
    isRawThreadIdBoundary(ctxText, offset) &&
    isRawThreadIdEndBoundary(ctxText, offset + node.value.length)
  );
}

function transformChildren(
  parent: Parent,
  inLink: boolean,
  phrasing: PhrasingContext | null,
): void {
  const children = parent.children;
  let out: Parent["children"] | null = null;

  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;

    if (
      !inLink &&
      child.type === "inlineCode" &&
      isRawThreadInlineCode(child as InlineCode, phrasing)
    ) {
      out ??= children.slice(0, i);
      out.push(
        makeThreadMentionNode(
          (child as InlineCode).value,
          true,
          true,
        ) as Parent["children"][number],
      );
      continue;
    }

    if (!inLink && isPlainTextNode(child)) {
      const parts = splitTextMentions(child, phrasing);
      if (parts !== null) {
        out ??= children.slice(0, i);
        out.push(...(parts as Parent["children"]));
        continue;
      }
      if (out !== null) out.push(child);
      continue;
    }

    const directiveName = undecoratedDirectiveName(child);
    if (directiveName !== null) {
      const prev = out !== null ? out[out.length - 1] : children[i - 1];
      if (isPlainTextNode(prev) && prev.value.endsWith(MENTION_PREFIX)) {
        out ??= children.slice(0, i);
        const prefixStart = prev.value.length - MENTION_PREFIX.length;
        const next = children[i + 1];
        const hasEndBoundary =
          !isPlainTextNode(next) || isMentionEndBoundary(next.value, 0);

        if (
          inLink ||
          !isMentionBoundary(prev.value, prefixStart) ||
          !hasEndBoundary
        ) {
          out[out.length - 1] = {
            type: "text",
            value: `${prev.value}:${directiveName}`,
          } as Parent["children"][number];
        } else if (prefixStart === 0) {
          out[out.length - 1] = makeThreadMentionNode(
            directiveName,
          ) as Parent["children"][number];
        } else {
          out[out.length - 1] = {
            type: "text",
            value: prev.value.slice(0, prefixStart),
          } as Parent["children"][number];
          out.push(
            makeThreadMentionNode(directiveName) as Parent["children"][number],
          );
        }
        continue;
      }
      if (out !== null) out.push(child);
      continue;
    }

    if (child.type === "link" || child.type === "linkReference") {
      transformChildren(child as Parent, true, phrasing);
    } else if (isPhrasingContainer(child)) {
      const blockContext = collectPhrasingContext(child);
      if (mayHaveCandidateInText(blockContext.text)) {
        transformChildren(child, inLink, blockContext);
      }
    } else if ("children" in child && Array.isArray(child.children)) {
      transformChildren(child as Parent, inLink, phrasing);
    }

    if (out !== null) out.push(child);
  }

  if (out !== null) parent.children = out;
}

export function remarkThreadMentions() {
  return (tree: Nodes, file?: { value: unknown }): void => {
    if (
      typeof file?.value === "string" &&
      !mayHaveCandidateInMarkdown(file.value)
    ) {
      return;
    }
    if (!("children" in tree && Array.isArray(tree.children))) return;
    if (isPhrasingContainer(tree)) {
      const blockContext = collectPhrasingContext(tree);
      if (mayHaveCandidateInText(blockContext.text)) {
        transformChildren(tree, false, blockContext);
      }
      return;
    }
    transformChildren(
      tree as Parent,
      tree.type === "link" || tree.type === "linkReference",
      null,
    );
  };
}

function RawThreadMentionPill({
  inlineCode,
  threadId,
}: {
  inlineCode: boolean;
  threadId: string;
}) {
  const resource = useRawThreadMentionResource(threadId);
  if (resource === null) {
    return inlineCode ? (
      <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs">
        {threadId}
      </code>
    ) : (
      threadId
    );
  }
  return <PromptMentionPill resource={resource} serializedText={threadId} />;
}

interface SerializedThreadMentionProps {
  mentions: readonly PromptTextMention[];
  resolveSegmentLinkHref?: TimelineTitleLinkResolver;
  threadId: string;
}

function QueriedThreadMentionPill({
  mentions,
  resolveSegmentLinkHref,
  threadId,
}: SerializedThreadMentionProps) {
  const resource =
    useThreadMentionResource(threadId) ??
    resolveThreadMentionResource(mentions, threadId);
  return (
    <PromptMentionPill
      resource={resource}
      serializedText={`@thread:${threadId}`}
      linkHref={
        resolveSegmentLinkHref?.({ kind: "thread", threadId }) ?? undefined
      }
    />
  );
}

function SerializedThreadMentionPill(props: SerializedThreadMentionProps) {
  const { mentions, resolveSegmentLinkHref, threadId } = props;
  const resource =
    useSidebarThreadMentionResource(threadId) ??
    mentions.find(
      (mention) =>
        mention.resource.kind === "thread" &&
        mention.resource.threadId === threadId,
    )?.resource;
  if (resource === undefined) {
    return <QueriedThreadMentionPill {...props} />;
  }
  return (
    <PromptMentionPill
      resource={resource}
      serializedText={`@thread:${threadId}`}
      linkHref={
        resolveSegmentLinkHref?.({ kind: "thread", threadId }) ?? undefined
      }
    />
  );
}

export function ThreadMentionView({
  mentions,
  resolveSegmentLinkHref,
  ...props
}: ThreadMentionViewProps) {
  const threadId = props["data-thread-id"] ?? "";
  if (threadId.length === 0) return null;
  if (props["data-raw-thread-id"] !== undefined) {
    return (
      <RawThreadMentionPill
        inlineCode={props["data-raw-thread-inline-code"] !== undefined}
        threadId={threadId}
      />
    );
  }
  return (
    <SerializedThreadMentionPill
      mentions={mentions}
      resolveSegmentLinkHref={resolveSegmentLinkHref}
      threadId={threadId}
    />
  );
}
