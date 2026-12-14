import { describe, expect, it } from "vitest";
import { normalizePromptBlockquoteBoundaries } from "./markdown-prompt-blockquote-boundaries";
import { indexPromptMentions } from "./markdown-prompt-mentions";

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
        normalizePromptBlockquoteBoundaries,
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
      indexPromptMentions(
        text,
        ranges,
        text,
        normalizePromptBlockquoteBoundaries,
      ),
    ).toEqual(
      new Map([
        [0, { resource, serializedText: token }],
        [start, { resource, serializedText: token }],
      ]),
    );
  });
});
