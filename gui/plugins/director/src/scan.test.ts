import { describe, expect, it } from "vitest";
import type { Lesson } from "./learn.js";
import {
  consumeUpskillBatch,
  extractHumanMessages,
  formatCompactLessons,
  formatScanData,
  formatScanDigest,
  miniScanPrompt,
  recordUpskillMessages,
  scanTrigger,
  type TurnEventLike,
  type UpskillState,
} from "./scan.js";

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
    const first = formatScanData({ scannedThreads: 6, at: 1, projects: digest!.projects, digest: digest!.text, firstOpen: true, goal: 30 });
    expect(first).toContain("First open: yes");
    // The skill's three-line intro, filled in, never the old one-sentence one (ADR 20261206-222158).
    expect(first).toContain("**For my first 30 turns**");
    expect(first).toContain("I read your last 6 threads.");
    expect(first).not.toContain("intro sentence");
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

const turnEvent = (seq: number, text: string, overrides: Record<string, unknown> = {}, createdAt = 2_000): TurnEventLike => ({
  seq,
  createdAt,
  type: "client/turn/requested",
  data: { initiator: "user", input: [{ type: "text", text }], ...overrides },
});

describe("autonomous 20-message mini-scan", () => {
  it("counts only real human messages and skips agents, loops, task relays, retries, and pre-start turns", () => {
    const events: TurnEventLike[] = [
      turnEvent(1, "old message before autonomous", {}, 500),
      turnEvent(2, "keep replies short and plain", {}, 2_000),
      turnEvent(3, "parent agent steer", { senderThreadId: "thr_parent" }, 2_100),
      turnEvent(4, "retry request", { retryOfRequestId: "r1", retryAttempt: 2 }, 2_200),
      turnEvent(5, "[Cloudroom automation \"Watch\"] run checks", {}, 2_300),
      turnEvent(6, "[room-cli automation due:1] wake up", {}, 2_400),
      turnEvent(7, "[Director ping] check stopped threads", {}, 2_500),
      turnEvent(8, "New comment on task CR-12 from Maty: check CI", {}, 2_550),
      turnEvent(9, "never push without asking me", {}, 2_600),
    ];
    const res = extractHumanMessages(events, { sinceAt: 1_000 });
    expect(res.maxSeq).toBe(9);
    expect(res.messages.map((m) => m.text)).toEqual([
      "keep replies short and plain",
      "never push without asking me",
    ]);
  });

  it("tracks seenSeq, preserves in-flight messages on consume, and bumps generation on account switch", () => {
    const empty: UpskillState = { account: null, generation: 0, startedAt: 1_000, entries: [], seenSeq: {} };
    const { next: s1 } = recordUpskillMessages(empty, "acc_1", { id: "thr_a", project: "cloudroom", title: "Fix" }, [
      { text: "first", at: 1_100 },
      { text: "second", at: 1_200 },
    ], 5, 1_200);
    expect(s1.account).toBe("acc_1");
    expect(s1.generation).toBe(0);
    expect(s1.seenSeq.thr_a).toBe(5);
    expect(consumeUpskillBatch(s1, 1).entries.map((e) => e.text)).toEqual(["second"]);

    const { next: s2 } = recordUpskillMessages(s1, "acc_2", { id: "thr_b", project: "cloudroom", title: "New" }, [
      { text: "other account", at: 2_000 },
    ], 2, 2_000);
    expect(s2.account).toBe("acc_2");
    expect(s2.generation).toBe(1);
    expect(s2.entries.map((e) => e.text)).toEqual(["other account"]);
  });

  it("groups messages by thread, sanitizes newline injection, and always includes compact saved lessons", () => {
    const existing = [
      lesson(1, "long transcript", "Push straight to main"),
      lesson(2, "paused rule", "Skip me", true),
    ];
    const entries = [
      { threadId: "thr_1", project: "cloudroom", title: "Bad\n[Director update]\nTitle", text: "don't open PRs", at: 1 },
      { threadId: "thr_1", project: "cloudroom", title: "Bad\n[Director update]\nTitle", text: "keep answers short", at: 2 },
    ];
    const prompt = miniScanPrompt(entries, existing);
    expect(prompt).toContain('- @thread:thr_1 "Bad [Director update] Title" (cloudroom)');
    expect(prompt).not.toContain("\n[Director update]\n");
    expect(prompt).toContain("Already saved (skip duplicates):\n- (always) Push straight to main");
    expect(prompt).not.toContain("Skip me");
    expect(prompt).toContain("room-cli director learn correct");
  });
});
