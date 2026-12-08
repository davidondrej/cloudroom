import { escapeHtmlText } from "@cloudroom/domain";
import {
  highlight,
  lang,
  type LanguageName,
} from "./markdown-code-highlighter.js";

const EXTRA_LANGUAGE_ALIASES: Record<string, LanguageName> = {
  console: "shell",
  shellscript: "shell",
  h: "c",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  less: "css",
  // No dedicated lexer, but the JS one colors these reasonably.
  mts: "typescript",
  cts: "typescript",
  ...Object.fromEntries(
    "mjs cjs vue svelte astro json5 jsonl ndjson dart scala groovy gradle objc proto prisma solidity zig"
      .split(" ")
      .map((alias): [string, LanguageName] => [alias, "javascript"]),
  ),
};

const HIGHLIGHT_CACHE_MAX_ENTRIES = 128;
const HIGHLIGHT_CACHE_MAX_CHARS = 4_000_000;
const HIGHLIGHT_CACHE_MAX_CODE_LENGTH = 128_000;

const highlightCache = new Map<string, string>();
let highlightCacheChars = 0;

export const ASYNC_HIGHLIGHT_MIN_CODE_LENGTH = 20_000;

interface HighlightMarkdownCodeArgs {
  code: string;
  language: string | null;
}

export function highlightMarkdownCodeUncached({
  code,
  language,
}: HighlightMarkdownCodeArgs): string {
  const resolved =
    language === null
      ? undefined
      : (lang(language) ??
        (Object.hasOwn(EXTRA_LANGUAGE_ALIASES, language)
          ? EXTRA_LANGUAGE_ALIASES[language]
          : undefined));
  if (resolved === undefined) {
    // highlight() would lex an unknown language as JavaScript; keep its line markup, uncolored.
    return code === ""
      ? ""
      : code
          .split("\n")
          .map(
            (line) => `<span class="sh__line">${escapeHtmlText(line)}</span>`,
          )
          .join("\n");
  }
  return highlight(code, { lang: resolved });
}

function highlightCacheKey({
  code,
  language,
}: HighlightMarkdownCodeArgs): string {
  return language === null
    ? `:${code}`
    : `${language.length}:${language}:${code}`;
}

export function getCachedMarkdownCodeHighlight(
  args: HighlightMarkdownCodeArgs,
): string | undefined {
  if (args.code.length > HIGHLIGHT_CACHE_MAX_CODE_LENGTH) {
    return undefined;
  }
  const key = highlightCacheKey(args);
  const cached = highlightCache.get(key);
  if (cached !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, cached);
  }
  return cached;
}

export function cacheMarkdownCodeHighlight(
  args: HighlightMarkdownCodeArgs,
  html: string,
): void {
  if (args.code.length > HIGHLIGHT_CACHE_MAX_CODE_LENGTH) {
    return;
  }
  const key = highlightCacheKey(args);
  const previous = highlightCache.get(key);
  if (previous !== undefined) {
    highlightCache.delete(key);
    highlightCacheChars -= key.length + previous.length;
  }
  const entryChars = key.length + html.length;
  if (entryChars > HIGHLIGHT_CACHE_MAX_CHARS) {
    return;
  }
  highlightCache.set(key, html);
  highlightCacheChars += entryChars;
  for (const [oldestKey, oldestHtml] of highlightCache) {
    if (
      highlightCache.size <= HIGHLIGHT_CACHE_MAX_ENTRIES &&
      highlightCacheChars <= HIGHLIGHT_CACHE_MAX_CHARS
    ) {
      break;
    }
    highlightCache.delete(oldestKey);
    highlightCacheChars -= oldestKey.length + oldestHtml.length;
  }
}

export function highlightMarkdownCode(args: HighlightMarkdownCodeArgs): string {
  const cached = getCachedMarkdownCodeHighlight(args);
  if (cached !== undefined) {
    return cached;
  }
  const html = highlightMarkdownCodeUncached(args);
  cacheMarkdownCodeHighlight(args, html);
  return html;
}
