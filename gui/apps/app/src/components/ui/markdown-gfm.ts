// Our own remark-gfm: GitHub's markdown extras, namely autolink literals
// (`www.a.com`, `https://a.com`, `me@a.com`), footnotes (`[^1]` and
// `[^1]: note`), strikethrough (`~~a~~`), tables, and task list items
// (`* [x] done`). A port of remark-gfm 4.0.1 with micromark-extension-gfm
// 3.0.0 (its autolink-literal 2.1.0, footnote 2.1.0, strikethrough 2.1.0,
// table 2.1.1, and task-list-item 2.1.0 extensions), mdast-util-gfm 3.1.0
// (its autolink-literal 2.0.1, footnote 2.1.0, strikethrough 2.0.0, table
// 2.0.0, and task-list-item 2.0.0 utilities), and mdast-util-find-and-replace
// 3.0.2 (all MIT, Titus Wormer): the same micromark constructs, mdast nodes,
// and transforms, without their HTML compilers and markdown serializers,
// which react-markdown never calls.
import type {
  FootnoteDefinition,
  FootnoteReference,
  InlineCode,
  Link,
  ListItem,
  Nodes,
  Paragraph,
  Parent,
  PhrasingContent,
  Root,
  Text,
} from "mdast";

// The slice of micromark's and mdast-util-from-markdown's API used here.
type Code = number | null;
type State = (code: Code) => State | undefined;
interface Point {
  line: number;
  column: number;
  offset: number;
  _index: number;
  _bufferIndex: number;
}
type Align = "left" | "center" | "right" | "none";
interface Token {
  type: string;
  start: Point;
  end: Point;
  contentType?: "string" | "text";
  // Set by micromark on `[` and `![`: whether a `]` closes them.
  _balanced?: boolean;
  _container?: boolean;
  _open?: boolean;
  _close?: boolean;
  _align?: Align[];
  _gfmAutolinkLiteralWalkedInto?: boolean;
}
type Event = ["enter" | "exit", Token, TokenizeContext];
type Resolver = (events: Event[], context: TokenizeContext) => Event[];
interface TokenizeContext {
  events: Event[];
  previous: Code;
  interrupt?: boolean;
  // Set by micromark in the first paragraph of a list item.
  _gfmTasklistFirstContentOfListItem?: boolean;
  parser: {
    constructs: {
      disable: { null: string[] };
      insideSpan: { null?: { resolveAll?: Resolver }[] };
      autolinkBoundary?: { null: ReadonlyMap<number, unknown>[] };
    };
    lazy: Record<number, boolean>;
    gfmFootnotes?: string[];
  };
  now(): Point;
  sliceSerialize(
    token: Pick<Token, "start" | "end">,
    expandTabs?: boolean,
  ): string;
}
interface Effects {
  attempt(construct: Construct, ok: State, nok?: State): State;
  check(construct: Construct, ok: State, nok: State): State;
  consume(code: Code): undefined;
  enter(type: string): Token;
  exit(type: string): Token;
}
export type Tokenizer = (
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
) => State;
interface Construct {
  name?: string;
  tokenize: Tokenizer;
  partial?: boolean;
  add?: "after";
  previous?: (code: Code) => boolean;
  resolveAll?: Resolver;
  resolveTo?: Resolver;
  continuation?: { tokenize: Tokenizer };
  exit?: (this: TokenizeContext, effects: Effects) => undefined;
}
interface CompileContext {
  stack: Nodes[];
  data: { inTable?: boolean };
  config: {
    enter: Record<string, Handle>;
    exit: Record<string, Handle>;
  };
  buffer(): undefined;
  resume(): string;
  enter(node: Nodes, token: Token): undefined;
  exit(token: Token): undefined;
  sliceSerialize(token: Token): string;
}
type Handle = (this: CompileContext, token: Token) => undefined;
export interface Processor {
  data(): {
    micromarkExtensions?: unknown[];
    fromMarkdownExtensions?: unknown[];
  };
}
export interface Options {
  /** Whether `~a~` is strikethrough too, not only `~~a~~` (default: `true`). */
  singleTilde?: boolean | null;
}

// micromark's character codes: CR, LF and CRLF are -5 to -3, a tab is -2,
// and the columns a tab expands into are -1.
const SPACE = 32;
const AMPERSAND = 38;
const LEFT_PAREN = 40;
const RIGHT_PAREN = 41;
const ASTERISK = 42;
const PLUS = 43;
const DASH = 45;
const DOT = 46;
const SLASH = 47;
const COLON = 58;
const SEMICOLON = 59;
const LESS_THAN = 60;
const AT = 64;
const UPPER_H = 72;
const UPPER_W = 87;
const UPPER_X = 88;
const LEFT_BRACKET = 91;
const BACKSLASH = 92;
const RIGHT_BRACKET = 93;
const CARET = 94;
const UNDERSCORE = 95;
const LOWER_H = 104;
const LOWER_W = 119;
const LOWER_X = 120;
const VERTICAL_BAR = 124;
const TILDE = 126;
const DELETE = 127;
// micromark's limit on link labels, and its tab size.
const LABEL_SIZE_MAX = 999;
const TAB_SIZE = 4;

// micromark-util-character.
function regexCheck(regex: RegExp): (code: Code) => boolean {
  return (code) =>
    code !== null && code > -1 && regex.test(String.fromCharCode(code));
}
const asciiAlpha = regexCheck(/[A-Za-z]/);
const asciiAlphanumeric = regexCheck(/[\dA-Za-z]/);
const unicodePunctuation = regexCheck(/\p{P}|\p{S}/u);
const unicodeWhitespace = regexCheck(/\s/);
const asciiControl = (code: Code): boolean =>
  code !== null && (code < SPACE || code === DELETE);
const markdownLineEnding = (code: Code): boolean => code !== null && code < -2;
const markdownLineEndingOrSpace = (code: Code): boolean =>
  code !== null && (code < 0 || code === SPACE);
const markdownSpace = (code: Code): boolean =>
  code === -2 || code === -1 || code === SPACE;

// micromark-util-classify-character: 1 for whitespace and the end of the
// input, 2 for punctuation.
function classifyCharacter(code: Code): 1 | 2 | undefined {
  if (
    code === null ||
    markdownLineEndingOrSpace(code) ||
    unicodeWhitespace(code)
  ) {
    return 1;
  }
  if (unicodePunctuation(code)) return 2;
  return undefined;
}

// micromark-util-chunked: `list.splice(start, remove, ...items)`, inserting
// in chunks so that huge lists don't overflow the stack.
function splice<T>(list: T[], start: number, remove: number, items: T[]) {
  const end = list.length;
  let chunkStart = 0;
  if (start < 0) start = -start > end ? 0 : end + start;
  else start = start > end ? end : start;
  remove = remove > 0 ? remove : 0;
  if (items.length < 10_000) {
    list.splice(start, remove, ...items);
    return;
  }
  if (remove) list.splice(start, remove);
  while (chunkStart < items.length) {
    list.splice(start, 0, ...items.slice(chunkStart, chunkStart + 10_000));
    chunkStart += 10_000;
    start += 10_000;
  }
}

// micromark-util-resolve-all: each construct's `resolveAll`, once.
function resolveAll(
  constructs: { resolveAll?: Resolver }[],
  events: Event[],
  context: TokenizeContext,
): Event[] {
  const called: Resolver[] = [];
  for (const { resolveAll: resolve } of constructs) {
    if (resolve && !called.includes(resolve)) {
      events = resolve(events, context);
      called.push(resolve);
    }
  }
  return events;
}

// micromark-util-normalize-identifier: how `[^a]` finds `[^A]: …`.
function normalizeIdentifier(value: string): string {
  return value
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();
}

// micromark-factory-space: optional spaces and tabs, as one `type` token of
// at most `max - 1` characters.
function factorySpace(
  effects: Effects,
  ok: State,
  type: string,
  max?: number,
): State {
  const limit = max ? max - 1 : Number.POSITIVE_INFINITY;
  let size = 0;
  return start;

  function start(code: Code): State | undefined {
    if (markdownSpace(code)) {
      effects.enter(type);
      return prefix(code);
    }
    return ok(code);
  }

  function prefix(code: Code): State | undefined {
    if (markdownSpace(code) && size++ < limit) {
      effects.consume(code);
      return prefix;
    }
    effects.exit(type);
    return ok(code);
  }
}

// micromark-core-commonmark's blank line: optional spaces and tabs, then the
// end of the line.
const blankLine: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return start;

    function start(code: Code): State | undefined {
      return markdownSpace(code)
        ? factorySpace(effects, after, "linePrefix")(code)
        : after(code);
    }

    function after(code: Code): State | undefined {
      return code === null || markdownLineEnding(code) ? ok(code) : nok(code);
    }
  },
};

// Autolink literals: `www.` and `http(s)://` links, and emails, matching
// cmark-gfm (https://github.com/github/cmark-gfm/blob/ef1cfcb/extensions/autolink.c).

// Punctuation that ends a link if only more of it, and then the end, follows.
const TRAIL = new Set([..."!\"')*,.:;?_~"].map((c) => c.charCodeAt(0)));
// Punctuation in a path that may be such a trail.
const PATH_PUNCTUATION = new Set(
  [..."!\"&')*,.:;<?]_~"].map((c) => c.charCodeAt(0)),
);

const gfmAtext = (code: Code): boolean =>
  code === PLUS ||
  code === DASH ||
  code === DOT ||
  code === UNDERSCORE ||
  asciiAlphanumeric(code);

// An autolink can start before a saved inline token. Stop at its source offset.
function atAutolinkBoundary(context: TokenizeContext): boolean {
  const boundaries = context.parser.constructs.autolinkBoundary;
  return !!boundaries?.null.some((starts) => starts.has(context.now().offset));
}

function previousWww(code: Code): boolean {
  return (
    code === null ||
    code === LEFT_PAREN ||
    code === ASTERISK ||
    code === UNDERSCORE ||
    code === LEFT_BRACKET ||
    code === RIGHT_BRACKET ||
    code === TILDE ||
    markdownLineEndingOrSpace(code)
  );
}

function previousProtocol(code: Code): boolean {
  return !asciiAlpha(code);
}

// Any character but atext and `/`.
function previousEmail(code: Code): boolean {
  return !(code === SLASH || gfmAtext(code));
}

// Whether an earlier `[` or `![` has no `]`, in which case no link starts
// here. Marks the last event, so the next call stops there.
function previousUnbalanced(events: Event[]): boolean {
  let index = events.length;
  let result = false;
  while (index--) {
    const token = events[index][1];
    if (
      (token.type === "labelLink" || token.type === "labelImage") &&
      !token._balanced
    ) {
      result = true;
      break;
    }
    if (token._gfmAutolinkLiteralWalkedInto) {
      result = false;
      break;
    }
  }
  if (events.length > 0 && !result) {
    events[events.length - 1][1]._gfmAutolinkLiteralWalkedInto = true;
  }
  return result;
}

const wwwPrefix: Construct = { partial: true, tokenize: tokenizeWwwPrefix };
const domain: Construct = { partial: true, tokenize: tokenizeDomain };
const path: Construct = { partial: true, tokenize: tokenizePath };
const trail: Construct = { partial: true, tokenize: tokenizeTrail };
const emailDomainDotTrail: Construct = {
  partial: true,
  tokenize: tokenizeEmailDomainDotTrail,
};
const wwwAutolink: Construct = {
  name: "wwwAutolink",
  tokenize: tokenizeWwwAutolink,
  previous: previousWww,
};
const protocolAutolink: Construct = {
  name: "protocolAutolink",
  tokenize: tokenizeProtocolAutolink,
  previous: previousProtocol,
};
const emailAutolink: Construct = {
  name: "emailAutolink",
  tokenize: tokenizeEmailAutolink,
  previous: previousEmail,
};

const autolinkLiteralText: Record<number, Construct | Construct[]> = {};
for (let code = 0; code < 128; code++) {
  if (gfmAtext(code)) autolinkLiteralText[code] = emailAutolink;
}
autolinkLiteralText[UPPER_H] = [emailAutolink, protocolAutolink];
autolinkLiteralText[LOWER_H] = [emailAutolink, protocolAutolink];
autolinkLiteralText[UPPER_W] = [emailAutolink, wwwAutolink];
autolinkLiteralText[LOWER_W] = [emailAutolink, wwwAutolink];

function tokenizeEmailAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let dot: boolean | undefined;
  let data: boolean | undefined;
  return start;

  function start(code: Code): State | undefined {
    if (
      !gfmAtext(code) ||
      !previousEmail(self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkEmail");
    return atext(code);
  }

  function atext(code: Code): State | undefined {
    if (gfmAtext(code)) {
      effects.consume(code);
      return atext;
    }
    if (code === AT && !atAutolinkBoundary(self)) {
      effects.consume(code);
      return emailDomain;
    }
    return nok(code);
  }

  // Trailing punctuation needs no truncating: of it, only `.` can be here,
  // and only when something follows it.
  function emailDomain(code: Code): State | undefined {
    // A dot followed by an alphanumeric.
    if (code === DOT) {
      return effects.check(
        emailDomainDotTrail,
        emailDomainAfter,
        emailDomainDot,
      )(code);
    }
    if (code === DASH || code === UNDERSCORE || asciiAlphanumeric(code)) {
      data = true;
      effects.consume(code);
      return emailDomain;
    }
    return emailDomainAfter(code);
  }

  function emailDomainDot(code: Code): State | undefined {
    effects.consume(code);
    dot = true;
    return emailDomain;
  }

  // The domain is not empty, has a dot, and ends in a letter.
  function emailDomainAfter(code: Code): State | undefined {
    if (data && dot && asciiAlpha(self.previous)) {
      effects.exit("literalAutolinkEmail");
      effects.exit("literalAutolink");
      return ok(code);
    }
    return nok(code);
  }
}

function tokenizeWwwAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  return wwwStart;

  function wwwStart(code: Code): State | undefined {
    if (
      (code !== UPPER_W && code !== LOWER_W) ||
      !previousWww(self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    // A check, not an attempt: the `www.` is part of the domain.
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code);
  }

  function wwwAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkWww");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeProtocolAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let buffer = "";
  let seen = false;
  return protocolStart;

  function protocolStart(code: Code): State | undefined {
    if (
      (code === UPPER_H || code === LOWER_H) &&
      previousProtocol(self.previous) &&
      !previousUnbalanced(self.events)
    ) {
      effects.enter("literalAutolink");
      effects.enter("literalAutolinkHttp");
      buffer += String.fromCodePoint(code);
      effects.consume(code);
      return protocolPrefixInside;
    }
    return nok(code);
  }

  function protocolPrefixInside(code: Code): State | undefined {
    // 5 is the length of `https`.
    if (asciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code as number);
      effects.consume(code);
      return protocolPrefixInside;
    }
    if (code === COLON) {
      const protocol = buffer.toLowerCase();
      if (protocol === "http" || protocol === "https") {
        effects.consume(code);
        return protocolSlashesInside;
      }
    }
    return nok(code);
  }

  function protocolSlashesInside(code: Code): State | undefined {
    if (code === SLASH) {
      effects.consume(code);
      if (seen) return afterProtocol;
      seen = true;
      return protocolSlashesInside;
    }
    return nok(code);
  }

  function afterProtocol(code: Code): State | undefined {
    return code === null ||
      asciiControl(code) ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)
      ? nok(code)
      : effects.attempt(
          domain,
          effects.attempt(path, protocolAfter),
          nok,
        )(code);
  }

  function protocolAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkHttp");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeWwwPrefix(effects: Effects, ok: State, nok: State): State {
  let size = 0;
  return wwwPrefixInside;

  function wwwPrefixInside(code: Code): State | undefined {
    if ((code === UPPER_W || code === LOWER_W) && size < 3) {
      size++;
      effects.consume(code);
      return wwwPrefixInside;
    }
    if (code === DOT && size === 3) {
      effects.consume(code);
      return wwwPrefixAfter;
    }
    return nok(code);
  }

  // Anything after `www.` can be linked.
  function wwwPrefixAfter(code: Code): State | undefined {
    return code === null ? nok(code) : ok(code);
  }
}

function tokenizeDomain(effects: Effects, ok: State, nok: State): State {
  let underscoreInLastSegment: boolean | undefined;
  let underscoreInLastLastSegment: boolean | undefined;
  let seen: boolean | undefined;
  return domainInside;

  function domainInside(code: Code): State | undefined {
    // Trailing punctuation, unless more than a trail follows.
    if (code === DOT || code === UNDERSCORE) {
      return effects.check(trail, domainAfter, domainAtPunctuation)(code);
    }
    // GitHub links `www.點看.com` too, so anything but whitespace and
    // punctuation other than `-` counts.
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      (code !== DASH && unicodePunctuation(code))
    ) {
      return domainAfter(code);
    }
    seen = true;
    effects.consume(code);
    return domainInside;
  }

  function domainAtPunctuation(code: Code): State | undefined {
    if (code === UNDERSCORE) {
      underscoreInLastSegment = true;
    } else {
      underscoreInLastLastSegment = underscoreInLastSegment;
      underscoreInLastSegment = undefined;
    }
    effects.consume(code);
    return domainInside;
  }

  // GitHub says a dot is needed, but it isn't:
  // https://github.com/github/cmark-gfm/issues/279
  function domainAfter(code: Code): State | undefined {
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      return nok(code);
    }
    return ok(code);
  }
}

function tokenizePath(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
): State {
  const self = this;
  let sizeOpen = 0;
  let sizeClose = 0;
  return pathInside;

  function pathInside(code: Code): State | undefined {
    if (atAutolinkBoundary(self)) return ok(code);
    if (code === LEFT_PAREN) {
      sizeOpen++;
      effects.consume(code);
      return pathInside;
    }
    // A `)` that closes a `(` is never a trail.
    if (code === RIGHT_PAREN && sizeClose < sizeOpen) {
      return pathAtPunctuation(code);
    }
    if (code !== null && PATH_PUNCTUATION.has(code)) {
      return effects.check(trail, ok, pathAtPunctuation)(code);
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    effects.consume(code);
    return pathInside;
  }

  function pathAtPunctuation(code: Code): State | undefined {
    if (code === RIGHT_PAREN) sizeClose++;
    effects.consume(code);
    return pathInside;
  }
}

// Calls `ok` if this is a trail followed by an end, so not part of the link,
// and `nok` if it is part of the link.
function tokenizeTrail(effects: Effects, ok: State, nok: State): State {
  return trail;

  function trail(code: Code): State | undefined {
    if (code !== null && TRAIL.has(code)) {
      effects.consume(code);
      return trail;
    }
    // `&`, letters, and `;` together trail like one mark; else `&` is part
    // of the link.
    if (code === AMPERSAND) {
      effects.consume(code);
      return trailCharacterReferenceStart;
    }
    // Links after `[` are fine (https://github.com/github/cmark-gfm/issues/278),
    // so a `]` trails unless `(` or `[` follows.
    if (code === RIGHT_BRACKET) {
      effects.consume(code);
      return trailBracketAfter;
    }
    if (
      code === LESS_THAN ||
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return nok(code);
  }

  function trailBracketAfter(code: Code): State | undefined {
    if (
      code === null ||
      code === LEFT_PAREN ||
      code === LEFT_BRACKET ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return trail(code);
  }

  function trailCharacterReferenceStart(code: Code): State | undefined {
    return asciiAlpha(code) ? trailCharacterReferenceInside(code) : nok(code);
  }

  function trailCharacterReferenceInside(code: Code): State | undefined {
    if (code === SEMICOLON) {
      effects.consume(code);
      return trail;
    }
    if (asciiAlpha(code)) {
      effects.consume(code);
      return trailCharacterReferenceInside;
    }
    return nok(code);
  }
}

// Calls `ok` if the dot in an email domain trails, `nok` if an alphanumeric
// follows it.
function tokenizeEmailDomainDotTrail(
  effects: Effects,
  ok: State,
  nok: State,
): State {
  return start;

  function start(code: Code): State | undefined {
    effects.consume(code);
    return after;
  }

  function after(code: Code): State | undefined {
    return asciiAlphanumeric(code) ? nok(code) : ok(code);
  }
}

// Footnotes: `[^a]` calls, and `[^a]: …` definitions whose later lines are
// indented.

const footnoteIndent: Construct = { partial: true, tokenize: tokenizeIndent };
const footnoteDefinition: Construct = {
  name: "gfmFootnoteDefinition",
  tokenize: tokenizeDefinitionStart,
  continuation: { tokenize: tokenizeDefinitionContinuation },
  exit(effects) {
    effects.exit("gfmFootnoteDefinition");
  },
};
const footnoteCall: Construct = {
  name: "gfmFootnoteCall",
  tokenize: tokenizeGfmFootnoteCall,
};
// micromark first sees `[^a]` as a `!`-less image label; this turns its `]`
// into a call's end.
const potentialFootnoteCall: Construct = {
  name: "gfmPotentialFootnoteCall",
  add: "after",
  tokenize: tokenizePotentialGfmFootnoteCall,
  resolveTo: resolveToPotentialGfmFootnoteCall,
};

function tokenizePotentialGfmFootnoteCall(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let index = self.events.length;
  const defined = (self.parser.gfmFootnotes ??= []);
  let labelStart: Token | undefined;
  // Find the opening, unless another label, link, or call comes first.
  while (index--) {
    const token = self.events[index][1];
    if (token.type === "labelImage") {
      labelStart = token;
      break;
    }
    if (
      token.type === "gfmFootnoteCall" ||
      token.type === "labelLink" ||
      token.type === "label" ||
      token.type === "image" ||
      token.type === "link"
    ) {
      break;
    }
  }
  return start;

  function start(code: Code): State | undefined {
    if (!labelStart || !labelStart._balanced) return nok(code);
    const id = normalizeIdentifier(
      self.sliceSerialize({ start: labelStart.end, end: self.now() }),
    );
    if (id.codePointAt(0) !== CARET || !defined.includes(id.slice(1))) {
      return nok(code);
    }
    effects.enter("gfmFootnoteCallLabelMarker");
    effects.consume(code);
    effects.exit("gfmFootnoteCallLabelMarker");
    return ok(code);
  }
}

function resolveToPotentialGfmFootnoteCall(
  events: Event[],
  context: TokenizeContext,
): Event[] {
  let index = events.length;
  while (index--) {
    if (
      events[index][1].type === "labelImage" &&
      events[index][0] === "enter"
    ) {
      break;
    }
  }
  // The `!` marker becomes data, and the `[` the call's opening marker.
  events[index + 1][1].type = "data";
  events[index + 3][1].type = "gfmFootnoteCallLabelMarker";
  const call: Token = {
    type: "gfmFootnoteCall",
    start: { ...events[index + 3][1].start },
    end: { ...events[events.length - 1][1].end },
  };
  // The `^`.
  const marker: Token = {
    type: "gfmFootnoteCallMarker",
    start: { ...events[index + 3][1].end },
    end: { ...events[index + 3][1].end },
  };
  marker.end.column++;
  marker.end.offset++;
  marker.end._bufferIndex++;
  const string: Token = {
    type: "gfmFootnoteCallString",
    start: { ...marker.end },
    end: { ...events[events.length - 1][1].start },
  };
  const chunk: Token = {
    type: "chunkString",
    contentType: "string",
    start: { ...string.start },
    end: { ...string.end },
  };
  const replacement: Event[] = [
    // The `!` (now data) and the `[`.
    events[index + 1],
    events[index + 2],
    ["enter", call, context],
    events[index + 3],
    events[index + 4],
    ["enter", marker, context],
    ["exit", marker, context],
    // Everything in between.
    ["enter", string, context],
    ["enter", chunk, context],
    ["exit", chunk, context],
    ["exit", string, context],
    // The `]`.
    events[events.length - 2],
    events[events.length - 1],
    ["exit", call, context],
  ];
  events.splice(index, events.length - index + 1, ...replacement);
  return events;
}

// A footnote label after its `^`: no whitespace or `[`, at least one
// character, at most 1,000 characters, with `\[`, `\\`, and `\]` escapes.
function factoryFootnoteLabel(
  self: TokenizeContext,
  effects: Effects,
  ok: (identifier: string) => State | undefined,
  nok: State,
  type: string,
): State {
  let size = 0;
  let data = false;
  return inside;

  function inside(code: Code): State | undefined {
    if (
      size > LABEL_SIZE_MAX ||
      (code === RIGHT_BRACKET && !data) ||
      code === null ||
      code === LEFT_BRACKET ||
      markdownLineEndingOrSpace(code)
    ) {
      return nok(code);
    }
    if (code === RIGHT_BRACKET) {
      effects.exit("chunkString");
      const token = effects.exit(type);
      return ok(normalizeIdentifier(self.sliceSerialize(token)));
    }
    data = true;
    size++;
    effects.consume(code);
    return code === BACKSLASH ? escape : inside;
  }

  function escape(code: Code): State | undefined {
    if (code === LEFT_BRACKET || code === BACKSLASH || code === RIGHT_BRACKET) {
      effects.consume(code);
      size++;
      return inside;
    }
    return inside(code);
  }
}

function tokenizeGfmFootnoteCall(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  const defined = (self.parser.gfmFootnotes ??= []);
  return start;

  function start(code: Code): State | undefined {
    effects.enter("gfmFootnoteCall");
    effects.enter("gfmFootnoteCallLabelMarker");
    effects.consume(code);
    effects.exit("gfmFootnoteCallLabelMarker");
    return callStart;
  }

  function callStart(code: Code): State | undefined {
    if (code !== CARET) return nok(code);
    effects.enter("gfmFootnoteCallMarker");
    effects.consume(code);
    effects.exit("gfmFootnoteCallMarker");
    effects.enter("gfmFootnoteCallString");
    effects.enter("chunkString").contentType = "string";
    return factoryFootnoteLabel(
      self,
      effects,
      callEnd,
      nok,
      "gfmFootnoteCallString",
    );
  }

  // At the `]`. Only calls to defined footnotes count.
  function callEnd(identifier: string): State | undefined {
    if (!defined.includes(identifier)) return nok(RIGHT_BRACKET);
    effects.enter("gfmFootnoteCallLabelMarker");
    effects.consume(RIGHT_BRACKET);
    effects.exit("gfmFootnoteCallLabelMarker");
    effects.exit("gfmFootnoteCall");
    return ok;
  }
}

function tokenizeDefinitionStart(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  const defined = (self.parser.gfmFootnotes ??= []);
  let identifier = "";
  return start;

  function start(code: Code): State | undefined {
    effects.enter("gfmFootnoteDefinition")._container = true;
    effects.enter("gfmFootnoteDefinitionLabel");
    effects.enter("gfmFootnoteDefinitionLabelMarker");
    effects.consume(code);
    effects.exit("gfmFootnoteDefinitionLabelMarker");
    return labelAtMarker;
  }

  function labelAtMarker(code: Code): State | undefined {
    if (code !== CARET) return nok(code);
    effects.enter("gfmFootnoteDefinitionMarker");
    effects.consume(code);
    effects.exit("gfmFootnoteDefinitionMarker");
    effects.enter("gfmFootnoteDefinitionLabelString");
    effects.enter("chunkString").contentType = "string";
    return factoryFootnoteLabel(
      self,
      effects,
      labelEnd,
      nok,
      "gfmFootnoteDefinitionLabelString",
    );
  }

  // At the `]`.
  function labelEnd(id: string): State | undefined {
    identifier = id;
    effects.enter("gfmFootnoteDefinitionLabelMarker");
    effects.consume(RIGHT_BRACKET);
    effects.exit("gfmFootnoteDefinitionLabelMarker");
    effects.exit("gfmFootnoteDefinitionLabel");
    return labelAfter;
  }

  function labelAfter(code: Code): State | undefined {
    if (code !== COLON) return nok(code);
    effects.enter("definitionMarker");
    effects.consume(code);
    effects.exit("definitionMarker");
    if (!defined.includes(identifier)) defined.push(identifier);
    // Whitespace after the `:` is eaten, so no indented code can start
    // there.
    return factorySpace(effects, ok, "gfmFootnoteDefinitionWhitespace");
  }
}

// A later line of a definition: blank, or indented.
function tokenizeDefinitionContinuation(
  effects: Effects,
  ok: State,
  nok: State,
): State {
  return effects.check(blankLine, ok, effects.attempt(footnoteIndent, ok, nok));
}

function tokenizeIndent(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  return factorySpace(
    effects,
    afterPrefix,
    "gfmFootnoteDefinitionIndent",
    TAB_SIZE + 1,
  );

  function afterPrefix(code: Code): State | undefined {
    const tail = self.events[self.events.length - 1];
    return tail &&
      tail[1].type === "gfmFootnoteDefinitionIndent" &&
      tail[2].sliceSerialize(tail[1], true).length === TAB_SIZE
      ? ok(code)
      : nok(code);
  }
}

// Strikethrough: `~~a~~`, and `~a~` unless `singleTilde` is off.
function strikethrough(single: boolean): Construct {
  return {
    name: "strikethrough",
    tokenize: tokenizeStrikethrough,
    resolveAll: resolveAllStrikethrough,
  };

  function resolveAllStrikethrough(
    events: Event[],
    context: TokenizeContext,
  ): Event[] {
    let index = -1;
    while (++index < events.length) {
      // A sequence that can close…
      if (
        events[index][0] === "enter" &&
        events[index][1].type === "strikethroughSequenceTemporary" &&
        events[index][1]._close
      ) {
        let open = index;
        // …and an earlier one, as long, that can open.
        while (open--) {
          if (
            events[open][0] === "exit" &&
            events[open][1].type === "strikethroughSequenceTemporary" &&
            events[open][1]._open &&
            events[index][1].end.offset - events[index][1].start.offset ===
              events[open][1].end.offset - events[open][1].start.offset
          ) {
            events[index][1].type = "strikethroughSequence";
            events[open][1].type = "strikethroughSequence";
            const strikethrough: Token = {
              type: "strikethrough",
              start: { ...events[open][1].start },
              end: { ...events[index][1].end },
            };
            const text: Token = {
              type: "strikethroughText",
              start: { ...events[open][1].end },
              end: { ...events[index][1].start },
            };
            const nextEvents: Event[] = [
              ["enter", strikethrough, context],
              ["enter", events[open][1], context],
              ["exit", events[open][1], context],
              ["enter", text, context],
            ];
            const insideSpan = context.parser.constructs.insideSpan.null;
            if (insideSpan) {
              splice(
                nextEvents,
                nextEvents.length,
                0,
                resolveAll(insideSpan, events.slice(open + 1, index), context),
              );
            }
            splice(nextEvents, nextEvents.length, 0, [
              ["exit", text, context],
              ["enter", events[index][1], context],
              ["exit", events[index][1], context],
              ["exit", strikethrough, context],
            ]);
            splice(events, open - 1, index - open + 3, nextEvents);
            index = open + nextEvents.length - 2;
            break;
          }
        }
      }
    }
    // Sequences without a match are text.
    for (const event of events) {
      if (event[1].type === "strikethroughSequenceTemporary") {
        event[1].type = "data";
      }
    }
    return events;
  }

  function tokenizeStrikethrough(
    this: TokenizeContext,
    effects: Effects,
    ok: State,
    nok: State,
  ): State {
    const previous = this.previous;
    const events = this.events;
    let size = 0;
    return start;

    function start(code: Code): State | undefined {
      if (
        previous === TILDE &&
        events[events.length - 1][1].type !== "characterEscape"
      ) {
        return nok(code);
      }
      effects.enter("strikethroughSequenceTemporary");
      return more(code);
    }

    function more(code: Code): State | undefined {
      const before = classifyCharacter(previous);
      if (code === TILDE) {
        // Three or more `~` are never strikethrough.
        if (size > 1) return nok(code);
        effects.consume(code);
        size++;
        return more;
      }
      if (size < 2 && !single) return nok(code);
      const token = effects.exit("strikethroughSequenceTemporary");
      const after = classifyCharacter(code);
      token._open = !after || (after === 2 && Boolean(before));
      token._close = !before || (before === 2 && Boolean(after));
      return ok(code);
    }
  }
}

// Tables: a head row, a delimiter row with as many cells, and body rows.

const table: Construct = {
  name: "table",
  tokenize: tokenizeTable,
  resolveAll: resolveTable,
};

function tokenizeTable(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let size = 0;
  let sizeB = 0;
  let seen: boolean | undefined;
  return start;

  // After a head or body row, try another body row; else a head row.
  function start(code: Code): State | undefined {
    let index = self.events.length - 1;
    while (index > -1) {
      const type = self.events[index][1].type;
      if (type === "lineEnding" || type === "linePrefix") index--;
      else break;
    }
    const tail = index > -1 ? self.events[index][1].type : null;
    const next =
      tail === "tableHead" || tail === "tableRow"
        ? bodyRowStart
        : headRowBefore;
    // No lazy body rows.
    if (next === bodyRowStart && self.parser.lazy[self.now().line]) {
      return nok(code);
    }
    return next(code);
  }

  function headRowBefore(code: Code): State | undefined {
    effects.enter("tableHead");
    effects.enter("tableRow");
    return headRowStart(code);
  }

  function headRowStart(code: Code): State | undefined {
    if (code === VERTICAL_BAR) return headRowBreak(code);
    seen = true;
    // The first character, when not a pipe, counts double.
    sizeB += 1;
    return headRowBreak(code);
  }

  function headRowBreak(code: Code): State | undefined {
    if (code === null) return nok(code);
    if (markdownLineEnding(code)) {
      // Anything but a lone pipe, ignoring whitespace, is fine.
      if (sizeB > 1) {
        sizeB = 0;
        // Tables can interrupt paragraphs.
        self.interrupt = true;
        effects.exit("tableRow");
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return headDelimiterStart;
      }
      return nok(code);
    }
    if (markdownSpace(code)) {
      return factorySpace(effects, headRowBreak, "whitespace")(code);
    }
    sizeB += 1;
    if (seen) {
      seen = false;
      // Head cell count.
      size += 1;
    }
    if (code === VERTICAL_BAR) {
      effects.enter("tableCellDivider");
      effects.consume(code);
      effects.exit("tableCellDivider");
      // A divider was seen.
      seen = true;
      return headRowBreak;
    }
    effects.enter("data");
    return headRowData(code);
  }

  function headRowData(code: Code): State | undefined {
    if (
      code === null ||
      code === VERTICAL_BAR ||
      markdownLineEndingOrSpace(code)
    ) {
      effects.exit("data");
      return headRowBreak(code);
    }
    effects.consume(code);
    return code === BACKSLASH ? headRowEscape : headRowData;
  }

  function headRowEscape(code: Code): State | undefined {
    if (code === BACKSLASH || code === VERTICAL_BAR) {
      effects.consume(code);
      return headRowData;
    }
    return headRowData(code);
  }

  function headDelimiterStart(code: Code): State | undefined {
    self.interrupt = false;
    if (self.parser.lazy[self.now().line]) return nok(code);
    effects.enter("tableDelimiterRow");
    // Whether a `:` or `|` was seen.
    seen = false;
    if (markdownSpace(code)) {
      return factorySpace(
        effects,
        headDelimiterBefore,
        "linePrefix",
        self.parser.constructs.disable.null.includes("codeIndented")
          ? undefined
          : TAB_SIZE,
      )(code);
    }
    return headDelimiterBefore(code);
  }

  // Also used after each `|`, for the next cell.
  function headDelimiterBefore(code: Code): State | undefined {
    if (code === DASH || code === COLON) return headDelimiterValueBefore(code);
    if (code === VERTICAL_BAR) {
      seen = true;
      effects.enter("tableCellDivider");
      effects.consume(code);
      effects.exit("tableCellDivider");
      return headDelimiterCellBefore;
    }
    // No more whitespace, and no empty row.
    return nok(code);
  }

  function headDelimiterCellBefore(code: Code): State | undefined {
    if (markdownSpace(code)) {
      return factorySpace(
        effects,
        headDelimiterValueBefore,
        "whitespace",
      )(code);
    }
    return headDelimiterValueBefore(code);
  }

  function headDelimiterValueBefore(code: Code): State | undefined {
    // Left or center aligned.
    if (code === COLON) {
      sizeB += 1;
      seen = true;
      effects.enter("tableDelimiterMarker");
      effects.consume(code);
      effects.exit("tableDelimiterMarker");
      return headDelimiterLeftAlignmentAfter;
    }
    if (code === DASH) {
      sizeB += 1;
      return headDelimiterLeftAlignmentAfter(code);
    }
    if (code === null || markdownLineEnding(code)) {
      return headDelimiterCellAfter(code);
    }
    return nok(code);
  }

  function headDelimiterLeftAlignmentAfter(code: Code): State | undefined {
    if (code === DASH) {
      effects.enter("tableDelimiterFiller");
      return headDelimiterFiller(code);
    }
    return nok(code);
  }

  function headDelimiterFiller(code: Code): State | undefined {
    if (code === DASH) {
      effects.consume(code);
      return headDelimiterFiller;
    }
    // Right or center aligned.
    if (code === COLON) {
      seen = true;
      effects.exit("tableDelimiterFiller");
      effects.enter("tableDelimiterMarker");
      effects.consume(code);
      effects.exit("tableDelimiterMarker");
      return headDelimiterRightAlignmentAfter;
    }
    effects.exit("tableDelimiterFiller");
    return headDelimiterRightAlignmentAfter(code);
  }

  function headDelimiterRightAlignmentAfter(code: Code): State | undefined {
    if (markdownSpace(code)) {
      return factorySpace(effects, headDelimiterCellAfter, "whitespace")(code);
    }
    return headDelimiterCellAfter(code);
  }

  function headDelimiterCellAfter(code: Code): State | undefined {
    if (code === VERTICAL_BAR) return headDelimiterBefore(code);
    if (code === null || markdownLineEnding(code)) {
      // Without any `:` or `|`, this is a thematic break or setext
      // underline; and the cell counts must match.
      if (!seen || size !== sizeB) return nok(code);
      effects.exit("tableDelimiterRow");
      effects.exit("tableHead");
      return ok(code);
    }
    return nok(code);
  }

  function bodyRowStart(code: Code): State | undefined {
    effects.enter("tableRow");
    return bodyRowBreak(code);
  }

  function bodyRowBreak(code: Code): State | undefined {
    if (code === VERTICAL_BAR) {
      effects.enter("tableCellDivider");
      effects.consume(code);
      effects.exit("tableCellDivider");
      return bodyRowBreak;
    }
    if (code === null || markdownLineEnding(code)) {
      effects.exit("tableRow");
      return ok(code);
    }
    if (markdownSpace(code)) {
      return factorySpace(effects, bodyRowBreak, "whitespace")(code);
    }
    effects.enter("data");
    return bodyRowData(code);
  }

  function bodyRowData(code: Code): State | undefined {
    if (
      code === null ||
      code === VERTICAL_BAR ||
      markdownLineEndingOrSpace(code)
    ) {
      effects.exit("data");
      return bodyRowBreak(code);
    }
    effects.consume(code);
    return code === BACKSLASH ? bodyRowEscape : bodyRowData;
  }

  function bodyRowEscape(code: Code): State | undefined {
    if (code === BACKSLASH || code === VERTICAL_BAR) {
      effects.consume(code);
      return bodyRowData;
    }
    return bodyRowData(code);
  }
}

// Edits to a list of events: removals and additions at indexes, applied
// together at the end.
type Edit = [index: number, remove: number, add: Event[]];

function addEdit(edits: Edit[], at: number, remove: number, add: Event[]) {
  if (remove === 0 && add.length === 0) return;
  const edit = edits.find((item) => item[0] === at);
  if (edit) {
    edit[1] += remove;
    edit[2].push(...add);
  } else {
    edits.push([at, remove, add]);
  }
}

function applyEdits(edits: Edit[], events: Event[]) {
  edits.sort((a, b) => a[0] - b[0]);
  if (edits.length === 0) return;
  let index = edits.length;
  const parts: Event[][] = [];
  while (index > 0) {
    index -= 1;
    parts.push(
      events.slice(edits[index][0] + edits[index][1]),
      edits[index][2],
    );
    events.length = edits[index][0];
  }
  parts.push(events.slice());
  events.length = 0;
  let part = parts.pop();
  while (part) {
    for (const event of part) events.push(event);
    part = parts.pop();
  }
  edits.length = 0;
}

// Row kinds: 1 is the head row, 2 the delimiter row, 3 a body row.
type RowKind = 0 | 1 | 2 | 3;
// A cell: the indexes of the divider before it, of its start, and of its
// first and last data.
type Range = [number, number, number, number];

// Groups the tokenizer's rows and cells into tables, bodies, and cells.
function resolveTable(events: Event[], context: TokenizeContext): Event[] {
  let index = -1;
  let inFirstCellAwaitingPipe = true;
  let rowKind: RowKind = 0;
  let lastCell: Range = [0, 0, 0, 0];
  let cell: Range = [0, 0, 0, 0];
  let afterHeadAwaitingFirstBodyRow = false;
  let lastTableEnd = 0;
  let currentTable: Token | undefined;
  let currentBody: Token | undefined;
  let currentCell: Token | undefined;
  const edits: Edit[] = [];

  while (++index < events.length) {
    const event = events[index];
    const token = event[1];
    if (event[0] === "enter") {
      if (token.type === "tableHead") {
        afterHeadAwaitingFirstBodyRow = false;
        // End the previous table (and its body).
        if (lastTableEnd !== 0) {
          flushTableEnd(
            edits,
            context,
            lastTableEnd,
            currentTable!,
            currentBody,
          );
          currentBody = undefined;
          lastTableEnd = 0;
        }
        // Its end is set later.
        currentTable = {
          type: "table",
          start: { ...token.start },
          end: { ...token.end },
        };
        addEdit(edits, index, 0, [["enter", currentTable, context]]);
      } else if (
        token.type === "tableRow" ||
        token.type === "tableDelimiterRow"
      ) {
        inFirstCellAwaitingPipe = true;
        currentCell = undefined;
        lastCell = [0, 0, 0, 0];
        cell = [0, index + 1, 0, 0];
        if (afterHeadAwaitingFirstBodyRow) {
          afterHeadAwaitingFirstBodyRow = false;
          // Its end is set later.
          currentBody = {
            type: "tableBody",
            start: { ...token.start },
            end: { ...token.end },
          };
          addEdit(edits, index, 0, [["enter", currentBody, context]]);
        }
        rowKind = token.type === "tableDelimiterRow" ? 2 : currentBody ? 3 : 1;
      } else if (
        rowKind &&
        (token.type === "data" ||
          token.type === "tableDelimiterMarker" ||
          token.type === "tableDelimiterFiller")
      ) {
        inFirstCellAwaitingPipe = false;
        // The first value in a cell.
        if (cell[2] === 0) {
          if (lastCell[1] !== 0) {
            cell[0] = cell[1];
            currentCell = flushCell(
              edits,
              context,
              lastCell,
              rowKind,
              undefined,
              currentCell,
            );
            lastCell = [0, 0, 0, 0];
          }
          cell[2] = index;
        }
      } else if (token.type === "tableCellDivider") {
        if (inFirstCellAwaitingPipe) {
          inFirstCellAwaitingPipe = false;
        } else {
          if (lastCell[1] !== 0) {
            cell[0] = cell[1];
            currentCell = flushCell(
              edits,
              context,
              lastCell,
              rowKind,
              undefined,
              currentCell,
            );
          }
          lastCell = cell;
          cell = [lastCell[1], index, 0, 0];
        }
      }
    } else if (token.type === "tableHead") {
      afterHeadAwaitingFirstBodyRow = true;
      lastTableEnd = index;
    } else if (
      token.type === "tableRow" ||
      token.type === "tableDelimiterRow"
    ) {
      lastTableEnd = index;
      if (lastCell[1] !== 0) {
        cell[0] = cell[1];
        currentCell = flushCell(
          edits,
          context,
          lastCell,
          rowKind,
          index,
          currentCell,
        );
      } else if (cell[1] !== 0) {
        currentCell = flushCell(
          edits,
          context,
          cell,
          rowKind,
          index,
          currentCell,
        );
      }
      rowKind = 0;
    } else if (
      rowKind &&
      (token.type === "data" ||
        token.type === "tableDelimiterMarker" ||
        token.type === "tableDelimiterFiller")
    ) {
      cell[3] = index;
    }
  }

  if (lastTableEnd !== 0) {
    flushTableEnd(edits, context, lastTableEnd, currentTable!, currentBody);
  }
  applyEdits(edits, context.events);

  for (const [index, event] of context.events.entries()) {
    if (event[0] === "enter" && event[1].type === "table") {
      event[1]._align = gfmTableAlign(context.events, index);
    }
  }
  return events;
}

// Adds a cell's enter (and its previous cell's exit), its content, and, at
// the end of the row, its exit.
function flushCell(
  edits: Edit[],
  context: TokenizeContext,
  range: Readonly<Range>,
  rowKind: RowKind,
  rowEnd: number | undefined,
  previousCell: Token | undefined,
): Token | undefined {
  const groupName =
    rowKind === 1
      ? "tableHeader"
      : rowKind === 2
        ? "tableDelimiter"
        : "tableData";
  if (range[0] !== 0) {
    previousCell!.end = { ...getPoint(context.events, range[0]) };
    addEdit(edits, range[0], 0, [["exit", previousCell!, context]]);
  }
  const now = getPoint(context.events, range[1]);
  // Its end is set later.
  previousCell = { type: groupName, start: { ...now }, end: { ...now } };
  addEdit(edits, range[1], 0, [["enter", previousCell, context]]);

  // The content, from its first data to its last, as one text chunk.
  if (range[2] !== 0) {
    const relatedStart = getPoint(context.events, range[2]);
    const relatedEnd = getPoint(context.events, range[3]);
    const valueToken: Token = {
      type: "tableContent",
      start: { ...relatedStart },
      end: { ...relatedEnd },
    };
    addEdit(edits, range[2], 0, [["enter", valueToken, context]]);
    if (rowKind !== 2) {
      const start = context.events[range[2]];
      const end = context.events[range[3]];
      start[1].end = { ...end[1].end };
      start[1].type = "chunkText";
      start[1].contentType = "text";
      if (range[3] > range[2] + 1) {
        addEdit(edits, range[2] + 1, range[3] - range[2] - 1, []);
      }
    }
    addEdit(edits, range[3] + 1, 0, [["exit", valueToken, context]]);
  }

  if (rowEnd !== undefined) {
    previousCell.end = { ...getPoint(context.events, rowEnd) };
    addEdit(edits, rowEnd, 0, [["exit", previousCell, context]]);
    previousCell = undefined;
  }
  return previousCell;
}

function flushTableEnd(
  edits: Edit[],
  context: TokenizeContext,
  index: number,
  table: Token,
  tableBody: Token | undefined,
) {
  const exits: Event[] = [];
  const related = getPoint(context.events, index);
  if (tableBody) {
    tableBody.end = { ...related };
    exits.push(["exit", tableBody, context]);
  }
  table.end = { ...related };
  exits.push(["exit", table, context]);
  addEdit(edits, index + 1, 0, exits);
}

function getPoint(events: Event[], index: number): Point {
  const event = events[index];
  return event[0] === "enter" ? event[1].start : event[1].end;
}

// Each column's alignment, from the delimiter row of the table that starts at
// `index`.
function gfmTableAlign(events: Event[], index: number): Align[] {
  let inDelimiterRow = false;
  const align: Align[] = [];
  while (index < events.length) {
    const event = events[index];
    if (inDelimiterRow) {
      if (event[0] === "enter") {
        // A column starts.
        if (event[1].type === "tableContent") {
          align.push(
            events[index + 1][1].type === "tableDelimiterMarker"
              ? "left"
              : "none",
          );
        }
      } else if (event[1].type === "tableContent") {
        // A column ends.
        if (events[index - 1][1].type === "tableDelimiterMarker") {
          const alignIndex = align.length - 1;
          align[alignIndex] = align[alignIndex] === "left" ? "center" : "right";
        }
      } else if (event[1].type === "tableDelimiterRow") {
        break;
      }
    } else if (event[0] === "enter" && event[1].type === "tableDelimiterRow") {
      inDelimiterRow = true;
    }
    index += 1;
  }
  return align;
}

// Task list items: `[ ]` or `[x]` and whitespace at the start of a list
// item's first paragraph.

const spaceThenNonSpace: Construct = {
  tokenize(effects, ok, nok) {
    // At the end of the input there's nothing after it, so it doesn't count.
    return factorySpace(
      effects,
      (code) => (code === null ? nok(code) : ok(code)),
      "whitespace",
    );
  },
};

const tasklistCheck: Construct = {
  name: "tasklistCheck",
  tokenize(effects, ok, nok) {
    const self = this;
    return open;

    function open(code: Code): State | undefined {
      // Only at the very start of a list item's first content.
      if (self.previous !== null || !self._gfmTasklistFirstContentOfListItem) {
        return nok(code);
      }
      effects.enter("taskListCheck");
      effects.enter("taskListCheckMarker");
      effects.consume(code);
      effects.exit("taskListCheckMarker");
      return inside;
    }

    // Like GitHub in files; in comments, line endings don't count.
    function inside(code: Code): State | undefined {
      if (markdownLineEndingOrSpace(code)) {
        effects.enter("taskListCheckValueUnchecked");
        effects.consume(code);
        effects.exit("taskListCheckValueUnchecked");
        return close;
      }
      if (code === UPPER_X || code === LOWER_X) {
        effects.enter("taskListCheckValueChecked");
        effects.consume(code);
        effects.exit("taskListCheckValueChecked");
        return close;
      }
      return nok(code);
    }

    function close(code: Code): State | undefined {
      if (code !== RIGHT_BRACKET) return nok(code);
      effects.enter("taskListCheckMarker");
      effects.consume(code);
      effects.exit("taskListCheckMarker");
      effects.exit("taskListCheck");
      return after;
    }

    // A line ending means more content follows; spaces or tabs need
    // something after them.
    function after(code: Code): State | undefined {
      if (markdownLineEnding(code)) return ok(code);
      if (markdownSpace(code)) {
        return effects.check(spaceThenNonSpace, ok, nok)(code);
      }
      return nok(code);
    }
  },
};

// The mdast side: tokens to nodes.

function exit(this: CompileContext, token: Token): undefined {
  this.exit(token);
}

function buffer(this: CompileContext): undefined {
  this.buffer();
}

function enterLiteralAutolinkValue(
  this: CompileContext,
  token: Token,
): undefined {
  this.config.enter.autolinkProtocol.call(this, token);
}

function exitFootnoteLabel(this: CompileContext, token: Token): undefined {
  const label = this.resume();
  const node = this.stack[this.stack.length - 1] as
    | FootnoteReference
    | FootnoteDefinition;
  node.identifier = normalizeIdentifier(
    this.sliceSerialize(token),
  ).toLowerCase();
  node.label = label;
}

function enterCell(this: CompileContext, token: Token): undefined {
  this.enter({ type: "tableCell", children: [] }, token);
}

// The list item is two up, past the paragraph.
function exitCheck(this: CompileContext, token: Token): undefined {
  const node = this.stack[this.stack.length - 2] as ListItem;
  node.checked = token.type === "taskListCheckValueChecked";
}

const gfmFromMarkdown = {
  transforms: [transformGfmAutolinkLiterals],
  canContainEols: ["delete"],
  enter: {
    literalAutolink(this: CompileContext, token: Token): undefined {
      this.enter({ type: "link", title: null, url: "", children: [] }, token);
    },
    literalAutolinkEmail: enterLiteralAutolinkValue,
    literalAutolinkHttp: enterLiteralAutolinkValue,
    literalAutolinkWww: enterLiteralAutolinkValue,
    gfmFootnoteCallString: buffer,
    gfmFootnoteCall(this: CompileContext, token: Token): undefined {
      this.enter(
        { type: "footnoteReference", identifier: "", label: "" },
        token,
      );
    },
    gfmFootnoteDefinitionLabelString: buffer,
    gfmFootnoteDefinition(this: CompileContext, token: Token): undefined {
      this.enter(
        { type: "footnoteDefinition", identifier: "", label: "", children: [] },
        token,
      );
    },
    strikethrough(this: CompileContext, token: Token): undefined {
      this.enter({ type: "delete", children: [] }, token);
    },
    table(this: CompileContext, token: Token): undefined {
      this.enter(
        {
          type: "table",
          align: token._align!.map((d) => (d === "none" ? null : d)),
          children: [],
        },
        token,
      );
      this.data.inTable = true;
    },
    tableData: enterCell,
    tableHeader: enterCell,
    tableRow(this: CompileContext, token: Token): undefined {
      this.enter({ type: "tableRow", children: [] }, token);
    },
  },
  exit: {
    literalAutolink: exit,
    literalAutolinkEmail(this: CompileContext, token: Token): undefined {
      this.config.exit.autolinkEmail.call(this, token);
    },
    literalAutolinkHttp(this: CompileContext, token: Token): undefined {
      this.config.exit.autolinkProtocol.call(this, token);
    },
    literalAutolinkWww(this: CompileContext, token: Token): undefined {
      this.config.exit.data.call(this, token);
      const node = this.stack[this.stack.length - 1] as Link;
      node.url = "http://" + this.sliceSerialize(token);
    },
    gfmFootnoteCallString: exitFootnoteLabel,
    gfmFootnoteCall: exit,
    gfmFootnoteDefinitionLabelString: exitFootnoteLabel,
    gfmFootnoteDefinition: exit,
    strikethrough: exit,
    // In tables, `\|` in code is a `|`; other backslashes stay.
    codeText(this: CompileContext, token: Token): undefined {
      let value = this.resume();
      if (this.data.inTable) {
        value = value.replace(/\\([\\|])/g, (all: string, char: string) =>
          char === "|" ? char : all,
        );
      }
      (this.stack[this.stack.length - 1] as InlineCode).value = value;
      this.exit(token);
    },
    table(this: CompileContext, token: Token): undefined {
      this.exit(token);
      this.data.inTable = undefined;
    },
    tableData: exit,
    tableHeader: exit,
    tableRow: exit,
    taskListCheckValueChecked: exitCheck,
    taskListCheckValueUnchecked: exitCheck,
    // Drops the space or tab after a task list item's check.
    paragraph(this: CompileContext, token: Token): undefined {
      const parent = this.stack[this.stack.length - 2];
      if (parent?.type === "listItem" && typeof parent.checked === "boolean") {
        const node = this.stack[this.stack.length - 1] as Paragraph;
        const head = node.children[0];
        if (
          head?.type === "text" &&
          parent.children.find((child) => child.type === "paragraph") === node
        ) {
          head.value = head.value.slice(1);
          if (head.value.length === 0) {
            node.children.shift();
          } else if (
            node.position &&
            head.position &&
            typeof head.position.start.offset === "number"
          ) {
            head.position.start.column++;
            head.position.start.offset++;
            node.position.start = { ...head.position.start };
          }
        }
      }
      this.exit(token);
    },
  },
};

// Autolink literals that micromark can't see, such as those after other
// text constructs, found again in the finished tree.
function transformGfmAutolinkLiterals(tree: Root): undefined {
  findAndReplace(
    tree,
    /(https?:\/\/|www(?=\.))([-.\w]+)([^ \t\r\n]*)/gi,
    findUrl,
  );
  findAndReplace(
    tree,
    /(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/gu,
    findEmail,
  );
}

function findUrl(match: RegExpExecArray): PhrasingContent[] | Link | false {
  let [, protocol, domain, path] = match;
  let prefix = "";
  if (!previous(match)) return false;
  // `www` is part of the domain.
  if (/^w/i.test(protocol)) {
    domain = protocol + domain;
    protocol = "";
    prefix = "http://";
  }
  if (!isCorrectDomain(domain)) return false;
  const [url, trail] = splitUrl(domain + path);
  if (!url) return false;
  const result: Link = {
    type: "link",
    title: null,
    url: prefix + protocol + url,
    children: [{ type: "text", value: protocol + url }],
  };
  return trail ? [result, { type: "text", value: trail }] : result;
}

function findEmail(match: RegExpExecArray): Link | false {
  const [, atext, label] = match;
  // The label can't end in `-`, a digit, or `_`.
  if (!previous(match, true) || /[-\d_]$/.test(label)) return false;
  return {
    type: "link",
    title: null,
    url: "mailto:" + atext + "@" + label,
    children: [{ type: "text", value: atext + "@" + label }],
  };
}

// The last two domain segments have no `_`, and an ASCII alphanumeric each.
function isCorrectDomain(domain: string): boolean {
  const parts = domain.split(".");
  const last = parts[parts.length - 1];
  const penultimate = parts[parts.length - 2];
  return !(
    parts.length < 2 ||
    (last && (/_/.test(last) || !/[a-zA-Z\d]/.test(last))) ||
    (penultimate && (/_/.test(penultimate) || !/[a-zA-Z\d]/.test(penultimate)))
  );
}

// The URL, and the trailing punctuation that isn't part of it, which keeps
// any `)` that closes a `(` in the URL.
function splitUrl(url: string): [string, string | undefined] {
  const trailExec = /[!"&'),.:;<>?\]}]+$/.exec(url);
  if (!trailExec) return [url, undefined];
  url = url.slice(0, trailExec.index);
  let trail = trailExec[0];
  let closingParenIndex = trail.indexOf(")");
  const openingParens = url.split("(").length - 1;
  let closingParens = url.split(")").length - 1;
  while (closingParenIndex !== -1 && openingParens > closingParens) {
    url += trail.slice(0, closingParenIndex + 1);
    trail = trail.slice(closingParenIndex + 1);
    closingParenIndex = trail.indexOf(")");
    closingParens++;
  }
  return [url, trail];
}

// Whether the match starts the text, or follows whitespace or punctuation
// (other than `/` for emails).
function previous(match: RegExpExecArray, email?: boolean): boolean {
  const code = match.input.charCodeAt(match.index - 1);
  return (
    (match.index === 0 ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)) &&
    (!email || code !== SLASH)
  );
}

// mdast-util-find-and-replace: replaces matches of `find` in text outside
// links with what `replace` returns, unless that's `false`.
function findAndReplace(
  tree: Root,
  find: RegExp,
  replace: (match: RegExpExecArray) => PhrasingContent[] | Link | false,
) {
  walk(tree, []);

  // Each node before its children, as unist-util-visit-parents does; the
  // walk goes on at the index a replacement returns.
  function walk(node: Nodes, parents: Parent[]): number | undefined {
    let next: number | undefined;
    if (
      node.type === "text" &&
      !parents.some(
        (parent) => parent.type === "link" || parent.type === "linkReference",
      )
    ) {
      next = replaceText(node, parents[parents.length - 1]);
    }
    if ("children" in node && node.children) {
      const ancestors = [...parents, node];
      for (let index = 0; index > -1 && index < node.children.length;) {
        const result = walk(node.children[index], ancestors);
        index = typeof result === "number" ? result : index + 1;
      }
    }
    return next;
  }

  function replaceText(node: Text, parent: Parent): number {
    const index = parent.children.indexOf(node);
    const nodes: PhrasingContent[] = [];
    let start = 0;
    let change = false;
    find.lastIndex = 0;
    let match = find.exec(node.value);
    while (match) {
      const position = match.index;
      const value = replace(match);
      if (value === false) {
        // Not a match after all: look again from the next character.
        find.lastIndex = position + 1;
      } else {
        if (start !== position) {
          nodes.push({
            type: "text",
            value: node.value.slice(start, position),
          });
        }
        if (Array.isArray(value)) nodes.push(...value);
        else nodes.push(value);
        start = position + match[0].length;
        change = true;
      }
      match = find.exec(node.value);
    }
    if (!change) return index + 1;
    if (start < node.value.length) {
      nodes.push({ type: "text", value: node.value.slice(start) });
    }
    parent.children.splice(index, 1, ...nodes);
    return index + nodes.length;
  }
}

export default function remarkGfm(
  this: unknown,
  options?: Readonly<Options> | null,
): undefined {
  const strikethroughConstruct = strikethrough(options?.singleTilde ?? true);
  // unified's processor, whose types don't declare these two lists.
  const data = (this as Processor).data();
  // micromark-extension-gfm's extensions, combined as micromark would.
  (data.micromarkExtensions ??= []).push({
    document: { [LEFT_BRACKET]: footnoteDefinition },
    flow: { null: table },
    text: {
      ...autolinkLiteralText,
      [LEFT_BRACKET]: [tasklistCheck, footnoteCall],
      [RIGHT_BRACKET]: potentialFootnoteCall,
      [TILDE]: strikethroughConstruct,
    },
    insideSpan: { null: [strikethroughConstruct] },
    attentionMarkers: { null: [TILDE] },
  });
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown);
}
