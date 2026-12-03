import { z } from "zod";

/** Fallback goal before the website responds (ADR 20261202-131532). */
export const DEFAULT_GOAL = 30;
/** Counts at which the Director offers early graduation in chat (highest first). */
export const GRADUATE_MILESTONES = [20, 10] as const;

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

/** The active lessons that may apply to these threads: general ones, their projects', and their own. Newest first, at most 20. */
export function lessonsFor(lessons: readonly Lesson[], threads: readonly { id: string; project: string }[]): Lesson[] {
  const fits = (lesson: Lesson) =>
    !lesson.disabled &&
    (lesson.scope === "general" ||
      threads.some((thread) => lesson.target === (lesson.scope === "project" ? thread.project : thread.id)));
  return lessons.filter(fits).slice(-20).reverse();
}

const place = (lesson: Lesson) =>
  lesson.scope === "general"
    ? "always"
    : lesson.scope === "project"
      ? `project ${lesson.target}`
      : lesson.target
        ? `@thread:${lesson.target}`
        : "this thread";

/** The part of a ping that carries the user's earlier corrections. */
export function lessonsText(lessons: readonly Lesson[]): string {
  if (lessons.length === 0) return "";
  const lines = lessons.map(
    (lesson) => `- (${place(lesson)}) "${lesson.words}"${lesson.meaning && lesson.meaning !== lesson.words ? ` You took it as: ${lesson.meaning}` : ""}`,
  );
  return `\n\nWhat I taught you earlier, in my exact words. These are precedents, not permission: check that each one still fits this case.\n${lines.join("\n")}`;
}

const CORRECT =
  '`room-cli director learn correct --thread <id> --scope thread|project|general --words "<my exact words>" --meaning "<what you take from them, in one sentence>"`. `--thread` is the thread it is about; leave it out only for a general rule that does not answer your proposal. Use the smallest scope that fits; when unsure, thread';

const ANSWERS = `When I answer:
- I approve: do it, then run \`room-cli director learn approve --thread <id>\` with the thread your proposal was about.
- I correct you: do what I said instead, then run ${CORRECT}.
- I say skip: run \`room-cli director learn skip --thread <id>\`.`;

/** Learning mode: the Director picks one focus thread, proposes, and waits for the user's answer. */
export const askFirst = (turn: number, goal: number) =>
  `\n\nLearning mode, turn ${turn} of ${goal}. Pick ONE thread from your focus list above (prefer a situation your lessons do not cover yet; avoid repeating threads you recently covered). Do not message, retry or change it yet. Reply here with @thread:<id>, what you saw, and the exact message you would send, or why you would leave it. Then stop and wait for my answer. If none need a proposal, run \`room-cli director learn skip\` and say so briefly.
${ANSWERS}`;

/** Added to the Director's instructions while it learns, so plain chat is the same dry run as a ping. */
export const LEARNING_MODE = `\n\nLearning mode is on until you graduate (at 30 turns, or earlier if the user switches you to autonomous mode — check \`room-cli director status\` if unsure). It is a dry run, in plain chat too: before you message, retry or change another thread, say what you would do and why, then stop and wait for my answer. Every answer teaches you something, so record it.
Aim for variety over easy approvals.
Pick threads your lessons do not cover yet.
Seek unfamiliar or borderline cases.
Make a real best guess on gray areas instead of defaulting to "leave it".
If the user asks you to stop dry runs or start acting on your own early, do not change settings yourself — reply briefly and include \`::director-mode{}\` on its own line (not in backticks) so they can confirm with one click.
${ANSWERS}`;

/** After learning mode (or early graduation) the Director acts alone, and still remembers corrections. */
export const KEEP_LEARNING = `\n\nAutonomous mode is on: act on your own without asking first (ignore any earlier learning-mode dry-run instructions). If I correct you here later, run ${CORRECT}.`;

/** Highest milestone (10 or 20) reached by `reviewed` if not yet offered, or null. */
export function nextMilestone(reviewed: number, goal: number, offered: readonly number[]): number | null {
  if (reviewed >= goal) return null;
  const highest = GRADUATE_MILESTONES.find((m) => reviewed >= m);
  return highest !== undefined && !offered.includes(highest) ? highest : null;
}

/** Appended to `room-cli director learn` stdout when crossing 10 or 20 learnings. */
export const milestoneHint = (reviewed: number, goal: number) =>
  `\nMilestone reached (${reviewed} of ${goal}). Ask the user if they want you to start acting on your own now, and include this exact line on its own line (not in backticks):\n::director-mode{at="${reviewed}"}`;
