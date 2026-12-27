import { describe, expect, it } from "vitest";
import type { TypeaheadTrigger } from "../src/prompt/commands.js";
import { findActiveTrigger } from "../src/prompt/mentions.js";

const TRIGGERS: TypeaheadTrigger[] = [
  { kind: "mention", char: "@" },
  { kind: "command", char: "/" },
];

/** What the menu searches for with the caret at the end of `text`. */
const typed = (text: string, empty = true) =>
  findActiveTrigger(
    {
      state: {
        selection: { empty, from: text.length },
        doc: { textBetween: (from, to) => text.slice(from, to) },
      },
    },
    TRIGGERS,
  );

describe("the @ and / menus", () => {
  it.each([
    ["/rev", "command", "rev", 0],
    ["run /plugin:deploy", "command", "plugin:deploy", 4],
    ["ask (@web", "mention", "web", 5],
    ["ask @my web app", "mention", "my web app", 4],
    ["line\n@", "mention", "", 5],
  ])("opens for %j", (text, kind, query, from) => {
    expect(typed(text)).toMatchObject({ kind, query, from, to: text.length });
  });

  it.each(["me@site", "and/or", "/plan now", "@web\nnext", "plain"])(
    "stays closed for %j",
    (text) => expect(typed(text)).toBeNull(),
  );

  it("stays closed while text is selected", () => {
    expect(typed("@web", false)).toBeNull();
  });

  it("works at the end of a long text, but not where the scan cuts a word in two", () => {
    expect(typed(`${"word ".repeat(2000)}@web`)).toMatchObject({
      query: "web",
      from: 10_000,
    });
    expect(typed(`mail@${"x".repeat(255)}`)).toBeNull();
  });
});
