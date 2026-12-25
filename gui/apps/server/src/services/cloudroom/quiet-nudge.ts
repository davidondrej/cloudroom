import { getAppSettings, getThread } from "@cloudroom/db";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { rangeStart } from "../system/skill-usage.js";
import { byHand, readPrompts } from "../system/usage-analytics.js";
import { promptSuggestion } from "../threads/prompt-suggestion.js";
import { clip } from "../threads/thread-purpose.js";
import { cloudroom } from "./commands.js";
import { onPaidPlan } from "./gpu-offer.js";

// A paying customer who typed nothing here for a whole weekday gets one notification with their next step (ADR
// 20261224-133410, docs/scopes/emails.md#quiet-customers). The website decides who gets it and how often, and emails
// them if they stay away (web/lib/quiet-customers.ts). The push-notifications plugin shows it.
const ASK_AGAIN_MS = 6 * 3_600_000;
const DAYS_BACK = 10;
const FROM_HOUR = 9, TO_HOUR = 21;
const UNCENSORED = /uncensored|abliterat|obliterat|\bvenice\//iu;

/** `say` goes into the thread's chat input after a click. Null: nothing to type. */
export interface QuietNudge { title: string; body: string; threadId: string; say: string | null }

interface Waiting { thread: NonNullable<ReturnType<typeof getThread>>; uncensored: boolean }
const claimSchema = z.object({ ok: z.boolean(), wait_ms: z.number().positive() });
let askAt = 0;

const weekend = (day: Date) => day.getDay() === 0 || day.getDay() === 6;

/** Whether a whole weekday passed between that moment and today, in local time. */
export function weekdayPassed(since: number, now: number): boolean {
  const day = new Date(since), today = new Date(now).setHours(0, 0, 0, 0);
  day.setHours(0, 0, 0, 0);
  for (day.setDate(day.getDate() + 1); day.getTime() < today; day.setDate(day.getDate() + 1)) if (!weekend(day)) return true;
  return false;
}

/** The newest thread they typed in, or null while they're here or their agent still works. An Uncensored thread counts
 *  only when no other waits, and its title is never shown. */
function waitingThread(deps: AppDeps, now: number): Waiting | null {
  const utcOffsetMinutes = -new Date(now).getTimezoneOffset();
  const range = { start: rangeStart({ now, days: DAYS_BACK, utcOffsetMinutes }), days: DAYS_BACK, offset: utcOffsetMinutes * 60_000 };
  const typed = readPrompts(deps.db, range).filter(byHand).sort((a, b) => b.at - a.at);
  if (!typed[0] || !weekdayPassed(typed[0].at, now)) return null;
  const seen = new Set<string>();
  let hidden: Waiting | null = null;
  for (const { thread: id, model } of typed) {
    if (seen.has(id)) continue;
    seen.add(id);
    const thread = getThread(deps.db, id);
    if (!thread || thread.archivedAt || thread.deletedAt || thread.parentThreadId || thread.visibility !== "visible") continue;
    if (thread.status !== "idle" && thread.status !== "error") return null;
    if (!UNCENSORED.test(`${thread.providerId} ${model}`)) return { thread, uncensored: false };
    hidden ??= { thread, uncensored: true };
  }
  return hidden;
}

export async function quietNudge(deps: AppDeps, plugins: PluginService, now = Date.now()): Promise<QuietNudge | null> {
  const here = new Date(now);
  if (now < askAt || weekend(here) || here.getHours() < FROM_HOUR || here.getHours() >= TO_HOUR) return null;
  // Set before anything waits, so two windows never ask at once.
  askAt = now + ASK_AGAIN_MS;
  // With usage data off the website knows no active days, so it would refuse.
  const sharing = deps.config.telemetryAllowed !== false && getAppSettings(deps.db).telemetryEnabled;
  const found = sharing && (await onPaidPlan(deps)) ? waitingThread(deps, now) : null;
  if (!found) return null;
  const claim = claimSchema.parse(await cloudroom(deps).sandboxes.popups({ quiet: "claim" }));
  askAt = now + claim.wait_ms;
  if (!claim.ok) return null;
  const { thread, uncensored } = found, threadId = thread.id, name = clip(thread.title ?? thread.titleFallback ?? "", 60);
  if (uncensored || !name) return { title: "Your agent is waiting for you", body: "Pick up where you left off.", threadId, say: null };
  const say = thread.status === "error" ? "try again" : (await promptSuggestion(deps, threadId, undefined, plugins)) ?? "what's left to do here?";
  return { title: `“${name}” is waiting`, body: `Next step: ${say}`, threadId, say };
}

/** Saves the click on the account. */
export const quietNudgeOpened = (deps: AppDeps) => cloudroom(deps).sandboxes.popups({ quiet: "opened" });
