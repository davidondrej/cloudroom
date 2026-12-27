/** Moves a cut that would split an emoji in half by `step`. */
function wholeCut(value: string, index: number, step: 1 | -1): number {
  const around = value.slice(Math.max(0, index - 1), index + 1);
  return /^[\ud800-\udbff][\udc00-\udfff]$/.test(around) ? index + step : index;
}

/** Leaves half emojis out. The two parts may overlap. */
export function sliceUtf16HeadAndTail(
  value: string,
  headLength: number,
  tailLength: number,
) {
  const tailStart =
    value.length - Math.min(value.length, Math.max(0, tailLength));
  return {
    head: value.slice(0, wholeCut(value, Math.max(0, headLength), -1)),
    tail: value.slice(wholeCut(value, tailStart, 1)),
  };
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]!);
}

/**
 * A provider's error page, like Cloudflare's 403 (#2601). Codex cuts it at about
 * 1,000 bytes, so without `</html>` it ends before the error's own details.
 */
const HTML_PAGE_PATTERN =
  /<(?:!doctype\s+html|html)\b[\s\S]*?(?:<\/html\s*>|(?:\.\.\.)?(?=,\s*(?:url|cf-ray|request id):)|$)/giu;

export function withoutHtmlPages(text: string): string {
  return text.replace(HTML_PAGE_PATTERN, (page) => {
    // Prose that only names a tag ("expected <html>") is no page.
    if (!/<(?:head|body)\b/iu.test(page)) return page;
    const title = /<title[^<>]*>([^<]*)/iu
      .exec(page)?.[1]
      ?.replace(/\s+/gu, " ")
      .trim();
    return title ? `[HTML page "${title}" omitted]` : "[HTML page omitted]";
  });
}
