import {
  Fragment,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  type Components,
  type Options as ReactMarkdownOptions,
  type UrlTransform,
} from "react-markdown";
import type { Nodes, Root } from "mdast";
import {
  EMPTY_MOUNTED_MESSAGE_DIRECTIVES,
  MESSAGE_DIRECTIVE_MOUNT_LIMIT,
  remarkMessageDirectives,
  type MessageDirectiveRegistry,
  type MountedMessageDirective,
} from "./markdown-message-directives.js";
import {
  parseMathFenceClose,
  parseMathFenceOpen,
} from "./markdown-math-fences.js";
import { visit } from "./markdown-visit.js";
import {
  closesAnyIndentMarkdownFence,
  isMarkdownFenceClose,
  isMarkdownListLikeLine,
  MARKDOWN_LIST_MARKER_PATTERN,
  parseAnyIndentMarkdownFenceStart,
  parseMarkdownFenceStart,
  trimMarkdownLineCarriageReturn,
  type MarkdownFence,
} from "./markdown-prompt-blockquote-boundaries.js";

type PluginList = NonNullable<ReactMarkdownOptions["remarkPlugins"]>;
type MergePolicy = "always" | "on-list" | "never";

export interface MarkdownPieceRenderConfig {
  components: Components;
  /** Then every code block knows its place in the reply. */
  hasPluginFences?: boolean;
  messageDirectiveRegistry: MessageDirectiveRegistry | null;
  rehypePlugins: PluginList;
  remarkPlugins: PluginList;
  urlTransform: UrlTransform | undefined;
}

interface ResolvedPieces {
  children: readonly ReactNode[];
  mounts: readonly MountedMessageDirective[];
}

export interface MarkdownPieceEntry {
  readonly children: readonly ReactNode[];
  readonly endsOpen: boolean;
  readonly hasGlobalRefs: boolean;
  readonly mergePolicy: MergePolicy;
  readonly mounts: readonly MountedMessageDirective[];
  readonly source: string;
  readonly tagCounts: ReadonlyMap<string, number>;
}

export interface MarkdownPieceCache {
  config: MarkdownPieceRenderConfig | null;
  entries: readonly MarkdownPieceEntry[];
  latchedWholeDocumentPrefix: string | null;
  resolved: { body: string; result: ResolvedPieces } | null;
}

const BLANK_RE = /^[ \t]*$/u;
const NON_SPACE_START_RE = /^\S/u;
const STICKY_LIST_RE = /(?:[-*+]|\d{1,9}[.)])(?:\s|$)/uy;
const MATH_OPEN_SEQ_RE = /^ {0,3}(\${2,})/u;
const MATH_CLOSE_SEQ_RE = /^ {0,3}(\${2,})[ \t]*$/u;
const INDEXED_KEY_RE = /^(.+)-(\d+)$/u;

const HTML_OPEN_RULES: ReadonlyArray<
  readonly [RegExp, (html: string) => boolean]
> = [
  [
    /^<(?:pre|script|style|textarea)(?:[\s>]|$)/iu,
    (h) => /<\/(?:pre|script|style|textarea)>/iu.test(h),
  ],
  [/^<!--/u, (h) => h.includes("-->", 4)],
  [/^<!\[CDATA\[/u, (h) => h.includes("]]>", 9)],
  [/^<\?/u, (h) => h.includes("?>", 2)],
  [/^<![A-Za-z]/u, (h) => h.includes(">", 2)],
];

const GLOBAL_NODES = new Set([
  "definition",
  "footnoteDefinition",
  "footnoteReference",
]);
const EMPTY_OFFSETS: ReadonlyMap<string, number> = new Map();

/**
 * Scans `body` for candidate top-level split offsets: unindented non-blank
 * lines after a blank line, outside code/math fences and loose lists.
 */
export function findMarkdownPieceCandidates(body: string): readonly number[] {
  const splits: number[] = [];
  let fence: MarkdownFence | null = null;
  let inMath = false;
  let prevBlank = false;
  let lastLine: string | null = null;

  for (let pos = 0; pos < body.length;) {
    const nl = body.indexOf("\n", pos);
    const line = trimMarkdownLineCarriageReturn(
      body.slice(pos, nl === -1 ? body.length : nl),
    );
    const blank = BLANK_RE.test(line);

    if (fence) {
      if (closesAnyIndentMarkdownFence(line, fence)) fence = null;
    } else if (inMath) {
      if (parseMathFenceClose(line) !== null) inMath = false;
    } else if (!blank) {
      const looseList =
        lastLine !== null &&
        isMarkdownListLikeLine(lastLine) &&
        MARKDOWN_LIST_MARKER_PATTERN.test(line);
      if (
        prevBlank &&
        lastLine !== null &&
        NON_SPACE_START_RE.test(line) &&
        !looseList
      ) {
        splits.push(pos);
      }
      fence = parseAnyIndentMarkdownFenceStart(line);
      if (!fence && parseMathFenceOpen(line)) inMath = true;
    }

    if (!blank) lastLine = line;
    prevBlank = blank;
    pos = nl === -1 ? body.length : nl + 1;
  }

  return splits;
}

function sliceNode(node: Nodes, source: string): string | null {
  const s = node.position?.start.offset;
  const e = node.position?.end.offset;
  return s !== undefined && e !== undefined && e >= s
    ? source.slice(s, e)
    : null;
}

function edgeLines(slice: string): [first: string, last: string | null] {
  const nl = slice.indexOf("\n");
  return nl === -1
    ? [slice, null]
    : [slice.slice(0, nl), slice.slice(slice.lastIndexOf("\n") + 1)];
}

function isOpenNode(node: Nodes, source: string): boolean {
  const kind: string = node.type;
  if (kind === "containerDirective") return true;
  if (node.type === "html") {
    const html = node.value.replace(/^ {0,3}/u, "");
    return HTML_OPEN_RULES.some(
      ([re, closed]) => re.test(html) && !closed(html),
    );
  }
  if (kind !== "code" && kind !== "math") return false;

  const slice = sliceNode(node, source);
  if (slice === null) return true;
  const [first, last] = edgeLines(slice);

  if (kind === "code") {
    const fence = parseMarkdownFenceStart(first);
    if (!fence) return slice[0] !== " " && slice[0] !== "\t";
    return last === null || !isMarkdownFenceClose(last, fence);
  }
  const open = MATH_OPEN_SEQ_RE.exec(first);
  if (!open || last === null) return true;
  const close = MATH_CLOSE_SEQ_RE.exec(trimMarkdownLineCarriageReturn(last));
  return !close || close[1]!.length < open[1]!.length;
}

/** O(N) iterative walk (avoids sibling indexOf lookups in unist-style visitors). */
function hasGlobalConstructNode(root: Root): boolean {
  const stack: Nodes[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (GLOBAL_NODES.has(node.type)) return true;
    if ("children" in node && node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]!);
      }
    }
  }
  return false;
}

/** O(N) iterative walk run after all remark transforms so generated images get offsets too. */
function annotateImageOffsets(root: Root, sourceOffset: number): void {
  const stack: Nodes[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "image") {
      const offset = node.position?.start.offset;
      if (offset !== undefined) {
        node.data ??= {};
        node.data.hProperties = {
          ...node.data.hProperties,
          "data-markdown-image-offset": sourceOffset + offset,
        };
      }
    }
    if ("children" in node && node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]!);
      }
    }
  }
}

/** Numbers the code blocks per language, and tells which one still misses its end. */
function annotateFences(
  root: Root,
  source: string,
  runningOffsets: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  visit(root, "code", (node) => {
    if (!node.lang) return;
    const key = `fence:${node.lang.toLowerCase()}`;
    const local = counts.get(key) ?? 0;
    counts.set(key, local + 1);
    const [first, last] = edgeLines(sliceNode(node, source) ?? "");
    const fence = parseMarkdownFenceStart(first);
    const isClosed =
      fence !== null &&
      last !== null &&
      // Inside a list or a quote, its marker comes first.
      closesAnyIndentMarkdownFence(last.replace(/^[ \t>]+/u, ""), fence);
    node.data = {
      ...node.data,
      hProperties: {
        "data-fence-index": local + (runningOffsets.get(key) ?? 0),
        "data-fence-open": !isClosed,
      },
    };
  });
  return counts;
}

interface PieceMetadata {
  endsOpen: boolean;
  hasGlobalRefs: boolean;
  mergePolicy: MergePolicy;
}

function inspectPieceTree(tree: Root, source: string): PieceMetadata {
  const last = tree.children.at(-1);

  let endsOpen = false;
  for (
    let cur: Nodes | undefined = last;
    cur !== undefined;
    cur = "children" in cur ? cur.children.at(-1) : undefined
  ) {
    if (isOpenNode(cur, source)) {
      endsOpen = true;
      break;
    }
  }

  let mergePolicy: MergePolicy = "never";
  if (endsOpen) {
    mergePolicy = "always";
  } else if (last?.type === "code") {
    const slice = sliceNode(last, source);
    if (
      slice === null ||
      (parseMarkdownFenceStart(edgeLines(slice)[0]) === null &&
        (slice[0] === " " || slice[0] === "\t"))
    ) {
      mergePolicy = "always";
    }
  } else if (last?.type === "list" || last?.type === "footnoteDefinition") {
    mergePolicy = "on-list";
  }

  const hasGlobalRefs =
    (source.includes("]:") || source.includes("[^")) &&
    hasGlobalConstructNode(tree);

  return { endsOpen, hasGlobalRefs, mergePolicy };
}

function rekeyRootElements(
  root: ReactElement,
  runningOffsets: ReadonlyMap<string, number>,
): { children: readonly ReactNode[]; tagCounts: ReadonlyMap<string, number> } {
  const raw =
    root.type !== Fragment
      ? [root]
      : ((root.props as { children?: ReactNode }).children ?? null);
  const items = raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  const counts = new Map<string, number>();

  const children = items.map((child) => {
    if (!isValidElement(child)) return child;
    const hit = child.key === null ? null : INDEXED_KEY_RE.exec(child.key);
    if (child.key !== null && !hit) return child;
    const tag = hit ? hit[1]! : "#unkeyed";
    const local = counts.get(tag) ?? 0;
    counts.set(tag, local + 1);
    const total = local + (runningOffsets.get(tag) ?? 0);
    return hit && total === Number(hit[2])
      ? child
      : cloneElement(child, { key: `${tag}-${total}` });
  });

  return { children, tagCounts: counts };
}

function parsePiece(
  config: MarkdownPieceRenderConfig,
  source: string,
  sourceOffset: number,
  runningOffsets: ReadonlyMap<string, number>,
  directiveIndexBase: number,
): MarkdownPieceEntry {
  let meta: PieceMetadata = {
    endsOpen: false,
    hasGlobalRefs: false,
    mergePolicy: "never",
  };
  const directives: MountedMessageDirective[] = [];
  const plugins: PluginList = [
    () => (tree: Root) => {
      meta = inspectPieceTree(tree, source);
    },
    ...config.remarkPlugins,
  ];
  if (config.messageDirectiveRegistry !== null) {
    plugins.push([
      remarkMessageDirectives,
      {
        indexBase: directiveIndexBase,
        limit: Math.max(0, MESSAGE_DIRECTIVE_MOUNT_LIMIT - directiveIndexBase),
        mounts: directives,
        registry: config.messageDirectiveRegistry,
      },
    ]);
  }
  let fenceCounts = EMPTY_OFFSETS;
  plugins.push(() => (tree: Root) => {
    annotateImageOffsets(tree, sourceOffset);
    if (config.hasPluginFences) {
      fenceCounts = annotateFences(tree, source, runningOffsets);
    }
  });

  const root = ReactMarkdown({
    children: source,
    components: config.components,
    rehypePlugins: config.rehypePlugins,
    remarkPlugins: plugins,
    urlTransform: config.urlTransform,
  });
  const { children, tagCounts } = rekeyRootElements(root, runningOffsets);

  return {
    children,
    endsOpen: meta.endsOpen,
    hasGlobalRefs: meta.hasGlobalRefs,
    mergePolicy: meta.mergePolicy,
    mounts:
      directives.length === 0 ? EMPTY_MOUNTED_MESSAGE_DIRECTIVES : directives,
    source,
    tagCounts: new Map([...tagCounts, ...fenceCounts]),
  };
}

function shouldMergeNext(
  entry: MarkdownPieceEntry,
  body: string,
  end: number,
): boolean {
  if (entry.mergePolicy === "always") return true;
  if (entry.mergePolicy === "never") return false;
  STICKY_LIST_RE.lastIndex = end;
  return STICKY_LIST_RE.test(body);
}

function partitionIncrementally(
  config: MarkdownPieceRenderConfig,
  body: string,
  prevEntries: readonly MarkdownPieceEntry[],
): { entries: readonly MarkdownPieceEntry[]; reusedCount: number } | null {
  const splits = findMarkdownPieceCandidates(body);
  const nextEntries: MarkdownPieceEntry[] = [];
  const runningOffsets = new Map<string, number>();
  let directiveCount = 0;
  let reusedCount = 0;
  let matchingPrefix = true;
  let cursor = 0;
  let splitIdx = 0;

  const parseSlice = (from: number, to: number) =>
    parsePiece(
      config,
      body.slice(from, to),
      from,
      runningOffsets,
      directiveCount,
    );

  while (cursor < body.length) {
    while (splitIdx < splits.length && splits[splitIdx]! <= cursor) splitIdx++;

    const prev = matchingPrefix ? prevEntries[nextEntries.length] : undefined;
    const prevFits = prev !== undefined && body.startsWith(prev.source, cursor);
    if (prevFits) {
      const prevEnd = cursor + prev.source.length;
      let idx = splitIdx;
      while (idx < splits.length && splits[idx]! < prevEnd) idx++;
      if ((splits[idx] ?? body.length) === prevEnd) {
        splitIdx = idx;
      } else if (prev.endsOpen) {
        splitIdx = splits.length;
      }
    }

    let end = splits[splitIdx] ?? body.length;
    let entry =
      prevFits && cursor + prev.source.length === end
        ? prev
        : parseSlice(cursor, end);

    for (
      let merges = 0;
      !entry.hasGlobalRefs &&
      end < body.length &&
      shouldMergeNext(entry, body, end);
      merges++
    ) {
      splitIdx = merges === 0 ? splitIdx + 1 : splits.length;
      end = splits[splitIdx] ?? body.length;
      entry = parseSlice(cursor, end);
    }

    if (entry.hasGlobalRefs) return null;
    if (entry === prev) {
      reusedCount++;
    } else {
      matchingPrefix = false;
    }

    nextEntries.push(entry);
    for (const [tag, count] of entry.tagCounts) {
      runningOffsets.set(tag, (runningOffsets.get(tag) ?? 0) + count);
    }
    directiveCount += entry.mounts.length;
    cursor = end;
  }

  return { entries: nextEntries, reusedCount };
}

function cloneFreshNode(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(cloneFreshNode);
  if (!isValidElement<{ children?: ReactNode; node?: object }>(node))
    return node;

  const { children, node: hastNode } = node.props;
  const props = hastNode === undefined ? undefined : { node: { ...hastNode } };
  if (children === undefined) return cloneElement(node, props);
  if (Array.isArray(children)) {
    return cloneElement(node, props, ...children.map(cloneFreshNode));
  }
  return cloneElement(node, props, cloneFreshNode(children));
}

function materializePieces(
  entries: readonly MarkdownPieceEntry[],
  reusedCount: number,
): ResolvedPieces {
  const children: ReactNode[] = [];
  const mounts: MountedMessageDirective[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const reused = i < reusedCount;
    if (entry.children.length > 0) {
      if (children.length > 0) children.push("\n");
      for (const child of entry.children) {
        children.push(reused ? cloneFreshNode(child) : child);
      }
    }
    for (const mount of entry.mounts) {
      mounts.push(
        reused ? { ...mount, attributes: { ...mount.attributes } } : mount,
      );
    }
  }

  return {
    children,
    mounts: mounts.length === 0 ? EMPTY_MOUNTED_MESSAGE_DIRECTIVES : mounts,
  };
}

export function createMarkdownPieceCache(): MarkdownPieceCache {
  return {
    config: null,
    entries: [],
    latchedWholeDocumentPrefix: null,
    resolved: null,
  };
}

export function seedMarkdownPieceCache(
  cache: MarkdownPieceCache,
  config: MarkdownPieceRenderConfig,
  body: string,
  entry: MarkdownPieceEntry,
): void {
  cache.config = config;
  cache.entries = [entry];
  cache.latchedWholeDocumentPrefix = entry.hasGlobalRefs ? body : null;
  cache.resolved = {
    body,
    result: { children: entry.children, mounts: entry.mounts },
  };
}

export function resolveMarkdownPieces(
  cache: MarkdownPieceCache,
  config: MarkdownPieceRenderConfig,
  body: string,
): ResolvedPieces {
  if (cache.config !== config) {
    cache.config = config;
    cache.entries = [];
    cache.latchedWholeDocumentPrefix = null;
    cache.resolved = null;
  }
  if (cache.resolved?.body === body) return cache.resolved.result;

  const prevEntries = cache.entries;
  const latched = cache.latchedWholeDocumentPrefix;
  const keepsLatch = latched !== null && body.startsWith(latched);
  const tryIncremental = prevEntries.length > 0 && !keepsLatch;

  const incremental = tryIncremental
    ? partitionIncrementally(config, body, prevEntries)
    : null;

  let entries: readonly MarkdownPieceEntry[];
  let reusedCount: number;
  if (incremental) {
    entries = incremental.entries;
    reusedCount = incremental.reusedCount;
    cache.latchedWholeDocumentPrefix = null;
  } else {
    const whole = parsePiece(config, body, 0, EMPTY_OFFSETS, 0);
    entries = [whole];
    reusedCount = 0;
    cache.latchedWholeDocumentPrefix = keepsLatch
      ? latched
      : tryIncremental || whole.hasGlobalRefs
        ? body
        : null;
  }

  const result = materializePieces(entries, reusedCount);
  cache.entries = entries;
  cache.resolved = { body, result };
  return result;
}
