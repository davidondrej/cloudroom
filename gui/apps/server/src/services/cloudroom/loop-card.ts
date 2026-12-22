import type { AppDeps } from "../../types.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { rangeStart } from "../system/skill-usage.js";
import { prompts, readPrompts } from "../system/usage-analytics.js";
import { cloudroom } from "./commands.js";
import { cornerMay, popupState, type CornerEntry } from "./popups.js";

// Rotating top-right Loops discovery card (docs/scopes/corner-cards.md):
// Shown to active signed-in users with 20+ manual messages and 2+ active days in the last 14 days,
// and fewer than 3 active recurring loops (Local + Cloud, ignoring one-time wake/CI timers).
// Rotates across 3 animated designs ("top1", "repeat", "orbit"; "orbit" is 0-loop only).
export const LOOP_CARD_VARIANTS = ["top1", "repeat", "orbit"] as const;
export type LoopCardVariant = (typeof LOOP_CARD_VARIANTS)[number];
export type LoopCardResult =
  | { show: false }
  | { show: true; variant: LoopCardVariant; activeLoops: number };

const WINDOW_DAYS = 14;
const MIN_MANUAL_MESSAGES = 20;
const MIN_ACTIVE_DAYS = 2;
const MAX_ACTIVE_LOOPS = 2;

type CloudLoop = { enabled?: boolean; cron?: string | null; run_at?: string | null };
type LocalOverview = {
  automations?: Array<{ automation?: { enabled?: boolean; trigger?: { triggerType?: string } } }>;
};

const isVariant = (value: string): value is LoopCardVariant =>
  (LOOP_CARD_VARIANTS as readonly string[]).includes(value);

/** Picks the card's design: reuses an open showing's variant across reloads/devices, else picks randomly
 *  from eligible designs while avoiding the most recently answered variant. */
export function pickLoopCardVariant(
  corner: readonly CornerEntry[],
  activeLoops: number,
  random: () => number = Math.random,
): LoopCardVariant {
  const mine = corner.filter((entry) => entry.card === "loop");
  const open = [...mine].reverse().find((entry) => entry.answer === null && isVariant(entry.key));
  if (open && isVariant(open.key)) return open.key;
  const pool: LoopCardVariant[] = activeLoops === 0 ? ["top1", "repeat", "orbit"] : ["top1", "repeat"];
  const last = [...mine].reverse().find((entry) => entry.answer !== null && isVariant(entry.key))?.key ?? null;
  const choices = last && pool.length > 1 ? pool.filter((variant) => variant !== last) : pool;
  const index = Math.min(choices.length - 1, Math.max(0, Math.floor(random() * choices.length)));
  return choices[index]!;
}

/** Manual user messages and distinct local active days over the last 14 days (Local + Cloud threads). */
function manualActivity14d(deps: AppDeps, now: number): { messages: number; activeDays: number } {
  const utcOffsetMinutes = -new Date(now).getTimezoneOffset();
  const range = {
    start: rangeStart({ now, days: WINDOW_DAYS, utcOffsetMinutes }),
    days: WINDOW_DAYS,
    offset: utcOffsetMinutes * 60_000,
  };
  const { daily } = prompts(readPrompts(deps.db, range), range);
  let messages = 0, activeDays = 0;
  for (const count of daily) {
    messages += count;
    if (count > 0) activeDays += 1;
  }
  return { messages, activeDays };
}

/** Active recurring Local loops from the built-in automations plugin, or null when the plugin is off. */
async function localActiveRecurringLoops(plugins: PluginService): Promise<number | null> {
  const plugin = plugins.list().find((item) => item.id === "automations" || item.source === "builtin:automations");
  const handler = plugin ? plugins.getRpcHandler(plugin.id, "automations_overview") : null;
  if (!plugin || handler?.outcome !== "found") return null;
  const result = await plugins.invokeRpcHandler(plugin.id, "automations_overview", handler.value, null, { kind: "client" });
  if (!result.ok) return null;
  const list = (result.result as LocalOverview | null)?.automations ?? [];
  return list.filter((entry) => entry.automation?.enabled === true && entry.automation.trigger?.triggerType !== "once").length;
}

/** Active recurring Cloud loops (ignoring one-time wake/CI timers). `cached`: a list up to 15 minutes old will do. */
async function cloudActiveRecurringLoops(deps: AppDeps, options?: { cached: boolean }): Promise<number | null> {
  const listed = await cloudroom(deps).sandboxes.automations({ action: "list" }, options).catch(() => null);
  if (!listed || typeof listed !== "object") return null;
  const rows = ((listed as { automations?: unknown }).automations ?? []) as CloudLoop[];
  return rows.filter((loop) => loop.enabled !== false && !(loop.run_at && !loop.cron)).length;
}

/** Whether the account has fewer than 3 active recurring loops right now, Local and Cloud. */
export async function hasRoomForLoop(deps: AppDeps, plugins: PluginService): Promise<boolean> {
  const [local, cloud] = await Promise.all([localActiveRecurringLoops(plugins), cloudActiveRecurringLoops(deps)]);
  return local !== null && cloud !== null && local + cloud <= MAX_ACTIVE_LOOPS;
}

export async function loopCard(deps: AppDeps, plugins: PluginService, now = Date.now()): Promise<LoopCardResult> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return { show: false };
  // Short-circuit on account corner rules and local checks before any Cloud loops read (db-load-budget).
  const state = await popupState(deps);
  if (!state) return { show: false };
  const open = [...state.corner].reverse().find((entry) => entry.card === "loop" && entry.answer === null && isVariant(entry.key));
  if (!cornerMay(state.corner, "loop", open?.key ?? "top1", now)) return { show: false };

  const localLoops = await localActiveRecurringLoops(plugins);
  if (localLoops === null || localLoops > MAX_ACTIVE_LOOPS) return { show: false };

  const { messages, activeDays } = manualActivity14d(deps, now);
  if (messages < MIN_MANUAL_MESSAGES || activeDays < MIN_ACTIVE_DAYS) return { show: false };

  const cloudLoops = await cloudActiveRecurringLoops(deps, { cached: true });
  if (cloudLoops === null) return { show: false };
  const activeLoops = localLoops + cloudLoops;
  if (activeLoops > MAX_ACTIVE_LOOPS) return { show: false };
  // Never show an already-open "Zero loops in orbit" card once the user has turned on a loop.
  if (open?.key === "orbit" && activeLoops > 0) return { show: false };

  return { show: true, variant: pickLoopCardVariant(state.corner, activeLoops), activeLoops };
}
