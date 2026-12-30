import type { PromptTextMention } from "@cloudroom/domain";
import { makeThread } from "@cloudroom/test-helpers/domain-fixtures";
import { describe, expect, it } from "vitest";
import {
  appendMessageContextToDraft,
  emptyPromptDraftState,
  parsePromptDraftStorage,
  prependPromptDraft,
  promptDraftToInput,
  promptInputToDraft,
  type PromptDraftState,
} from "../src/prompt/draft.js";
import { buildFreshThreadRequest } from "../src/prompt/fresh-thread-request.js";

const draftOf = (
  text: string,
  more: Partial<PromptDraftState> = {},
): PromptDraftState => ({
  ...emptyPromptDraftState(),
  text,
  ...more,
});

/** A mention covering `word`, wherever it first stands in the text. */
const mentionOf = (text: string, word: string): PromptTextMention => ({
  start: text.indexOf(word),
  end: text.indexOf(word) + word.length,
  resource: { kind: "project", projectId: "proj_1", label: word },
});

const wordsUnder = (text: string, mentions: readonly PromptTextMention[]) =>
  mentions.map(({ start, end }) => text.slice(start, end));

const sentText = (draft: PromptDraftState) => {
  const [first] = promptDraftToInput(draft);
  if (first?.type !== "text") throw new Error("expected a text part");
  return first;
};

it("hands off to a fresh thread without assuming the old context was full", () => {
  const thread = makeThread();
  const first = buildFreshThreadRequest({
    thread,
    providerId: thread.providerId,
    execution: {
      model: "gpt-5.5",
      reasoningLevel: "medium",
      permissionMode: "auto",
      serviceTier: undefined,
      supportsServiceTier: false,
      executionInputSources: {},
    },
  })?.input[0];
  if (first?.type !== "text") throw new Error("expected a text part");
  expect(first.text).not.toContain("context was getting full");
  expect(wordsUnder(first.text, first.mentions)).toEqual([
    `@thread:${thread.id}`,
  ]);
});

describe("sending a draft and editing it again", () => {
  const quoted = appendMessageContextToDraft(
    draftOf("About this:"),
    "deploy failed twice",
    7,
  );

  it("shows a short chip, sends the full quote, and gets the chip back", () => {
    const chip = "<context> [message #7 - 3 words] </context>";
    expect(quoted.text).toBe(`About this:\n${chip}\n`);
    const sent = sentText(quoted);
    expect(sent.text).toBe(
      'About this:\n<context message="#7">\ndeploy failed twice\n</context>',
    );
    const edited = promptInputToDraft([sent]);
    expect(edited.text).toBe(`About this:\n${chip}`);
    expect(edited.contexts).toEqual(quoted.contexts);
  });

  it("keeps mentions on their words, around and inside a quote", () => {
    const text =
      '@web first\n<context message="#2">\nask @api team\n</context>\nthen @ios';
    const mentions = ["@web", "@api", "@ios"].map((word) =>
      mentionOf(text, word),
    );
    const edited = promptInputToDraft([{ type: "text", text, mentions }]);
    expect(wordsUnder(edited.text, edited.mentions)).toEqual(["@web", "@ios"]);
    const [quote] = edited.contexts ?? [];
    expect(wordsUnder(quote?.text ?? "", quote?.mentions ?? [])).toEqual([
      "@api",
    ]);
    expect(promptDraftToInput(edited)).toEqual([
      { type: "text", text, mentions },
    ]);
  });

  it("swaps the /loop command for its prompt and moves later mentions along", () => {
    const text = "  /loop check @web ";
    const loop: PromptTextMention = {
      ...mentionOf(text, "/loop"),
      resource: {
        kind: "command",
        trigger: "/",
        name: "loop",
        source: "command",
        origin: "user",
        label: "loop",
        argumentHint: null,
      },
    };
    const sent = sentText(
      draftOf(text, { mentions: [loop, mentionOf(text, "@web")] }),
    );
    expect(sent.text).toBe("Create a new Cloudroom loop to check @web");
    expect(wordsUnder(sent.text, sent.mentions)).toEqual(["@web"]);
  });

  it("never shows agent-only text in the draft", () => {
    const edited = promptInputToDraft([
      { type: "text", text: "secret", mentions: [], visibility: "agent-only" },
      { type: "text", text: "hello", mentions: [] },
      { type: "localImage", path: "/tmp/shot.png" },
    ]);
    expect(edited.text).toBe("hello");
    expect(edited.attachments).toMatchObject([{ name: "shot.png" }]);
  });
});

describe("loading a saved draft", () => {
  it.each([
    null,
    "",
    "plain old text",
    "null",
    "[]",
    '{"text":5}',
    '{"text":"a","mentions":"b"}',
  ])("starts empty instead of throwing on %j", (saved) =>
    expect(parsePromptDraftStorage(saved)).toEqual(emptyPromptDraftState()),
  );

  it("drops only the broken entries", () => {
    const good = {
      type: "localImage",
      path: "a.png",
      name: "a.png",
      sizeBytes: 3,
    };
    const mention = mentionOf("hi @web", "@web");
    const saved = JSON.stringify({
      text: "hi @web",
      mentions: [mention, { start: "x" }],
      attachments: [null, good, { path: "b.png" }],
      contexts: [
        { label: "[a]", text: "kept", mentions: [7] },
        { label: "[b]" },
      ],
    });
    expect(parsePromptDraftStorage(saved)).toEqual({
      text: "hi @web",
      mentions: [mention],
      attachments: [good],
      contexts: [{ label: "[a]", text: "kept" }],
    });
  });
});

describe("a send that failed while the user kept typing", () => {
  it("goes above the new text, with every chip still on its own quote", () => {
    const failed = appendMessageContextToDraft(
      draftOf("first"),
      "old words",
      null,
    );
    const typed = appendMessageContextToDraft(draftOf(""), "new words", null);
    const text = `${typed.text}for @web`;
    const merged = prependPromptDraft(failed, {
      ...typed,
      text,
      mentions: [mentionOf(text, "@web")],
    });
    if (!merged) throw new Error("expected a merged draft");
    expect(wordsUnder(merged.text, merged.mentions)).toEqual(["@web"]);
    expect(sentText(merged).text).toBe(
      "first\n<context>\nold words\n</context>\n\n\n<context>\nnew words\n</context>\nfor @web",
    );
  });

  it("refuses when an open code fence would swallow the new text", () => {
    expect(
      prependPromptDraft(draftOf("```ts\nlet a"), draftOf("new")),
    ).toBeNull();
    expect(
      prependPromptDraft(draftOf("```\na\n```"), draftOf("new"))?.text,
    ).toBe("```\na\n```\n\nnew");
  });
});
