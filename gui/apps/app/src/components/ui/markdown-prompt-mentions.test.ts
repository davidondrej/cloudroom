import { describe, expect, it } from "vitest";
import { normalizePromptBlockquoteBoundaries } from "./markdown-prompt-blockquote-boundaries";
import { normalizeLocalFileMarkdownLinks } from "./markdown-local-file-link-normalize";
import { normalizeMathFences } from "./markdown-math-fences";
import {
  indexPromptMentions,
  markdownNormalizationOffsets,
} from "./markdown-prompt-mentions";

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function normalizeMarkdown(source: string): string {
  const bounded = normalizePromptBlockquoteBoundaries(
    normalizeLocalFileMarkdownLinks(source),
  );
  const frontmatter = FRONTMATTER_RE.exec(bounded);
  return normalizeMathFences(
    frontmatter ? bounded.slice(frontmatter[0].length) : bounded,
  );
}

const resource = {
  kind: "thread",
  threadId: "thr_child",
  label: "Rebuild comments",
} as const;
const token = "@thread:thr_child";

describe("indexPromptMentions", () => {
  it("uses the saved occurrence when a blockquote changes offsets", () => {
    const text = `> ${token}\n${token} and ${token}`;
    const start = text.lastIndexOf(token);
    const body = normalizePromptBlockquoteBoundaries(text);
    expect(
      indexPromptMentions(
        text,
        [{ start, end: start + token.length, resource }],
        body,
        () => markdownNormalizationOffsets(text, false, true),
      ),
    ).toEqual(
      new Map([[body.lastIndexOf(token), { resource, serializedText: token }]]),
    );
  });

  it("orders mentions and skips overlapping and invalid ranges", () => {
    const text = `${token} ${token}`;
    const start = token.length + 1;
    const ranges = [
      { start, end: text.length, resource },
      { start: 1, end: 3, resource },
      { start: 0, end: token.length, resource },
      { start: 0, end: text.length + 1, resource },
      { start: -1, end: 1, resource },
    ];
    expect(
      indexPromptMentions(text, ranges, text, () =>
        markdownNormalizationOffsets(text, false, true),
      ),
    ).toEqual(
      new Map([
        [0, { resource, serializedText: token }],
        [start, { resource, serializedText: token }],
      ]),
    );
  });

  it("indexes many normalized mentions without rescanning every prefix", () => {
    const text = `${Array.from(
      { length: 1000 },
      () => `> quoted\n${token}`,
    ).join("\n")}\n[doc](https://example.com)`;
    const mentions = Array.from(
      text.matchAll(/@thread:thr_child/g),
      (match) => ({
        start: match.index,
        end: match.index + token.length,
        resource,
      }),
    );
    const body = normalizeMarkdown(text);
    const normalizedOffsets = () =>
      markdownNormalizationOffsets(text, true, true);
    const indexed = indexPromptMentions(
      text,
      mentions,
      body,
      normalizedOffsets,
    );

    expect(indexed.size).toBe(mentions.length);
  });

  it("keeps queued text offsets without stripping frontmatter", () => {
    const text = "---\na: 1\n---\n/deploy      /deploy";
    const start = text.lastIndexOf("/deploy");
    const offsets = () =>
      markdownNormalizationOffsets(text, false, true, false);
    const indexed = indexPromptMentions(
      text,
      [{ start, end: text.length, resource }],
      text,
      offsets,
    );

    expect([...indexed.keys()]).toEqual([26]);
  });

  it("maps unchanged text through every normalization", () => {
    const text = [
      "---",
      "title: demo",
      "---",
      "> quoted",
      "[C:\\tmp\\a](C:\\tmp\\a)",
      "$$expr",
      "text",
      "expr$$",
      "@thread:thr_child",
      "```",
      "> fenced",
      "```",
      "> quoted",
      "plain",
    ].join("\n");
    const offsets = markdownNormalizationOffsets(text, true, true);
    const body = normalizeMarkdown(text);

    for (let start = 0; start < text.length; start++) {
      const mapped = offsets.characters[start]!;
      if (mapped >= 0) {
        expect(body[mapped], `character ${start}`).toBe(text[start]);
      }
    }
    const mentionStart = text.lastIndexOf(token);
    for (let offset = 0; offset < token.length; offset++) {
      expect(offsets.characters[mentionStart + offset]).toBe(
        body.lastIndexOf(token) + offset,
      );
    }
  });

  it("builds no offset map when there are no mentions", () => {
    const text = "> quoted\nplain";
    let built = false;
    const indexed = indexPromptMentions(
      text,
      [],
      normalizePromptBlockquoteBoundaries(text),
      () => {
        built = true;
        return markdownNormalizationOffsets(text, false, true);
      },
    );
    expect(indexed.size).toBe(0);
    expect(built).toBe(false);
  });
});
