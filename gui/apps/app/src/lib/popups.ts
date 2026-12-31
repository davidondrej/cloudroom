import { useCallback, useEffect, useState } from "react";
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { getLocalStorage } from "@/lib/settings/storage";

const ORDER = ["credits", "half_off", "room_cli", "star", "install"] as const;
export type Popup = (typeof ORDER)[number];
type Detail = "starred" | "opened" | "already" | "migrated";
export type PlanLoopsOffer = { mode: "new-paid" | "existing-paid" | "free"; day: number; zeroOnly?: boolean };
/** The account's first hard Uncensored strike that it has not confirmed yet (docs/scopes/uncensored.md). */
export type Strike = { at: number; label: string; detail: string; step?: string };
export type LocalHandoff = { at: number; threadId: string | null; kind: "uncensored" | "firewall"; reason: string };
/** A warning a teammate wrote by hand after reviewing the account (docs/scopes/banning-policy.md). */
export type ManualWarning = { id: string; items: { message: string; reason: string }[] };
type State = { closed: Popup[]; shownAt: number | null; credits: boolean; checklistHides: number; cardsLeft?: number; planLoops?: PlanLoopsOffer | null; strike?: Strike | null; softStrike?: Strike | null; localHandoff?: LocalHandoff | null; manualWarning?: ManualWarning | null; byHand?: boolean; halfOff?: boolean; releaseNotes?: ReleaseNotes | null; corner?: { card: string; key: string; at: number; answer: string | null }[] };
/** The card after an update: this account's own fixes, then what is new. Three rows in all. */
export type ReleaseNotes = { version: string; fixed: string[]; lines: string[] };
type Unsaved = { popup: Popup | "star_card"; detail?: Detail };
const PATH = "/api/v1/cloudroom/popups";
const PLAN_LOOPS_PATH = "/api/v1/cloudroom/plan-loops";
const STRIKE_PATH = "/api/v1/cloudroom/strike";
const HANDOFF_PATH = "/api/v1/cloudroom/local-handoff";
const MANUAL_WARNING_PATH = "/api/v1/cloudroom/manual-warning";
const NOTES_PATH = "/api/v1/cloudroom/release-notes";
// The website saves a strike a few seconds after the message that caused it.
const STRIKE_CHECK_MS = 8_000;
const KEY = ["cloudroom-popups"];
const DAY = 86_400_000;
const UNSAVED_KEY = "cloudroom.popups.unsaved";
const LEGACY_KEYS: Partial<Record<Popup, string>> = { credits: "cloudroom.creditsExplainerSeen", install: "cloudroom.installApp.dismissed" };
const statusAtom = atom<Partial<Record<Popup, boolean | null>>>({});
const openAtom = atom<Popup | "claiming" | "plan" | "computer-access" | "strike" | "malware" | null>(null);
export const onboardingOpenAtom = atom(false);
/** True while setup is open, so a pop-up waits for it to close. */
export const useOnboardingOpen = () => useAtomValue(onboardingOpenAtom);
/** Opens the room-cli pop-up at any time, from Get started. */
export const openRoomCliAtom = atom(null, (_get, set) => set(openAtom, "room_cli"));

const send = async (body: { popup: Popup | "star_card" | "cloud_card"; event: "shown" | "closed"; detail?: Detail }) => {
  const response = await fetchWithAppSurface(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error("The pop-up could not be saved.");
  return (await response.json() as { ok?: boolean }).ok === true;
};

const readUnsaved = (): Unsaved[] => {
  try {
    const list = JSON.parse(getLocalStorage()?.getItem(UNSAVED_KEY) ?? "[]") as Unsaved[];
    return Array.isArray(list) ? list.filter((item) => item?.popup === "star_card" || ORDER.includes(item?.popup)) : [];
  } catch { return []; }
};
const writeUnsaved = (list: Unsaved[]) => {
  const storage = getLocalStorage();
  if (list.length) storage?.setItem(UNSAVED_KEY, JSON.stringify(list));
  else storage?.removeItem(UNSAVED_KEY);
};
const closedBefore = (popup: Popup) => {
  const key = LEGACY_KEYS[popup];
  const value = key ? getLocalStorage()?.getItem(key) : null;
  return value === "1" || value === "true";
};

async function saveClosed(item: Unsaved) {
  writeUnsaved([...readUnsaved().filter((other) => other.popup !== item.popup), item]);
  const saved = await send({ popup: item.popup, event: "closed", ...(item.detail ? { detail: item.detail } : {}) }).then(() => true, () => false);
  if (saved) writeUnsaved(readUnsaved().filter((other) => other.popup !== item.popup));
}

export const closeStarCard = (detail?: "starred" | "opened") => void saveClosed({ popup: "star_card", ...(detail ? { detail } : {}) });

export function usePopupState() {
  return useQuery<State | null>({
    queryKey: KEY, retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetchWithAppSurface(PATH, { signal });
      const state = response.ok ? await response.json() as State | null : null;
      if (!state) return null;
      const legacy = ORDER.filter(closedBefore).map((popup): Unsaved => ({ popup, detail: "migrated" }));
      const unsaved = [...readUnsaved(), ...legacy].filter((item) => item.popup === "star_card" || !state.closed.includes(item.popup));
      for (const item of unsaved) void saveClosed(item);
      return { ...state, closed: [...new Set([...state.closed, ...unsaved.flatMap((item) => item.popup === "star_card" ? [] : [item.popup])])] };
    },
  });
}

// The cards above the chat input, most important first. Only the first one that wants to show does (ADR 20261111-222457).
// The update card is a notice. The Cloud and star cards spend the account's weekly budget when they show. The skill
// card shows only while that budget has a card left, and keeps its own limit of one a week (docs/scopes/skill-suggestions.md).
// So does the Sites & files card, shown once per account (components/thread/SitesCard.tsx).
// So does the "build next" note: it spends none of the budget, and is asked once per round (docs/scopes/build-next.md).
// The review buttons beside the diff count have their own limits (docs/scopes/review-offers.md).
// The rating pill needs that budget too, and shows once per person (components/thread/RatingPill.tsx). It comes last: an
// ignored pill stays up, so before the review buttons it would hide them.
// They and the rating pill don't wait for a card that still loads, or they would blink each time the agent stops.
// `page` is the bubble in the chat at the first page the agent makes. It takes its turn with them, so two offers never
// show at once (docs/scopes/hosting-offering.md#a-page-the-agent-made).
const CARDS = ["update", "cloud", "page", "sites", "skill", "build", "star", "review", "rating"] as const;
type Card = (typeof CARDS)[number];
/** Every card that asks for the space. Not `sure`: it still loads what it needs to decide. */
const cardAsksAtom = atom<readonly { card: Card; sure: boolean }[]>([]);
const REFUSED_WAIT_MS = 10 * 60_000;
const cardRefusedAtom = atom(false);

/** True when this card may show: nothing more important wants the space above the chat input.
 *  Pass null while this card is still loading what it needs to decide, so a less important card waits for it. */
export function useCard(card: Card, wants: boolean | null): boolean {
  const [asks, setAsks] = useAtom(cardAsksAtom);
  useEffect(() => {
    if (wants === false) return;
    const ask = { card, sure: wants === true };
    setAsks((all) => [...all, ask]);
    return () => setAsks((all) => all.filter((other) => other !== ask));
  }, [card, wants, setAsks]);
  return wants === true && CARDS.find((other) => asks.some((ask) => ask.card === other && (ask.sure || (card !== "review" && card !== "rating")))) === card;
}

/** The account's weekly budget for those cards. `left` is null while loading. `claim` spends one card:
 *  false means none are left or another device just showed one, and nothing asks again for 10 minutes. */
export function useCardBudget() {
  const { data, isPending } = usePopupState();
  const client = useQueryClient();
  const [refused, setRefused] = useAtom(cardRefusedAtom);
  const claim = async (popup: "star_card" | "cloud_card") => {
    const claimed = await send({ popup, event: "shown" }).catch(() => false);
    if (!claimed) {
      setRefused(true);
      setTimeout(() => setRefused(false), REFUSED_WAIT_MS);
    }
    void client.invalidateQueries({ queryKey: KEY });
    return claimed;
  };
  return { left: isPending ? null : !refused && (data?.cardsLeft ?? 0) > 0, claim };
}

/** On how many different days Cloudroom was used on this computer. Read at most once an hour, and only while a card could show. */
export const useDaysUsed = (enabled: boolean) => useQuery({
  queryKey: ["cloudroom-days-used"], enabled, staleTime: 60 * 60_000, retry: false,
  queryFn: async ({ signal }) => {
    const response = await fetchWithAppSurface("/api/v1/cloudroom/time-in-app", { signal });
    if (!response.ok) throw new Error("The days used are unavailable.");
    return Object.keys((await response.json() as { days?: Record<string, number> }).days ?? {}).length;
  },
});

/** Claims a showing in the account's card record, or saves the answer. `ok` false: it may not show. Null: it could not be reached. */
export async function sendCorner(card: "build" | "sites" | "friend" | "page" | "rating", key: string, event: "shown" | "opened" | "closed", variant?: string): Promise<boolean | null> {
  const response = await fetchWithAppSurface("/api/v1/cloudroom/corner", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ card, key, event, ...(variant ? { variant } : {}) }),
  }).catch(() => null);
  return response?.ok ? (await response.json().catch(() => null) as { ok?: boolean } | null)?.ok === true : null;
}

export const useCreditsCohort = () => {
  const { data } = usePopupState();
  return data === undefined ? undefined : data?.credits === true;
};

export function useChecklistHides() {
  const hides = usePopupState().data?.checklistHides ?? null;
  const client = useQueryClient();
  const save = (saved: number) => client.setQueryData<State | null>(KEY, (current) => current && { ...current, checklistHides: saved });
  return [hides, save] as const;
}

/** Server-decided 1-click Loops pop-up offer (ADR 20261201-134030), riding on the shared pop-up query. It counts toward
 *  one pop-up a day, except right after someone buys a plan: then it shows at once. */
export function usePlanLoopsPopup() {
  const state = usePopupState().data;
  const waits = state?.planLoops?.mode !== "new-paid" && Date.now() - (state?.shownAt ?? 0) < DAY;
  const offer = waits ? null : state?.planLoops ?? null;
  const client = useQueryClient();
  const save = useCallback(async (event: "enabled" | "skipped") => {
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, planLoops: null, shownAt: Date.now() });
    try {
      const response = await fetchWithAppSurface(PLAN_LOOPS_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event }),
      });
      if (!response.ok) console.warn(`[plan-loops] failed to save ${event}: ${response.status}`);
    } catch {
      // Keep modal dismissed; server re-evaluates on next pop-up sync.
    }
  }, [client]);
  const refresh = useCallback(() => void client.invalidateQueries({ queryKey: KEY }), [client]);
  return { offer, save, refresh };
}

/** The first-strike / soft-strike warning banner, riding on the shared pop-up query. `confirm` closes it at once and saves "I understand". */
export function useStrikeWarning() {
  const data = usePopupState().data;
  const strike = data?.strike ?? null;
  const softStrike = data?.softStrike ?? null;
  const client = useQueryClient();
  const confirm = useCallback(() => {
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, strike: null, softStrike: null });
    void fetchWithAppSurface(STRIKE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => undefined);
  }, [client]);
  return { strike, softStrike, confirm };
}

/** The team's own warning, riding on the shared pop-up query. `confirm` closes it at once and saves "I understand". */
export function useManualWarning() {
  const warning = usePopupState().data?.manualWarning ?? null;
  const client = useQueryClient();
  // A refresh already in flight can return the same warning before the answer is saved.
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const id = warning?.id;
  const confirm = useCallback(() => {
    if (!id) return;
    setConfirmed(id);
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, manualWarning: null });
    void fetchWithAppSurface(MANUAL_WARNING_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) })
      .then(async (response) => response.ok && (await response.json() as { ok?: boolean }).ok === true)
      .catch(() => false)
      // Not saved: the next pop-up check shows it again.
      .then((saved) => { if (!saved) setConfirmed(null); });
  }, [client, id]);
  return { warning: id === confirmed ? null : warning, confirm };
}

/** Calm Cloud-to-Local handoff band (docs/scopes/uncensored.md), riding on the shared pop-up query. */
export function useLocalHandoff() {
  const handoff = usePopupState().data?.localHandoff ?? null;
  const client = useQueryClient();
  // A refresh already in flight can return the same notice before the dismissal is saved.
  const [dismissed, setDismissed] = useState<LocalHandoff | null>(null);
  const dismiss = useCallback(() => {
    setDismissed(handoff);
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, localHandoff: null });
    void fetchWithAppSurface(HANDOFF_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => undefined);
  }, [client, handoff]);
  const seen = dismissed && dismissed.threadId === handoff?.threadId && dismissed.at === handoff.at;
  return { handoff: seen ? null : handoff, dismiss };
}

/** "New in v222" after an update (docs/scopes/release-notes.md), riding on the shared pop-up query. `dismiss` is for good. */
export function useReleaseNotes() {
  const notes = usePopupState().data?.releaseNotes ?? null;
  const client = useQueryClient();
  const dismiss = useCallback(() => {
    if (!client.getQueryData<State | null>(KEY)?.releaseNotes) return;
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, releaseNotes: null });
    void fetchWithAppSurface(NOTES_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => undefined);
  }, [client]);
  return { notes, dismiss };
}

let strikeCheck: ReturnType<typeof setTimeout> | null = null;
/** Asks the website for a new strike or Cloud-to-Local handoff once, shortly after a turn ends or pauses. No polling. */
export function checkStrikeSoon(client: QueryClient) {
  if (strikeCheck) return;
  strikeCheck = setTimeout(() => {
    strikeCheck = null;
    void fetchWithAppSurface(`${PATH}?fresh=1`).then(async (response) => {
      const fresh = response.ok ? await response.json() as State | null : null;
      if (fresh) client.setQueryData<State | null>(KEY, (current) => current && { ...current, strike: fresh.strike ?? null, softStrike: fresh.softStrike ?? null, localHandoff: fresh.localHandoff ?? null, manualWarning: fresh.manualWarning ?? null });
    }).catch(() => undefined);
  }, STRIKE_CHECK_MS);
}

export function usePopup(id: Popup, eligible: boolean | null) {
  const state = usePopupState().data;
  const client = useQueryClient();
  const setStatus = useSetAtom(statusAtom);
  const statuses = useAtomValue(statusAtom);
  const [open, setOpen] = useAtom(openAtom);
  useEffect(() => { setStatus((current) => ({ ...current, [id]: eligible })); }, [eligible, id, setStatus]);
  useEffect(() => () => setStatus((current) => ({ ...current, [id]: false })), [id, setStatus]);
  // Phones don't load every pop-up. One that isn't loaded never holds up the others.
  const first = state ? ORDER.find((popup) => popup in statuses && !state.closed.includes(popup) && statuses[popup] !== false) : undefined;
  const ready = first === id && statuses[id] === true;
  useEffect(() => {
    if (!ready || open !== null || !state || (state.shownAt !== null && Date.now() - state.shownAt < DAY)) return;
    setOpen("claiming");
    void send({ popup: id, event: "shown" }).catch(() => false).then((claimed) => {
      client.setQueryData<State | null>(KEY, (current) => current && { ...current, shownAt: Date.now() });
      setOpen(claimed ? id : null);
    });
  }, [client, id, open, ready, setOpen, state]);
  const close = (detail?: Detail) => {
    setOpen(null);
    client.setQueryData<State | null>(KEY, (current) => current && { ...current, closed: [...new Set([...current.closed, id])] });
    if (!state?.closed.includes(id)) void saveClosed({ popup: id, ...(detail ? { detail } : {}) });
  };
  return { open: open === id, close };
}

/** A pop-up with its own rules (the one after buying a plan) takes the one pop-up slot while it wants to show, so
 *  no other pop-up opens over it. False while another one is open: it waits its turn. */
export function usePopupSlot(id: "plan" | "computer-access" | "strike" | "malware", wants: boolean): boolean {
  const [open, setOpen] = useAtom(openAtom);
  useEffect(() => {
    if (wants && open === null) setOpen(id);
    else if (!wants && open === id) setOpen(null);
  }, [id, open, setOpen, wants]);
  useEffect(() => () => setOpen((current) => (current === id ? null : current)), [id, setOpen]);
  return wants && open === id;
}

/** A "hidden until" time saved on this Mac. The thing shows again by itself once the time is up. */
export function useHiddenUntil(key: string) {
  const [until, setUntil] = useState(() => Number(getLocalStorage()?.getItem(key)) || 0);
  useEffect(() => {
    const left = until - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => setUntil(0), left);
    return () => clearTimeout(timer);
  }, [until]);
  const save = (next: number) => {
    if (next) getLocalStorage()?.setItem(key, String(next));
    else getLocalStorage()?.removeItem(key);
    setUntil(next);
  };
  return { hidden: until > Date.now(), hideFor: (ms: number) => save(Date.now() + ms), show: () => save(0) };
}
