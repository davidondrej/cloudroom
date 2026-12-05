import { describe, expect, it } from "vitest";
import type { Lesson } from "./learn.js";
import { scanPrompt } from "./scan.js";

const digest = {
  scannedThreads: 5,
  projects: ["cloudroom"],
  text: '[cloudroom] "Fix login"\n  1. fix the login bug',
};

const lesson = (n: number, words = `Rule number ${n}`): Lesson => ({
  id: `l${n}`,
  at: "2026-12-04T15:03:50.000Z",
  scope: "general",
  target: null,
  words,
  meaning: "",
});

const lessons = (count: number): Lesson[] =>
  Array.from({ length: count }, (_, i) => lesson(i + 1));

/** The lines under "Already saved (skip duplicates):". */
function savedLines(existingLessons: readonly Lesson[]): string[] {
  const prompt = scanPrompt(digest, {
    firstOpen: false,
    goal: 30,
    existingLessons,
  });
  const section = prompt.split("Already saved (skip duplicates):\n")[1];
  return section === undefined ? [] : section.split("\n\n")[0]!.split("\n");
}

describe("scanPrompt saved learnings", () => {
  it("lists every saved learning, not only the newest 20", () => {
    const lines = savedLines(lessons(30));
    expect(lines).toHaveLength(30);
    expect(lines[0]).toBe("- Rule number 1");
    expect(lines[29]).toBe("- Rule number 30");
  });

  it("keeps each learning to one short line so 100 long ones still fit", () => {
    const long = `Always   run the full\ntest suite ${"and then some more ".repeat(60)}`;
    const lines = savedLines(
      Array.from({ length: 100 }, (_, i) => lesson(i + 1, long)),
    );
    expect(lines).toHaveLength(100);
    expect(
      lines[0]!.startsWith("- Always run the full test suite and then"),
    ).toBe(true);
    expect(lines[0]!.endsWith("…")).toBe(true);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(82);
    expect(lines.join("\n").length).toBeLessThan(9_000);
  });

  it("never cuts an emoji in half, which Cloud would reject", () => {
    const [line] = savedLines([
      lesson(1, `${"a".repeat(78)}🚀 and more words after it`),
    ]);
    expect(line).toBe(`- ${"a".repeat(78)}…`);
  });
});
