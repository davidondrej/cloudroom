import { events, readSingleSetting, upsertSettingValue, type DbConnection } from "@cloudroom/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { ApiError } from "../../errors.js";
import { publicError } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import { binding } from "./store.js";

// "Out of memory | Click to double" on a killed command in a Cloud thread (docs/scopes/sandboxes.md, "Killed commands
// offer more memory"). Our server's memory guard kills it and leaves a line in the sandbox's kernel log (metal/src/guard.rs).
// Only that line, written while the command ran, makes an offer: printing "Killed" is not enough. The click is the
// approval (David, 2026-12-25), so it takes the user's own click (assertUserClick) and names the size and price shown.

const WEEK = 7 * 86_400_000, MAX_KEPT = 200;
/** The website refuses a click that showed another size or price (web/lib/credits.ts). */
const INCLUDED_GB = 8, MAX_GB = 32, CREDITS_PER_GB_HOUR = 75;
/** Exit code 137, or what shells and build tools say. It reads saved JSON, where "Killed" on a new line is "\nKilled". */
const KILLED = /(?<![\d.])137\b|Killed\b|SIGKILL/;
const COMMANDS: readonly (string | null)[] = ["commandExecution", "toolCall", "backgroundTask"];

/** The saved offers of one chip, this one or cpu-offer.ts: newest first, one per thread for good, none until `quietUntil`. */
export function savedOffers<Offer extends { threadId: string; open: boolean }>(key: string) {
  const read = (db: DbConnection): { quietUntil: number; offers: Offer[] } => ({ quietUntil: 0, offers: [], ...(readSingleSetting(db, key) as object | undefined) });
  const save = (db: DbConnection, state: ReturnType<typeof read>) => upsertSettingValue(db, key, state, Date.now());
  const find = (db: DbConnection, threadId: string) => read(db).offers.find((offer) => offer.threadId === threadId);
  const setOpen = (db: DbConnection, threadId: string, open: boolean) => {
    const state = read(db);
    save(db, { ...state, offers: state.offers.map((offer) => offer.threadId === threadId ? { ...offer, open } : offer) });
  };
  return {
    read, find, setOpen,
    add: (db: DbConnection, offer: Offer) => { const state = read(db); save(db, { ...state, offers: [offer, ...state.offers.filter((item) => item.threadId !== offer.threadId)].slice(0, MAX_KEPT) }); },
    /** The click, or ✕, which hides this chip everywhere for a week. `double`: what the website gives, as the chip showed it. */
    async answer(db: DbConnection, sandboxes: CloudRuntime["sandboxes"], threadId: string, action: "accepted" | "dismissed", double: (offer: Offer) => Record<string, number>): Promise<void> {
      const offer = find(db, threadId), sandbox = sandboxThread(binding(db, threadId)?.coreUrl ?? "");
      if (!offer?.open || !sandbox) throw new ApiError(409, key, "This offer is no longer available.");
      if (action === "dismissed") return save(db, { quietUntil: Date.now() + WEEK, offers: read(db).offers.map((item) => ({ ...item, open: false })) });
      // Gone in every window from the click on, and back if it fails.
      setOpen(db, threadId, false);
      await sandboxes.sandboxResize({ double: { thread: sandbox, ...double(offer) } })
        .catch((error: unknown) => { setOpen(db, threadId, true); throw new ApiError(409, key, publicError(error)); });
    },
  };
}

/** `sequence`: the event that ended the command. `gb`: what the click gives. */
const saved = savedOffers<{ threadId: string; itemId: string; sequence: number; gb: number; open: boolean }>("memory_offer");
const mayOffer = (db: DbConnection, threadId: string) => Date.now() >= saved.read(db).quietUntil && !saved.find(db, threadId);

/** The newest `ended` event may be a command our memory guard killed. If so, its thread gets the offer, once. */
export async function checkMemoryKill(rt: CloudRuntime, threadId: string, ended: "item/completed" | "item/backgroundTask/completed"): Promise<void> {
  const { db } = rt.host, sandbox = sandboxThread(binding(db, threadId)?.coreUrl ?? "");
  const end = db.select().from(events).where(and(eq(events.threadId, threadId), eq(events.type, ended))).orderBy(desc(events.sequence)).limit(1).get();
  if (!sandbox || rt.sandboxes.onVps(sandbox) || !end?.itemId || !COMMANDS.includes(end.itemKind) || !KILLED.test(end.data) || !mayOffer(db, threadId)) return;
  // A background command's start record is gone by now, but its end says how long it ran.
  const { usage } = (JSON.parse(end.data) as { item: { usage?: { durationMs: number } } }).item;
  const began = usage ? end.createdAt - usage.durationMs : db.select({ at: events.createdAt }).from(events)
    // Written out as in schema.ts, so SQLite uses the item's own index.
    .where(and(eq(events.threadId, threadId), eq(events.itemId, end.itemId), sql`${events.type} IN ('item/started', 'item/completed', 'item/backgroundTask/completed')`))
    .orderBy(events.sequence).limit(1).get()?.at ?? end.createdAt;
  if (rt.sandboxes.currentPlan() === null) await rt.sandboxes.forNewThreads();
  if ((rt.sandboxes.currentPlan() ?? "free") === "free") return;
  // Core and the kernel log share the sandbox's clock, but a log that just had no memory can be a little late. It throws
  // when nothing was killed or the sandbox sleeps.
  const found = await rt.runInCheckout(threadId, `sleep 2; sudo -n journalctl -qkt cloudroom -o cat --since @${Math.floor(began / 1_000)} --until @${Math.floor(end.createdAt / 1_000) + 3} -g '^out of memory, killed' | grep -q . && grep MemTotal /proc/meminfo`).catch(() => null);
  const now = Math.ceil(Number(/MemTotal:\s+(\d+)/.exec(String(found))?.[1]) / 1_048_576);
  if (!(now < MAX_GB) || !mayOffer(db, threadId)) return;
  saved.add(db, { threadId, itemId: end.itemId, sequence: end.sequence, gb: Math.min(now * 2, MAX_GB), open: true });
}

const priceOf = (gb: number) => (gb - INCLUDED_GB) * CREDITS_PER_GB_HOUR;
/** What the chip shows, and where, or null. */
export function memoryOffer(db: DbConnection, threadId: string) {
  const offer = saved.find(db, threadId);
  return offer?.open ? { itemId: offer.itemId, sequence: offer.sequence, gb: offer.gb, creditsPerHour: priceOf(offer.gb) } : null;
}

/** The sandbox was resized another way, the agent asked for it, or the user said no. */
export function closeMemoryOffer(db: DbConnection, threadId: string): void {
  if (saved.find(db, threadId)?.open) saved.setOpen(db, threadId, false);
}

export const answerMemoryOffer = (db: DbConnection, sandboxes: CloudRuntime["sandboxes"], threadId: string, action: "accepted" | "dismissed") =>
  saved.answer(db, sandboxes, threadId, action, ({ gb }) => ({ memory_gb: gb, credits_per_hour: priceOf(gb) }));
