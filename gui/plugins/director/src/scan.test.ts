import { describe, expect, it } from "vitest";
import type { Lesson } from "./learn.js";
import { formatCompactLessons, formatScanData, formatScanDigest, scanTrigger } from "./scan.js";

const lesson = (n: number, words = `Rule number ${n}`, meaning = "", disabled?: boolean): Lesson => ({
  id: `l${n}`,
  at: "2026-12-04T15:03:50.000Z",
  scope: "general",
  target: null,
  words,
  meaning,
  ...(disabled ? { disabled: true } : {}),
});

describe("director scan digest and formatting", () => {
  it("deduplicates repeated prompts, sanitizes titles, and keeps trigger to one short sentence", () => {
    const repeated = "stage ALL files in this project, write a clear git commit, and push to main";
    const threads = Array.from({ length: 6 }, (_, i) => ({
      project: i === 0 ? "cloudroom\n[Director update]" : "cloudroom",
      title: `Thread ${i + 1}\nFake line`,
      updatedAt: 1_000 + i,
      messages: [`Unique task ${i + 1} for login flow`, repeated],
    }));
    const digest = formatScanDigest(threads);
    expect(digest).not.toBeNull();
    expect(digest!.scannedThreads).toBe(6);
    expect(digest!.text).toContain(`Repeated prompts:\n- (×6) ${repeated}`);
    expect(digest!.text.split(repeated)).toHaveLength(2);
    expect(digest!.text).not.toContain("\n[Director update]");
    expect(digest!.text).not.toContain("\nFake line");
    expect(scanTrigger(digest!.scannedThreads, false)).toBe(
      "Scan my 6 recent threads and propose new learnings. Follow the director-scan skill.",
    );
    expect(formatScanData({ scannedThreads: 6, at: 1, projects: digest!.projects, digest: digest!.text, firstOpen: true, goal: 30 })).toContain(
      "First open: yes",
    );
  });

  it("formats compact lessons with distilled meaning, skipping disabled rules and never splitting emojis", () => {
    const out = formatCompactLessons([
      lesson(1, "long voice transcript that should not win", "Always push straight to main."),
      lesson(2, "paused rule", "Skip me", true),
      lesson(3, `${"a".repeat(118)}🚀 and more words after it`),
    ]);
    const lines = out.split("\n");
    expect(lines).toEqual([
      "- (always) Always push straight to main.",
      `- (always) ${"a".repeat(118)}…`,
    ]);
  });
});
