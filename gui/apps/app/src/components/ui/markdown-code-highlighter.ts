// Our own syntax highlighter for markdown fenced code blocks: a TypeScript port
// of sugar-high 2.0.1 (MIT, huozhi; notice in gui/NOTICE). Keeps `highlight`,
// `lang`, and all 25 built-in language presets, rendering directly to escaped
// `sh__line` / `sh__token--*` spans without the unused AST/mark hook layer.

const TOKEN_TYPES = [
  "identifier",
  "keyword",
  "string",
  "class",
  "property",
  "entity",
  "jsxliterals",
  "sign",
  "comment",
  "break",
  "space",
] as const;

type TokenType = (typeof TOKEN_TYPES)[number];

const T_IDENTIFIER = 0;
const T_KEYWORD = 1;
const T_STRING = 2;
const T_CLASS = 3;
const T_PROPERTY = 4;
const T_ENTITY = 5;
const T_JSX_LITERALS = 6;
const T_SIGN = 7;
const T_COMMENT = 8;
const T_BREAK = 9;
const T_SPACE = 10;

type RawToken = [number, string];

interface ParsedToken {
  type: TokenType;
  value: string;
}

interface ParsedLine {
  index: number;
  value: string;
  tokens: ParsedToken[];
  annotations: string[];
}

interface ParseOptions {
  keywords?: ReadonlySet<string>;
  typeKeywords?: ReadonlySet<string>;
  onCommentStart?: (
    curr: string,
    next: string | undefined,
    index: number,
    code: string,
  ) => number;
  onCommentEnd?: (
    prev: string | undefined,
    curr: string | undefined,
    index: number,
    code: string,
  ) => number;
  onLiteral?: (curr: string, index: number, code: string) => number;
  onQuote?: (curr: string, index: number, code: string) => number;
  quotedKeys?: boolean;
  jsx?: boolean;
  regex?: boolean;
  templateStrings?: boolean;
  caseInsensitive?: boolean;
  typescript?: boolean;
  tokenize?: (code: string, options: ParseOptions) => RawToken[];
  annotateLine?: (line: ParsedLine) => void;
}

export type LanguageName =
  | "javascript"
  | "typescript"
  | "css"
  | "python"
  | "c"
  | "go"
  | "java"
  | "rust"
  | "json"
  | "diff"
  | "shell"
  | "cpp"
  | "csharp"
  | "sql"
  | "html"
  | "yaml"
  | "markdown"
  | "kotlin"
  | "swift"
  | "php"
  | "toml"
  | "powershell"
  | "dockerfile"
  | "graphql"
  | "hcl";

export interface HighlightOptions {
  lang?: LanguageName;
}

interface LanguageDefinition {
  readonly id: LanguageName;
  readonly extension: string;
  readonly aliases: readonly string[];
  readonly config: ParseOptions;
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#039;",
};

function encodeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]!);
}

function assemble(tokens: readonly RawToken[]): ParsedLine[] {
  const lines: ParsedLine[] = [];
  let lineIndex = 0;
  const lineTokens: RawToken[] = [];
  let lastWasBreak = false;

  function flushLine(items: readonly RawToken[]): void {
    lines.push({
      index: lineIndex++,
      value: items.map(([, tokenValue]) => tokenValue).join(""),
      tokens: items.map(([type, tokenValue]) => ({
        type: TOKEN_TYPES[type]!,
        value: tokenValue,
      })),
      annotations: [],
    });
  }

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const [type, value] = token;
    if (type !== T_BREAK) {
      if (value.includes("\n")) {
        const values = value.split("\n");
        for (let part = 0; part < values.length; part++) {
          lineTokens.push([type, values[part]!]);
          if (part < values.length - 1) {
            flushLine(lineTokens);
            lineTokens.length = 0;
          }
        }
      } else {
        lineTokens.push(token);
      }
      lastWasBreak = false;
    } else {
      if (lastWasBreak) {
        flushLine([]);
      } else {
        flushLine(lineTokens);
        lineTokens.length = 0;
      }
      if (index === tokens.length - 1) {
        flushLine([]);
      }
      lastWasBreak = true;
    }
  }

  if (lineTokens.length) {
    flushLine(lineTokens);
  }
  return lines;
}

function renderHtml(lines: readonly ParsedLine[]): string {
  return lines
    .map((line) => {
      const className =
        line.annotations.length === 0
          ? "sh__line"
          : `sh__line${line.annotations.map((annotation) => ` sh__line--${annotation}`).join("")}`;
      const children = line.tokens
        .map(
          ({ type, value }) =>
            `<span class="sh__token--${type}" style="color:var(--sh-${type})">${encodeHtml(value)}</span>`,
        )
        .join("");
      return `<span class="${encodeHtml(className)}">${children}</span>`;
    })
    .join("\n");
}

// --- Shared plain lexer (core.js) ---

const PLAIN_SIGNS = new Set("+-*/%=!&|^~?:.,;()[]{}<>#@\\".split(""));
const EMPTY_SET: ReadonlySet<string> = new Set();
const noComment = (): number => 0;

function isPlainWord(value: string): boolean {
  return value === "_" || value === "$" || /[\p{L}\p{N}]/u.test(value);
}

function isQuotedKey(code: string, index: number): boolean {
  let cursor = index;
  while (cursor < code.length && /\s/.test(code[cursor]!)) {
    cursor++;
  }
  return code[cursor] === ":";
}

function tokenizePlain(code: string, options?: ParseOptions): RawToken[] {
  if (typeof options?.tokenize === "function") {
    return options.tokenize(code, options);
  }

  const keywords = options?.keywords ?? EMPTY_SET;
  const typeKeywords = options?.typeKeywords ?? EMPTY_SET;
  const onCommentStart = options?.onCommentStart ?? noComment;
  const onCommentEnd = options?.onCommentEnd ?? noComment;
  const normalize = options?.caseInsensitive
    ? (value: string) => value.toLowerCase()
    : (value: string) => value;
  const tokens: RawToken[] = [];
  let lastSignificant = "";

  function append(type: number, value: string): void {
    if (!value) return;
    tokens.push([type, value]);
    if (type !== T_SPACE && type !== T_BREAK) {
      lastSignificant = value;
    }
  }

  for (let i = 0; i < code.length;) {
    const curr = code[i]!;
    const next = code[i + 1];

    const commentType = onCommentStart(curr, next, i, code);
    if (commentType) {
      const start = i++;
      while (i < code.length) {
        if (onCommentEnd(code[i - 1], code[i], i, code) === commentType) {
          i++;
          break;
        }
        i++;
      }
      append(T_COMMENT, code.slice(start, i));
      continue;
    }

    const literalLength = options?.onLiteral?.(curr, i, code);
    if (literalLength) {
      append(T_STRING, code.slice(i, i + literalLength));
      i += literalLength;
      continue;
    }

    if (typeof options?.onQuote === "function" && curr === "'") {
      const length = options.onQuote(curr, i, code);
      if (length >= 1) {
        append(T_IDENTIFIER, code.slice(i, i + length));
        i += length;
        continue;
      }
    }

    if (
      curr === '"' ||
      curr === "'" ||
      (options?.templateStrings && curr === "`")
    ) {
      const quote = curr;
      const start = i++;
      while (i < code.length) {
        if (code[i] === quote && code[i - 1] !== "\\") {
          i++;
          break;
        }
        i++;
      }
      const value = code.slice(start, i);
      append(
        options?.quotedKeys && isQuotedKey(code, i) ? T_PROPERTY : T_STRING,
        value,
      );
      continue;
    }

    if (curr === "\n") {
      append(T_BREAK, curr);
      i++;
      continue;
    }

    if (/[^\S\r\n]/.test(curr)) {
      const start = i++;
      while (i < code.length && /[^\S\r\n]/.test(code[i]!)) {
        i++;
      }
      append(T_SPACE, code.slice(start, i));
      continue;
    }

    if (isPlainWord(curr)) {
      const start = i++;
      while (i < code.length && isPlainWord(code[i]!)) {
        i++;
      }
      const value = code.slice(start, i);
      const normalized = normalize(value);
      const type = typeKeywords.has(normalized)
        ? T_CLASS
        : keywords.has(normalized)
          ? T_KEYWORD
          : lastSignificant === "."
            ? T_PROPERTY
            : /^\d/.test(value) || value === "null" || /^\p{Lu}/u.test(value)
              ? T_CLASS
              : T_IDENTIFIER;
      append(type, value);
      continue;
    }

    if (PLAIN_SIGNS.has(curr)) {
      append(T_SIGN, curr);
      i++;
      continue;
    }

    append(T_STRING, curr);
    i++;
  }

  return tokens;
}

// --- JavaScript / TypeScript / HTML lexer (javascript-runtime.js) ---

const JSX_BRACKETS = new Set(["<", ">", "{", "}", "[", "]"]);

const KEYWORDS_JS = wordSet(
  "for do while if else return function var let const true false undefined this new delete typeof in instanceof void break continue switch case default throw try catch finally debugger with yield async await class extends super import export from static",
);

const KEYWORDS_TS = new Set([
  ...KEYWORDS_JS,
  ...wordSet(
    "type interface enum implements readonly abstract declare namespace module private protected public override keyof infer is asserts satisfies as unknown never any number string boolean bigint symbol object",
  ),
]);

const JS_SIGNS = new Set("+-*/%=!&|^~?:.,;'\"()[]{}<>#@\\".split(""));

function isCommentStartJs(curr: string, next: string | undefined): number {
  if (curr === "/" && next === "*") return 2;
  return curr === "/" && next === "/" ? 1 : 0;
}

function isCommentEndJs(
  prev: string | undefined,
  curr: string | undefined,
): number {
  if (prev === "*" && curr === "/") return 2;
  return curr === "\n" ? 1 : 0;
}

function isLikelyTypeScript(code: string): boolean {
  let tsScore = 0;

  if (/\binterface\s+[A-Za-z_$][\w$]*/.test(code)) tsScore += 2;
  if (/\btype\s+[A-Za-z_$][\w$]*\s*=/.test(code)) tsScore += 2;
  if (/\benum\s+[A-Za-z_$][\w$]*/.test(code)) tsScore += 2;
  if (
    /\b(?:implements|readonly|declare|namespace|satisfies|infer|keyof|asserts)\b/.test(
      code,
    )
  ) {
    tsScore += 2;
  }

  if (/:\s*[A-Za-z_$][\w$]*(?:<[^>\n]+>)?(?:\[\])?(?=\s*[,)=;{])/m.test(code)) {
    tsScore += 1;
  }
  if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:\s*/.test(code)) tsScore += 1;
  if (
    /\)\s*:\s*[A-Za-z_$][\w$]*(?:<[^>\n]+>)?(?:\[\])?\s*(?:=>|\{)/.test(code)
  ) {
    tsScore += 1;
  }

  return tsScore >= 2;
}

function isTypeParameterListStart(code: string, startIndex: number): boolean {
  if (code[startIndex] !== "<") return false;

  let depth = 0;
  let sawIdentifierStart = false;

  for (let i = startIndex; i < code.length; i++) {
    const ch = code[i]!;

    if (ch === "<") {
      depth++;
      continue;
    }
    if (ch === ">") {
      depth--;
      if (depth === 0) {
        let next = i + 1;
        while (next < code.length && /\s/.test(code[next]!)) {
          next++;
        }
        if (!(sawIdentifierStart && code[next] === "(")) return false;

        const tail = code.slice(next, next + 320);
        return /\)\s*(?::[\s\S]{0,120}?)?=>/.test(tail);
      }
      continue;
    }
    if (depth === 0) continue;

    if (/[$A-Za-z_]/.test(ch)) {
      sawIdentifierStart = true;
      continue;
    }
    if (/[\s,.=?:|&[\]]/.test(ch)) continue;

    return false;
  }

  return false;
}

function isSpaces(str: string): boolean {
  return /^[^\S\r\n]+$/.test(str);
}

function isJsSign(ch: string): boolean {
  return JS_SIGNS.has(ch);
}

function hasUnicode(str: string): boolean {
  return /[^\u0000-\u007f]/.test(str);
}

// Matches sugar-high's `/^[\w_]+$/.test(chr)` where `undefined` coerces to
// `"undefined"` and evaluates to `true` (used when `current` is empty).
function isJsWord(chr: string | undefined): boolean {
  if (chr === undefined) return true;
  return /^[\w_]+$/.test(chr) || hasUnicode(chr);
}

function isCls(str: string): boolean {
  const chr0 = str[0];
  if (chr0 === undefined) return false;
  return (isJsWord(chr0) && chr0 === chr0.toUpperCase()) || str === "null";
}

function isAlpha(chr: string | undefined): boolean {
  return chr !== undefined && /^[a-zA-Z]$/.test(chr);
}

function isIdentifierChar(chr: string | undefined): boolean {
  return chr !== undefined && (isAlpha(chr) || hasUnicode(chr));
}

function isIdentifier(str: string): boolean {
  return (
    isIdentifierChar(str[0]) && (str.length === 1 || isJsWord(str.slice(1)))
  );
}

function isLowerAscii(chr: string | undefined): boolean {
  return chr !== undefined && /^[a-z]$/.test(chr);
}

function isSingleQuotes(chr: string | null | undefined): boolean {
  return chr === '"' || chr === "'";
}

function isRegexStart(curr: string, next: string | undefined): boolean {
  return curr === "/" && !isCommentStartJs(curr, next);
}

function tokenizeJavaScript(code: string, options?: ParseOptions): RawToken[] {
  const hasCustomKeywords = options?.keywords !== undefined;
  const isTs =
    typeof options?.typescript === "boolean"
      ? options.typescript
      : isLikelyTypeScript(code);
  const resolvedKeywords = hasCustomKeywords
    ? options.keywords!
    : isTs
      ? KEYWORDS_TS
      : KEYWORDS_JS;
  const onCommentStart = options?.onCommentStart ?? isCommentStartJs;
  const onCommentEnd = options?.onCommentEnd ?? isCommentEndJs;
  const supportsJsx = options?.jsx !== false;
  const supportsRegex = options?.regex !== false;
  const supportsTemplateStrings = options?.templateStrings !== false;
  const isTemplateQuote = (chr: string): boolean =>
    supportsTemplateStrings && chr === "`";

  let current = "";
  let type = -1;
  let last: RawToken = [-1, ""];
  let beforeLast: RawToken = [-2, ""];
  const tokens: RawToken[] = [];

  let jsxEnter = false;
  // 0 = none; 1 = inside `<open`; 2 = inside `</close`
  let jsxTag: 0 | 1 | 2 = 0;
  let jsxExpr = false;
  let jsxStack = 0;

  const isJsxChild = (): boolean => jsxEnter && !jsxExpr && !jsxTag;
  const inJsxTag = (): boolean => jsxTag !== 0 && !isJsxChild();
  const inJsxLiterals = (): boolean =>
    !jsxTag && isJsxChild() && !jsxExpr && jsxStack > 0;

  let strQuote: string | null = null;
  let regexQuoteStart = false;
  let strTemplateExprStack = 0;
  let strTemplateQuoteStack = 0;
  const inStringQuotes = (): boolean => strQuote !== null;
  const inRegexQuotes = (): boolean => regexQuoteStart;
  const inStrTemplateLiterals = (): boolean =>
    strTemplateQuoteStack > strTemplateExprStack;
  const inStrTemplateExpr = (): boolean =>
    strTemplateQuoteStack > 0 && strTemplateQuoteStack === strTemplateExprStack;
  const inStringContent = (): boolean =>
    inStringQuotes() || inStrTemplateLiterals();

  function classify(token: string): number {
    const isLineBreak = token === "\n";
    if (inJsxTag()) {
      if (inStringQuotes()) {
        return T_STRING;
      }

      const [, lastToken] = last;
      if (isIdentifier(token) && (lastToken === "<" || lastToken === "</")) {
        return T_ENTITY;
      }
    }
    if (inJsxLiterals()) {
      return T_JSX_LITERALS;
    }

    if (inStringQuotes() || inStrTemplateLiterals()) {
      return T_STRING;
    }
    if (resolvedKeywords.has(token)) {
      return last[1] === "." ? T_IDENTIFIER : T_KEYWORD;
    }
    if (isLineBreak) {
      return T_BREAK;
    }
    if (isSpaces(token)) {
      return T_SPACE;
    }
    if (token.split("").every(isJsSign)) {
      return T_SIGN;
    }
    if (isCls(token)) {
      return inJsxTag() ? T_IDENTIFIER : T_CLASS;
    }
    if (isIdentifier(token)) {
      const isLastPropDot = last[1] === "." && isIdentifier(beforeLast[1]);
      if (!inStringContent() && !isLastPropDot) return T_IDENTIFIER;
      if (isLastPropDot) return T_PROPERTY;
    }
    return T_STRING;
  }

  function append(explicitType?: number, explicitToken?: string): void {
    if (explicitToken) {
      current = explicitToken;
    }
    if (current) {
      type =
        typeof explicitType === "number" ? explicitType : classify(current);
      const pair: RawToken = [type, current];
      if (type !== T_SPACE && type !== T_BREAK) {
        beforeLast = last;
        last = pair;
      }
      tokens.push(pair);
    }
    current = "";
  }

  for (let i = 0; i < code.length; i++) {
    const curr = code[i]!;
    const prev = code[i - 1];
    const next = code[i + 1];
    const prevCurr = (prev ?? "") + curr;
    const currNext = curr + (next ?? "");

    if (isSingleQuotes(curr) && !inJsxLiterals() && !inStrTemplateLiterals()) {
      append();
      if (prev !== "\\") {
        if (strQuote && curr === strQuote) {
          strQuote = null;
        } else if (!strQuote) {
          strQuote = curr;
        }
      }

      append(T_STRING, curr);
      continue;
    }

    if (!inStrTemplateLiterals()) {
      if (isTemplateQuote(curr)) {
        append();
        append(T_STRING, curr);
        strTemplateQuoteStack++;
        continue;
      }
    }

    if (inStrTemplateLiterals()) {
      if (isTemplateQuote(curr) && strTemplateQuoteStack > 0) {
        append();
        strTemplateQuoteStack--;
        append(T_STRING, curr);
        continue;
      }

      if (currNext === "${") {
        strTemplateExprStack++;
        append(T_STRING);
        append(T_SIGN, currNext);
        i++;
        continue;
      }
    }

    if (inStrTemplateExpr() && curr === "}") {
      append();
      strTemplateExprStack--;
      append(T_SIGN, curr);
      continue;
    }

    if (isJsxChild() && curr === "{") {
      append();
      append(T_SIGN, curr);
      jsxExpr = true;
      continue;
    }

    if (jsxEnter) {
      if (!jsxTag && curr === "<") {
        append();
        if (next === "/") {
          jsxTag = 2;
          current = currNext;
          i++;
        } else {
          jsxTag = 1;
          current = curr;
        }
        append(T_SIGN);
        continue;
      }
      if (jsxTag) {
        if (curr === ">" && prev !== "/" && prev !== "=") {
          append();
          if (jsxTag === 1) {
            jsxTag = 0;
            jsxStack++;
          } else {
            jsxTag = 0;
            jsxEnter = false;
          }
          append(T_SIGN, curr);
          continue;
        }

        if (currNext === "/>" || currNext === "</") {
          if (current !== "<" && current !== "/") {
            append();
          }

          if (currNext === "/>") {
            jsxTag = 0;
          } else {
            jsxStack--;
          }

          if (!jsxStack) {
            jsxEnter = false;
          }

          current = currNext;
          i++;
          append(T_SIGN);
          continue;
        }

        if (curr === "<") {
          append();
          current = curr;
          append(T_SIGN);
          continue;
        }

        if (curr === "-" && current && !inStringContent() && !inJsxLiterals()) {
          let end = i + 1;
          while (end < code.length && /[$\w-]/.test(code[end]!)) {
            end++;
          }
          append(T_PROPERTY, current + code.slice(i, end));
          i = end - 1;
          continue;
        }

        if (next === "=" && !inStringContent()) {
          if (!isSpaces(curr)) {
            if (isSpaces(current)) {
              append();
            }

            const prop = current + curr;
            if (isIdentifier(prop)) {
              append(T_PROPERTY, prop);
              continue;
            }
          }
        }
      }
    }

    if (
      supportsJsx &&
      !jsxTag &&
      ((curr === "<" && isIdentifierChar(next)) || currNext === "</")
    ) {
      let prevNonSpace = i - 1;
      while (prevNonSpace >= 0 && /\s/.test(code[prevNonSpace]!)) {
        prevNonSpace--;
      }
      const prevChar = prevNonSpace >= 0 ? code[prevNonSpace]! : "";

      const [lastType, lastTok] = last;
      let typeArgFromPending = false;
      let jsxFromPending = false;
      if (current && !isSpaces(current)) {
        const pendingWord = current;
        if (
          isCls(pendingWord) ||
          pendingWord === "true" ||
          pendingWord === "false"
        ) {
          typeArgFromPending = true;
        } else if (
          resolvedKeywords.has(pendingWord) &&
          isIdentifier(pendingWord)
        ) {
          jsxFromPending = true;
        } else if (isIdentifier(pendingWord)) {
          typeArgFromPending = true;
        }
      }

      const isTsTypeArgStart =
        curr === "<" &&
        /[$\w\])]/.test(prevChar) &&
        (typeArgFromPending ||
          (!jsxFromPending &&
            (lastType === T_IDENTIFIER ||
              lastType === T_CLASS ||
              (lastType === T_SIGN && (lastTok === ")" || lastTok === "]")))));
      const isTsGenericStart =
        curr === "<" && isTypeParameterListStart(code, i);
      if (!isTsTypeArgStart && !isTsGenericStart) {
        jsxTag = next === "/" ? 2 : 1;
      }

      if (curr === "<" && (next === "/" || isAlpha(next))) {
        if (
          !isTsTypeArgStart &&
          !isTsGenericStart &&
          !inStringContent() &&
          !inJsxLiterals() &&
          !inRegexQuotes()
        ) {
          jsxEnter = true;
        }
      }
    }

    const isQuotationChar = isSingleQuotes(curr) || isTemplateQuote(curr);
    const isStringTemplateLiterals = inStrTemplateLiterals();
    const isRegexChar = supportsRegex && !jsxEnter && isRegexStart(curr, next);
    const isJsxLiterals = inJsxLiterals();

    if (
      isQuotationChar ||
      isStringTemplateLiterals ||
      isSingleQuotes(strQuote)
    ) {
      current += curr;
    } else if (isRegexChar) {
      append();
      const [lastType, lastToken] = last;
      if (
        lastType !== -1 &&
        !((lastType === T_SIGN && ")" !== lastToken) || lastType === T_COMMENT)
      ) {
        current = curr;
        append();
        continue;
      }

      regexQuoteStart = true;
      const start = i++;
      const isEol = (): boolean => i >= code.length || code[i] === "\n";

      let foundClose = false;
      let inCharClass = false;

      for (; !isEol(); i++) {
        const ch = code[i]!;
        const escaped = code[i - 1] === "\\";
        if (!escaped && ch === "[") inCharClass = true;
        if (!escaped && ch === "]") inCharClass = false;
        if (ch === "/" && !inCharClass && !escaped) {
          foundClose = true;
          while (start !== i && isLowerAscii(code[i + 1]) && !isEol()) {
            i++;
          }
          break;
        }
      }
      regexQuoteStart = false;

      if (start !== i && foundClose) {
        current = code.slice(start, i + 1);
        append(T_STRING);
      } else {
        current = curr;
        append();
        i = start;
      }
    } else if (onCommentStart(curr, next, i, code)) {
      append();
      const start = i;
      const startCommentType = onCommentStart(curr, next, i, code);

      if (startCommentType) {
        for (; i < code.length; i++) {
          const endCommentType = onCommentEnd(code[i - 1], code[i], i, code);
          if (endCommentType === startCommentType) break;
        }
      }
      current = code.slice(start, i + 1);
      append(T_COMMENT);
    } else if (curr === " " || curr === "\n") {
      if (curr === " " && (isSpaces(current) || !current || isJsxLiterals)) {
        let end = i + 1;
        while (code[end] === " ") {
          end++;
        }
        current += code.slice(i, end);
        i = end - 1;
        if (code[end] === "<") {
          append();
        }
      } else {
        append();
        current = curr;
        append();
      }
    } else if (jsxExpr && curr === "}") {
      append();
      current = curr;
      append();
      jsxExpr = false;
    } else if (
      (isJsxLiterals && !JSX_BRACKETS.has(curr)) ||
      inStrTemplateLiterals() ||
      ((isJsWord(curr) === isJsWord(current[current.length - 1]) ||
        isJsxChild()) &&
        !JS_SIGNS.has(curr))
    ) {
      current += curr;
    } else {
      if (prevCurr === "</") {
        current = prevCurr;
      }
      append();

      if (prevCurr !== "</") {
        current = curr;
      }
      if (currNext === "</" || currNext === "/>") {
        current = currNext;
        append();
        i++;
      } else if (JSX_BRACKETS.has(curr)) {
        append();
      }
    }
  }

  append();
  return tokens;
}

// --- Language comment & lexer helpers ---

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(" "));
}

const clikeCommentStart = (curr: string, next: string | undefined): number =>
  curr === "/" && (next === "/" || next === "*") ? 1 : 0;

const clikeCommentEnd = (
  prev: string | undefined,
  curr: string | undefined,
): number => (curr === "\n" || (prev === "*" && curr === "/") ? 1 : 0);

const hashCommentStart = (curr: string): number => (curr === "#" ? 1 : 0);

const hashCommentEnd = (
  _prev: string | undefined,
  curr: string | undefined,
): number => (curr === "\n" ? 1 : 0);

const hashOrClikeCommentStart = (
  curr: string,
  next: string | undefined,
): number =>
  curr === "#"
    ? 1
    : curr === "/" && next === "/"
      ? 1
      : curr === "/" && next === "*"
        ? 2
        : 0;

const hashOrClikeCommentEnd = (
  prev: string | undefined,
  curr: string | undefined,
): number => (curr === "\n" ? 1 : prev === "*" && curr === "/" ? 2 : 0);

const cssCommentStart = (curr: string, next: string | undefined): number =>
  curr === "/" && next === "*" ? 1 : 0;

const cssCommentEnd = (
  prev: string | undefined,
  curr: string | undefined,
): number => (prev === "*" && curr === "/" ? 1 : 0);

const CSS_HEX_RE =
  /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])/iy;

function cssOnLiteral(curr: string, index: number, code: string): number {
  if (curr !== "#") return 0;
  CSS_HEX_RE.lastIndex = index;
  return CSS_HEX_RE.exec(code)?.[0].length ?? 0;
}

function isCssIgnored(type: number): boolean {
  return type === T_SPACE || type === T_BREAK || type === T_COMMENT;
}

function isCssPropertyPart([type, value]: RawToken): boolean {
  return (
    type === T_IDENTIFIER ||
    type === T_CLASS ||
    (type === T_SIGN && value === "-")
  );
}

function cssOpensBlock(tokens: readonly RawToken[], start: number): boolean {
  let parentheses = 0;
  let brackets = 0;
  for (let index = start; index < tokens.length; index++) {
    const [type, value] = tokens[index]!;
    if (type !== T_SIGN) continue;
    if (value === "(") parentheses++;
    else if (value === ")") parentheses--;
    else if (value === "[") brackets++;
    else if (value === "]") brackets--;
    else if (!parentheses && !brackets && value === "{") return true;
    else if (!parentheses && !brackets && (value === ";" || value === "}")) {
      return false;
    }
  }
  return false;
}

function tokenizeCss(code: string, options: ParseOptions): RawToken[] {
  const tokens = tokenizePlain(code, { ...options, tokenize: undefined });
  let blockDepth = 0;
  let declarationStart = false;

  for (let index = 0; index < tokens.length; index++) {
    const [type, value] = tokens[index]!;

    if (type === T_SIGN && value === "{") {
      blockDepth++;
      declarationStart = true;
      continue;
    }
    if (type === T_SIGN && value === "}") {
      blockDepth--;
      declarationStart = false;
      continue;
    }
    if (type === T_SIGN && value === ";") {
      declarationStart = blockDepth > 0;
      continue;
    }
    if (!declarationStart || isCssIgnored(type)) continue;

    const propertyStart = index;
    let propertyEnd = index;
    while (
      propertyEnd < tokens.length &&
      isCssPropertyPart(tokens[propertyEnd]!)
    ) {
      propertyEnd++;
    }
    let colon = propertyEnd;
    while (colon < tokens.length && isCssIgnored(tokens[colon]![0])) {
      colon++;
    }

    if (
      propertyEnd > propertyStart &&
      tokens[colon]?.[0] === T_SIGN &&
      tokens[colon]![1] === ":" &&
      !cssOpensBlock(tokens, colon + 1)
    ) {
      const property = tokens
        .slice(propertyStart, propertyEnd)
        .map(([, part]) => part)
        .join("");
      tokens.splice(propertyStart, propertyEnd - propertyStart, [
        T_PROPERTY,
        property,
      ]);
    }
    declarationStart = false;
  }

  return tokens;
}

function rustOnQuote(curr: string, i: number, code: string): number {
  if (curr !== "'" || i + 1 >= code.length) return 1;
  const n1 = code[i + 1]!;
  if (n1 === "\\") {
    let j = i + 2;
    while (j < code.length) {
      if (code[j] === "\\") {
        j += 2;
        continue;
      }
      if (code[j] === "'") return j - i + 1;
      j++;
    }
    return code.length - i;
  }
  if (n1 === "_") {
    return 2;
  }
  if (/[a-zA-Z]/.test(n1)) {
    let j = i + 2;
    while (j < code.length && /[a-zA-Z0-9_]/.test(code[j]!)) {
      j++;
    }
    if (j < code.length && code[j] === "'") {
      return j - i + 1;
    }
    return j - i;
  }
  return 1;
}

function annotateDiffLine(line: ParsedLine): void {
  let annotation = "";
  if (line.value.startsWith("+") && !line.value.startsWith("+++")) {
    annotation = "diff-add";
  } else if (line.value.startsWith("-") && !line.value.startsWith("---")) {
    annotation = "diff-remove";
  } else if (line.value.startsWith("@@")) {
    annotation = "diff-hunk";
  } else if (/^(diff --git|index |--- |\+\+\+ )/.test(line.value)) {
    annotation = "diff-meta";
    for (const token of line.tokens) {
      if (token.type === "property") {
        token.type = "identifier";
      }
    }
  }
  if (annotation) {
    line.annotations.push(annotation);
  }
}

function annotateMarkdownLine(line: ParsedLine): void {
  let annotation = "";
  if (/^#{1,6}\s/.test(line.value)) {
    annotation = "markdown-heading";
  } else if (/^\s*>/.test(line.value)) {
    annotation = "markdown-quote";
  } else if (/^\s*(?:[-*+] |\d+[.)] )/.test(line.value)) {
    annotation = "markdown-list";
  } else if (/^\s*```/.test(line.value)) {
    annotation = "markdown-fence";
  }
  if (annotation) {
    line.annotations.push(annotation);
  }
}

function nonJavaScript(config: ParseOptions): ParseOptions {
  return {
    ...config,
    jsx: false,
    regex: false,
    templateStrings: false,
  };
}

// --- Language registry (lang.js + presets/lang/*) ---

const LANGUAGES: readonly LanguageDefinition[] = [
  {
    id: "javascript",
    extension: "js",
    aliases: ["js", "jsx", "node"],
    config: { tokenize: tokenizeJavaScript },
  },
  {
    id: "typescript",
    extension: "ts",
    aliases: ["ts", "tsx"],
    config: {
      tokenize: (code, options) =>
        tokenizeJavaScript(code, { ...options, typescript: true }),
    },
  },
  {
    id: "css",
    extension: "css",
    aliases: ["scss"],
    config: nonJavaScript({
      keywords: wordSet(
        "@media @import @keyframes @font-face @supports @page @counter-style @font-feature-values @viewport @document",
      ),
      onCommentStart: cssCommentStart,
      onCommentEnd: cssCommentEnd,
      onLiteral: cssOnLiteral,
      tokenize: tokenizeCss,
    }),
  },
  {
    id: "python",
    extension: "py",
    aliases: ["py", "python3"],
    config: nonJavaScript({
      keywords: wordSet(
        "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield",
      ),
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "c",
    extension: "c",
    aliases: [],
    config: nonJavaScript({
      typeKeywords: wordSet(
        "void char short int long float double signed unsigned _Bool _Complex _Imaginary",
      ),
      keywords: wordSet(
        "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "go",
    extension: "go",
    aliases: ["golang"],
    config: nonJavaScript({
      typeKeywords: wordSet(
        "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr",
      ),
      keywords: wordSet(
        "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "java",
    extension: "java",
    aliases: [],
    config: nonJavaScript({
      typeKeywords: wordSet(
        "boolean byte char double float int long short void",
      ),
      keywords: wordSet(
        "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized this throw throws transient try volatile while",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "rust",
    extension: "rs",
    aliases: ["rs"],
    config: nonJavaScript({
      keywords: wordSet(
        "as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try",
      ),
      onQuote: rustOnQuote,
    }),
  },
  {
    id: "json",
    extension: "json",
    aliases: ["jsonc"],
    config: nonJavaScript({
      keywords: wordSet("true false null"),
      quotedKeys: true,
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "diff",
    extension: "diff",
    aliases: ["patch"],
    config: nonJavaScript({
      keywords: EMPTY_SET,
      annotateLine: annotateDiffLine,
    }),
  },
  {
    id: "shell",
    extension: "sh",
    aliases: ["sh", "bash", "zsh"],
    config: nonJavaScript({
      keywords: wordSet(
        "case coproc do done elif else esac export fi for function if in local readonly return select then time until while",
      ),
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "cpp",
    extension: "cpp",
    aliases: ["c++", "cc", "cxx"],
    config: nonJavaScript({
      keywords: wordSet(
        "alignas alignof and and_eq asm auto bitand bitor break case catch class compl concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do dynamic_cast else enum explicit export extern false for friend goto if inline mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register reinterpret_cast requires return sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union using virtual volatile while xor xor_eq",
      ),
      typeKeywords: wordSet(
        "bool char char8_t char16_t char32_t double float int long short signed unsigned void wchar_t",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "csharp",
    extension: "cs",
    aliases: ["c#", "cs", "dotnet"],
    config: nonJavaScript({
      keywords: wordSet(
        "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern false finally fixed for foreach from get global goto if implicit in init interface internal into is join let lock namespace new null on operator orderby out override params partial private protected public readonly record ref remove required return sealed select set sizeof stackalloc static struct switch this throw true try typeof unchecked unsafe using value virtual volatile when where while with yield",
      ),
      typeKeywords: wordSet(
        "bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort void",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "sql",
    extension: "sql",
    aliases: [],
    config: nonJavaScript({
      keywords: wordSet(
        "add all alter and as asc between by case check column constraint create cross database default delete desc distinct drop else end exists foreign from full group having in index inner insert into is join key left like limit not null offset on or order outer primary references right select set table then union unique update values view when where with",
      ),
      typeKeywords: wordSet(
        "bigint binary bit blob boolean char date datetime decimal double float int integer interval json numeric real smallint text time timestamp uuid varchar",
      ),
      caseInsensitive: true,
      onCommentStart: (curr, next) =>
        curr === "-" && next === "-" ? 1 : curr === "/" && next === "*" ? 2 : 0,
      onCommentEnd: (prev, curr) =>
        curr === "\n" ? 1 : prev === "*" && curr === "/" ? 2 : 0,
    }),
  },
  {
    id: "html",
    extension: "html",
    aliases: ["htm", "xml"],
    config: {
      keywords: EMPTY_SET,
      jsx: true,
      regex: false,
      templateStrings: false,
      tokenize: tokenizeJavaScript,
      onCommentStart: (_curr, _next, index, code) =>
        code.startsWith("<!--", index) ? 2 : 0,
      onCommentEnd: (_prev, _curr, index, code) =>
        code.slice(index - 2, index + 1) === "-->" ? 2 : 0,
    },
  },
  {
    id: "yaml",
    extension: "yaml",
    aliases: ["yml"],
    config: nonJavaScript({
      keywords: wordSet(
        "false False FALSE no No NO null Null NULL off Off OFF on On ON true True TRUE yes Yes YES",
      ),
      quotedKeys: true,
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "markdown",
    extension: "md",
    aliases: ["md", "mdx"],
    config: nonJavaScript({
      keywords: EMPTY_SET,
      onCommentStart: noComment,
      onCommentEnd: noComment,
      annotateLine: annotateMarkdownLine,
    }),
  },
  {
    id: "kotlin",
    extension: "kt",
    aliases: ["kts"],
    config: nonJavaScript({
      keywords: wordSet(
        "as break by catch class companion const constructor continue data do else enum false finally for fun get if import in infix init interface internal is lateinit noinline null object open operator out override package private protected public reified return sealed set suspend tailrec this throw true try typealias val var vararg when where while",
      ),
      typeKeywords: wordSet(
        "Any Boolean Byte Char Double Float Int Long Nothing Short String Unit",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "swift",
    extension: "swift",
    aliases: [],
    config: nonJavaScript({
      keywords: wordSet(
        "as associatedtype break case catch class continue convenience default defer deinit didSet do dynamic else enum extension fallthrough false fileprivate final for func get guard if import in indirect infix init inout internal is lazy let mutating nil nonmutating open operator override precedencegroup private protocol public repeat required rethrows return self set some static struct subscript super switch throw throws true try typealias unowned var weak where while willSet",
      ),
      typeKeywords: wordSet(
        "Any Bool Character Double Float Int Never String UInt Void",
      ),
      onCommentStart: clikeCommentStart,
      onCommentEnd: clikeCommentEnd,
    }),
  },
  {
    id: "php",
    extension: "php",
    aliases: [],
    config: nonJavaScript({
      keywords: wordSet(
        "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum eval exit extends false final finally fn for foreach from function global goto if implements include include_once instanceof insteadof interface isset list match namespace new null or print private protected public readonly require require_once return static switch throw trait true try unset use var while xor yield",
      ),
      typeKeywords: wordSet(
        "bool float int iterable mixed never object string void",
      ),
      onCommentStart: hashOrClikeCommentStart,
      onCommentEnd: hashOrClikeCommentEnd,
    }),
  },
  {
    id: "toml",
    extension: "toml",
    aliases: [],
    config: nonJavaScript({
      keywords: wordSet("false true"),
      quotedKeys: true,
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "powershell",
    extension: "ps1",
    aliases: ["pwsh"],
    config: nonJavaScript({
      caseInsensitive: true,
      keywords: wordSet(
        "begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using while",
      ),
      onCommentStart: (curr, next) =>
        curr === "#" ? 1 : curr === "<" && next === "#" ? 2 : 0,
      onCommentEnd: (prev, curr) =>
        curr === "\n" ? 1 : prev === "#" && curr === ">" ? 2 : 0,
    }),
  },
  {
    id: "dockerfile",
    extension: "dockerfile",
    aliases: ["docker"],
    config: nonJavaScript({
      caseInsensitive: true,
      keywords: wordSet(
        "add arg cmd copy entrypoint env expose from healthcheck label maintainer onbuild run shell stopsignal user volume workdir",
      ),
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "graphql",
    extension: "graphql",
    aliases: ["gql"],
    config: nonJavaScript({
      keywords: wordSet(
        "directive enum extend fragment implements input interface mutation on query repeatable scalar schema subscription type union",
      ),
      typeKeywords: wordSet("Boolean Float ID Int String"),
      onCommentStart: hashCommentStart,
      onCommentEnd: hashCommentEnd,
    }),
  },
  {
    id: "hcl",
    extension: "hcl",
    aliases: ["terraform", "tf"],
    config: nonJavaScript({
      keywords: wordSet("false for if in null true"),
      onCommentStart: hashOrClikeCommentStart,
      onCommentEnd: hashOrClikeCommentEnd,
    }),
  },
];

function normalizeLanguageName(value: string): string {
  return value.trim().toLowerCase().replace(/^\./, "");
}

const LANGUAGE_LOOKUP = new Map<string, LanguageDefinition>();
const CONFIG_BY_ID = new Map<string, ParseOptions>();

for (const language of LANGUAGES) {
  CONFIG_BY_ID.set(language.id, language.config);
  for (const name of new Set([
    language.id,
    language.extension,
    ...language.aliases,
  ])) {
    LANGUAGE_LOOKUP.set(normalizeLanguageName(name), language);
  }
}

export function lang(name: string): LanguageName | undefined {
  if (typeof name !== "string") return undefined;
  return LANGUAGE_LOOKUP.get(normalizeLanguageName(name))?.id;
}

export function highlight(code: string, options?: HighlightOptions): string {
  const config = CONFIG_BY_ID.get(options?.lang || "javascript");
  const lines = assemble(tokenizePlain(code, config));
  if (config?.annotateLine) {
    for (const line of lines) {
      config.annotateLine(line);
    }
  }
  return renderHtml(lines);
}
