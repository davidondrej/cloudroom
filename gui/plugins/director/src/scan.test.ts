import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { describe, expect, it } from "vitest";
import type { Lesson } from "./learn.js";
import {
  buildScanDigest,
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
      // The events API fills "unlabeled" into the user's own turns; a real system kind is skipped.
      turnEvent(10, "always run the tests first", { systemMessageKind: "unlabeled" }, 2_700),
      turnEvent(11, "child finished its work", { systemMessageKind: "child-completed" }, 2_800),
    ];
    const res = extractHumanMessages(events, { sinceAt: 1_000 });
    expect(res.maxSeq).toBe(11);
    expect(res.messages.map((m) => m.text)).toEqual([
      "keep replies short and plain",
      "never push without asking me",
      "always run the tests first",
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

describe("scan thread window", () => {
  /** A fake room: threads newest first, each with one turn, shaped like the real events API (which fills in
   *  `systemMessageKind: "unlabeled"`). Loop runs carry only the Loop prompt. */
  const fakeRoom = (
    threads: { id: string; text: string; originPluginId?: string; projectId?: string; archived?: boolean }[],
    reads: string[],
    lists: unknown[] = [],
    afterList?: (rows: { id: string; archived: boolean }[]) => void,
  ) => {
    const rows = threads.map((thread, i) => ({
      id: thread.id,
      projectId: thread.projectId ?? "p1",
      title: thread.id,
      titleFallback: null,
      visibility: "visible",
      parentThreadId: null,
      deletedAt: null,
      originPluginId: thread.originPluginId ?? null,
      archived: thread.archived ?? false,
      updatedAt: 10_000 - i,
    }));
    return {
      sdk: {
        projects: { list: async () => [{ id: "p1", name: "app" }, { id: "p2", name: "other" }] },
        threads: {
          list: async (args: { archived?: boolean; projectId?: string; limit: number; offset?: number }) => {
            lists.push(args);
            const { archived, projectId, limit, offset = 0 } = args;
            const page = rows
              .filter((row) => (archived === undefined || row.archived === archived) && (!projectId || row.projectId === projectId))
              .slice(offset, offset + limit);
            afterList?.(rows);
            return page;
          },
          events: {
            list: async ({ threadId }: { threadId: string }) => {
              reads.push(threadId);
              const text = threads.find(({ id }) => id === threadId)!.text;
              return [{ type: "client/turn/requested", data: { initiator: "user", senderThreadId: null, systemMessageKind: "unlabeled", input: [{ type: "text", text }] } }];
            },
          },
        },
      },
    } as unknown as RoomPluginApi;
  };
  const options = { projectIds: null, watchLoops: false, excludeThreadId: null };
  const loopRun = (i: number) => ({ id: `loop${i}`, text: `[Cloudroom automation "Fix my issues" due: a1]\n\nFix my issues` });
  const mine = (i: number) => ({ id: `mine${i}`, text: `Please fix the login bug number ${i}` });

  it("reads past untagged Cloud Loop runs to find the user's own threads", async () => {
    const reads: string[] = [];
    const threads = [...Array.from({ length: 45 }, (_, i) => loopRun(i)), ...Array.from({ length: 6 }, (_, i) => mine(i))];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(6);
  });

  it("pages past more than a page of tagged Loop runs, never reads them, and reads only as many as it needs", async () => {
    const reads: string[] = [];
    const threads = [
      ...Array.from({ length: 130 }, (_, i) => ({ ...loopRun(i), originPluginId: "automations" })),
      loopRun(999),
      ...Array.from({ length: 60 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(reads.filter((id) => id.startsWith("loop"))).toEqual(["loop999"]);
    expect(reads.length).toBe(41);
  });

  it("lists a chosen project by itself, so busy Loops in another project never use up its pages", async () => {
    const reads: string[] = [], lists: unknown[] = [];
    const threads = [
      ...Array.from({ length: 1_300 }, (_, i) => ({ ...loopRun(i), originPluginId: "automations", projectId: "p2" })),
      ...Array.from({ length: 40 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads, lists), { ...options, projectIds: ["p1", "p1"] });
    expect(digest?.scannedThreads).toBe(40);
    expect(reads.length).toBe(40);
    // One page each of p1's open and archived threads, once though p1 is chosen twice.
    expect(lists).toHaveLength(2);
  });

  it("never lets a flood of archived Loop runs hide open threads", async () => {
    const reads: string[] = [];
    const threads = [
      ...Array.from({ length: 1_300 }, (_, i) => ({ ...loopRun(i), originPluginId: "automations", archived: true })),
      ...Array.from({ length: 40 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(reads.length).toBe(40);
  });

  it("merges open and archived threads newest first", async () => {
    const reads: string[] = [];
    const threads = Array.from({ length: 50 }, (_, i) => ({ ...mine(i), archived: i % 2 === 1 }));
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(reads).toEqual(Array.from({ length: 40 }, (_, i) => `mine${i}`));
  });

  it("pages an older archived list only as far as the scan reaches it", async () => {
    const reads: string[] = [], lists: { archived?: boolean; offset?: number }[] = [];
    const threads = [
      ...Array.from({ length: 40 }, (_, i) => mine(i)),
      ...Array.from({ length: 1_200 }, (_, i) => ({ ...loopRun(i), originPluginId: "automations", archived: true })),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads, lists), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(lists.filter((args) => args.archived === true)).toHaveLength(1);
  });

  it("reads no history when fewer than 5 threads can be scanned", async () => {
    const reads: string[] = [];
    const digest = await buildScanDigest(fakeRoom(Array.from({ length: 4 }, (_, i) => mine(i)), reads), options);
    expect(digest).toBeNull();
    expect(reads).toEqual([]);
  });

  it("still finds a thread when a Loop run is archived between two page reads", async () => {
    const reads: string[] = [];
    const threads = [...Array.from({ length: 60 }, (_, i) => loopRun(i)), ...Array.from({ length: 5 }, (_, i) => mine(i))];
    let archivedOne = false;
    const archiveFirstLoop = (rows: { id: string; archived: boolean }[]) => {
      if (archivedOne) return;
      archivedOne = true;
      rows.find(({ id }) => id === "loop0")!.archived = true;
    };
    const digest = await buildScanDigest(fakeRoom(threads, reads, [], archiveFirstLoop), options);
    expect(digest?.scannedThreads).toBe(5);
  });
});
