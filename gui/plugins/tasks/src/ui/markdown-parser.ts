/**
 * Zero-dependency, linear-time CommonMark + GFM Markdown-to-HTML compiler for
 * the Tasks plugin editor. Always treats raw HTML as plain text (escaped).
 */

const MAX_NESTING_DEPTH = 64;
const MAX_LINK_PARENS = 32;
const MAX_REF_LABEL_LENGTH = 999;
const MAX_TABLE_COLS = 1024;
const MAX_TABLE_CELLS = 100_000;
const MAX_AUTOCOMPLETED_CELLS = 0x10000;
const TAB_WIDTH = 4;

const ASCII_PUNCT = new Set(Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"));

// Standard HTML4 / Latin-1 / Greek / symbol named entities (compact table)
const NAMED_ENTITY_PAIRS =
  "amp:&,apos:',lt:<,gt:>,quot:\",nbsp:\u00a0,iexcl:\u00a1,cent:\u00a2,pound:\u00a3,curren:\u00a4,yen:\u00a5," +
  "brvbar:\u00a6,sect:\u00a7,uml:\u00a8,copy:\u00a9,ordf:\u00aa,laquo:\u00ab,not:\u00ac,shy:\u00ad,reg:\u00ae," +
  "macr:\u00af,deg:\u00b0,plusmn:\u00b1,sup2:\u00b2,sup3:\u00b3,acute:\u00b4,micro:\u00b5,para:\u00b6,middot:\u00b7," +
  "cedil:\u00b8,sup1:\u00b9,ordm:\u00ba,raquo:\u00bb,frac14:\u00bc,frac12:\u00bd,frac34:\u00be,iquest:\u00bf," +
  "Agrave:\u00c0,Aacute:\u00c1,Acirc:\u00c2,Atilde:\u00c3,Auml:\u00c4,Aring:\u00c5,AElig:\u00c6,Ccedil:\u00c7," +
  "Egrave:\u00c8,Eacute:\u00c9,Ecirc:\u00ca,Euml:\u00cb,Igrave:\u00cc,Iacute:\u00cd,Icirc:\u00ce,Iuml:\u00cf," +
  "ETH:\u00d0,Ntilde:\u00d1,Ograve:\u00d2,Oacute:\u00d3,Ocirc:\u00d4,Otilde:\u00d5,Ouml:\u00d6,times:\u00d7," +
  "Oslash:\u00d8,Ugrave:\u00d9,Uacute:\u00da,Ucirc:\u00db,Uuml:\u00dc,Yacute:\u00dd,THORN:\u00de,szlig:\u00df," +
  "agrave:\u00e0,aacute:\u00e1,acirc:\u00e2,atilde:\u00e3,auml:\u00e4,aring:\u00e5,aelig:\u00e6,ccedil:\u00e7," +
  "egrave:\u00e8,eacute:\u00e9,ecirc:\u00ea,euml:\u00eb,igrave:\u00ec,iacute:\u00ed,icirc:\u00ee,iuml:\u00ef," +
  "eth:\u00f0,ntilde:\u00f1,ograve:\u00f2,oacute:\u00f3,ocirc:\u00f4,otilde:\u00f5,ouml:\u00f6,divide:\u00f7," +
  "oslash:\u00f8,ugrave:\u00f9,uacute:\u00fa,ucirc:\u00fb,uuml:\u00fc,yacute:\u00fd,thorn:\u00fe,yuml:\u00ff," +
  "OElig:\u0152,oelig:\u0153,Scaron:\u0160,scaron:\u0161,Yuml:\u0178,fnof:\u0192,circ:\u02c6,tilde:\u02dc," +
  "Alpha:\u0391,Beta:\u0392,Gamma:\u0393,Delta:\u0394,Epsilon:\u0395,Zeta:\u0396,Eta:\u0397,Theta:\u0398," +
  "Iota:\u0399,Kappa:\u039a,Lambda:\u039b,Mu:\u039c,Nu:\u039d,Xi:\u039e,Omicron:\u039f,Pi:\u03a0,Rho:\u03a1," +
  "Sigma:\u03a3,Tau:\u03a4,Upsilon:\u03a5,Phi:\u03a6,Chi:\u03a7,Psi:\u03a8,Omega:\u03a9," +
  "alpha:\u03b1,beta:\u03b2,gamma:\u03b3,delta:\u03b4,epsilon:\u03b5,zeta:\u03b6,eta:\u03b7,theta:\u03b8," +
  "iota:\u03b9,kappa:\u03ba,lambda:\u03bb,mu:\u03bc,nu:\u03bd,xi:\u03be,omicron:\u03bf,pi:\u03c0,rho:\u03c1," +
  "sigmaf:\u03c2,sigma:\u03c3,tau:\u03c4,upsilon:\u03c5,phi:\u03c6,chi:\u03c7,psi:\u03c8,omega:\u03c9," +
  "ensp:\u2002,emsp:\u2003,thinsp:\u2009,zwnj:\u200c,zwj:\u200d,lrm:\u200e,rlm:\u200f,ndash:\u2013,mdash:\u2014," +
  "lsquo:\u2018,rsquo:\u2019,sbquo:\u201a,ldquo:\u201c,rdquo:\u201d,bdquo:\u201e,dagger:\u2020,Dagger:\u2021," +
  "bull:\u2022,hellip:\u2026,permil:\u2030,prime:\u2032,Prime:\u2033,lsaquo:\u2039,rsaquo:\u203a,oline:\u203e," +
  "frasl:\u2044,euro:\u20ac,trade:\u2122,larr:\u2190,uarr:\u2191,rarr:\u2192,darr:\u2193,harr:\u2194,crarr:\u21b5," +
  "lArr:\u21d0,uArr:\u21d1,rArr:\u21d2,dArr:\u21d3,hArr:\u21d4,forall:\u2200,part:\u2202,exist:\u2203,empty:\u2205," +
  "nabla:\u2207,isin:\u2208,notin:\u2209,ni:\u220b,prod:\u220f,sum:\u2211,minus:\u2212,lowast:\u2217,radic:\u221a," +
  "prop:\u221d,infin:\u221e,ang:\u2220,and:\u2227,or:\u2228,cap:\u2229,cup:\u222a,int:\u222b,there4:\u2234," +
  "sim:\u223c,cong:\u2245,asymp:\u2248,ne:\u2260,equiv:\u2261,le:\u2264,ge:\u2265,sub:\u2282,sup:\u2283,nsub:\u2284," +
  "sube:\u2286,supe:\u2287,oplus:\u2295,otimes:\u2297,perp:\u22a5,sdot:\u22c5,lceil:\u2308,rceil:\u2309," +
  "lfloor:\u230a,rfloor:\u230b,loz:\u25ca,spades:\u2660,clubs:\u2663,hearts:\u2665,diams:\u2666,check:\u2713,cross:\u2717," +
  'AMP:&,LT:<,GT:>,QUOT:",COPY:\u00a9,REG:\u00ae,TRADE:\u2122,' +
  "leftarrow:\u2190,uparrow:\u2191,rightarrow:\u2192,downarrow:\u2193,leftrightarrow:\u2194," +
  "Leftarrow:\u21d0,Uparrow:\u21d1,Rightarrow:\u21d2,Downarrow:\u21d3,Leftrightarrow:\u21d4," +
  "NonBreakingSpace:\u00a0,excl:!,num:#,dollar:$,percnt:%,lpar:(,rpar:),ast:*,plus:+,sol:/,bsol:\\,verbar:|";

const NAMED_ENTITIES: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = Object.create(null);
  for (const pair of NAMED_ENTITY_PAIRS.split(",")) {
    const sep = pair.indexOf(":");
    if (sep > 0) map[pair.slice(0, sep)] = pair.slice(sep + 1);
  }
  return map;
})();

const ENTITY_AT_RE =
  /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/y;

const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const UNICODE_SPACE_RE = /^[\t\n\f\r \p{Zs}]$/u;

export interface MarkdownHtmlOptions {
  breaks?: boolean;
  langPrefix?: string;
}

export interface DelimiterFlags {
  canOpen: boolean;
  canClose: boolean;
  length: number;
}

interface LinkRef {
  href: string;
  title: string;
}

type TableAlign = "left" | "center" | "right" | null;

type Block =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "hr" }
  | { kind: "code"; lang: string; content: string }
  | { kind: "blockquote"; blocks: Block[] }
  | {
      kind: "list";
      ordered: boolean;
      start: number;
      tight: boolean;
      items: Block[][];
    }
  | {
      kind: "table";
      alignments: TableAlign[];
      headers: string[];
      rows: string[][];
    }
  | { kind: "paragraph"; text: string };

export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function decodeNumericCodePoint(cp: number): string {
  if (
    !Number.isFinite(cp) ||
    cp <= 0 ||
    cp > 0x10ffff ||
    (cp >= 0xd800 && cp <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

function matchEntityAt(
  input: string,
  pos: number,
): { value: string; length: number } | null {
  ENTITY_AT_RE.lastIndex = pos;
  const match = ENTITY_AT_RE.exec(input);
  if (!match) return null;
  const [raw, dec, hex, name] = match;
  if (dec !== undefined) {
    return {
      value: decodeNumericCodePoint(Number.parseInt(dec, 10)),
      length: raw.length,
    };
  }
  if (hex !== undefined) {
    return {
      value: decodeNumericCodePoint(Number.parseInt(hex, 16)),
      length: raw.length,
    };
  }
  if (name !== undefined && NAMED_ENTITIES[name] !== undefined) {
    return { value: NAMED_ENTITIES[name]!, length: raw.length };
  }
  return null;
}

export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g,
    (raw, dec, hex, name) => {
      if (dec !== undefined)
        return decodeNumericCodePoint(Number.parseInt(dec, 10));
      if (hex !== undefined)
        return decodeNumericCodePoint(Number.parseInt(hex, 16));
      if (name !== undefined && NAMED_ENTITIES[name] !== undefined) {
        return NAMED_ENTITIES[name]!;
      }
      return raw;
    },
  );
}

function unescapeAndDecode(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length && ASCII_PUNCT.has(input[i + 1]!)) {
      out += input[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "&") {
      const entity = matchEntityAt(input, i);
      if (entity) {
        out += entity.value;
        i += entity.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const DISALLOWED_SCHEME_RE = /^(?:vbscript|javascript|file|data):/i;
const ALLOWED_DATA_IMAGE_RE = /^data:image\/(?:gif|png|jpeg|webp);/i;

export function isSafeUrl(rawUrl: string): boolean {
  const withoutControls = rawUrl.replace(/[\u0000-\u001f\u007f]/g, "");
  const trimmed = withoutControls.trim();
  if (DISALLOWED_SCHEME_RE.test(trimmed)) {
    return ALLOWED_DATA_IMAGE_RE.test(trimmed);
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (DISALLOWED_SCHEME_RE.test(compact)) {
    return ALLOWED_DATA_IMAGE_RE.test(compact);
  }
  return true;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

const URL_UNESCAPED_ASCII = new Set(
  Array.from(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'();/?:@&=+$,#",
  ),
);

function encodeAsciiHostIfNeeded(url: string): string {
  const schemeMatch = /^(https?:\/\/|\/\/)([^/?#]*)(.*)$/i.exec(url);
  if (schemeMatch) {
    const [, prefix, authority, rest] = schemeMatch;
    if (/[^\x00-\x7f]/.test(authority!)) {
      const atIdx = authority!.lastIndexOf("@");
      const userInfo = atIdx >= 0 ? authority!.slice(0, atIdx + 1) : "";
      const hostPort = atIdx >= 0 ? authority!.slice(atIdx + 1) : authority!;
      if (hostPort.startsWith("[")) return url;
      const colonIdx = hostPort.lastIndexOf(":");
      const hasPort =
        colonIdx >= 0 && /^[0-9]*$/.test(hostPort.slice(colonIdx + 1));
      const hostOnly = hasPort ? hostPort.slice(0, colonIdx) : hostPort;
      const portPart = hasPort ? hostPort.slice(colonIdx) : "";
      try {
        const parsed = new URL(`http://${hostOnly}`);
        return `${prefix}${userInfo}${parsed.hostname}${portPart}${rest}`;
      } catch {
        return url;
      }
    }
    return url;
  }
  const mailMatch = /^(mailto:)([^/?#]*@)([^/?#]+)(.*)$/i.exec(url);
  if (mailMatch) {
    const [, prefix, local, host, rest] = mailMatch;
    if (/[^\x00-\x7f]/.test(host!)) {
      try {
        const parsed = new URL(`http://${host}`);
        return `${prefix}${local}${parsed.hostname}${rest}`;
      } catch {
        return url;
      }
    }
  }
  return url;
}

// RFC 3492 punycode decoder for displaying internationalized hostnames in autolink labels
const MAX_PUNYCODE_LABEL_LENGTH = 256;

function decodePunycodeLabel(encoded: string): string {
  if (encoded.length > MAX_PUNYCODE_LABEL_LENGTH) return `xn--${encoded}`;
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  let n = 128;
  let bias = 72;
  let i = 0;

  const output: number[] = [];
  const delim = encoded.lastIndexOf("-");
  const basicEnd = delim > 0 ? delim : 0;
  for (let j = 0; j < basicEnd; j += 1) {
    const cp = encoded.charCodeAt(j);
    if (cp >= 0x80) return `xn--${encoded}`;
    output.push(cp);
  }

  let idx = basicEnd > 0 ? basicEnd + 1 : 0;
  while (idx < encoded.length) {
    const oldI = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (idx >= encoded.length) return `xn--${encoded}`;
      const code = encoded.charCodeAt(idx++);
      const digit =
        code >= 48 && code <= 57
          ? code - 22
          : code >= 65 && code <= 90
            ? code - 65
            : code >= 97 && code <= 122
              ? code - 97
              : 36;
      if (digit >= base) return `xn--${encoded}`;
      if (digit > Math.floor((0x7fffffff - i) / w)) return `xn--${encoded}`;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const len = output.length + 1;
    if (len > MAX_PUNYCODE_LABEL_LENGTH) return `xn--${encoded}`;
    let delta = oldI === 0 ? Math.floor(i / damp) : Math.floor((i - oldI) / 2);
    delta += Math.floor(delta / len);
    let kBias = 0;
    while (delta > 455) {
      delta = Math.floor(delta / 35);
      kBias += base;
    }
    bias = kBias + Math.floor((36 * delta) / (delta + skew));
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return `xn--${encoded}`;
    output.splice(i, 0, n);
    i += 1;
  }
  let res = "";
  for (const cp of output) {
    res += String.fromCodePoint(cp);
  }
  return res;
}

function decodeUnicodeHostIfNeeded(url: string): string {
  const decodeHost = (host: string) =>
    host
      .split(".")
      .map((label) =>
        /^xn--/i.test(label) ? decodePunycodeLabel(label.slice(4)) : label,
      )
      .join(".");

  const schemeMatch = /^(https?:\/\/|\/\/)([^/?#]*)(.*)$/i.exec(url);
  if (schemeMatch) {
    const [, prefix, authority, rest] = schemeMatch;
    if (/xn--/i.test(authority!)) {
      const atIdx = authority!.lastIndexOf("@");
      const userInfo = atIdx >= 0 ? authority!.slice(0, atIdx + 1) : "";
      const hostPort = atIdx >= 0 ? authority!.slice(atIdx + 1) : authority!;
      const colonIdx = hostPort.lastIndexOf(":");
      const hasPort =
        colonIdx >= 0 && /^[0-9]*$/.test(hostPort.slice(colonIdx + 1));
      const hostOnly = hasPort ? hostPort.slice(0, colonIdx) : hostPort;
      const portPart = hasPort ? hostPort.slice(colonIdx) : "";
      return `${prefix}${userInfo}${decodeHost(hostOnly)}${portPart}${rest}`;
    }
    return url;
  }
  const mailMatch = /^(mailto:)([^/?#]*@)([^/?#]+)(.*)$/i.exec(url);
  if (mailMatch) {
    const [, prefix, local, host, rest] = mailMatch;
    if (/xn--/i.test(host!)) {
      return `${prefix}${local}${decodeHost(host!)}${rest}`;
    }
  }
  return url;
}

// Preserve RFC 3986 reserved URL delimiters and `%` when decoding autolink display labels
const AUTOLINK_KEEP_ENCODED = new Set(Array.from(";/?:@&=+$,#%"));

function decodeAutolinkLabel(rawUri: string): string {
  const withUnicodeHost = decodeUnicodeHostIfNeeded(rawUri);
  return withUnicodeHost.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    let out = "";
    let i = 0;
    while (i < seq.length) {
      const b0 = Number.parseInt(seq.slice(i + 1, i + 3), 16);
      if (b0 < 0x80) {
        const ch = String.fromCharCode(b0);
        if (b0 <= 0x1f || b0 === 0x7f || AUTOLINK_KEEP_ENCODED.has(ch)) {
          out += seq.slice(i, i + 3);
        } else {
          out += ch;
        }
        i += 3;
        continue;
      }
      // Decode multi-byte UTF-8 percent run
      const byteLen =
        (b0 & 0xe0) === 0xc0
          ? 2
          : (b0 & 0xf0) === 0xe0
            ? 3
            : (b0 & 0xf8) === 0xf0
              ? 4
              : 0;
      const sliceEnd = i + byteLen * 3;
      if (byteLen > 0 && sliceEnd <= seq.length) {
        const chunk = seq.slice(i, sliceEnd);
        try {
          out += decodeURIComponent(chunk);
          i = sliceEnd;
          continue;
        } catch {
          // fall through and keep raw escape
        }
      }
      out += seq.slice(i, i + 3);
      i += 3;
    }
    return out;
  });
}

const UTF8_ENCODER = new TextEncoder();

export function encodeMarkdownUrl(rawUrl: string): string {
  const url = encodeAsciiHostIfNeeded(rawUrl.trim());
  let out = "";
  for (let i = 0; i < url.length; i++) {
    const ch = url[i]!;
    if (ch === "%") {
      if (
        i + 2 < url.length &&
        isHexDigit(url.charCodeAt(i + 1)) &&
        isHexDigit(url.charCodeAt(i + 2))
      ) {
        out += url.slice(i, i + 3);
        i += 2;
      } else {
        out += "%25";
      }
      continue;
    }
    if (URL_UNESCAPED_ASCII.has(ch)) {
      out += ch;
      continue;
    }
    const code = url.charCodeAt(i);
    let seq = ch;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < url.length) {
      const next = url.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        seq = url.slice(i, i + 2);
        i += 1;
      } else {
        seq = "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      seq = "\uFFFD";
    }
    for (const byte of UTF8_ENCODER.encode(seq)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function charBefore(src: string, index: number): string {
  if (index <= 0) return " ";
  const lo = src.charCodeAt(index - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && index >= 2) {
    const hi = src.charCodeAt(index - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return src.slice(index - 2, index);
  }
  return src[index - 1]!;
}

function charAtFull(src: string, index: number): string {
  if (index >= src.length) return " ";
  const hi = src.charCodeAt(index);
  if (hi >= 0xd800 && hi <= 0xdbff && index + 1 < src.length) {
    const lo = src.charCodeAt(index + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return src.slice(index, index + 2);
  }
  return src[index]!;
}

function isUnicodeSpace(ch: string): boolean {
  return UNICODE_SPACE_RE.test(ch);
}

function isUnicodePunct(ch: string): boolean {
  return ASCII_PUNCT.has(ch) || UNICODE_PUNCT_RE.test(ch);
}

export function classifyDelimiterRun(src: string, pos: number): DelimiterFlags {
  const marker = src[pos]!;
  let end = pos;
  while (end < src.length && src[end] === marker) end += 1;
  const length = end - pos;

  const prev = charBefore(src, pos);
  const next = charAtFull(src, end);
  const prevSpace = isUnicodeSpace(prev);
  const nextSpace = isUnicodeSpace(next);
  const prevPunct = !prevSpace && isUnicodePunct(prev);
  const nextPunct = !nextSpace && isUnicodePunct(next);

  const leftFlanking = !nextSpace && (!nextPunct || prevSpace || prevPunct);
  const rightFlanking = !prevSpace && (!prevPunct || nextSpace || nextPunct);

  if (marker === "_") {
    return {
      canOpen: leftFlanking && (!rightFlanking || prevPunct),
      canClose: rightFlanking && (!leftFlanking || nextPunct),
      length,
    };
  }
  return {
    canOpen: leftFlanking,
    canClose: rightFlanking,
    length,
  };
}

// ---------------------------------------------------------------------------
// Block helpers
// ---------------------------------------------------------------------------

function countIndentCols(line: string): { cols: number; index: number } {
  let cols = 0;
  let index = 0;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === " ") {
      cols += 1;
      index += 1;
    } else if (ch === "\t") {
      cols += TAB_WIDTH - (cols % TAB_WIDTH);
      index += 1;
    } else {
      break;
    }
  }
  return { cols, index };
}

function stripIndentCols(line: string, targetCols: number): string {
  let cols = 0;
  let index = 0;
  while (index < line.length && cols < targetCols) {
    const ch = line[index]!;
    if (ch === " ") {
      cols += 1;
      index += 1;
    } else if (ch === "\t") {
      const nextCols = cols + (TAB_WIDTH - (cols % TAB_WIDTH));
      if (nextCols > targetCols) {
        return " ".repeat(nextCols - targetCols) + line.slice(index + 1);
      }
      cols = nextCols;
      index += 1;
    } else {
      break;
    }
  }
  return line.slice(index);
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isThematicBreak(line: string): boolean {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || index >= line.length) return false;
  const marker = line[index]!;
  if (marker !== "-" && marker !== "_" && marker !== "*") return false;
  let count = 0;
  for (let i = index; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === marker) count += 1;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return count >= 3;
}

function matchAtxHeading(
  line: string,
): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || line[index] !== "#") return null;
  let hashes = 0;
  while (index + hashes < line.length && line[index + hashes] === "#")
    hashes += 1;
  if (hashes < 1 || hashes > 6) return null;
  const afterHash = index + hashes;
  if (
    afterHash < line.length &&
    line[afterHash] !== " " &&
    line[afterHash] !== "\t"
  ) {
    return null;
  }
  let text = line.slice(afterHash).replace(/^[ \t]+|[ \t]+$/g, "");
  // Strip optional closing sequence of # preceded by whitespace (or entire text is #)
  if (text.length > 0 && text.endsWith("#")) {
    let end = text.length;
    while (end > 0 && text[end - 1] === "#") end -= 1;
    if (end === 0) {
      text = "";
    } else if (text[end - 1] === " " || text[end - 1] === "\t") {
      text = text.slice(0, end).replace(/[ \t]+$/, "");
    }
  }
  return { level: hashes as 1 | 2 | 3 | 4 | 5 | 6, text };
}

function matchSetextUnderline(line: string): 1 | 2 | null {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || index >= line.length) return null;
  const marker = line[index]!;
  if (marker !== "=" && marker !== "-") return null;
  let i = index;
  while (i < line.length && line[i] === marker) i += 1;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (i !== line.length) return null;
  return marker === "=" ? 1 : 2;
}

interface FenceStart {
  indent: number;
  marker: "`" | "~";
  length: number;
  lang: string;
}

function matchFenceOpen(line: string): FenceStart | null {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || index >= line.length) return null;
  const marker = line[index]!;
  if (marker !== "`" && marker !== "~") return null;
  let count = 0;
  while (index + count < line.length && line[index + count] === marker)
    count += 1;
  if (count < 3) return null;
  const info = line.slice(index + count);
  if (marker === "`" && info.includes("`")) return null;
  const trimmedInfo = unescapeAndDecode(info.trim());
  const firstWord = trimmedInfo.split(/[ \t]+/, 1)[0] ?? "";
  return { indent: cols, marker, length: count, lang: firstWord };
}

function isFenceClose(
  line: string,
  marker: "`" | "~",
  minLength: number,
): boolean {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || index >= line.length) return false;
  let count = 0;
  while (index + count < line.length && line[index + count] === marker)
    count += 1;
  if (count < minLength) return false;
  for (let i = index + count; i < line.length; i++) {
    if (line[i] !== " " && line[i] !== "\t") return false;
  }
  return true;
}

function expandLeadingTabs(str: string, startCol: number): string {
  let col = startCol;
  let i = 0;
  let prefix = "";
  while (i < str.length) {
    const ch = str[i]!;
    if (ch === " ") {
      prefix += " ";
      col += 1;
      i += 1;
    } else if (ch === "\t") {
      const width = TAB_WIDTH - (col % TAB_WIDTH);
      prefix += " ".repeat(width);
      col += width;
      i += 1;
    } else {
      break;
    }
  }
  return prefix + str.slice(i);
}

function matchBlockquoteLine(line: string, baseCol = 0): string | null {
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || line[index] !== ">") return null;
  const after = index + 1;
  if (after >= line.length) return "";
  const colAfterGt = baseCol + cols + 1;
  const expanded = expandLeadingTabs(line.slice(after), colAfterGt);
  return expanded.startsWith(" ") ? expanded.slice(1) : expanded;
}

function canLineContinueLazily(line: string): boolean {
  let cur = line;
  let depth = 0;
  while (depth < MAX_NESTING_DEPTH) {
    const inner = matchBlockquoteLine(cur);
    if (inner === null) break;
    cur = inner;
    depth += 1;
  }
  if (isBlankLine(cur)) return false;
  if (matchAtxHeading(cur)) return false;
  if (matchSetextUnderline(cur) !== null) return false;
  if (isThematicBreak(cur)) return false;
  if (matchFenceOpen(cur)) return false;
  if (countIndentCols(cur).cols >= 4) return false;
  return true;
}

interface ListMarker {
  ordered: boolean;
  delimiter: string;
  start: number;
  contentIndent: number;
  firstLine: string;
  isEmpty: boolean;
}

function matchListMarker(line: string): ListMarker | null {
  if (isThematicBreak(line)) return null;
  const { cols, index } = countIndentCols(line);
  if (cols > 3 || index >= line.length) return null;

  let ordered = false;
  let delimiter = "";
  let start = 1;
  let markerEnd = index;

  const ch = line[index]!;
  if (ch === "-" || ch === "+" || ch === "*") {
    delimiter = ch;
    markerEnd = index + 1;
  } else if (ch >= "0" && ch <= "9") {
    let digitsEnd = index;
    while (
      digitsEnd < line.length &&
      line[digitsEnd]! >= "0" &&
      line[digitsEnd]! <= "9" &&
      digitsEnd - index < 9
    ) {
      digitsEnd += 1;
    }
    const delim = line[digitsEnd];
    if (delim !== "." && delim !== ")") return null;
    ordered = true;
    delimiter = delim;
    start = Number.parseInt(line.slice(index, digitsEnd), 10);
    markerEnd = digitsEnd + 1;
  } else {
    return null;
  }

  // Must be followed by EOL or space/tab
  if (
    markerEnd < line.length &&
    line[markerEnd] !== " " &&
    line[markerEnd] !== "\t"
  ) {
    return null;
  }

  const markerCols = cols + (markerEnd - index);
  const rest = line.slice(markerEnd);
  if (isBlankLine(rest)) {
    return {
      ordered,
      delimiter,
      start,
      contentIndent: markerCols + 1,
      firstLine: "",
      isEmpty: true,
    };
  }

  // Measure spaces after marker using column expansion from markerCols
  let spCols = 0;
  let pos = 0;
  while (pos < rest.length) {
    const c = rest[pos]!;
    if (c === " ") {
      spCols += 1;
      pos += 1;
    } else if (c === "\t") {
      spCols += TAB_WIDTH - ((markerCols + spCols) % TAB_WIDTH);
      pos += 1;
    } else {
      break;
    }
  }

  if (spCols >= 5) {
    // Indented code block on first line: strip only 1 column after marker
    return {
      ordered,
      delimiter,
      start,
      contentIndent: markerCols + 1,
      firstLine: " ".repeat(spCols - 1) + rest.slice(pos),
      isEmpty: false,
    };
  }

  return {
    ordered,
    delimiter,
    start,
    contentIndent: markerCols + spCols,
    firstLine: rest.slice(pos),
    isEmpty: false,
  };
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let cur = "";
  let i = 0;
  let hadLeadingPipe = false;
  if (trimmed[0] === "|") {
    hadLeadingPipe = true;
    i = 1;
  }
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\") {
      let run = 0;
      while (i + run < trimmed.length && trimmed[i + run] === "\\") run += 1;
      if (i + run < trimmed.length && trimmed[i + run] === "|") {
        // Match GFM / markdown-it escapedSplit: any `\` immediately before `|`
        // escapes the pipe and strips one backslash (`\|` -> `|`, `\\|` -> `\|`).
        cur += `${"\\".repeat(run - 1)}|`;
        i += run + 1;
        continue;
      }
      cur += "\\".repeat(run);
      i += run;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  // If trimmed ended with an unescaped pipe (not preceded by `\`), cur is empty and represents trailing pipe
  const endsWithUnescapedPipe =
    trimmed.endsWith("|") &&
    (trimmed.length < 2 || trimmed[trimmed.length - 2] !== "\\");

  if (
    !endsWithUnescapedPipe ||
    (hadLeadingPipe && cells.length === 0 && cur.length > 0)
  ) {
    cells.push(cur.trim());
  }
  return cells;
}

function parseTableDelimiterRow(
  headerLine: string,
  delimLine: string,
): TableAlign[] | null {
  const { cols } = countIndentCols(delimLine);
  if (cols > 3) return null;
  const trimmed = delimLine.trim();
  if (!trimmed.includes("-")) return null;
  // Require a pipe in the header row so `foo\n---` and `foo\n| --- |` are not spurious tables.
  if (!headerLine.includes("|")) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0 || cells.length > MAX_TABLE_COLS) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (left) alignments.push("left");
    else if (right) alignments.push("right");
    else alignments.push(null);
  }
  return alignments;
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase();
}

function parseLinkDestination(
  src: string,
  start: number,
): { destination: string; nextPos: number; hadAngleBrackets: boolean } | null {
  let i = start;
  if (i >= src.length) return null;

  if (src[i] === "<") {
    i += 1;
    let raw = "";
    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "\n" || ch === "<") return null;
      if (ch === ">") {
        return {
          destination: unescapeAndDecode(raw),
          nextPos: i + 1,
          hadAngleBrackets: true,
        };
      }
      if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.has(src[i + 1]!)) {
        raw += ch + src[i + 1]!;
        i += 2;
        continue;
      }
      raw += ch;
      i += 1;
    }
    return null;
  }

  let depth = 0;
  let raw = "";
  while (i < src.length) {
    const code = src.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) break;
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.has(src[i + 1]!)) {
      raw += ch + src[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      if (depth > MAX_LINK_PARENS) return null;
      raw += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) break;
      depth -= 1;
      raw += ch;
      i += 1;
      continue;
    }
    raw += ch;
    i += 1;
  }
  if (depth !== 0) return null;
  return {
    destination: unescapeAndDecode(raw),
    nextPos: i,
    hadAngleBrackets: false,
  };
}

function parseLinkTitle(
  src: string,
  start: number,
): { title: string; nextPos: number } | null {
  if (start >= src.length) return null;
  const open = src[start]!;
  const close =
    open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : null;
  if (!close) return null;
  let i = start + 1;
  let raw = "";
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === close) {
      return { title: unescapeAndDecode(raw), nextPos: i + 1 };
    }
    if (open === "(" && ch === "(") return null;
    if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.has(src[i + 1]!)) {
      raw += ch + src[i + 1]!;
      i += 2;
      continue;
    }
    raw += ch;
    i += 1;
  }
  return null;
}

function consumeLinkReferenceDefinitions(
  text: string,
  refs: Map<string, LinkRef>,
): string {
  let pos = 0;
  while (pos < text.length) {
    const savedPos = pos;
    // 0-3 leading spaces
    let spaces = 0;
    while (pos < text.length && text[pos] === " " && spaces < 3) {
      spaces += 1;
      pos += 1;
    }
    if (text[pos] !== "[") {
      pos = savedPos;
      break;
    }
    pos += 1;
    const labelStart = pos;
    let labelLen = 0;
    let validLabel = false;
    while (pos < text.length && labelLen <= 999) {
      const ch = text[pos]!;
      if (
        ch === "\\" &&
        pos + 1 < text.length &&
        ASCII_PUNCT.has(text[pos + 1]!)
      ) {
        pos += 2;
        labelLen += 2;
        continue;
      }
      if (ch === "[") break;
      if (ch === "]") {
        validLabel = true;
        break;
      }
      pos += 1;
      labelLen += 1;
    }
    if (!validLabel) {
      pos = savedPos;
      break;
    }
    const rawLabel = text.slice(labelStart, pos);
    const label = normalizeRefLabel(rawLabel);
    if (!label || text[pos + 1] !== ":") {
      pos = savedPos;
      break;
    }
    pos += 2;

    // Optional spaces/tabs and at most one newline
    let sawNewline = false;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t"))
      pos += 1;
    if (text[pos] === "\n") {
      sawNewline = true;
      pos += 1;
      while (pos < text.length && (text[pos] === " " || text[pos] === "\t"))
        pos += 1;
    }

    const dest = parseLinkDestination(text, pos);
    if (!dest || (dest.destination.length === 0 && !dest.hadAngleBrackets)) {
      pos = savedPos;
      break;
    }
    if (!isSafeUrl(dest.destination)) {
      pos = savedPos;
      break;
    }
    pos = dest.nextPos;

    // Remember end position after destination (in case title on next line fails)
    const afterDest = pos;
    let wsBeforeTitle = 0;
    let titleOnNewLine = false;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
      wsBeforeTitle += 1;
      pos += 1;
    }
    if (text[pos] === "\n") {
      titleOnNewLine = true;
      wsBeforeTitle += 1;
      pos += 1;
      while (pos < text.length && (text[pos] === " " || text[pos] === "\t"))
        pos += 1;
    }

    let title = "";
    let endPos = -1;
    if (
      wsBeforeTitle > 0 &&
      pos < text.length &&
      (text[pos] === '"' || text[pos] === "'" || text[pos] === "(")
    ) {
      const parsedTitle = parseLinkTitle(text, pos);
      if (parsedTitle) {
        let tail = parsedTitle.nextPos;
        while (
          tail < text.length &&
          (text[tail] === " " || text[tail] === "\t")
        )
          tail += 1;
        if (tail === text.length || text[tail] === "\n") {
          title = parsedTitle.title;
          endPos = tail === text.length ? tail : tail + 1;
        }
      }
    }

    if (endPos < 0) {
      // Check that nothing non-whitespace follows destination on its own line
      let tail = afterDest;
      while (tail < text.length && (text[tail] === " " || text[tail] === "\t"))
        tail += 1;
      if (tail === text.length || text[tail] === "\n") {
        endPos = tail === text.length ? tail : tail + 1;
      } else if (!titleOnNewLine && sawNewline) {
        pos = savedPos;
        break;
      } else {
        pos = savedPos;
        break;
      }
    }

    if (!refs.has(label)) {
      refs.set(label, {
        href: dest.destination ? encodeMarkdownUrl(dest.destination) : "",
        title,
      });
    }
    pos = endPos;
  }
  return text.slice(pos);
}

function canInterruptParagraph(line: string): boolean {
  if (isBlankLine(line)) return true;
  if (matchAtxHeading(line)) return true;
  if (matchFenceOpen(line)) return true;
  if (isThematicBreak(line)) return true;
  if (matchBlockquoteLine(line) !== null) return true;
  const lm = matchListMarker(line);
  if (lm && !lm.isEmpty && (!lm.ordered || lm.start === 1)) return true;
  return false;
}

function parseBlocks(
  lines: string[],
  depth: number,
  refs: Map<string, LinkRef>,
  lazyLineIndices?: Set<number>,
): { blocks: Block[]; hadInternalBlank: boolean } {
  const blocks: Block[] = [];
  let hadInternalBlank = false;
  let pendingBlank = false;
  let i = 0;

  const pushBlock = (block: Block) => {
    if (blocks.length > 0 && pendingBlank) {
      hadInternalBlank = true;
    }
    pendingBlank = false;
    blocks.push(block);
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlankLine(line)) {
      if (blocks.length > 0) pendingBlank = true;
      i += 1;
      continue;
    }

    // 1. Indented code block (4+ columns, cannot interrupt paragraph here since no open paragraph)
    const indentInfo = countIndentCols(line);
    if (indentInfo.cols >= 4) {
      const codeLines: string[] = [];
      let j = i;
      while (j < lines.length) {
        const cur = lines[j]!;
        if (isBlankLine(cur)) {
          codeLines.push(stripIndentCols(cur, 4));
          j += 1;
        } else if (countIndentCols(cur).cols >= 4) {
          codeLines.push(stripIndentCols(cur, 4));
          j += 1;
        } else {
          break;
        }
      }
      while (
        codeLines.length > 0 &&
        isBlankLine(codeLines[codeLines.length - 1]!)
      ) {
        codeLines.pop();
        j -= 1;
      }
      pushBlock({ kind: "code", lang: "", content: codeLines.join("\n") });
      i = j;
      continue;
    }

    // 2. Fenced code block
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (isFenceClose(cur, fence.marker, fence.length)) {
          i += 1;
          break;
        }
        codeLines.push(
          fence.indent > 0 ? stripIndentCols(cur, fence.indent) : cur,
        );
        i += 1;
      }
      pushBlock({
        kind: "code",
        lang: fence.lang,
        content: codeLines.join("\n"),
      });
      continue;
    }

    // 3. Thematic break (checked before list markers so `- - -` is <hr>)
    if (isThematicBreak(line)) {
      pushBlock({ kind: "hr" });
      i += 1;
      continue;
    }

    // 4. ATX Heading
    const atx = matchAtxHeading(line);
    if (atx) {
      pushBlock({ kind: "heading", level: atx.level, text: atx.text });
      i += 1;
      continue;
    }

    // 5. Blockquote
    const bqFirst = matchBlockquoteLine(line);
    if (bqFirst !== null && depth < MAX_NESTING_DEPTH) {
      const inner: string[] = [bqFirst];
      const innerLazy = new Set<number>();
      const peelQuotes = (
        raw: string,
      ): { peeled: string; quoteDepth: number } => {
        let cur = raw;
        let quoteDepth = 0;
        while (quoteDepth < MAX_NESTING_DEPTH) {
          const next = matchBlockquoteLine(cur);
          if (next === null) break;
          cur = next;
          quoteDepth += 1;
        }
        return { peeled: cur, quoteDepth };
      };
      let openFence: FenceStart | null = null;
      let inOpenParagraph = false;
      let inTable = false;
      let prevPeeled = "";
      let prevQuoteDepth = 0;

      const updateBqState = (stripped: string) => {
        const { peeled, quoteDepth } = peelQuotes(stripped);
        const sameDepth = quoteDepth === prevQuoteDepth;
        if (openFence) {
          if (isFenceClose(peeled, openFence.marker, openFence.length)) {
            openFence = null;
          }
          inOpenParagraph = false;
          inTable = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        if (isBlankLine(peeled)) {
          inOpenParagraph = false;
          inTable = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        const maybeFence = matchFenceOpen(peeled);
        if (maybeFence) {
          openFence = maybeFence;
          inOpenParagraph = false;
          inTable = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        if (matchAtxHeading(peeled) || isThematicBreak(peeled)) {
          inOpenParagraph = false;
          inTable = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        if (
          inOpenParagraph &&
          sameDepth &&
          matchSetextUnderline(peeled) !== null
        ) {
          inOpenParagraph = false;
          inTable = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        const tableAligns =
          inOpenParagraph && sameDepth
            ? parseTableDelimiterRow(prevPeeled, peeled)
            : null;
        if (
          tableAligns !== null &&
          splitTableCells(prevPeeled).length === tableAligns.length
        ) {
          inOpenParagraph = false;
          inTable = true;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        if (inTable) {
          if (
            countIndentCols(peeled).cols >= 4 ||
            canInterruptParagraph(peeled) ||
            matchListMarker(peeled)
          ) {
            inTable = false;
          } else {
            inOpenParagraph = false;
            prevPeeled = peeled;
            prevQuoteDepth = quoteDepth;
            return;
          }
        }
        if (!inOpenParagraph && countIndentCols(peeled).cols >= 4) {
          inOpenParagraph = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        // Check list item line: a list item starting with a paragraph can lazily continue
        const lm = matchListMarker(peeled);
        if (lm) {
          if (lm.isEmpty) {
            inOpenParagraph = false;
          } else {
            const first = lm.firstLine;
            const listFence = matchFenceOpen(first);
            if (listFence) {
              openFence = listFence;
              inOpenParagraph = false;
            } else {
              inOpenParagraph = canLineContinueLazily(first);
            }
          }
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        // If not currently in a paragraph and line alone is a complete link ref def, do not open a paragraph
        if (
          !inOpenParagraph &&
          consumeLinkReferenceDefinitions(peeled, new Map()).trim().length === 0
        ) {
          inOpenParagraph = false;
          prevPeeled = peeled;
          prevQuoteDepth = quoteDepth;
          return;
        }
        inOpenParagraph = true;
        prevPeeled = peeled;
        // A shallower line lazily continuing a deeper quote keeps the deeper quote's depth
        if (quoteDepth >= prevQuoteDepth || !inOpenParagraph) {
          prevQuoteDepth = quoteDepth;
        }
      };

      updateBqState(bqFirst);
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        const stripped = matchBlockquoteLine(cur);
        if (stripped !== null) {
          inner.push(stripped);
          updateBqState(stripped);
          i += 1;
          continue;
        }
        // Lazy paragraph continuation
        const nextTableAligns =
          i + 1 < lines.length
            ? parseTableDelimiterRow(cur, lines[i + 1]!)
            : null;
        const startsTable =
          nextTableAligns !== null &&
          splitTableCells(cur).length === nextTableAligns.length;
        if (
          !openFence &&
          inOpenParagraph &&
          !canInterruptParagraph(cur) &&
          !startsTable
        ) {
          innerLazy.add(inner.length);
          inner.push(cur);
          prevPeeled = cur;
          i += 1;
          continue;
        }
        break;
      }
      const parsed = parseBlocks(
        inner,
        depth + 1,
        refs,
        innerLazy.size > 0 ? innerLazy : undefined,
      );
      pushBlock({ kind: "blockquote", blocks: parsed.blocks });
      continue;
    }

    // 6. List (bullet or ordered)
    const firstList = matchListMarker(line);
    if (firstList && depth < MAX_NESTING_DEPTH) {
      const ordered = firstList.ordered;
      const delimiter = firstList.delimiter;
      const start = firstList.start;
      const items: Block[][] = [];
      let loose = false;

      let curMarker: ListMarker | null = firstList;
      while (curMarker) {
        const itemLines: string[] = [];
        const itemLazy = new Set<number>();
        const startedBlank = curMarker.isEmpty;
        if (!startedBlank) itemLines.push(curMarker.firstLine);
        const contentIndent = curMarker.contentIndent;
        let openFence: FenceStart | null = startedBlank
          ? null
          : matchFenceOpen(curMarker.firstLine);
        i += 1;

        let trailingBlanks = 0;
        while (i < lines.length) {
          const next = lines[i]!;
          if (isBlankLine(next)) {
            if (startedBlank && itemLines.length === 0) {
              // Empty list item followed immediately by blank line ends item
              trailingBlanks += 1;
              i += 1;
              break;
            }
            itemLines.push("");
            trailingBlanks += 1;
            i += 1;
            continue;
          }

          const nextIndent = countIndentCols(next).cols;
          if (nextIndent >= contentIndent) {
            const unindented = stripIndentCols(next, contentIndent);
            if (openFence) {
              if (isFenceClose(unindented, openFence.marker, openFence.length))
                openFence = null;
            } else {
              openFence = matchFenceOpen(unindented);
            }
            itemLines.push(unindented);
            trailingBlanks = 0;
            i += 1;
            continue;
          }

          // Lazy continuation (only if no blank line intervened and not starting a block/sibling item)
          if (trailingBlanks === 0 && itemLines.length > 0 && !openFence) {
            const prev = itemLines[itemLines.length - 1] ?? "";
            if (
              canLineContinueLazily(prev) &&
              !canInterruptParagraph(next) &&
              !matchListMarker(next)
            ) {
              itemLazy.add(itemLines.length);
              itemLines.push(next);
              i += 1;
              continue;
            }
          }
          break;
        }

        // Remove trailing blank lines from this item; remember whether blanks separated items
        let hadTrailingBlank = false;
        while (
          itemLines.length > 0 &&
          isBlankLine(itemLines[itemLines.length - 1]!)
        ) {
          itemLines.pop();
          hadTrailingBlank = true;
        }
        if (trailingBlanks > 0) hadTrailingBlank = true;

        const parsedItem = parseBlocks(
          itemLines,
          depth + 1,
          refs,
          itemLazy.size > 0 ? itemLazy : undefined,
        );
        if (parsedItem.hadInternalBlank) loose = true;
        items.push(parsedItem.blocks);

        // Check if another sibling item follows (possibly after blank lines)
        let peek = i;
        let blanksBetween = hadTrailingBlank;
        while (peek < lines.length && isBlankLine(lines[peek]!)) {
          blanksBetween = true;
          peek += 1;
        }
        if (peek < lines.length) {
          const nextMarker = matchListMarker(lines[peek]!);
          if (
            nextMarker &&
            nextMarker.ordered === ordered &&
            nextMarker.delimiter === delimiter
          ) {
            if (blanksBetween) loose = true;
            i = peek;
            curMarker = nextMarker;
            continue;
          }
        }
        // Rewind trailing blank lines after the final item so outer container sees them
        if (trailingBlanks > 0) {
          i -= trailingBlanks;
        }
        curMarker = null;
      }

      pushBlock({ kind: "list", ordered, start, tight: !loose, items });
      continue;
    }

    // 7. GFM Pipe Table (header row + delimiter row)
    if (i + 1 < lines.length) {
      const alignments = parseTableDelimiterRow(line, lines[i + 1]!);
      if (alignments) {
        const headers = splitTableCells(line);
        if (headers.length === alignments.length) {
          const rows: string[][] = [];
          let autocompletedCells = 0;
          i += 2;
          while (i < lines.length) {
            const rowLine = lines[i]!;
            if (isBlankLine(rowLine)) break;
            if (countIndentCols(rowLine).cols >= 4) break;
            if (canInterruptParagraph(rowLine)) break;
            if (matchListMarker(rowLine)) break;
            const cells = splitTableCells(rowLine);
            const missing = Math.max(0, alignments.length - cells.length);
            if (
              autocompletedCells + missing > MAX_AUTOCOMPLETED_CELLS ||
              (rows.length + 2) * alignments.length > MAX_TABLE_CELLS
            ) {
              break;
            }
            autocompletedCells += missing;
            const normalized: string[] = [];
            for (let c = 0; c < alignments.length; c++) {
              normalized.push(cells[c] ?? "");
            }
            rows.push(normalized);
            i += 1;
          }
          pushBlock({ kind: "table", alignments, headers, rows });
          continue;
        }
      }
    }

    // 8. Paragraph (or Setext heading, or leading Link Reference Definitions)
    const paraLines: string[] = [line];
    i += 1;
    let setextLevel: 1 | 2 | null = null;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (isBlankLine(cur)) break;

      // Check Setext heading underline (cannot be a lazy continuation line per CommonMark §4.3)
      const level = lazyLineIndices?.has(i) ? null : matchSetextUnderline(cur);
      if (level !== null) {
        const stripped = consumeLinkReferenceDefinitions(
          paraLines.join("\n"),
          new Map(refs),
        );
        if (stripped.trim().length > 0) {
          setextLevel = level;
          i += 1;
          break;
        }
        // Only link reference definitions preceded `---`/`===`; stop paragraph so the underline is parsed as a new block.
        break;
      }

      if (canInterruptParagraph(cur)) break;

      if (i + 1 < lines.length) {
        const aligns = parseTableDelimiterRow(cur, lines[i + 1]!);
        if (aligns && splitTableCells(cur).length === aligns.length) break;
      }

      paraLines.push(cur);
      i += 1;
    }

    const remaining = consumeLinkReferenceDefinitions(
      paraLines.join("\n"),
      refs,
    );
    if (remaining.trim().length > 0) {
      const trimmed = remaining.replace(/^[ \t]+|[ \t]+$/g, "");
      if (setextLevel !== null) {
        pushBlock({ kind: "heading", level: setextLevel, text: trimmed });
      } else {
        pushBlock({ kind: "paragraph", text: trimmed });
      }
    } else if (setextLevel === 2) {
      // All preceding lines were link ref defs, so `---` becomes a thematic break
      pushBlock({ kind: "hr" });
    }
  }

  return { blocks, hadInternalBlank };
}

// ---------------------------------------------------------------------------
// Inline Parser (CommonMark + GFM strikethrough, strict O(n))
// ---------------------------------------------------------------------------

type InlineToken =
  | { kind: "text"; value: string; before?: string[]; after?: string[] }
  | { kind: "code"; value: string; before?: string[]; after?: string[] }
  | { kind: "softbreak"; before?: string[]; after?: string[] }
  | { kind: "hardbreak"; before?: string[]; after?: string[] }
  | {
      kind: "link_open";
      href: string;
      title: string;
      before?: string[];
      after?: string[];
    }
  | { kind: "link_close"; before?: string[]; after?: string[] }
  | {
      kind: "image";
      src: string;
      alt: string;
      title: string;
      before?: string[];
      after?: string[];
    };

interface DelimEntry {
  marker: "*" | "_" | "~";
  tokenIndex: number;
  length: number;
  origLength: number;
  canOpen: boolean;
  canClose: boolean;
  active: boolean;
  prev: number;
  next: number;
}

interface BracketEntry {
  isImage: boolean;
  tokenIndex: number;
  delimIndex: number;
  contentStartPos: number;
  active: boolean;
}

const URI_AUTOLINK_RE = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/y;
const EMAIL_AUTOLINK_RE =
  /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;

function parseInlineTokens(
  src: string,
  refs: Map<string, LinkRef>,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  const delims: DelimEntry[] = [];
  const brackets: BracketEntry[] = [];
  const activeLinks: BracketEntry[] = [];
  // Index the next run of each length so unmatched runs never rescan the suffix.
  const nextBacktickRun = new Map<number, number>();
  const latestBacktickRun = new Map<number, number>();
  let backtickScan = src.length;
  while (backtickScan > 0) {
    if (src[backtickScan - 1] !== "`") {
      backtickScan -= 1;
      continue;
    }
    const runEnd = backtickScan;
    while (backtickScan > 0 && src[backtickScan - 1] === "`") {
      backtickScan -= 1;
    }
    for (let runStart = backtickScan; runStart < runEnd; runStart += 1) {
      // An escaped backtick can leave a suffix that acts as a shorter run.
      const suffixLength = runEnd - runStart;
      const nextRun = latestBacktickRun.get(suffixLength);
      if (nextRun !== undefined) nextBacktickRun.set(runStart, nextRun);
    }
    latestBacktickRun.set(runEnd - backtickScan, backtickScan);
  }

  const processEmphasis = (stackBottom: number) => {
    if (stackBottom >= delims.length) return;

    // Wire doubly-linked list across [stackBottom .. delims.length - 1] so unlinking is O(1)
    for (let k = stackBottom; k < delims.length; k += 1) {
      const d = delims[k]!;
      d.prev = k > stackBottom ? k - 1 : -1;
      d.next = k + 1 < delims.length ? k + 1 : -1;
    }

    const unlinkDelim = (idx: number) => {
      const entry = delims[idx]!;
      if (!entry.active) return;
      entry.active = false;
      if (entry.prev >= 0) delims[entry.prev]!.next = entry.next;
      if (entry.next >= 0) delims[entry.next]!.prev = entry.prev;
    };

    // Cache lowest opener index searched per (marker, closerLen % 3, canOpen)
    const openersBottom = new Map<string, number>();

    let closerIdx = stackBottom;
    while (closerIdx >= 0) {
      const closer = delims[closerIdx]!;
      const nextAfterCloser = closer.next;
      if (!closer.active || !closer.canClose || closer.length === 0) {
        closerIdx = nextAfterCloser;
        continue;
      }

      while (closer.length > 0) {
        if (closer.marker === "~" && closer.length < 2) break;
        const cacheKey = `${closer.marker}:${closer.origLength % 3}:${closer.canOpen ? 1 : 0}`;
        const minOpener = openersBottom.get(cacheKey) ?? stackBottom;

        let openerIdx = -1;
        for (let k = closer.prev; k >= minOpener; k = delims[k]!.prev) {
          const cand = delims[k]!;
          if (
            !cand.active ||
            !cand.canOpen ||
            cand.length === 0 ||
            cand.marker !== closer.marker
          )
            continue;
          if (cand.marker === "~") {
            if (cand.length < 2) continue;
          } else if (
            (closer.canOpen || cand.canClose) &&
            closer.origLength % 3 !== 0 &&
            (cand.origLength + closer.origLength) % 3 === 0
          ) {
            continue;
          }
          openerIdx = k;
          break;
        }

        if (openerIdx < 0) {
          openersBottom.set(cacheKey, closerIdx);
          if (!closer.canOpen) unlinkDelim(closerIdx);
          break;
        }

        const opener = delims[openerIdx]!;
        const useCount =
          opener.marker === "~"
            ? 2
            : opener.length >= 2 && closer.length >= 2
              ? 2
              : 1;
        const tag: "em" | "strong" | "s" =
          opener.marker === "~" ? "s" : useCount === 2 ? "strong" : "em";

        opener.length -= useCount;
        closer.length -= useCount;

        const openTok = tokens[opener.tokenIndex]!;
        const closeTok = tokens[closer.tokenIndex]!;
        if (openTok.kind === "text")
          openTok.value = openTok.value.slice(0, opener.length);
        if (closeTok.kind === "text")
          closeTok.value = closeTok.value.slice(0, closer.length);

        // Attach tags in O(1) via push; `after` is rendered in reverse order so outer wrappers surround inner ones.
        (openTok.after ??= []).push(`<${tag}>`);
        (closeTok.before ??= []).push(`</${tag}>`);

        // Unlink only live delimiters strictly between opener and closer (each node unlinked at most once -> O(n))
        let between = opener.next;
        while (between >= 0 && between < closerIdx) {
          const nxt = delims[between]!.next;
          unlinkDelim(between);
          between = nxt;
        }
        if (opener.length === 0) unlinkDelim(openerIdx);
        if (closer.length === 0) unlinkDelim(closerIdx);
      }
      closerIdx = closer.active ? closer.next : nextAfterCloser;
    }

    delims.length = stackBottom;
  };

  let pos = 0;
  while (pos < src.length) {
    const ch = src[pos]!;

    // 1. Backslash escape / hard break
    if (ch === "\\") {
      if (pos + 1 < src.length && src[pos + 1] === "\n") {
        tokens.push({ kind: "hardbreak" });
        pos += 2;
        while (pos < src.length && (src[pos] === " " || src[pos] === "\t"))
          pos += 1;
        continue;
      }
      if (pos + 1 < src.length && ASCII_PUNCT.has(src[pos + 1]!)) {
        tokens.push({ kind: "text", value: src[pos + 1]! });
        pos += 2;
        continue;
      }
      tokens.push({ kind: "text", value: "\\" });
      pos += 1;
      continue;
    }

    // 2. Line break
    if (ch === "\n") {
      const prev = tokens[tokens.length - 1];
      let isHard = false;
      if (prev && prev.kind === "text") {
        let trailingSpaces = 0;
        let k = prev.value.length - 1;
        while (k >= 0 && prev.value[k] === " ") {
          trailingSpaces += 1;
          k -= 1;
        }
        if (trailingSpaces >= 2) {
          isHard = true;
          prev.value = prev.value.slice(0, prev.value.length - trailingSpaces);
        } else if (trailingSpaces === 1) {
          prev.value = prev.value.slice(0, prev.value.length - 1);
        }
      }
      tokens.push({ kind: isHard ? "hardbreak" : "softbreak" });
      pos += 1;
      while (pos < src.length && (src[pos] === " " || src[pos] === "\t"))
        pos += 1;
      continue;
    }

    // 3. Code span
    if (ch === "`") {
      let tickEnd = pos;
      while (tickEnd < src.length && src[tickEnd] === "`") tickEnd += 1;
      const tickLen = tickEnd - pos;

      const matchStart = nextBacktickRun.get(pos) ?? -1;

      if (matchStart >= 0) {
        let content = src.slice(tickEnd, matchStart).replaceAll("\n", " ");
        if (
          content.length >= 2 &&
          content.startsWith(" ") &&
          content.endsWith(" ") &&
          /[^ ]/.test(content)
        ) {
          content = content.slice(1, -1);
        }
        tokens.push({ kind: "code", value: content });
        pos = matchStart + tickLen;
      } else {
        tokens.push({ kind: "text", value: src.slice(pos, tickEnd) });
        pos = tickEnd;
      }
      continue;
    }

    // 4. HTML entity (strictly anchored at pos -> O(1))
    if (ch === "&") {
      const entity = matchEntityAt(src, pos);
      if (entity) {
        tokens.push({ kind: "text", value: entity.value });
        pos += entity.length;
        continue;
      }
      tokens.push({ kind: "text", value: "&" });
      pos += 1;
      continue;
    }

    // 5. Autolinks (<https://...> or <user@domain.tld>); raw HTML is NEVER emitted
    if (ch === "<") {
      URI_AUTOLINK_RE.lastIndex = pos;
      const uriMatch = URI_AUTOLINK_RE.exec(src);
      if (uriMatch) {
        const rawUri = uriMatch[1]!;
        if (isSafeUrl(rawUri)) {
          tokens.push({
            kind: "link_open",
            href: encodeMarkdownUrl(rawUri),
            title: "",
          });
          tokens.push({ kind: "text", value: decodeAutolinkLabel(rawUri) });
          tokens.push({ kind: "link_close" });
          pos += uriMatch[0].length;
          continue;
        }
      }
      EMAIL_AUTOLINK_RE.lastIndex = pos;
      const emailMatch = EMAIL_AUTOLINK_RE.exec(src);
      if (emailMatch) {
        const email = emailMatch[1]!;
        tokens.push({
          kind: "link_open",
          href: encodeMarkdownUrl(`mailto:${email}`),
          title: "",
        });
        tokens.push({
          kind: "text",
          value: decodeAutolinkLabel(`mailto:${email}`).replace(
            /^mailto:/i,
            "",
          ),
        });
        tokens.push({ kind: "link_close" });
        pos += emailMatch[0].length;
        continue;
      }
      tokens.push({ kind: "text", value: "<" });
      pos += 1;
      continue;
    }

    // 6. Image opener `![`
    if (ch === "!" && src[pos + 1] === "[") {
      brackets.push({
        isImage: true,
        tokenIndex: tokens.length,
        delimIndex: delims.length,
        contentStartPos: pos + 2,
        active: true,
      });
      tokens.push({ kind: "text", value: "![" });
      pos += 2;
      continue;
    }

    // 7. Link opener `[`
    if (ch === "[") {
      const entry: BracketEntry = {
        isImage: false,
        tokenIndex: tokens.length,
        delimIndex: delims.length,
        contentStartPos: pos + 1,
        active: true,
      };
      brackets.push(entry);
      activeLinks.push(entry);
      tokens.push({ kind: "text", value: "[" });
      pos += 1;
      continue;
    }

    // 8. Link / Image closer `]`
    if (ch === "]") {
      const opener = brackets.pop();
      if (
        opener &&
        !opener.isImage &&
        activeLinks[activeLinks.length - 1] === opener
      ) {
        activeLinks.pop();
      }
      if (!opener || !opener.active) {
        tokens.push({ kind: "text", value: "]" });
        pos += 1;
        continue;
      }

      let matched: { href: string; title: string; endPos: number } | null =
        null;
      const afterBracket = pos + 1;

      // 8a. Inline link `(dest "title")`
      if (src[afterBracket] === "(") {
        let p = afterBracket + 1;
        while (
          p < src.length &&
          (src[p] === " " || src[p] === "\t" || src[p] === "\n")
        )
          p += 1;
        if (src[p] === ")") {
          matched = { href: "", title: "", endPos: p + 1 };
        } else {
          const dest = parseLinkDestination(src, p);
          if (dest) {
            p = dest.nextPos;
            let sawWs = false;
            while (
              p < src.length &&
              (src[p] === " " || src[p] === "\t" || src[p] === "\n")
            ) {
              sawWs = true;
              p += 1;
            }
            let title = "";
            if (
              sawWs &&
              p < src.length &&
              (src[p] === '"' || src[p] === "'" || src[p] === "(")
            ) {
              const t = parseLinkTitle(src, p);
              if (t) {
                title = t.title;
                p = t.nextPos;
                while (
                  p < src.length &&
                  (src[p] === " " || src[p] === "\t" || src[p] === "\n")
                )
                  p += 1;
              }
            }
            if (src[p] === ")" && isSafeUrl(dest.destination)) {
              matched = {
                href: dest.destination
                  ? encodeMarkdownUrl(dest.destination)
                  : "",
                title,
                endPos: p + 1,
              };
            }
          }
        }
      }

      // 8b. Reference link `[text][ref]`, `[text][]`, or shortcut `[text]` (bounded to MAX_REF_LABEL_LENGTH)
      if (!matched && refs.size > 0) {
        let refLabel = "";
        let endPos = afterBracket;
        let usedFullOrCollapsed = false;

        if (src[afterBracket] === "[") {
          let p = afterBracket + 1;
          let len = 0;
          let foundClose = false;
          while (p < src.length && len <= MAX_REF_LABEL_LENGTH) {
            const c = src[p]!;
            if (
              c === "\\" &&
              p + 1 < src.length &&
              ASCII_PUNCT.has(src[p + 1]!)
            ) {
              p += 2;
              len += 2;
              continue;
            }
            if (c === "[") break;
            if (c === "]") {
              foundClose = true;
              break;
            }
            p += 1;
            len += 1;
          }
          if (foundClose) {
            const innerRef = src.slice(afterBracket + 1, p);
            if (innerRef.length > 0) {
              refLabel = normalizeRefLabel(innerRef);
            } else if (pos - opener.contentStartPos <= MAX_REF_LABEL_LENGTH) {
              refLabel = normalizeRefLabel(
                src.slice(opener.contentStartPos, pos),
              );
            }
            endPos = p + 1;
            usedFullOrCollapsed = true;
          }
        }

        if (
          !usedFullOrCollapsed &&
          pos - opener.contentStartPos <= MAX_REF_LABEL_LENGTH
        ) {
          refLabel = normalizeRefLabel(src.slice(opener.contentStartPos, pos));
        }

        const ref = refLabel ? refs.get(refLabel) : undefined;
        if (ref) {
          matched = { href: ref.href, title: ref.title, endPos };
        }
      }

      if (!matched) {
        tokens.push({ kind: "text", value: "]" });
        pos += 1;
        continue;
      }

      // Resolve emphasis inside the bracket before wrapping/collapsing
      processEmphasis(opener.delimIndex);

      if (opener.isImage) {
        let alt = "";
        for (let k = opener.tokenIndex + 1; k < tokens.length; k += 1) {
          const tok = tokens[k]!;
          if (tok.kind === "text" || tok.kind === "code") alt += tok.value;
          else if (tok.kind === "image") alt += tok.alt;
          else if (tok.kind === "softbreak" || tok.kind === "hardbreak")
            alt += "\n";
        }
        tokens.splice(opener.tokenIndex, tokens.length - opener.tokenIndex, {
          kind: "image",
          src: matched.href,
          alt,
          title: matched.title,
        });
      } else {
        tokens[opener.tokenIndex] = {
          kind: "link_open",
          href: matched.href,
          title: matched.title,
        };
        tokens.push({ kind: "link_close" });
        // CommonMark forbids nested links: deactivate all pending active link openers in amortized O(1) without traversing image openers
        while (activeLinks.length > 0) {
          activeLinks.pop()!.active = false;
        }
      }

      pos = matched.endPos;
      continue;
    }

    // 9. Emphasis / Strikethrough delimiters
    if (ch === "*" || ch === "_" || ch === "~") {
      const flags = classifyDelimiterRun(src, pos);
      delims.push({
        marker: ch,
        tokenIndex: tokens.length,
        length: flags.length,
        origLength: flags.length,
        canOpen: flags.canOpen,
        canClose: flags.canClose,
        active: true,
        prev: -1,
        next: -1,
      });
      tokens.push({ kind: "text", value: src.slice(pos, pos + flags.length) });
      pos += flags.length;
      continue;
    }

    // 10. Plain text batch up to next special char
    let end = pos + 1;
    while (end < src.length) {
      const c = src[end]!;
      if (
        c === "\\" ||
        c === "\n" ||
        c === "`" ||
        c === "&" ||
        c === "<" ||
        c === "!" ||
        c === "[" ||
        c === "]" ||
        c === "*" ||
        c === "_" ||
        c === "~"
      ) {
        break;
      }
      end += 1;
    }
    tokens.push({ kind: "text", value: src.slice(pos, end) });
    pos = end;
  }

  processEmphasis(0);
  return tokens;
}

function renderInlineHtml(
  src: string,
  refs: Map<string, LinkRef>,
  breaks: boolean,
): string {
  const tokens = parseInlineTokens(src, refs);
  let out = "";
  for (const tok of tokens) {
    if (tok.before) out += tok.before.join("");
    switch (tok.kind) {
      case "text":
        out += escapeHtml(tok.value);
        break;
      case "code":
        out += `<code>${escapeHtml(tok.value)}</code>`;
        break;
      case "softbreak":
        out += breaks ? "<br>" : "\n";
        break;
      case "hardbreak":
        out += "<br>";
        break;
      case "link_open": {
        const titleAttr = tok.title ? ` title="${escapeHtml(tok.title)}"` : "";
        out += `<a href="${escapeHtml(tok.href)}"${titleAttr}>`;
        break;
      }
      case "link_close":
        out += "</a>";
        break;
      case "image": {
        const titleAttr = tok.title ? ` title="${escapeHtml(tok.title)}"` : "";
        out += `<img src="${escapeHtml(tok.src)}" alt="${escapeHtml(tok.alt)}"${titleAttr}>`;
        break;
      }
    }
    if (tok.after) {
      for (let a = tok.after.length - 1; a >= 0; a -= 1) {
        out += tok.after[a]!;
      }
    }
  }
  return out;
}

function renderBlocksHtml(
  blocks: Block[],
  refs: Map<string, LinkRef>,
  options: Required<MarkdownHtmlOptions>,
  inTightListItem = false,
): string {
  let out = "";
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
        out += `<h${block.level}>${renderInlineHtml(block.text, refs, options.breaks)}</h${block.level}>`;
        break;
      case "hr":
        out += "<hr>";
        break;
      case "code": {
        const cls = block.lang
          ? ` class="${escapeHtml(options.langPrefix + block.lang)}"`
          : "";
        out += `<pre><code${cls}>${escapeHtml(block.content)}</code></pre>`;
        break;
      }
      case "blockquote":
        out += `<blockquote>${renderBlocksHtml(block.blocks, refs, options, false)}</blockquote>`;
        break;
      case "list": {
        const tag = block.ordered ? "ol" : "ul";
        const startAttr =
          block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
        out += `<${tag}${startAttr}>`;
        for (const item of block.items) {
          out += `<li>${renderBlocksHtml(item, refs, options, block.tight)}</li>`;
        }
        out += `</${tag}>`;
        break;
      }
      case "table": {
        out += "<table><thead><tr>";
        for (let c = 0; c < block.headers.length; c += 1) {
          const align = block.alignments[c];
          const styleAttr = align ? ` style="text-align:${align}"` : "";
          out += `<th${styleAttr}>${renderInlineHtml(block.headers[c]!, refs, options.breaks)}</th>`;
        }
        out += "</tr></thead>";
        if (block.rows.length > 0) {
          out += "<tbody>";
          for (const row of block.rows) {
            out += "<tr>";
            for (let c = 0; c < block.alignments.length; c += 1) {
              const align = block.alignments[c];
              const styleAttr = align ? ` style="text-align:${align}"` : "";
              out += `<td${styleAttr}>${renderInlineHtml(row[c] ?? "", refs, options.breaks)}</td>`;
            }
            out += "</tr>";
          }
          out += "</tbody>";
        }
        out += "</table>";
        break;
      }
      case "paragraph": {
        const inner = renderInlineHtml(block.text, refs, options.breaks);
        out += inTightListItem ? inner : `<p>${inner}</p>`;
        break;
      }
    }
  }
  return out;
}

export function renderMarkdownToHtml(
  input: string,
  options: MarkdownHtmlOptions = {},
): string {
  const normalized = input
    .replace(/\r\n?/g, "\n")
    .replaceAll("\u0000", "\uFFFD");
  if (!normalized) return "";
  const resolved: Required<MarkdownHtmlOptions> = {
    breaks: options.breaks ?? false,
    langPrefix: options.langPrefix ?? "language-",
  };
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const refs = new Map<string, LinkRef>();
  const { blocks } = parseBlocks(body.split("\n"), 0, refs);
  return renderBlocksHtml(blocks, refs, resolved);
}
