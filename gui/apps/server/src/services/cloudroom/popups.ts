import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, isNotNull, isNull, ne, notInArray } from "drizzle-orm";
import { getInstalledPlugin, getPluginKvValue, getPluginSafeMode, threads } from "@cloudroom/db";
import { DIRECTOR_PLUGIN_ID, PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { noteKnowsRoomCli } from "../system/agent-starts.js";
import { firstAgentThreadId } from "../system/first-agent.js";
import { POPUPS, type CornerAnswer, type CornerCard, type Popup, type PopupDetail } from "../system/telemetry.js";
import { callEnglishQualified } from "./call-english.js";
import { cloudroom, importedThreadIds } from "./commands.js";
import { releaseNotesDue, releasesSchema, type Releases } from "./release-notes.js";
import { promptCount } from "./star-prompt.js";
import { timeInApp } from "./time-in-app.js";

const STAR_ANSWERS = ["starred", "opened", "dismissed", "already", "closed"] as const;
type StarAnswer = (typeof STAR_ANSWERS)[number];
export type StarSurface = "popup" | "card";
export type StarAsk = { surface: StarSurface; at: number; answer: StarAnswer | null };
/** One showing of a card at the top right: when it started, and what the user did with it. */
export type CornerEntry = { card: string; key: string; at: number; answer: string | null; answeredAt: number | null };
/** Server-decided 1-click Loops pop-up offer (ADR 20261201-134030), or null when ineligible / in skip cooldown. */
export type PlanLoopsOffer = { mode: "new-paid" | "existing-paid" | "free"; day: number; zeroOnly?: boolean };
/** `cards`: when each budgeted card above the chat input showed (the star card and the Cloud cards).
 *  `corner`: the account's last 12 showings of the cards at the top right, oldest first. */
/** The account's first hard Uncensored strike that it has not confirmed yet: the banner's text (docs/scopes/uncensored.md). */
export type Strike = { at: number; label: string; detail: string; step?: string };
export type LocalHandoff = { at: number; threadId: string | null; kind: "uncensored" | "firewall"; reason: string };
/** A warning a teammate wrote by hand: what the user sent, and why it isn't allowed (docs/scopes/banning-policy.md). */
export type ManualWarning = { id: string; at: number; items: { message: string; reason: string }[] };
export type PopupState = { closed: Popup[]; shownAt: number | null; credits: boolean; checklistHides: number; starAsks: StarAsk[]; cards: number[]; corner: CornerEntry[]; planLoops: PlanLoopsOffer | null; strike: Strike | null; softStrike: Strike | null; localHandoff: LocalHandoff | null; manualWarning?: ManualWarning | null; directorTrial?: boolean; halfOff?: boolean; releases?: Releases };
const DAY = 86_400_000;
// One weekly budget for the cards above the chat input, per account (ADR 20261111-222457). The database enforces it too.
const CARD_BUDGET = 3;
const BUDGETED: readonly Popup[] = ["star_card", "cloud_card"];
// The cards at the top right (ADR 20261115-004019, docs/scopes/corner-cards.md). The website holds the same rules and
// the database enforces them. `quiet`: never shows in the QUIET_DAYS after any corner card was answered.
// `everyDays`: may come back that long after its last showing. Without it, a card shows once per key.
// `afterOpenDays`: after the first `opened` answer, allow one more showing that many days later, then stop forever
// (even if that second showing is closed). Only this server checks it, against the account's last 12 showings: the
// website and the database don't know the rule (ADR 20261126-170245, docs/scopes/corner-cards.md).
// The call ticket comes back 3 days after it was closed or clicked, while the website still says the account is owed one.
// `afterOpenWaitDays`: after an `opened` answer, wait that many days before showing again.
// `maxCloses`: stop showing once the user has closed this card that many times (distinct days).
// `build` is the note on the chat input: once per round, its key (docs/scopes/build-next.md). `sites` is a card there
// too: it offers the Sites & files plugin once (docs/scopes/hosting-offering.md#sites--files).
// `friend` is the invite ticket above the sidebar's credits (docs/scopes/invites.md). The website shows it twice at most.
// `apart`: the Partner card and the invite ticket both ask to bring people, so one waits APART_DAYS after the other. Not
// longer: the Partner card is back after 14 days, and the ticket would never get a turn.
// `page` is the bubble at the first page the agent makes, once (docs/scopes/hosting-offering.md#a-page-the-agent-made).
// `gift` says free credits landed. The website opens its showing when it adds them, and it stays until closed.
// `checkout` is "Finish getting Super", once per plan. The website opens its showing with its first email about it.
// `rating` is the pill above the chat input that asks for stars, once (docs/scopes/marketing.md#rating-pill-david-2026-12-26).
const CORNER_RULES: Record<CornerCard, { quiet?: true; everyDays?: number; afterOpenDays?: number; afterOpenWaitDays?: number; maxCloses?: number; apart?: CornerCard }> = {
  invite: {},
  gift: {},
  checkout: {},
  call: { everyDays: 3 },
  checklist: {},
  wrapped: {},
  talk: {},
  loop: { everyDays: 10, afterOpenWaitDays: 14, maxCloses: 4 },
  scan: { quiet: true, everyDays: 45 },
  partner: { everyDays: 14, afterOpenDays: 30, apart: "friend" },
  build: {},
  sites: {},
  friend: { everyDays: 14, apart: "partner" },
  page: {},
  rating: {},
};
const QUIET_DAYS = 3;
const APART_DAYS = 7;
const CORNER_KEPT = 12;
const RECHECK_MS = 10 * 60_000;
// A `fresh` read skips that memory, at most this often: the app asks once after an Uncensored turn ends.
const FRESH_MS = 30_000;
const MAX_STAR_CARDS = 3;
const STAR_CARD_EVERY_MS = 3 * DAY;
const FINAL: ReadonlySet<StarAnswer | null> = new Set(["starred", "opened", "already", "closed"]);
const asksSchema = z.array(z.object({ surface: z.enum(["popup", "card"]), at: z.string(), answer: z.enum(STAR_ANSWERS).nullable() })).catch([]);
const cardsSchema = z.array(z.string()).catch([]);
const cornerSchema = z.array(z.object({ card: z.string(), key: z.string(), at: z.string(), answer: z.string().nullable().catch(null), answered_at: z.string().nullable().catch(null) })).catch([]);
const planLoopsSchema = z.object({ mode: z.enum(["new-paid", "existing-paid", "free"]), day: z.number().int().min(1), zeroOnly: z.boolean().optional() }).nullable().catch(null);
const strikeSchema = z.object({ at: z.string(), label: z.string().max(80), detail: z.string().max(300), step: z.string().max(20).optional() }).nullable().catch(null);
const localHandoffSchema = z.object({ at: z.string(), threadId: z.string().max(80).nullable(), kind: z.enum(["uncensored", "firewall"]), reason: z.string().max(60) }).nullable().catch(null);
// Looser than the website's own limits, so it can change them without an app release.
const manualWarningSchema = z.object({ id: z.string().max(80), at: z.string(), items: z.array(z.object({ message: z.string().max(1000), reason: z.string().max(300) })).min(1).max(10) }).nullable().catch(null).default(null);
const stateSchema = z.object({ closed: z.array(z.string()), shown_at: z.string().nullable(), credits: z.boolean(), checklist_hides: z.number().int().catch(0), star_asks: asksSchema, cards: cardsSchema, corner: cornerSchema, plan_loops: planLoopsSchema, strike: strikeSchema, soft_strike: strikeSchema, local_handoff: localHandoffSchema, manual_warning: manualWarningSchema, director_trial: z.boolean().catch(false).default(false), half_off: z.boolean().catch(false).default(false), release_notes: releasesSchema });
const savedSchema = z.object({ closed: z.record(z.string(), z.string()).catch({}), shown_at: z.string().nullable().catch(null), star_asks: asksSchema, cards: cardsSchema, corner: cornerSchema })
  .catch({ closed: {}, shown_at: null, star_asks: [], cards: [], corner: [] });
const localFile = (deps: AppDeps) => join(deps.config.dataDir, "cloudroom-popups.json");
const EARLY_FREE_PROMPTS = 5;
const EARLY_FREE_OPEN_DAYS = 2;
let cache: { key: string; at: number; value: PopupState; freeReady: boolean } | null = null;
let earlyReload: { key: string; promise: Promise<PopupState | null> } | null = null;

const toState = (value: z.infer<typeof stateSchema>): PopupState => ({
  closed: POPUPS.filter((popup) => value.closed.includes(popup)),
  shownAt: value.shown_at ? Date.parse(value.shown_at) : null,
  credits: value.credits,
  checklistHides: value.checklist_hides,
  starAsks: value.star_asks.map((ask) => ({ ...ask, at: Date.parse(ask.at) })),
  cards: value.cards.map((at) => Date.parse(at)),
  corner: value.corner.map((entry) => ({ card: entry.card, key: entry.key, at: Date.parse(entry.at), answer: entry.answer, answeredAt: entry.answered_at ? Date.parse(entry.answered_at) : null })),
  planLoops: value.plan_loops ?? null,
  strike: value.strike ? { ...value.strike, at: Date.parse(value.strike.at) } : null,
  softStrike: value.soft_strike ? { ...value.soft_strike, at: Date.parse(value.soft_strike.at) } : null,
  localHandoff: value.local_handoff ? { ...value.local_handoff, at: Date.parse(value.local_handoff.at) } : null,
  manualWarning: value.manual_warning ? { ...value.manual_warning, at: Date.parse(value.manual_warning.at) } : null,
  directorTrial: value.director_trial,
  halfOff: value.half_off,
  releases: value.release_notes,
});
const readLocal = async (deps: AppDeps) => savedSchema.parse(await readFile(localFile(deps), "utf8").then(JSON.parse, () => ({})));
const localState = (saved: z.infer<typeof savedSchema>) =>
  toState({ closed: Object.keys(saved.closed), shown_at: saved.shown_at, credits: false, checklist_hides: 0, star_asks: saved.star_asks, cards: saved.cards, corner: saved.corner, plan_loops: null, strike: null, soft_strike: null, local_handoff: null, manual_warning: null, director_trial: false, half_off: false, release_notes: [] });
const starSurface = (popup: Popup): StarSurface | null => popup === "star" ? "popup" : popup === "star_card" ? "card" : null;

export const starDone = (state: PopupState) => state.starAsks.some((ask) => FINAL.has(ask.answer));

/** How many more cards above the chat input this account may see this week. */
export const cardsLeft = (state: PopupState, now = Date.now()) => Math.max(0, CARD_BUDGET - state.cards.filter((at) => now - at < 7 * DAY).length);

export function canAskStar(state: PopupState, surface: StarSurface, now = Date.now()): boolean {
  const asks = state.starAsks;
  if (starDone(state) || asks.some((ask) => now - ask.at < DAY)) return false;
  if (surface === "popup") {
    return !state.closed.includes("star") && !asks.some((ask) => ask.surface === "popup") && (state.shownAt === null || now - state.shownAt >= DAY);
  }
  const cards = asks.filter((ask) => ask.surface === "card");
  return cardsLeft(state, now) > 0 && cards.length < MAX_STAR_CARDS && cards.every((ask) => now - ask.at >= STAR_CARD_EVERY_MS);
}

export function nextStarAsk(state: PopupState, due: { card: boolean; popup: boolean }, now = Date.now()): StarSurface | null {
  if (due.popup && canAskStar(state, "popup", now)) return "popup";
  return due.card && canAskStar(state, "card", now) ? "card" : null;
}

/** Whether a card at the top right may show now. A `quiet` card never shows in the quiet days after any answer.
 *  A showing that is still open may show. An `afterOpenDays` card shows once more that many days after its first
 *  `opened` answer, then stops once that showing is answered. Otherwise a new showing must pass `everyDays` (or once per key). */
export function cornerMay(log: CornerEntry[], card: CornerCard, key: string, now = Date.now()): boolean {
  const { quiet, everyDays, afterOpenDays, afterOpenWaitDays, maxCloses, apart } = CORNER_RULES[card];
  if (quiet && log.some((entry) => entry.answeredAt !== null && now - entry.answeredAt < QUIET_DAYS * DAY)) return false;
  // An open Partner card is on screen until it's answered. An open ticket may be an old one that went away by itself.
  if (apart && log.some((entry) => entry.card === apart && ((apart === "partner" && entry.answer === null) || now - (entry.answeredAt ?? entry.at) < APART_DAYS * DAY))) return false;
  const mine = log.filter((entry) => entry.card === card), same = mine.filter((entry) => entry.key === key);
  if (same.some((entry) => entry.answer === null)) return true;
  if (maxCloses !== undefined) {
    // Count distinct closes (ignoring same-day duplicate closes from another device that had the same showing open).
    let closes = 0, lastCloseAt = -Infinity;
    for (const entry of mine) {
      if (entry.answer !== "closed") continue;
      const at = entry.answeredAt ?? entry.at;
      if (at - lastCloseAt >= DAY) { closes += 1; lastCloseAt = at; }
    }
    if (closes >= maxCloses) return false;
  }
  if (afterOpenWaitDays !== undefined && mine.some((entry) => entry.answer === "opened" && now - (entry.answeredAt ?? entry.at) < afterOpenWaitDays * DAY)) {
    return false;
  }
  if (afterOpenDays !== undefined) {
    const firstOpen = mine.findIndex((entry) => entry.answer === "opened");
    if (firstOpen >= 0) {
      const openedAt = mine[firstOpen]!.answeredAt ?? mine[firstOpen]!.at;
      // Ignore a same-day duplicate answer from another device that still had the same showing open.
      if (mine.slice(firstOpen + 1).some((entry) => entry.answer !== null && (entry.answeredAt ?? entry.at) - openedAt >= DAY)) return false;
      if (now - openedAt < afterOpenDays * DAY) return false;
    }
  }
  return everyDays === undefined ? same.length === 0 : !mine.some((entry) => now - (entry.answeredAt ?? entry.at) < everyDays * DAY);
}

/** The record after a show or an answer. An answer closes the open showing; with none open it is saved as its own entry. */
export function applyCornerEvent(log: CornerEntry[], card: CornerCard, key: string, event: "shown" | CornerAnswer, now: number): CornerEntry[] {
  const open = log.map((entry) => entry.card === card && entry.key === key && entry.answer === null).lastIndexOf(true);
  if (event === "shown") return open >= 0 ? log : [...log, { card, key, at: now, answer: null, answeredAt: null }].slice(-CORNER_KEPT);
  if (open >= 0) return log.map((entry, index) => index === open ? { ...entry, answer: event, answeredAt: now } : entry);
  return [...log, { card, key, at: now, answer: event, answeredAt: now }].slice(-CORNER_KEPT);
}

export function applyPopupEvent(state: PopupState, popup: Popup, event: "shown" | "closed", detail: PopupDetail | undefined, now: number): PopupState {
  const surface = starSurface(popup);
  if (event === "shown") {
    const starAsks = surface ? [...state.starAsks, { surface, at: now, answer: null }] : state.starAsks;
    return BUDGETED.includes(popup) ? { ...state, starAsks, cards: [...state.cards, now] } : { ...state, starAsks, shownAt: now };
  }
  if (popup === "cloud_card") return state;
  if (!surface) return { ...state, closed: [...new Set([...state.closed, popup])] };
  const answer: StarAnswer = detail === undefined ? "dismissed" : detail === "migrated" ? "closed" : detail;
  const open = state.starAsks.map((ask) => ask.surface === surface && ask.answer === null).lastIndexOf(true);
  const starAsks = open < 0 ? [...state.starAsks, { surface, at: now, answer }] : state.starAsks.map((ask, index) => index === open ? { ...ask, answer } : ask);
  const closed = surface === "popup" || FINAL.has(answer) ? [...new Set([...state.closed, "star" as const])] : state.closed;
  return { ...state, closed, starAsks };
}

async function hasFinishedRepoThread(deps: AppDeps): Promise<boolean> {
  const first = firstAgentThreadId(deps.db);
  const imported = await importedThreadIds(deps);
  return Boolean(
    deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(
        and(
          ne(threads.projectId, PERSONAL_PROJECT_ID),
          eq(threads.status, "idle"),
          isNotNull(threads.lastActivityAt),
          isNull(threads.parentThreadId),
          isNull(threads.originPluginId),
          isNull(threads.deletedAt),
          first ? ne(threads.id, first) : undefined,
          imported.length ? notInArray(threads.id, imported) : undefined,
        ),
      )
      .limit(1)
      .get(),
  );
}

/** Local traction check for early Free PlanLoops (Day 0/1, ADR 20261215-173300):
 *  ready after 5+ real prompts, 1+ finished non-Personal repo thread, or a Day-2+ app re-open. */
export async function freePlanLoopsReady(deps: AppDeps): Promise<boolean> {
  const [{ days }, sent] = await Promise.all([timeInApp(deps), promptCount(deps)]);
  if (Object.keys(days).length >= EARLY_FREE_OPEN_DAYS || sent >= EARLY_FREE_PROMPTS) return true;
  return hasFinishedRepoThread(deps);
}

/** The Director trial (docs/scopes/director.md#trial): true while the Director is off here and never ran on this
 *  computer. Its first start saves its own settings, so the trial can switch it on once and never back on. */
export function directorTrialOpen(deps: AppDeps): boolean {
  const plugin = getInstalledPlugin(deps.db, DIRECTOR_PLUGIN_ID);
  return plugin !== undefined && !plugin.enabled && getPluginKvValue(deps.db, DIRECTOR_PLUGIN_ID, "look") === undefined && !getPluginSafeMode(deps.db);
}

/** `releases`: the answer read earlier. It stays the same while the app runs, so it is asked only once. */
async function load(deps: AppDeps, signedIn: boolean, releases: Releases = []): Promise<PopupState | null> {
  if (signedIn) {
    const headers: Record<string, string> = { "x-cloudroom-plan-loops": "2", "x-cloudroom-half-off": "1" };
    if (directorTrialOpen(deps)) headers["x-cloudroom-director-trial"] = "1";
    if (!releases.length && await releaseNotesDue(deps)) headers["x-cloudroom-release-notes"] = "1";
    const parsed = stateSchema.safeParse(await cloudroom(deps).sandboxes.popups({}, headers).catch(() => null));
    return parsed.success ? { ...toState(parsed.data), ...(releases.length ? { releases } : {}) } : null;
  }
  return localState(await readLocal(deps));
}

const cacheKey = (deps: AppDeps, userId: string | null) => userId ? `${userId}:${cloudroom(deps).sandboxes.currentPlan() ?? ""}` : "local";

export async function popupState(deps: AppDeps, fresh = false): Promise<PopupState | null> {
  const account = await cloudroom(deps).sandboxes.account();
  const isFree = account !== null && cloudroom(deps).sandboxes.currentPlan() === "free";
  const key = cacheKey(deps, account?.userId ?? null);
  const cached = cache;
  if (!cached || cached.key !== key || Date.now() - cached.at > (fresh ? FRESH_MS : RECHECK_MS)) {
    const freeReady = (cached?.key === key && cached.freeReady) || (isFree ? await freePlanLoopsReady(deps) : true);
    const value = await load(deps, account !== null, cached?.key === key ? cached.value.releases : undefined);
    if (!value) return cached?.key === key ? cached.value : null;
    cache = { key, at: Date.now(), value, freeReady };
    return value;
  }
  if (earlyReload?.key === key) return (await earlyReload.promise) ?? cached.value;
  if (isFree && cached.value.planLoops === null && !cached.freeReady && await freePlanLoopsReady(deps)) {
    if (earlyReload?.key === key) return (await earlyReload.promise) ?? cached.value;
    if (!cached.freeReady) {
      // Re-read the website once after Day-0 traction unlocks so the offer doesn't wait 10 minutes.
      cached.freeReady = true;
      const promise = load(deps, true, cached.value.releases)
        .then((value) => {
          if (value) cache = { key, at: Date.now(), value, freeReady: true };
          return value;
        })
        .finally(() => {
          if (earlyReload?.promise === promise) earlyReload = null;
        });
      earlyReload = { key, promise };
      return (await promise) ?? cached.value;
    }
  }
  return cached.value;
}

const iso = (at: number) => new Date(at).toISOString();
/** Signed out, the same record lives in a file in the app's data folder. */
const writeLocal = (deps: AppDeps, saved: z.infer<typeof savedSchema>, next: PopupState, now: number) =>
  writeFile(localFile(deps), JSON.stringify({
    closed: Object.fromEntries(next.closed.map((closed) => [closed, saved.closed[closed] ?? iso(now)])),
    shown_at: next.shownAt === null ? null : iso(next.shownAt),
    star_asks: next.starAsks.map((ask) => ({ ...ask, at: iso(ask.at) })),
    cards: next.cards.filter((at) => now - at < 7 * DAY).map(iso),
    corner: next.corner.map((entry) => ({ card: entry.card, key: entry.key, at: iso(entry.at), answer: entry.answer, answered_at: entry.answeredAt === null ? null : iso(entry.answeredAt) })),
  }), { mode: 0o600 });

async function saveLocal(deps: AppDeps, popup: Popup, event: "shown" | "closed", detail: PopupDetail | undefined): Promise<boolean> {
  const saved = await readLocal(deps), now = Date.now(), state = localState(saved), surface = starSurface(popup);
  const allowed = surface ? canAskStar(state, surface, now) : popup === "cloud_card" ? cardsLeft(state, now) > 0
    : !state.closed.includes(popup) && (state.shownAt === null || now - state.shownAt >= DAY);
  if (event === "shown" && !allowed) return false;
  await writeLocal(deps, saved, applyPopupEvent(state, popup, event, detail, now), now);
  return true;
}

export async function recordPopup(deps: AppDeps, popup: Popup, event: "shown" | "closed", detail?: PopupDetail): Promise<boolean> {
  const account = await cloudroom(deps).sandboxes.account();
  const answer: Record<string, string> = starSurface(popup) && event === "closed" ? { detail: detail ?? "dismissed" } : {};
  const ok = account
    ? z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ popup, event, ...answer })).ok
    : await saveLocal(deps, popup, event, detail);
  // A refused show means another device got there first: read the account again instead of guessing.
  if (cache?.key === cacheKey(deps, account?.userId ?? null)) cache = ok ? { ...cache, value: applyPopupEvent(cache.value, popup, event, detail, Date.now()) } : null;
  // Seen once is enough here: the account keeps only its last 12 corner showings, this one among them.
  if (ok && popup === "room_cli") noteKnowsRoomCli(deps.db);
  if (ok) deps.telemetry.capture({ name: "popup", properties: { popup, action: detail ?? (event === "shown" ? "viewed" : "closed") } });
  return ok;
}

export async function recordChecklistHide(deps: AppDeps): Promise<number | null> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return null;
  const { hides } = z.object({ hides: z.number().int() }).parse(await cloudroom(deps).sandboxes.popups({ checklist: "hidden" }));
  if (cache?.key === cacheKey(deps, account.userId)) cache.value = { ...cache.value, checklistHides: hides };
  return hides;
}

/** Saves an answer to the 1-click Loops pop-up on the website (ADR 20261201-134030) and clears the cached offer. */
export async function recordPlanLoops(deps: AppDeps, event: "enabled" | "skipped"): Promise<boolean> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return false;
  const { ok } = z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ plan_loops: event }));
  if (ok && cache?.key === cacheKey(deps, account.userId)) cache.value = { ...cache.value, planLoops: null, shownAt: Date.now() };
  return ok;
}

/** Saves "I understand" on the first-strike banner. The banner stays closed here even when the save fails (offline):
 *  the website shows it again on a later read until the save lands. */
export async function confirmStrike(deps: AppDeps): Promise<boolean> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return false;
  if (cache?.key === cacheKey(deps, account.userId)) cache.value = { ...cache.value, strike: null, softStrike: null };
  return z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ strike: "seen" })).ok;
}

/** Saves "I understand" on a warning the team sent by hand. It shows again if the save fails. */
export async function confirmManualWarning(deps: AppDeps, id: string): Promise<boolean> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return false;
  const { ok } = z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ manual_warning: id }));
  // Read the account again: another warning may be waiting.
  if (ok && cache?.key === cacheKey(deps, account.userId)) cache = null;
  return ok;
}

/** Saves dismissal of the Cloud-to-Local handoff band. */
export async function confirmLocalHandoff(deps: AppDeps): Promise<boolean> {
  const account = await cloudroom(deps).sandboxes.account();
  if (!account) return false;
  if (cache?.key === cacheKey(deps, account.userId)) cache.value = { ...cache.value, localHandoff: null };
  return z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ local_handoff: "seen" })).ok;
}

/** The account's call ticket: its booking link, its plan, and whether it had a call before. */
export type CallTicket = { link: string; plan: string; again: boolean };
const TICKET_MS = 60 * 60_000;
const ticketSchema = z.object({ ticket: z.object({ link: z.string().startsWith("https://cal.com/"), plan: z.string(), again: z.boolean() }).nullable() });
let ticket: { key: string; at: number; value: CallTicket | null } | null = null;

/** The call ticket at the top right (docs/scopes/calls.md#the-ticket-in-the-app), or null when this account is owed
 *  none. The website decides eligibility (`callEligible` in planUsage) and gives the link; asked at most once an hour
 *  so ineligible Free accounts cost the website nothing. Before rendering, a cached Jev 1.16 check verifies the user
 *  prompts primarily in clear English (ADR 20261231-203205); failing accounts return null so the corner spot stays free. */
export async function callTicket(deps: AppDeps): Promise<CallTicket | null> {
  const sandboxes = cloudroom(deps).sandboxes, account = await sandboxes.account(), plan = sandboxes.currentPlan();
  const eligible = sandboxes.planUsage(false)?.callEligible ?? (Boolean(plan) && plan !== "free");
  if (!account || !plan || !eligible) return null;
  if (ticket?.key !== account.userId || Date.now() - ticket.at > TICKET_MS) {
    const parsed = ticketSchema.safeParse(await sandboxes.popups({ call: "ticket" }).catch(() => null));
    ticket = { key: account.userId, at: Date.now(), value: parsed.success ? parsed.data.ticket : null };
  }
  if (!ticket.value) return null;
  const state = await popupState(deps);
  if (!state || !cornerMay(state.corner, "call", ticket.value.again ? "again" : "first")) return null;
  if (!(await callEnglishQualified(deps, account.userId))) return null;
  return ticket.value;
}

export type InviteOffer = { credits: number; friendCredits: number };
let invite: { key: string; at: number; value: InviteOffer | null } | null = null;

/** The friend invite ticket for this account, or null (docs/scopes/invites.md). The website decides who gets it. It is
 *  asked at most once a day, and only when the ticket may show, so an account that said "Not now" costs it nothing. */
export async function inviteTicket(deps: AppDeps): Promise<InviteOffer | null> {
  const sandboxes = cloudroom(deps).sandboxes, account = await sandboxes.account();
  const state = account && await popupState(deps);
  if (!state || !cornerMay(state.corner, "friend", "")) return null;
  if (invite?.key !== account.userId || Date.now() - invite.at > DAY) {
    const value = await sandboxes.inviteTicket().catch(() => undefined);
    // A failed ask is not an answer: the next one tries again.
    if (value === undefined) return null;
    invite = { key: account.userId, at: Date.now(), value };
  }
  return invite.value;
}

/** Claims a showing of a card at the top right, or saves the user's answer to it (docs/scopes/corner-cards.md).
 *  False: the card may not show now. The website is asked only when the record read earlier allows it, so a card
 *  that keeps asking costs nothing. A showing that is already open is not saved twice. */
export async function recordCorner(deps: AppDeps, card: CornerCard, key: string, event: "shown" | CornerAnswer, variant?: string): Promise<boolean> {
  const state = await popupState(deps), now = Date.now();
  if (!state) return false;
  if (event === "shown") {
    // The website hands out the invite ticket for a day at a time, so it may still be on screen.
    if (card === "partner" && invite?.value && now - invite.at < 2 * DAY) return false;
    if (!cornerMay(state.corner, card, key, now)) return false;
    if (state.corner.some((entry) => entry.card === card && entry.key === key && entry.answer === null)) return true;
  }
  const account = await cloudroom(deps).sandboxes.account();
  const ok = account
    ? z.object({ ok: z.boolean() }).parse(await cloudroom(deps).sandboxes.popups({ corner: card, key, event })).ok
    : await readLocal(deps).then(async (saved) => {
      const local = localState(saved);
      if (event === "shown" && !cornerMay(local.corner, card, key, now)) return false;
      await writeLocal(deps, saved, { ...local, corner: applyCornerEvent(local.corner, card, key, event, now) }, now);
      return true;
    });
  // A refused show means another device answered first: read the account again instead of guessing.
  if (cache?.key === cacheKey(deps, account?.userId ?? null)) cache = ok ? { ...cache, value: { ...cache.value, corner: applyCornerEvent(cache.value.corner, card, key, event, now) } } : null;
  if (ok) deps.telemetry.capture({ name: "corner", properties: { card, key, action: event === "shown" ? "viewed" : event, ...(variant ? { variant } : {}) } });
  return ok;
}
