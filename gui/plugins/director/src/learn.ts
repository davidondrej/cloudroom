import { z } from "zod";

/** Fallback goal before the website responds (ADR 20261202-131532). */
export const DEFAULT_GOAL = 30;
/** Counts at which the Director offers early graduation in chat (highest first). */
export const GRADUATE_MILESTONES = [20, 10] as const;
export type DirectorModeSetting = "learning" | "autonomous";

/** Effective autonomy: honors explicit `mode` when set; falls back to `autonomous || reviewed >= goal` for pre-mode configs (ADR 20261205-123329). */
export function isAutonomous(
  config: { learning?: boolean; autonomous?: boolean; mode?: DirectorModeSetting },
  learned: { reviewed: number; goal: number } | null,
): boolean {
  if (config.learning === false || learned === null) return true;
  if (config.mode !== undefined) return config.mode === "autonomous";
  return config.autonomous === true || learned.reviewed >= learned.goal;
}

/** Formats the learning meter: "12 of 30 learnings" while graduating in Learning mode, or uncapped "47 learnings" once autonomous or past 30. */
export function formatLearnings(
  config: { learning?: boolean; autonomous?: boolean; mode?: DirectorModeSetting },
  learned: { reviewed: number; goal: number; lessons: readonly unknown[] },
): string {
  const showProgress = !isAutonomous(config, learned) && learned.reviewed < learned.goal && learned.lessons.length < learned.goal;
  if (showProgress) return `${learned.reviewed} of ${learned.goal} learnings`;
  const count = learned.lessons.length;
  return `${count} learning${count === 1 ? "" : "s"}`;
}

/** One thing the user taught the Director: their exact words, kept apart from the Director's reading of them. */
export const lessonSchema = z.object({
  id: z.string(),
  at: z.string(),
  /** Where it applies. A project lesson names the project, so it fits the same project on another computer. */
  scope: z.enum(["general", "project", "thread"]),
  target: z.string().nullable(),
  words: z.string(),
  meaning: z.string(),
  /** Paused by the user: kept in the list, excluded from pings. */
  disabled: z.boolean().optional(),
});
export type Lesson = z.infer<typeof lessonSchema>;

/** What the website keeps per account, so the same teaching works on every computer and from the phone. */
export const learnedSchema = z.object({
  /** Turns the user approved or corrected. */
  reviewed: z.number().int().nonnegative(),
  /** How many of those needed no correction. */
  approved: z.number().int().nonnegative(),
  /** Turns until the Director acts on its own. The website sets it. */
  goal: z.number().int().positive(),
  lessons: z.array(lessonSchema),
});
export type Learned = z.infer<typeof learnedSchema>;

/** Fast deterministic base36 hash (FNV-1a 32-bit) for cache-friendly delta checks across desktop and Cloud cron. */
export function shortHash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const place = (l: Lesson) =>
  l.scope === "general" ? "always" : l.scope === "project" ? `project ${l.target}` : l.target ? `@thread:${l.target}` : "this thread";

const formatLesson = (l: Lesson) =>
  `[${l.id}] (${place(l)}) "${l.words}"${l.meaning && l.meaning !== l.words ? ` You took it as: ${l.meaning}` : ""}`;

const lessonHash = (l: Lesson) => shortHash(`${l.scope}\0${l.target ?? ""}\0${l.words}\0${l.meaning}`);

/** Map of active lesson IDs to short content hashes. */
export function lessonHashesOf(lessons: readonly Lesson[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lessons) {
    if (!l.disabled) out[l.id] = lessonHash(l);
  }
  return out;
}

/**
 * Cache-friendly lessons block (ADRs 20261205-092719, 20261205-123329):
 * - On turn 1 / post-compaction / periodic baseline (`prev === null`): sends all active lessons once, newest first.
 * - On later turns: sends only added (+), edited (~), or removed/paused (-) lessons by ID (empty string when unchanged).
 */
export function lessonsDelta(lessons: readonly Lesson[], prev: Readonly<Record<string, string>> | null): string {
  const active = lessons.filter((l) => !l.disabled);
  if (prev === null) {
    if (active.length === 0) return "";
    const shown = [...active].reverse();
    return `Lessons (precedents, not permission):\n${shown.map((l) => `- ${formatLesson(l)}`).join("\n")}`;
  }
  const current = lessonHashesOf(active);
  const lines: string[] = [];
  for (const l of active) {
    if (!(l.id in prev)) lines.push(`+ ${formatLesson(l)}`);
    else if (prev[l.id] !== current[l.id]) lines.push(`~ ${formatLesson(l)} (replaces earlier [${l.id}])`);
  }
  for (const id of Object.keys(prev)) {
    if (!(id in current)) lines.push(`- Remove [${id}] (no longer applies)`);
  }
  return lines.length === 0 ? "" : `Lesson updates:\n${lines.join("\n")}`;
}

/** Highest milestone (10 or 20) reached by `reviewed` if not yet offered, or null. */
export function nextMilestone(reviewed: number, goal: number, offered: readonly number[]): number | null {
  if (reviewed >= goal) return null;
  const highest = GRADUATE_MILESTONES.find((m) => reviewed >= m);
  return highest !== undefined && !offered.includes(highest) ? highest : null;
}

/** Appended to `room-cli director learn` stdout when crossing 10 or 20 learnings. */
export const milestoneHint = (reviewed: number, goal: number) =>
  `\nMilestone reached (${reviewed} of ${goal}). Ask the user if they want you to start acting on your own now, and include this exact line on its own line (not in backticks):\n::director-mode{at="${reviewed}"}`;

/** Sent when the user clicks Delegate on another thread (docs/scopes/director-discovery.md): very short, one message, and
 *  it acts right away whether or not it is still learning (David, 2026-12-06). */
export const delegateText = (threadId: string, title: string, { words, meaning }: Pick<Lesson, "words" | "meaning">) =>
  `Unblock @thread:${threadId} (${JSON.stringify(title)}) with one message. I delegated it to you, so act right away: no dry run and no proposal, even in learning mode. My rule: ${JSON.stringify(words)}${meaning && meaning !== words ? ` You took it as: ${JSON.stringify(meaning)}` : ""}`;
