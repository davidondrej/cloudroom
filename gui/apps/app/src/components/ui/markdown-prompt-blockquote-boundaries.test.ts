import { describe, expect, it } from "vitest";
import {
  closesAnyIndentMarkdownFence,
  isMarkdownFenceClose,
  isMarkdownListLikeLine,
  normalizePromptBlockquoteBoundaries,
  parseAnyIndentMarkdownFenceStart,
  parseMarkdownFenceStart,
  trimMarkdownLineCarriageReturn,
} from "./markdown-prompt-blockquote-boundaries";

describe("markdown fence and list helpers", () => {
  it("strips at most one trailing carriage return", () => {
    expect(trimMarkdownLineCarriageReturn("hello\r")).toBe("hello");
    expect(trimMarkdownLineCarriageReturn("hello\r\r")).toBe("hello\r");
    expect(trimMarkdownLineCarriageReturn("hello")).toBe("hello");
  });

  it("parses and closes strict 0–3 space fences", () => {
    const backtick = parseMarkdownFenceStart("   ````ts\r");
    expect(backtick).toEqual({ character: "`", length: 4 });
    expect(parseMarkdownFenceStart("    ```")).toBeNull();
    expect(parseMarkdownFenceStart("\t```")).toBeNull();

    expect(isMarkdownFenceClose("````", backtick!)).toBe(true);
    expect(isMarkdownFenceClose("   `````  \t\r", backtick!)).toBe(true);
    expect(isMarkdownFenceClose("```", backtick!)).toBe(false);
    expect(isMarkdownFenceClose("~~~~", backtick!)).toBe(false);
    expect(isMarkdownFenceClose("    ````", backtick!)).toBe(false);
    expect(isMarkdownFenceClose("```` extra", backtick!)).toBe(false);
    expect(isMarkdownFenceClose("```` \u00a0", backtick!)).toBe(false);
  });

  it("parses and closes fences at any indentation", () => {
    const indented = parseAnyIndentMarkdownFenceStart("    ~~~bash");
    expect(indented).toEqual({ character: "~", length: 3 });
    expect(closesAnyIndentMarkdownFence("\t~~~~  \r", indented!)).toBe(true);
    expect(closesAnyIndentMarkdownFence("    ~~~ \u00a0", indented!)).toBe(
      true,
    );
    expect(closesAnyIndentMarkdownFence("    ~~", indented!)).toBe(false);
    expect(closesAnyIndentMarkdownFence("    ```", indented!)).toBe(false);
    expect(closesAnyIndentMarkdownFence("    ~~~ info", indented!)).toBe(false);
  });

  it("recognizes list markers and indented continuations", () => {
    expect(isMarkdownListLikeLine("- item")).toBe(true);
    expect(isMarkdownListLikeLine("  12. ordered")).toBe(true);
    expect(isMarkdownListLikeLine("  continued")).toBe(true);
    expect(isMarkdownListLikeLine("\tcontinued")).toBe(true);
    expect(isMarkdownListLikeLine(" single space")).toBe(false);
    expect(isMarkdownListLikeLine("plain")).toBe(false);
  });
});

describe("normalizePromptBlockquoteBoundaries", () => {
  it("inserts a blank line between a blockquote and an immediately following reply", () => {
    expect(normalizePromptBlockquoteBoundaries("> quoted\nreply")).toBe(
      "> quoted\n\nreply",
    );
    expect(
      normalizePromptBlockquoteBoundaries("   > line 1\n> line 2\nreply"),
    ).toBe("   > line 1\n> line 2\n\nreply");
  });

  it("keeps already separated blockquotes and single-line inputs unchanged", () => {
    const separated = "> quoted\n\nreply";
    expect(normalizePromptBlockquoteBoundaries(separated)).toBe(separated);
    const spaceSeparated = "> quoted\n   \nreply";
    expect(normalizePromptBlockquoteBoundaries(spaceSeparated)).toBe(
      spaceSeparated,
    );
    expect(normalizePromptBlockquoteBoundaries("> solo")).toBe("> solo");
    expect(normalizePromptBlockquoteBoundaries("plain\ntext")).toBe(
      "plain\ntext",
    );
  });

  it("ignores quote-like lines inside fenced code blocks and separates fences after quotes", () => {
    const insideFence = "```md\n> quoted\nreply\n```";
    expect(normalizePromptBlockquoteBoundaries(insideFence)).toBe(insideFence);

    const fenceAfterQuote = "> quoted\n```md\n> inside\nnot quote\n```\nafter";
    expect(normalizePromptBlockquoteBoundaries(fenceAfterQuote)).toBe(
      "> quoted\n\n```md\n> inside\nnot quote\n```\nafter",
    );

    const fenceMarkerInsideQuote = "> ```\nreply";
    expect(normalizePromptBlockquoteBoundaries(fenceMarkerInsideQuote)).toBe(
      "> ```\n\nreply",
    );
  });

  it("handles CRLF line endings without eating carriage returns", () => {
    expect(normalizePromptBlockquoteBoundaries("> quoted\r\nreply\r\n")).toBe(
      "> quoted\r\n\nreply\r\n",
    );
  });
});
