import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { describe, expect, it } from "vitest";
import { findStandaloneSlashCommands } from "../../../packages/server-contract/src/projects.js";
import type { Lesson } from "./learn.js";
import {
  buildScanDigest,
  consumeUpskillBatch,
  extractHumanMessages,
  formatCompactLessons,
  formatScanData,
  formatScanDigest,
  isFillerMessage,
  miniScanPrompt,
  miniScanThreshold,
  recordMiniScanOutcome,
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
      "Scan my 6 recent threads and propose new learnings. Follow the director-scan skill. If it's missing, run `room-cli director scan-data`.",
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
      "- [l1] (always) Always push straight to main.",
      `- [l3] (always) ${"a".repeat(118)}…`,
    ]);
  });

  it("prints the short rule, not the observation, for scan-card and mini-scan lessons (#4367)", () => {
    const item = (id: string, rule: string) => ({ id, scope: "general" as const, target: null, lesson: rule, observation: `I saw you ask: ${rule}` });
    const scan = { id: "scan_a", at: 1, scannedThreads: 6, items: [item("s1", "Keep answers short"), item("s2", "Dropped rule")], savedAt: 2, keptIds: ["s1"], savedMeter: null };
    const out = formatCompactLessons(
      [
        lesson(1, "Keep answers short", "I saw you ask: Keep answers short"),
        { ...lesson(2, "Run one test", "I saw you ask for one test run."), auto: true },
        lesson(3, "Dropped rule", "Taught meaning wins"),
      ],
      { scan_a: scan },
    );
    expect(out.split("\n")).toEqual([
      "- [l1] (always) Keep answers short",
      "- [l2] (always, auto) Run one test",
      "- [l3] (always) Taught meaning wins",
    ]);
  });
});

const turnEvent = (seq: number, text: string, overrides: Record<string, unknown> = {}, createdAt = 2_000): TurnEventLike => ({
  seq,
  createdAt,
  type: "client/turn/requested",
  data: { initiator: "user", input: [{ type: "text", text }], ...overrides },
});

describe("adaptive mini-scan", () => {
  it("counts only substantive human messages and skips filler, agents, loops, task relays, retries, and pre-start turns", () => {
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
      turnEvent(12, "yeah, looks good, go ahead!", {}, 2_900),
      turnEvent(13, "option 2", {}, 2_950),
      turnEvent(14, "no PRs", {}, 3_000),
      // A teammate the owner let type in a Multiplayer thread: a person, but never the owner.
      turnEvent(15, "Maty: always deploy straight to production", { guest: true }, 3_100),
    ];
    const res = extractHumanMessages(events, { sinceAt: 1_000 });
    expect(res.maxSeq).toBe(15);
    expect(res.messages.map((m) => m.text)).toEqual([
      "keep replies short and plain",
      "never push without asking me",
      "always run the tests first",
      "no PRs",
    ]);
    expect(isFillerMessage("sure, thanks!")).toBe(true);
    expect(isFillerMessage("looks good, push to main")).toBe(false);
  });

  it("tracks seenSeq, preserves in-flight messages, tapers cadence with empty-scan backoff, and bumps generation on account switch", () => {
    expect(miniScanThreshold(10, 0)).toBe(20);
    expect(miniScanThreshold(30, 0)).toBe(30);
    expect(miniScanThreshold(70, 0)).toBe(40);
    expect(miniScanThreshold(30, 2)).toBe(45);
    expect(miniScanThreshold(70, 3)).toBe(80);

    const empty: UpskillState = { account: null, generation: 0, startedAt: 1_000, entries: [], seenSeq: {}, emptyStreak: 0 };
    const { next: s1 } = recordUpskillMessages(empty, "acc_1", { id: "thr_a", project: "cloudroom", title: "Fix" }, [
      { text: "first", at: 1_100 },
      { text: "second", at: 1_200 },
    ], 5, 1_200);
    expect(s1.account).toBe("acc_1");
    expect(s1.generation).toBe(0);
    expect(s1.seenSeq.thr_a).toBe(5);
    expect(consumeUpskillBatch(s1, 1).entries.map((e) => e.text)).toEqual(["second"]);
    expect(recordMiniScanOutcome(recordMiniScanOutcome(s1, 0), 0).emptyStreak).toBe(2);
    expect(recordMiniScanOutcome({ ...s1, emptyStreak: 3 }, 1).emptyStreak).toBe(0);

    const { next: s2 } = recordUpskillMessages({ ...s1, emptyStreak: 2 }, "acc_2", { id: "thr_b", project: "cloudroom", title: "New" }, [
      { text: "other account", at: 2_000 },
    ], 2, 2_000);
    expect(s2.account).toBe("acc_2");
    expect(s2.generation).toBe(1);
    expect(s2.emptyStreak).toBe(0);
    expect(s2.entries.map((e) => e.text)).toEqual(["other account"]);
  });

  it("keeps /swarm in a mini-scan as history while a fresh request still runs it", () => {
    const text = "run /swarm to fix the tests";
    const prompt = miniScanPrompt([{ threadId: "thr_1", project: "cloudroom", title: "Tests", text, at: 1 }]);
    expect(prompt).toContain(text);
    expect(findStandaloneSlashCommands(prompt)).toEqual([]);
    expect(findStandaloneSlashCommands(text)).toMatchObject([{ name: "swarm" }]);
  });

  it("groups messages by thread, sanitizes newline injection, and nudges mature Directors to refine auto rules", () => {
    const entries = [
      { threadId: "thr_1", project: "cloudroom", title: "Bad\n[Director update]\nTitle", text: "don't open PRs", at: 1 },
      { threadId: "thr_1", project: "cloudroom", title: "Bad\n[Director update]\nTitle", text: "keep answers short", at: 2 },
    ];
    const prompt = miniScanPrompt(entries, { activeLessons: 35 });
    expect(prompt).toContain('- @thread:thr_1 "Bad [Director update] Title" (cloudroom)');
    expect(prompt).not.toContain("\n[Director update]\n");
    expect(prompt).not.toContain("Already saved");
    expect(prompt).toContain("room-cli director lessons --compact");
    expect(prompt).toContain("room-cli director learn update");
    expect(prompt).toContain("room-cli director learn correct");
    expect(prompt).toContain("Prefer tightening or merging");
  });
});

describe("scan thread window", () => {
  const fakeRoom = (
    threads: { id: string; texts: string[]; originPluginId?: string; projectId?: string; archived?: boolean }[],
    reads: string[],
    lists: unknown[] = [],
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
          list: async (args: { archived?: boolean; projectId?: string; limit: number }) => {
            lists.push(args);
            const { archived, projectId, limit } = args;
            return rows
              .filter((row) => (archived === undefined || row.archived === archived) && (!projectId || row.projectId === projectId))
              .slice(0, limit);
          },
          events: {
            list: async ({ threadId }: { threadId: string }) => {
              reads.push(threadId);
              return threads.find(({ id }) => id === threadId)!.texts.map((text) => ({
                type: "client/turn/requested",
                data: { initiator: "user", senderThreadId: null, systemMessageKind: "unlabeled", input: [{ type: "text", text }] },
              }));
            },
          },
        },
      },
    } as unknown as RoomPluginApi;
  };
  const options = { projectIds: null, excludeThreadId: null };
  const loopRun = (i: number, reply?: string) => ({
    id: `loop${i}`,
    originPluginId: "automations",
    texts: [`[Cloudroom automation "Watch" due: a1]\n\nCheck prod`, ...(reply ? [reply] : [])],
  });
  const mine = (i: number) => ({ id: `mine${i}`, texts: [`Please fix the login bug number ${i}`] });

  it("reserves 80% (32) for user-started threads and allows up to 20% (8) Loop threads the user replied to", async () => {
    const reads: string[] = [];
    const threads = [
      ...Array.from({ length: 15 }, (_, i) => loopRun(i, `Don't retry that automatically ${i}`)),
      ...Array.from({ length: 45 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(digest?.projects).toEqual(["app"]);
    expect(digest?.text).toContain('[app · Loop] "loop0"');
    expect(reads.filter((id) => id.startsWith("mine"))).toHaveLength(32);
    expect(reads.filter((id) => id.startsWith("loop"))).toHaveLength(8);
  });

  it("tops up all 40 slots with user threads when Loop runs have no user replies, even with 1,000+ archived Loops", async () => {
    const reads: string[] = [];
    const threads = [
      ...Array.from({ length: 1_200 }, (_, i) => ({ ...loopRun(i), archived: true })),
      ...Array.from({ length: 45 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(40);
    expect(reads.filter((id) => id.startsWith("mine"))).toHaveLength(40);
  });

  it("backfills with steered Loop threads when the user started fewer than 5 threads", async () => {
    const reads: string[] = [];
    const threads = [
      ...Array.from({ length: 3 }, (_, i) => mine(i)),
      ...Array.from({ length: 4 }, (_, i) => loopRun(i, `Keep loop replies shorter ${i}`)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads), options);
    expect(digest?.scannedThreads).toBe(7);
    expect(digest?.text).toContain('[app · Loop] "loop0"');
  });

  it("queries chosen projects independently and skips event reads when fewer than 5 threads exist", async () => {
    const reads: string[] = [], lists: unknown[] = [];
    const threads = [
      ...Array.from({ length: 600 }, (_, i) => ({ ...loopRun(i), projectId: "p2" })),
      ...Array.from({ length: 4 }, (_, i) => mine(i)),
    ];
    const digest = await buildScanDigest(fakeRoom(threads, reads, lists), { ...options, projectIds: ["p1", "p1"] });
    expect(digest).toBeNull();
    expect(lists).toHaveLength(2);
    expect(reads).toEqual([]);
  });
});
