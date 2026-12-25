import { events, getThread, readSingleSetting, upsertSettingValue } from "@cloudroom/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { lastTurn, requestUserText } from "../threads/prompt-suggestion.js";
import { getLastThreadOutput } from "../threads/thread-data.js";
import { clipEnds } from "../threads/thread-purpose.js";
import { acceptThreadSendRequest } from "../threads/thread-send-request.js";
import { cloudroom, isCloudThread } from "./commands.js";
import { onPaidPlan } from "./gpu-offer.js";
import { binding } from "./store.js";

// "Do this every day at 9:00?" under a finished Cloud thread (docs/scopes/loops.md, "Finished jobs offer a loop"). The app
// asks each time the agent stops (LoopOffer.tsx). The free checks here stop most threads. The website's two models judge
// the rest, and the words live there too (web/lib/loop-offer.ts). Turn on asks the thread's own agent to make the loop.

const KEY = "loop_offer", DAY = 86_400_000;
const MAX_CHECKS = 3, MAX_KEPT = 100;

type CloudLoop = { enabled?: boolean; cron?: string | null; run_at?: string | null };
type LocalOverview = {
  automations?: Array<{ automation?: { enabled?: boolean; trigger?: { triggerType?: string } } }>;
};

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

/** Active recurring Cloud loops (ignoring one-time wake/CI timers). */
async function cloudActiveRecurringLoops(deps: AppDeps): Promise<number | null> {
  const listed = await cloudroom(deps).sandboxes.automations({ action: "list" }).catch(() => null);
  if (!listed || typeof listed !== "object") return null;
  const rows = ((listed as { automations?: unknown }).automations ?? []) as CloudLoop[];
  return rows.filter((loop) => loop.enabled !== false && !(loop.run_at && !loop.cron)).length;
}

/** Whether the account has fewer than 3 active recurring loops right now, Local and Cloud. */
async function hasRoomForLoop(deps: AppDeps, plugins: PluginService): Promise<boolean> {
  const [local, cloud] = await Promise.all([localActiveRecurringLoops(plugins), cloudActiveRecurringLoops(deps)]);
  return local !== null && cloud !== null && local + cloud <= 2;
}
/** A person started it in the app, on the phone or on the website. Loops and agents use other prefixes. */
const BY_HAND = /^(phone_|web_|[0-9a-f]{8}-[0-9a-f]{4}-)/;
const answerSchema = z.object({ offer: z.object({ say: z.string().min(1).max(200), tell: z.string().max(4_000) }).nullable(), again: z.boolean() });

type State = {
  /** The offer under one reply. A newer reply ends it. */
  open: { threadId: string; seq: number; say: string; tell: string } | null;
  /** No checks before then: a day after an offer, a week after ✕. */
  quietUntil: number;
  /** The last reply checked in each thread, newest first. MAX_CHECKS `times` is a final answer. */
  checked: { threadId: string; seq: number; times: number }[];
};
const read = ({ db }: AppDeps): State => ({ open: null, quietUntil: 0, checked: [], ...(readSingleSetting(db, KEY) as Partial<State> | undefined) });
const save = (deps: AppDeps, change: Partial<State>) => upsertSettingValue(deps.db, KEY, { ...read(deps), ...change }, Date.now());

export async function loopOffer(deps: AppDeps, plugins: PluginService, threadId: string): Promise<{ say: string } | null> {
  await check(deps, plugins, threadId).catch((error: unknown) => deps.logger.debug({ error, threadId }, "Loop offer check failed"));
  const { open } = read(deps);
  return open?.threadId === threadId && open.seq === lastTurn(deps.db, threadId)?.seq ? { say: open.say } : null;
}

async function check(deps: AppDeps, plugins: PluginService, threadId: string): Promise<void> {
  const { open, quietUntil, checked } = read(deps), turn = lastTurn(deps.db, threadId), seen = checked.find((item) => item.threadId === threadId);
  if (turn?.status !== "completed" || Date.now() < quietUntil || open?.threadId === threadId || seen?.seq === turn.seq || seen?.times === MAX_CHECKS) return;
  const job = jobOf(deps, threadId, turn.turnId);
  if (!job || !(await onPaidPlan(deps)) || !(await hasRoomForLoop(deps, plugins))) return;
  const { offer, again } = answerSchema.parse(await cloudroom(deps).sandboxes.loopOffer(job));
  // The user wrote again, or another thread got today's offer.
  if (getThread(deps.db, threadId)?.status !== "idle" || lastTurn(deps.db, threadId)?.seq !== turn.seq || Date.now() < read(deps).quietUntil) return;
  const now = { threadId, seq: turn.seq, times: again ? (seen?.times ?? 0) + 1 : MAX_CHECKS };
  save(deps, { checked: [now, ...read(deps).checked.filter((item) => item.threadId !== threadId)].slice(0, MAX_KEPT) });
  if (!offer) return;
  save(deps, { open: { threadId, seq: turn.seq, ...offer }, quietUntil: Date.now() + DAY });
  deps.telemetry.capture({ name: "loop_offer", properties: { action: "shown" } });
}

/** What the models read: the first message, the last 3, and both ends of the last reply. Null for a thread that never gets an offer. */
function jobOf({ db }: AppDeps, threadId: string, turnId: string | null) {
  const thread = getThread(db, threadId);
  // Uncensored chats never go to Google's model (docs/scopes/decision-models.md).
  if (!thread || !isCloudThread(thread) || thread.providerId === "uncensored" || thread.status !== "idle" || thread.archivedAt || thread.parentThreadId || thread.originKind || thread.originPluginId
    || thread.visibility !== "visible" || thread.createdAt < Date.now() - DAY || !BY_HAND.test(binding(db, threadId)?.startRequestId ?? "")) return null;
  const said = db.select({ data: events.data }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "client/turn/requested")))
    .orderBy(events.sequence).all().map(({ data }) => requestUserText(data, 2_000));
  const reply = getLastThreadOutput(db, threadId, turnId ?? undefined);
  // No first message: an agent or a script sent it.
  if (!said[0] || !reply) return null;
  const messages = said.filter((text) => text !== null).filter((_, index, all) => index === 0 || index >= all.length - 3);
  return { title: thread.title ?? thread.titleFallback ?? "", messages, reply: clipEnds(reply, 5_000) };
}

/** Turn on, or ✕. */
export async function answerLoopOffer(deps: AppDeps, threadId: string, action: "accepted" | "dismissed"): Promise<void> {
  const { open, quietUntil } = read(deps), thread = getThread(deps.db, threadId);
  if (!thread || open?.threadId !== threadId) throw new ApiError(409, "loop_offer", "This offer is no longer available.");
  // Gone in every window from the click on, and back if sending fails.
  save(deps, { open: null, quietUntil: action === "dismissed" ? Date.now() + 7 * DAY : quietUntil });
  if (action === "accepted") {
    const tell = `\n${open.tell.replace("{zone}", Intl.DateTimeFormat().resolvedOptions().timeZone)}`;
    await acceptThreadSendRequest(deps, {
      thread,
      payload: { input: [{ type: "text", text: open.say, mentions: [] }, { type: "text", text: tell, mentions: [], visibility: "agent-only" }], mode: "queue-if-active", fromComposer: true },
    }).catch((error: unknown) => { save(deps, { open }); throw error; });
  }
  deps.telemetry.capture({ name: "loop_offer", properties: { action } });
}
