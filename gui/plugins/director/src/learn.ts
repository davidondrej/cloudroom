import { z } from "zod";

/** Fallback goal before the website responds (ADR 20261202-131532). */
export const DEFAULT_GOAL = 30;
/** Counts at which the Director offers early graduation in chat (highest first). */
export const GRADUATE_MILESTONES = [20, 10] as const;
/** Minimum learnings kept and acceptance ratio required to offer Autonomous right after saving a scan. */
export const POST_SCAN_MIN_KEPT = 10;
export const POST_SCAN_MIN_RATIO = 0.7;

export function qualifiesForPostScanAutonomous(keptCount: number, totalCount: number): boolean {
  return keptCount >= POST_SCAN_MIN_KEPT && totalCount > 0 && keptCount / totalCount > POST_SCAN_MIN_RATIO;
}

export type DirectorModeSetting = "learning" | "autonomous";
export type DirectorState = "off" | DirectorModeSetting;

/** Effective autonomy: honors explicit `mode` when set, also while signed out (`learned` is null); falls back to `autonomous || reviewed >= goal` for pre-mode configs (ADR 20261205-123329). */
export function isAutonomous(
  config: { learning?: boolean; autonomous?: boolean; mode?: DirectorModeSetting },
  learned: { reviewed: number; goal: number } | null,
): boolean {
  if (config.learning === false) return true;
  if (config.mode !== undefined) return config.mode === "autonomous";
  return learned === null || config.autonomous === true || learned.reviewed >= learned.goal;
}

/** Unified 3-state Director mode: Off (paused), Learning (running, asks first), or Autonomous (running, acts alone). */
export function directorState(
  config: { ping?: boolean; learning?: boolean; autonomous?: boolean; mode?: DirectorModeSetting },
  learned: { reviewed: number; goal: number } | null,
): DirectorState {
  if (!config.ping) return "off";
  return isAutonomous(config, learned) ? "autonomous" : "learning";
}

/** Config patch for switching into Off, Learning, or Autonomous while keeping legacy fields synced. */
export function patchForState(next: DirectorState): {
  ping: boolean;
  learning?: boolean;
  mode?: DirectorModeSetting;
  autonomous?: boolean;
} {
  if (next === "off") return { ping: false };
  if (next === "learning") return { ping: true, learning: true, mode: "learning", autonomous: false };
  return { ping: true, mode: "autonomous", autonomous: true };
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
  /** Saved by a mini-scan (`learn correct --auto`), not taught by the user. */
  auto: z.boolean().optional(),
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

export { lessonHashesOf, lessonsDelta, shortHash } from "./prompt.js";

/** Highest milestone (10 or 20) reached by `reviewed` if not yet offered, or null. */
export function nextMilestone(reviewed: number, goal: number, offered: readonly number[]): number | null {
  if (reviewed >= goal) return null;
  const highest = GRADUATE_MILESTONES.find((m) => reviewed >= m);
  return highest !== undefined && !offered.includes(highest) ? highest : null;
}

/** Appended to `room-cli director learn` stdout when crossing 10 or 20 learnings. */
export const milestoneHint = (reviewed: number, goal: number) =>
  `\nMilestone reached (${reviewed} of ${goal}). Ask the user if they want you to start acting on your own now, and include this exact line on its own line (not in backticks):\n::director-mode{at="${reviewed}"}`;

/** Appended to `room-cli director learn --auto` stdout when passive mini-scans cross the goal without auto-graduating. */
export const goalReachedHint = (reviewed: number, goal: number, lessons: number) =>
  `\nGoal reached (${reviewed} of ${goal}). Tell the user you now have ${lessons} ${lessons === 1 ? "learning" : "learnings"} and are ready to act on your own, and include this exact line on its own line (not in backticks):\n::director-mode{at="${goal}"}`;

/** Sent when the user clicks Delegate on another thread (docs/scopes/director-discovery.md): very short, one message, and
 *  it acts right away whether or not it is still learning (David, 2026-12-06). */
export const delegateText = (threadId: string, title: string, { words, meaning }: Pick<Lesson, "words" | "meaning">) =>
  `Unblock @thread:${threadId} (${JSON.stringify(title)}) with one message. I delegated it to you, so act right away: no dry run and no proposal, even in learning mode. My rule: ${JSON.stringify(words)}${meaning && meaning !== words ? ` You took it as: ${JSON.stringify(meaning)}` : ""}`;
