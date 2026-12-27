import { Extension, extensions, type Content, type Editor } from "@tiptap/core";
import {
  DOMParser as PmDOMParser,
  Fragment,
  Slice,
  type Mark,
  type Node as PmNode,
  type ResolvedPos,
} from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  classifyDelimiterRun,
  decodeHtmlEntities,
  renderMarkdownToHtml,
} from "./markdown-parser.js";

const MAX_SERIALIZED_TABLE_COLS = 1024;
const MAX_SERIALIZED_TABLE_CELLS = 100_000;

export interface MarkdownOptions {
  html: boolean;
  tightLists: boolean;
  tightListClass: string;
  bulletListMarker: string;
  linkify: boolean;
  breaks: boolean;
  transformPastedText: boolean;
  transformCopiedText: boolean;
}

export interface MarkdownStorageValue {
  options: MarkdownOptions;
  parser: LocalMarkdownParser;
  serializer: LocalMarkdownSerializer;
  getMarkdown(): string;
}

// ---------------------------------------------------------------------------
// DOM normalization helpers (browser / jsdom)
// ---------------------------------------------------------------------------

function parseHtmlBody(html: string): HTMLElement {
  return new window.DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  ).body;
}

function extractOutOfParagraph(el: Element): void {
  const parent = el.parentElement;
  const grandParent = parent?.parentElement;
  if (!parent || !grandParent) return;

  const before = parent.cloneNode(false) as Element;
  while (parent.firstChild && parent.firstChild !== el) {
    before.appendChild(parent.firstChild);
  }
  if (before.childNodes.length > 0) {
    grandParent.insertBefore(before, parent);
  }
  grandParent.insertBefore(el, parent);
  if (parent.childNodes.length === 0) {
    parent.remove();
  }
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) {
    parent.insertBefore(el.firstChild, el);
  }
  parent.removeChild(el);
}

// ---------------------------------------------------------------------------
// Parser bridge for Tiptap
// ---------------------------------------------------------------------------

export class LocalMarkdownParser {
  readonly editor: Editor;
  readonly options: MarkdownOptions;

  constructor(editor: Editor, options: MarkdownOptions) {
    this.editor = editor;
    this.options = options;
  }

  parse(content: unknown, opts: { inline?: boolean } = {}): unknown {
    if (typeof content !== "string") return content;

    const codeBlockExt = this.editor.extensionManager.extensions.find(
      (ext) => ext.name === "codeBlock",
    );
    const langPrefix =
      typeof (
        codeBlockExt?.options as { languageClassPrefix?: unknown } | undefined
      )?.languageClassPrefix === "string"
        ? (codeBlockExt!.options as { languageClassPrefix: string })
            .languageClassPrefix
        : "language-";

    const html = renderMarkdownToHtml(content, {
      breaks: this.options.breaks,
      langPrefix,
    });
    const body = parseHtmlBody(html);
    this.normalizeBlocks(body);

    if (opts.inline) {
      this.normalizeInline(body, content);
    }

    return body.innerHTML;
  }

  private normalizeBlocks(root: HTMLElement): void {
    const selectors: string[] = [];
    for (const nodeType of Object.values(this.editor.schema.nodes)) {
      if (!nodeType.isBlock) continue;
      for (const rule of nodeType.spec.parseDOM ?? []) {
        if (rule.tag) selectors.push(rule.tag);
      }
    }
    if (selectors.length === 0) return;

    const selector = selectors.join(",");
    for (const el of Array.from(root.querySelectorAll(selector))) {
      if (el.parentElement?.matches("p")) {
        extractOutOfParagraph(el);
      }
    }
  }

  private normalizeInline(root: HTMLElement, rawContent: string): void {
    const first = root.firstElementChild;
    if (!first || !first.matches("p")) return;

    const startSpaces = rawContent.match(/^\s+/)?.[0] ?? "";
    const endSpaces = !first.nextElementSibling
      ? (rawContent.match(/\s+$/)?.[0] ?? "")
      : "";

    if (rawContent.startsWith("\n\n")) {
      first.innerHTML = `${first.innerHTML}${endSpaces}`;
      return;
    }
    unwrapElement(first);
    root.innerHTML = `${startSpaces}${root.innerHTML}${endSpaces}`;
  }
}

// ---------------------------------------------------------------------------
// ProseMirror -> Markdown serializer
// ---------------------------------------------------------------------------

interface MarkSpec {
  open:
    | string
    | ((
        state: MarkdownWriteState,
        mark: Mark,
        parent: PmNode,
        index: number,
      ) => string);
  close:
    | string
    | ((
        state: MarkdownWriteState,
        mark: Mark,
        parent: PmNode,
        index: number,
      ) => string);
  mixable?: boolean;
  expelEnclosingWhitespace?: boolean;
  escape?: boolean;
}

type NodeSerializer = (
  state: MarkdownWriteState,
  node: PmNode,
  parent: PmNode | Fragment,
  index: number,
) => void;

interface InlineDelimiterSpan {
  start: number;
  end?: number;
  delimiter: string;
}

function shiftDelimiter(
  text: string,
  delim: string,
  index: number,
  delta: number,
): string {
  const without = text.slice(0, index) + text.slice(index + delim.length);
  return without.slice(0, index + delta) + delim + without.slice(index + delta);
}

function trimFlankingDelimiter(
  text: string,
  delim: string,
  start: number,
  end: number,
): string {
  let from = start;
  let to = end;
  let current = text;

  while (from < to) {
    if (classifyDelimiterRun(current, from).canOpen) break;
    current = shiftDelimiter(current, delim, from, 1);
    from += 1;
  }

  while (to > from) {
    if (classifyDelimiterRun(current, to).canClose) break;
    current = shiftDelimiter(current, delim, to, -1);
    to -= 1;
  }

  if (to - from < delim.length + 1) {
    return current.slice(0, from) + current.slice(to + delim.length);
  }
  return current;
}

function backtickFenceFor(node: PmNode, side: -1 | 1): string {
  const text = node.isText ? (node.text ?? "") : "";
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`") {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const ticks = "`".repeat(maxRun + 1);
  const needsPadding =
    maxRun > 0 ||
    (text.length >= 2 &&
      text.startsWith(" ") &&
      text.endsWith(" ") &&
      /[^ ]/.test(text));
  if (!needsPadding) return ticks;
  return side < 0 ? `${ticks} ` : ` ${ticks}`;
}

function isPlainAutolink(
  mark: Mark,
  parent: PmNode,
  index: number,
  inTable: boolean,
): boolean {
  const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
  if (mark.attrs.title || !/^\w+:/.test(href) || /[\s<>]/.test(href)) {
    return false;
  }
  if (inTable && href.includes("|")) return false;
  const child = parent.child(index);
  if (
    !child.isText ||
    child.text !== href ||
    child.marks[child.marks.length - 1] !== mark
  ) {
    return false;
  }
  return (
    index === parent.childCount - 1 ||
    !mark.isInSet(parent.child(index + 1).marks)
  );
}

const LITERAL_ENTITY_RE =
  /&(?:#(?:[0-9]{1,7})|#[xX](?:[0-9a-fA-F]{1,6})|(?:[a-zA-Z][a-zA-Z0-9]{1,31}));/g;

function escapeLiteralEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(LITERAL_ENTITY_RE, (entity) =>
    decodeHtmlEntities(entity) !== entity ? `\\${entity}` : entity,
  );
}

function formatLinkDestination(
  rawUrl: string,
  inTable: boolean,
  escapeQuotes = false,
): string {
  let out = rawUrl
    .replace(escapeQuotes ? /[()"]/g : /[()]/g, "\\$&")
    .replace(/\r\n?|\n/g, "%0A");
  out = escapeLiteralEntities(out);
  if (inTable) {
    out = out.replaceAll("|", "%7C");
  }
  return out;
}

function hasCellContent(cell: PmNode): boolean {
  if (cell.textContent.trim().length > 0) return true;
  let found = false;
  cell.descendants((child) => {
    if (!child.isText && child.isLeaf && child.type.name !== "hardBreak") {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

function escapeTableCodePipe(raw: string): string {
  return raw.replace(/\r\n?|\n/g, " ").replaceAll("|", "\\|");
}

function renderTableCellBlocks(state: MarkdownWriteState, cell: PmNode): void {
  const parts: PmNode[] = [];
  const collect = (container: PmNode) => {
    container.forEach((child) => {
      if (
        child.type.name === "codeBlock" ||
        child.type.name === "image" ||
        child.type.inlineContent
      ) {
        parts.push(child);
      } else if (!child.isLeaf) {
        collect(child);
      }
    });
  };
  collect(cell);

  let wroteAny = false;
  for (const part of parts) {
    if (part.type.name === "image") {
      if (wroteAny) state.write(" ");
      const alt = state.escapeMarkdown(
        (typeof part.attrs.alt === "string" ? part.attrs.alt : "").replace(
          /\r\n?|\n/g,
          " ",
        ),
      );
      const rawSrc = typeof part.attrs.src === "string" ? part.attrs.src : "";
      const src = formatLinkDestination(rawSrc, true);
      const title = formatQuotedTitle(
        typeof part.attrs.title === "string" ? part.attrs.title : "",
        true,
      );
      state.write(`![${alt}](${src}${title})`);
      wroteAny = true;
    } else if (part.type.name === "codeBlock") {
      const flat = part.textContent.replace(/\r\n?|\n/g, " ").trim();
      if (!flat) continue;
      if (wroteAny) state.write(" ");
      let maxRun = 0;
      let run = 0;
      for (let i = 0; i < flat.length; i += 1) {
        if (flat[i] === "`") {
          run += 1;
          if (run > maxRun) maxRun = run;
        } else {
          run = 0;
        }
      }
      const ticks = "`".repeat(maxRun + 1);
      const pad = maxRun > 0 ? " " : "";
      state.write(`${ticks}${pad}${escapeTableCodePipe(flat)}${pad}${ticks}`);
      wroteAny = true;
    } else if (part.textContent.trim() || part.childCount > 0) {
      if (!part.textContent.trim()) {
        // Check if block has non-text inline leaves (e.g. inline image)
        let hasNonText = false;
        part.forEach((c) => {
          if (!c.isText && c.type.name !== "hardBreak") hasNonText = true;
        });
        if (!hasNonText) continue;
      }
      if (wroteAny) state.write(" ");
      state.renderInline(part);
      wroteAny = true;
    }
  }
}

function countAdjacentSameType(
  node: PmNode,
  parent: PmNode | Fragment,
  index: number,
): number {
  let count = 0;
  const getChild = (idx: number) => parent.child(idx);
  while (index - count > 0) {
    if (getChild(index - count - 1).type.name !== node.type.name) break;
    count += 1;
  }
  return count;
}

function formatQuotedTitle(rawTitle: string, inTable: boolean): string {
  if (!rawTitle) return "";
  const flat = inTable ? rawTitle.replace(/\r\n?|\n/g, " ") : rawTitle;
  let escaped = escapeLiteralEntities(
    flat.replaceAll("\\", "\\\\").replaceAll('"', '\\"'),
  );
  if (inTable) {
    escaped = escaped.replaceAll("|", "\\|");
  }
  return ` "${escaped}"`;
}

function escapeAngleBrackets(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fenceForCodeBlock(text: string, lang: string): string {
  const marker = lang.includes("`") ? "~" : "`";
  let maxRun = 2;
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === marker) {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  return marker.repeat(maxRun + 1);
}

class MarkdownWriteState {
  readonly nodes: Record<string, NodeSerializer>;
  readonly marks: Record<string, MarkSpec>;
  readonly defaultTightLists: boolean;

  delim = "";
  out = "";
  closed: PmNode | null = null;
  inAutolink = false;
  atBlockStart = false;
  inTightList = false;
  inTable = false;

  private readonly inlineSpans: InlineDelimiterSpan[] = [];

  constructor(
    nodes: Record<string, NodeSerializer>,
    marks: Record<string, MarkSpec>,
    defaultTightLists: boolean,
  ) {
    this.nodes = nodes;
    this.marks = marks;
    this.defaultTightLists = defaultTightLists;
  }

  atBlank(): boolean {
    return this.out.length === 0 || this.out.endsWith("\n");
  }

  ensureNewLine(): void {
    if (!this.atBlank()) this.out += "\n";
  }

  flushClose(size = 2): void {
    if (!this.closed) return;
    if (!this.atBlank()) this.out += "\n";
    if (size > 1) {
      const trimmedDelim = this.delim.replace(/\s+$/, "");
      for (let i = 1; i < size; i += 1) {
        this.out += `${trimmedDelim}\n`;
      }
    }
    this.closed = null;
  }

  write(content?: string): void {
    this.flushClose();
    if (this.delim && this.atBlank()) {
      this.out += this.delim;
    }
    if (content) {
      this.out += content;
    }
  }

  closeBlock(node: PmNode): void {
    this.closed = node;
  }

  wrapBlock(
    delim: string,
    firstDelim: string | null,
    node: PmNode,
    renderFn: () => void,
  ): void {
    const prevDelim = this.delim;
    this.write(firstDelim !== null ? firstDelim : delim);
    this.delim += delim;
    renderFn();
    this.delim = prevDelim;
    this.closeBlock(node);
  }

  escapeMarkdown(
    str: string,
    startOfLine = false,
    escapeAngles = false,
  ): string {
    let escaped = str.replace(/[`*\\~[\]_]/g, (match, offset: number) => {
      if (
        match === "_" &&
        offset > 0 &&
        offset + 1 < str.length &&
        /\w/.test(str[offset - 1]!) &&
        /\w/.test(str[offset + 1]!)
      ) {
        return match;
      }
      return `\\${match}`;
    });

    // Escape literal HTML entities so e.g. `&copy;` or `&#65;` round-trips verbatim
    escaped = escapeLiteralEntities(escaped);

    if (startOfLine) {
      escaped = escaped
        .replace(escapeAngles ? /^(\+ |[-*])/ : /^(\+ |[-*>])/, "\\$&")
        .replace(/^(\s*)(#{1,6})(\s|$)/, "$1\\$2$3")
        .replace(/^(\s*\d+)([.)])\s/, "$1\\$2 ");
    }

    if (this.inTable) {
      escaped = escaped.replaceAll("|", "\\|");
    }

    return escaped;
  }

  text(str: string, escape = true, escapeAngles = false): void {
    const normalized = this.inTable ? str.replace(/\r\n?|\n/g, " ") : str;
    const lines = normalized.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      this.write();
      const line = lines[i]!;
      if (!escape && line[0] === "[" && /(^|[^\\])!$/.test(this.out)) {
        this.out = `${this.out.slice(0, -1)}\\!`;
      }
      const rendered = escape
        ? this.escapeMarkdown(line, this.atBlockStart, escapeAngles)
        : line;
      this.out += escapeAngles ? escapeAngleBrackets(rendered) : rendered;
      if (i !== lines.length - 1) this.out += "\n";
    }
  }

  render(node: PmNode, parent: PmNode | Fragment, index: number): void {
    const serializer = this.nodes[node.type.name];
    if (serializer) {
      serializer(this, node, parent, index);
    } else {
      this.write(`[${node.type.name}]`);
      if (node.isBlock) this.closeBlock(node);
    }

    while (
      this.inlineSpans.length > 0 &&
      this.inlineSpans[this.inlineSpans.length - 1]!.end !== undefined
    ) {
      const top = this.inlineSpans.pop()!;
      let start = top.start;
      while (start < this.out.length && /\s/.test(this.out.charAt(start))) {
        start += 1;
      }
      const prevLen = this.out.length;
      this.out = trimFlankingDelimiter(
        this.out,
        top.delimiter,
        start,
        top.end!,
      );
      const delta = this.out.length - prevLen;
      if (delta !== 0) {
        for (const span of this.inlineSpans) {
          if (span.end !== undefined) span.end += delta;
        }
      }
    }
  }

  renderContent(parent: PmNode | Fragment): void {
    parent.forEach((child, _offset, idx) => {
      this.render(child, parent, idx);
    });
  }

  renderList(
    node: PmNode,
    indent: string,
    firstDelimFn: (index: number) => string,
  ): void {
    if (this.closed && this.closed.type === node.type) {
      this.flushClose(3);
    } else if (this.inTightList) {
      this.flushClose(1);
    }

    const isTight =
      typeof node.attrs.tight === "boolean"
        ? node.attrs.tight
        : this.defaultTightLists;
    const prevTight = this.inTightList;
    this.inTightList = isTight;

    node.forEach((child, _offset, idx) => {
      if (idx > 0 && isTight) this.flushClose(1);
      this.wrapBlock(indent, firstDelimFn(idx), node, () => {
        this.render(child, node, idx);
      });
    });

    this.inTightList = prevTight;
  }

  private getMarkSpec(name: string): MarkSpec {
    return this.marks[name] ?? { open: "", close: "" };
  }

  private isMarkAhead(parent: PmNode, index: number, mark: Mark): boolean {
    for (let i = index; i < parent.childCount; i += 1) {
      const next = parent.child(i);
      if (next.type.name !== "hardBreak") {
        return mark.isInSet(next.marks) !== undefined;
      }
    }
    return false;
  }

  private markString(
    mark: Mark,
    open: boolean,
    parent: PmNode,
    index: number,
  ): string {
    const spec = this.getMarkSpec(mark.type.name);
    if (spec.expelEnclosingWhitespace && typeof spec.open === "string") {
      if (open) {
        this.inlineSpans.push({ start: this.out.length, delimiter: spec.open });
      } else {
        const current = this.inlineSpans.pop();
        if (current) {
          this.inlineSpans.push({ ...current, end: this.out.length });
        }
      }
    }
    const raw = open ? spec.open : spec.close;
    return typeof raw === "string" ? raw : raw(this, mark, parent, index);
  }

  renderInline(parent: PmNode, fromBlockStart = true): void {
    this.atBlockStart = fromBlockStart;
    const active: Mark[] = [];
    let trailing = "";

    const step = (node: PmNode | null, _offset: number, index: number) => {
      let marks: readonly Mark[] = node ? node.marks : [];

      if (node && node.type.name === "hardBreak") {
        marks = marks.filter((m) => {
          if (index + 1 === parent.childCount) return false;
          const next = parent.child(index + 1);
          return (
            m.isInSet(next.marks) !== undefined &&
            (!next.isText || /\S/.test(next.text ?? ""))
          );
        });
      }

      let leading = trailing;
      trailing = "";

      let curNode = node;
      if (
        curNode &&
        curNode.isText &&
        curNode.text &&
        marks.some(
          (m) =>
            this.getMarkSpec(m.type.name).expelEnclosingWhitespace &&
            !m.isInSet(active),
        )
      ) {
        const match = /^(\s*)([\s\S]*)$/.exec(curNode.text);
        if (match && match[1]) {
          leading += match[1];
          curNode = match[2]
            ? curNode.type.schema.text(match[2], curNode.marks)
            : null;
          if (!curNode) marks = active;
        }
      }

      if (
        curNode &&
        curNode.isText &&
        curNode.text &&
        marks.some(
          (m) =>
            this.getMarkSpec(m.type.name).expelEnclosingWhitespace &&
            !this.isMarkAhead(parent, index + 1, m),
        )
      ) {
        const match = /^([\s\S]*?)(\s*)$/.exec(curNode.text);
        if (match && match[2]) {
          trailing = match[2];
          curNode = match[1]
            ? curNode.type.schema.text(match[1], curNode.marks)
            : null;
          if (!curNode) marks = active;
        }
      }

      const inner = marks.length > 0 ? marks[marks.length - 1]! : null;
      const noEsc =
        inner !== null && this.getMarkSpec(inner.type.name).escape === false;
      const len = marks.length - (noEsc ? 1 : 0);

      // Reorder mixable marks to match active order
      let orderedMarks = marks.slice(0, len);
      outer: for (let i = 0; i < len; i += 1) {
        const m = orderedMarks[i]!;
        if (!this.getMarkSpec(m.type.name).mixable) break;
        for (let j = 0; j < active.length; j += 1) {
          const other = active[j]!;
          if (!this.getMarkSpec(other.type.name).mixable) break;
          if (m.eq(other)) {
            if (i > j) {
              orderedMarks = [
                ...orderedMarks.slice(0, j),
                m,
                ...orderedMarks.slice(j, i),
                ...orderedMarks.slice(i + 1, len),
              ];
            } else if (j > i) {
              orderedMarks = [
                ...orderedMarks.slice(0, i),
                ...orderedMarks.slice(i + 1, j),
                m,
                ...orderedMarks.slice(j, len),
              ];
            }
            continue outer;
          }
        }
      }

      let keep = 0;
      while (
        keep < Math.min(active.length, len) &&
        orderedMarks[keep]!.eq(active[keep]!)
      ) {
        keep += 1;
      }

      while (keep < active.length) {
        this.text(this.markString(active.pop()!, false, parent, index), false);
      }

      if (leading) {
        this.text(leading);
      }

      if (curNode) {
        while (active.length < len) {
          const nextMark = orderedMarks[active.length]!;
          active.push(nextMark);
          this.text(this.markString(nextMark, true, parent, index), false);
          this.atBlockStart = false;
        }

        if (noEsc && curNode.isText && inner) {
          const rawCode = this.inTable
            ? escapeTableCodePipe(curNode.text ?? "")
            : (curNode.text ?? "");
          this.text(
            this.markString(inner, true, parent, index) +
              rawCode +
              this.markString(inner, false, parent, index + 1),
            false,
          );
        } else {
          this.render(curNode, parent, index);
        }
        this.atBlockStart = false;
      }
    };

    parent.forEach(step);
    step(null, 0, parent.childCount);
    this.atBlockStart = false;
  }
}

export class LocalMarkdownSerializer {
  readonly editor: Editor;
  readonly options: MarkdownOptions;

  constructor(editor: Editor, options: MarkdownOptions) {
    this.editor = editor;
    this.options = options;
  }

  serialize(content: PmNode | Fragment): string {
    const bulletMarker = this.options.bulletListMarker || "-";

    const nodes: Record<string, NodeSerializer> = {
      blockquote(state, node) {
        state.wrapBlock("> ", null, node, () => state.renderContent(node));
      },
      bulletList(state, node) {
        state.renderList(node, "  ", () => `${bulletMarker} `);
      },
      orderedList(state, node, parent, index) {
        const start =
          typeof node.attrs.start === "number" &&
          Number.isInteger(node.attrs.start) &&
          node.attrs.start >= 0
            ? node.attrs.start
            : 1;
        const maxWidth = String(start + node.childCount - 1).length;
        const indent = " ".repeat(maxWidth + 2);
        const adjacent = countAdjacentSameType(node, parent, index);
        const sep = adjacent % 2 === 1 ? ") " : ". ";
        state.renderList(node, indent, (i) => {
          const num = String(start + i);
          return `${" ".repeat(maxWidth - num.length)}${num}${sep}`;
        });
      },
      listItem(state, node) {
        state.renderContent(node);
      },
      heading(state, node) {
        const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
        state.write(`${"#".repeat(level)} `);
        state.renderInline(node, false);
        state.closeBlock(node);
      },
      horizontalRule(state, node) {
        state.write(
          typeof node.attrs.markup === "string" && node.attrs.markup
            ? node.attrs.markup
            : "---",
        );
        state.closeBlock(node);
      },
      paragraph(state, node) {
        state.renderInline(node);
        state.closeBlock(node);
      },
      codeBlock(state, node) {
        const text = node.textContent;
        const lang =
          typeof node.attrs.language === "string"
            ? node.attrs.language.replace(/[\r\n]+/g, "")
            : "";
        const fence = fenceForCodeBlock(text, lang);
        const langSep = lang.startsWith(fence[0]!) ? " " : "";
        state.write(`${fence}${langSep}${lang}\n`);
        if (text.length > 0) {
          state.text(text, false);
          state.write("\n");
        }
        state.write(fence);
        state.closeBlock(node);
      },
      image(state, node) {
        const rawAlt = typeof node.attrs.alt === "string" ? node.attrs.alt : "";
        const alt = state.escapeMarkdown(
          state.inTable ? rawAlt.replace(/\r\n?|\n/g, " ") : rawAlt,
        );
        const rawSrc = typeof node.attrs.src === "string" ? node.attrs.src : "";
        const src = formatLinkDestination(rawSrc, state.inTable);
        const title = formatQuotedTitle(
          typeof node.attrs.title === "string" ? node.attrs.title : "",
          state.inTable,
        );
        state.write(`![${alt}](${src}${title})`);
        if (node.isBlock && !state.inTable) {
          state.closeBlock(node);
        }
      },
      hardBreak(state, node, parent, index) {
        for (let i = index + 1; i < parent.childCount; i += 1) {
          if (parent.child(i).type !== node.type) {
            state.write(state.inTable ? " " : "\\\n");
            return;
          }
        }
      },
      table(state, node) {
        if (node.childCount === 0) return;
        // Pass 1: measure true column count accounting for both colspan and rowspan (bounded)
        let colCount = 0;
        const measureSpans: number[] = [];
        node.forEach((row, _rowOffset, rowIdx) => {
          let col = 0;
          row.forEach((cell) => {
            while (
              (measureSpans[col] ?? 0) > 0 &&
              col < MAX_SERIALIZED_TABLE_COLS
            ) {
              measureSpans[col] = (measureSpans[col] ?? 1) - 1;
              col += 1;
            }
            if (col >= MAX_SERIALIZED_TABLE_COLS) return;
            const cSpan = Math.min(
              Math.max(1, Math.floor(Number(cell.attrs.colspan) || 1)),
              MAX_SERIALIZED_TABLE_COLS - col,
            );
            const rSpan = Math.min(
              Math.max(1, Math.floor(Number(cell.attrs.rowspan) || 1)),
              node.childCount - rowIdx,
            );
            if (rSpan > 1) {
              for (let s = 0; s < cSpan; s += 1) {
                measureSpans[col + s] = Math.max(
                  measureSpans[col + s] ?? 0,
                  rSpan - 1,
                );
              }
            }
            col += cSpan;
          });
          let rowWidth = col;
          for (
            let tail = col;
            tail < measureSpans.length && tail < MAX_SERIALIZED_TABLE_COLS;
            tail += 1
          ) {
            if ((measureSpans[tail] ?? 0) > 0) {
              measureSpans[tail] = (measureSpans[tail] ?? 1) - 1;
              rowWidth = tail + 1;
            }
          }
          if (rowWidth > colCount) colCount = rowWidth;
        });
        colCount = Math.min(colCount, MAX_SERIALIZED_TABLE_COLS);
        if (colCount === 0) return;

        // Pass 2: emit rows preserving column alignment under rowspan/colspan with cell budget;
        // preserve any non-empty overflow cells after the table so autosave never drops user content.
        state.inTable = true;
        const activeSpans: number[] = Array.from({ length: colCount }, () => 0);
        const overflowCells: PmNode[] = [];
        let totalCells = 0;
        let stoppedEarly = false;

        node.forEach((row, _rowOffset, rowIdx) => {
          if (
            stoppedEarly ||
            totalCells + colCount > MAX_SERIALIZED_TABLE_CELLS
          ) {
            stoppedEarly = true;
            row.forEach((cell) => {
              if (hasCellContent(cell)) overflowCells.push(cell);
            });
            return;
          }
          state.write("| ");
          let col = 0;
          const emitSep = () => {
            if (col > 0) state.write(" | ");
          };
          row.forEach((cell) => {
            while (col < colCount && activeSpans[col]! > 0) {
              emitSep();
              activeSpans[col] = activeSpans[col]! - 1;
              col += 1;
            }
            if (col >= colCount) {
              if (hasCellContent(cell)) overflowCells.push(cell);
              return;
            }
            emitSep();
            renderTableCellBlocks(state, cell);
            const cSpan = Math.min(
              Math.max(1, Math.floor(Number(cell.attrs.colspan) || 1)),
              colCount - col,
            );
            const rSpan = Math.min(
              Math.max(1, Math.floor(Number(cell.attrs.rowspan) || 1)),
              node.childCount - rowIdx,
            );
            if (rSpan > 1) {
              for (let s = 0; s < cSpan; s += 1) {
                activeSpans[col + s] = Math.max(
                  activeSpans[col + s]!,
                  rSpan - 1,
                );
              }
            }
            col += 1;
            for (let s = 1; s < cSpan && col < colCount; s += 1) {
              state.write(" | ");
              col += 1;
            }
          });
          while (col < colCount) {
            emitSep();
            if (activeSpans[col]! > 0) {
              activeSpans[col] = activeSpans[col]! - 1;
            }
            col += 1;
          }
          state.write(" |");
          state.ensureNewLine();
          totalCells += colCount;
          if (rowIdx === 0) {
            const sep = Array.from({ length: colCount }, () => "---").join(
              " | ",
            );
            state.write(`| ${sep} |`);
            state.ensureNewLine();
          }
        });
        state.closeBlock(node);
        state.inTable = false;
        for (const cell of overflowCells) {
          state.renderContent(cell);
        }
      },
      text(state, node) {
        const raw = node.text ?? "";
        if (state.inAutolink) {
          state.text(raw, false, false);
        } else {
          state.text(raw, true, true);
        }
      },
    };

    const marks: Record<string, MarkSpec> = {
      bold: {
        open: "**",
        close: "**",
        mixable: true,
        expelEnclosingWhitespace: true,
      },
      italic: {
        open: "*",
        close: "*",
        mixable: true,
        expelEnclosingWhitespace: true,
      },
      strike: { open: "~~", close: "~~", expelEnclosingWhitespace: true },
      code: {
        open(_state, _mark, parent, index) {
          return backtickFenceFor(parent.child(index), -1);
        },
        close(_state, _mark, parent, index) {
          return backtickFenceFor(parent.child(index - 1), 1);
        },
        escape: false,
      },
      link: {
        open(state, mark, parent, index) {
          state.inAutolink = isPlainAutolink(
            mark,
            parent,
            index,
            state.inTable,
          );
          return state.inAutolink ? "<" : "[";
        },
        close(state, mark) {
          const wasAutolink = state.inAutolink;
          state.inAutolink = false;
          if (wasAutolink) return ">";
          const rawHref =
            typeof mark.attrs.href === "string" ? mark.attrs.href : "";
          const href = formatLinkDestination(rawHref, state.inTable, true);
          const title = formatQuotedTitle(
            typeof mark.attrs.title === "string" ? mark.attrs.title : "",
            state.inTable,
          );
          return `](${href}${title})`;
        },
        mixable: true,
      },
    };

    const state = new MarkdownWriteState(nodes, marks, this.options.tightLists);
    state.renderContent(content);
    return state.out;
  }
}

// ---------------------------------------------------------------------------
// Sub-extensions: Tight lists & Clipboard
// ---------------------------------------------------------------------------

interface TightListOptions {
  tight: boolean;
  tightClass: string;
  listTypes: string[];
}

const MarkdownTightLists = Extension.create<TightListOptions>({
  name: "markdownTightLists",
  addOptions() {
    return {
      tight: true,
      tightClass: "tight",
      listTypes: ["bulletList", "orderedList"],
    };
  },
  addGlobalAttributes() {
    return [
      {
        types: this.options.listTypes,
        attributes: {
          tight: {
            default: this.options.tight,
            parseHTML: (element) =>
              element.getAttribute("data-tight") === "true" ||
              !element.querySelector("p"),
            renderHTML: (attributes) => ({
              class: attributes.tight ? this.options.tightClass : null,
              "data-tight": attributes.tight ? "true" : null,
            }),
          },
        },
      },
    ];
  },
});

interface ClipboardOptions {
  transformPastedText: boolean;
  transformCopiedText: boolean;
}

const MarkdownClipboard = Extension.create<ClipboardOptions>({
  name: "markdownClipboard",
  addOptions() {
    return {
      transformPastedText: false,
      transformCopiedText: false,
    };
  },
  addProseMirrorPlugins() {
    if (
      !this.options.transformPastedText &&
      !this.options.transformCopiedText
    ) {
      return [];
    }
    const props: {
      clipboardTextParser?: (
        text: string,
        context: ResolvedPos,
        plainText: boolean,
      ) => Slice;
      clipboardTextSerializer?: (slice: Slice) => string;
    } = {};

    if (this.options.transformPastedText) {
      props.clipboardTextParser = (text, context, plainText) => {
        if (plainText) {
          const lines = text.split(/\r\n?|\n/);
          const nodes = lines.map((line) =>
            this.editor.schema.nodes.paragraph!.create(
              null,
              line ? this.editor.schema.text(line) : null,
            ),
          );
          return Slice.maxOpen(Fragment.from(nodes));
        }
        const storage = (
          this.editor.storage as unknown as {
            markdown?: MarkdownStorageValue;
          }
        ).markdown;
        const parsed = storage?.parser.parse(text, { inline: true });
        if (typeof parsed !== "string") {
          return Slice.maxOpen(
            Fragment.from(text ? this.editor.schema.text(text) : []),
          );
        }
        return PmDOMParser.fromSchema(this.editor.schema).parseSlice(
          parseHtmlBody(parsed),
          {
            preserveWhitespace: true,
            context,
          },
        );
      };
    }

    if (this.options.transformCopiedText) {
      props.clipboardTextSerializer = (slice) => {
        const storage = (
          this.editor.storage as unknown as {
            markdown?: MarkdownStorageValue;
          }
        ).markdown;
        return storage ? storage.serializer.serialize(slice.content) : "";
      };
    }

    return [
      new Plugin({
        key: new PluginKey("markdownClipboard"),
        props,
      }),
    ];
  },
});

// ---------------------------------------------------------------------------
// Main Tiptap Markdown extension
// ---------------------------------------------------------------------------

export const Markdown = Extension.create<MarkdownOptions>({
  name: "markdown",
  priority: 50,
  addOptions() {
    return {
      html: false,
      tightLists: true,
      tightListClass: "tight",
      bulletListMarker: "-",
      linkify: false,
      breaks: false,
      transformPastedText: false,
      transformCopiedText: false,
    };
  },
  addCommands() {
    const coreCommands = extensions.Commands.config.addCommands?.call({
      name: "commands",
      options: {},
      storage: {},
      editor: this.editor,
      type: null,
      parent: undefined,
    });
    const baseSetContent = coreCommands?.setContent;
    const baseInsertContentAt = coreCommands?.insertContentAt;
    return {
      ...(baseSetContent
        ? {
            setContent: (content, options) => (props) => {
              const storage = (
                props.editor.storage as unknown as {
                  markdown?: MarkdownStorageValue;
                }
              ).markdown;
              const parsed = storage ? storage.parser.parse(content) : content;
              return baseSetContent(parsed as Content, options)(props);
            },
          }
        : {}),
      ...(baseInsertContentAt
        ? {
            insertContentAt: (range, content, options) => (props) => {
              const storage = (
                props.editor.storage as unknown as {
                  markdown?: MarkdownStorageValue;
                }
              ).markdown;
              const parsed = storage
                ? storage.parser.parse(content, { inline: true })
                : content;
              return baseInsertContentAt(
                range,
                parsed as Content,
                options,
              )(props);
            },
          }
        : {}),
    };
  },
  onBeforeCreate() {
    const parser = new LocalMarkdownParser(this.editor, this.options);
    const serializer = new LocalMarkdownSerializer(this.editor, this.options);
    const storage: MarkdownStorageValue = {
      options: { ...this.options },
      parser,
      serializer,
      getMarkdown: () => serializer.serialize(this.editor.state.doc),
    };
    (
      this.editor.storage as unknown as { markdown: MarkdownStorageValue }
    ).markdown = storage;

    const opts = this.editor.options as unknown as {
      content?: unknown;
      initialContent?: unknown;
    };
    opts.initialContent = opts.content;
    opts.content = parser.parse(opts.content);
  },
  onCreate() {
    const opts = this.editor.options as unknown as {
      content?: unknown;
      initialContent?: unknown;
    };
    opts.content = opts.initialContent;
    delete opts.initialContent;
  },
  addStorage() {
    return {};
  },
  addExtensions() {
    return [
      MarkdownTightLists.configure({
        tight: this.options.tightLists,
        tightClass: this.options.tightListClass,
      }),
      MarkdownClipboard.configure({
        transformPastedText: this.options.transformPastedText,
        transformCopiedText: this.options.transformCopiedText,
      }),
    ];
  },
});
