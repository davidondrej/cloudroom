import { useSyncExternalStore } from "react";

// Streamer mode hides private things on screen, for recordings and screen shares (docs/scopes/streamer-mode.md).
// The switch and the user's own list are kept in the app's own storage: the mask is up before the first screen is
// drawn, and the list never leaves this computer. Plugins are bundled apart, so every part of the app follows one
// window event instead of shared state.
const ON = "cloudroom.streamer-mode";
const HIDDEN = "cloudroom.streamer-mode.hidden";
const MODELS = "cloudroom.streamer-mode.models";
const UNSAVED = "cloudroom.streamer-mode.unsaved";
const CHANGED = "cloudroom:streamer-mode";
/** Privacy mode's old switch, which hid only emails. It counts until this switch is first set. */
const OLD_PRIVACY_MODE_KEY = "cloudroom.privacy-mode";
// Kept on window in RAM only so separately-bundled plugins share live detector state without writing to disk.
const RECORDING_APP_PROP = "__cloudroomRecordingApp";
const RECORDING_DETECT_SUPPORTED_PROP = "__cloudroomRecordingDetectSupported";

export type StreamerModeSetting = "off" | "auto" | "always";

function stored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function notify(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED));
}

function save(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
  notify();
}

/** Follows changes made in this window and, unless `otherWindows` is false, in the app's other windows. */
export function subscribeStreamerMode(listener: () => void, otherWindows = true): () => void {
  window.addEventListener(CHANGED, listener);
  if (otherWindows) window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", listener);
  };
}

export function streamerModeSetting(): StreamerModeSetting {
  const raw = stored(ON) ?? stored(OLD_PRIVACY_MODE_KEY);
  if (raw === "auto") return "auto";
  return raw === "1" ? "always" : "off";
}

export function detectedRecordingApp(): string | null {
  if (typeof window === "undefined") return null;
  const value = (window as unknown as Record<string, unknown>)[RECORDING_APP_PROP];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function setDetectedRecordingApp(app: string | null): void {
  if (typeof window === "undefined") return;
  const next = app && app.length > 0 ? app : null;
  if (detectedRecordingApp() === next) return;
  (window as unknown as Record<string, unknown>)[RECORDING_APP_PROP] = next;
  notify();
}

export function isRecordingDetectSupported(): boolean {
  if (typeof window === "undefined") return false;
  return (window as unknown as Record<string, unknown>)[RECORDING_DETECT_SUPPORTED_PROP] === true;
}

export function setRecordingDetectSupported(supported: boolean): void {
  if (typeof window === "undefined") return;
  if (isRecordingDetectSupported() === supported) return;
  (window as unknown as Record<string, unknown>)[RECORDING_DETECT_SUPPORTED_PROP] = supported;
  notify();
}

export const isStreamerModeOn = (): boolean => {
  const mode = streamerModeSetting();
  return mode === "always" || (mode === "auto" && detectedRecordingApp() !== null);
};
/** A flip made on this device that the app has not saved yet (useStreamerModeSync). Until it has, the flip wins. */
export const isStreamerModeUnsaved = (): boolean => stored(UNSAVED) === "1" || (stored(ON) === null && isStreamerModeOn());

export function markStreamerModeSaved(): void {
  try {
    window.localStorage.removeItem(UNSAVED);
  } catch {}
}

function writeSetting(mode: StreamerModeSetting, unsaved: boolean): void {
  try {
    window.localStorage.removeItem(OLD_PRIVACY_MODE_KEY);
    if (unsaved) window.localStorage.setItem(UNSAVED, "1");
    else window.localStorage.removeItem(UNSAVED);
  } catch {}
  save(ON, mode === "always" ? "1" : mode === "auto" ? "auto" : "0");
}
export const setStreamerModeSetting = (mode: StreamerModeSetting): void => writeSetting(mode, true);
export const setStreamerMode = (on: boolean): void => writeSetting(on ? "always" : "off", true);
/** For the app: the switch takes the saved setting's own value, so there is nothing left to save. */
export const setSavedStreamerMode = (on: boolean): void => writeSetting(on ? "always" : "off", false);

export function useStreamerMode(): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(subscribeStreamerMode, isStreamerModeOn, () => false), setStreamerMode];
}

const OFFERED = "__cloudroomStreamerModeOffered";
export const isStreamerModeOffered = (): boolean =>
  typeof window !== "undefined" && Reflect.get(window, OFFERED) === true;
/** For the plugin: it is on in this window, so other places can show the switch too. Returns the undo. */
export function offerStreamerMode(): () => void {
  const offer = (offered: boolean): void => {
    Object.assign(window, { [OFFERED]: offered });
    window.dispatchEvent(new Event(CHANGED));
  };
  offer(true);
  return () => offer(false);
}
export const useStreamerModeOffered = (): boolean =>
  useSyncExternalStore(subscribeStreamerMode, isStreamerModeOffered, () => false);

export function useStreamerModeSetting(): [StreamerModeSetting, (mode: StreamerModeSetting) => void] {
  return [useSyncExternalStore(subscribeStreamerMode, streamerModeSetting, () => "off"), setStreamerModeSetting];
}

export function useDetectedRecordingApp(): string | null {
  return useSyncExternalStore(subscribeStreamerMode, detectedRecordingApp, () => null);
}

export function useRecordingDetectSupported(): boolean {
  return useSyncExternalStore(subscribeStreamerMode, isRecordingDetectSupported, () => false);
}

const NONE: readonly string[] = [];
const parsed: Record<string, { raw: string | null; items: readonly string[] }> = {};

/** A saved list. The same array comes back until the list changes. */
function storedList(key: string): readonly string[] {
  const raw = stored(key);
  if (raw !== parsed[key]?.raw) {
    let items: unknown = [];
    try {
      items = JSON.parse(raw ?? "[]");
    } catch {}
    parsed[key] = { raw, items: Array.isArray(items) ? items.filter((item): item is string => typeof item === "string") : NONE };
  }
  return parsed[key]!.items;
}

/** The user's own things to hide. */
export const streamerModeHidden = (): readonly string[] => storedList(HIDDEN);

/** Saves the list: trimmed, without repeats, at most 500 entries of 200 characters. */
export function setStreamerModeHidden(items: readonly string[]): void {
  const seen = new Set<string>();
  const clean = items
    .map((item) => item.trim().replace(/\s+/g, " ").slice(0, 200))
    .filter((item) => item && !seen.has(item.toLowerCase()) && seen.add(item.toLowerCase()));
  save(HIDDEN, JSON.stringify(clean.slice(0, 500)));
}

export function useStreamerModeHidden(): [readonly string[], (items: readonly string[]) => void] {
  return [useSyncExternalStore(subscribeStreamerMode, streamerModeHidden, () => NONE), setStreamerModeHidden];
}

/** Remembers the model names to cover, also while the mode is off, so they are covered from the first screen. A name that
 *  became public is let go. */
export function noteStreamerModeModels<M extends { model: string; displayName: string }>(models: readonly M[], isPrivate: (model: M) => boolean): void {
  const names = new Set(storedList(MODELS));
  for (const model of models) {
    // The picker leaves the brand out and shows the tag apart: "Claude Nova (1M)" is "Nova", then "1M".
    for (const name of [model.model, model.displayName, model.displayName.replace(/^claude /i, "")]) {
      names[isPrivate(model) ? "add" : "delete"](name.replace(/\s*[[(][^\])]*[\])]$/, "").toLowerCase());
    }
  }
  const next = JSON.stringify([...names].slice(-200));
  if (next !== (stored(MODELS) ?? "[]")) save(MODELS, next);
}

export type PrivateKind = "key" | "password" | "email" | "ip" | "model" | "hidden";
export interface PrivateMatch {
  start: number;
  end: number;
  kind: PrivateKind;
}

const raw = String.raw;
// Keys with a known start. Each also matches unfinished at the end of the text, so a key is covered while it streams in.
const TOKENS = [
  raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`,
  raw`\b(?:(?:sk|rk|pk)_(?:live|test)_|sk-|github_pat_|gl(?:pat|rt|dt|ptt|cbt)-|xox[abeprs]-|xapp-|cr[km]_|xai-|sb_secret_|whsec_|tskey-|GOCSPX-|dckr_[op]at_|pscale_(?:tkn|pw|oauth)_|pypi-AgE|xkeysib-|hvs\.)(?:[\w.-]{12,}|[\w.-]*$)`,
  // After these starts a key is letters and digits only, unlike npm_package_version or hf_hub_download. An unfinished
  // one that reads as a word, like sk_utils, stays.
  raw`\b(?:gh[pousr]_|npm_|hf_|gsk_|sbp_|sk_|polar_[a-z]{2,3}_(?:[a-z]_)?|vc[piark]_|ph[xs]_|lin_api_|ntn_|pplx-|rpa_|sntryu_|shp(?:at|ca|pa|ss)_|do[opr]_v1_)(?:[A-Za-z0-9]{20,}|(?![a-z]*$)[A-Za-z0-9]*$)`,
  raw`\b(?:cf(?:k|ut|at|oat|ast)|r8|glsa)_(?:[\w-]{30,}|(?![a-z_-]*$)[\w-]*$)`,
  raw`\bsntrys_[\w+/=-]{12,}`,
  // A webhook's link lets anyone post, so it is a key itself.
  raw`\b(?:discord(?:app)?\.com/api/(?:v\d+/)?webhooks/\d+|hooks\.slack\.com/(?:services|workflows|triggers))/[\w/-]+`,
  raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  raw`\bAIza[\w-]{30,}`,
  raw`\bSG\.[\w-]{16,}\.[\w-]{16,}`,
  raw`\bre_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}`,
  raw`\b\d{8,10}:[\w-]{35}\b`,
  raw`\beyJ[\w-]{12,}(?:\.[\w-]*)*`,
].join("|");
/** What ends a value. */
const END = raw`\s"'${"`"},;`;
// Code, not a value: a type, a $VAR, or after a space a call or a path of plain names, like getKey( or process.env.X.
const CODE = raw`(?:string|number|boolean|null|undefined|true|false|None)\b|\$[{(A-Za-z_]|(?<=\s)[A-Za-z_$]+(?:[(\[]|(?:\.[A-Za-z_$]+)+(?:[(\[]|(?![^${END})\]}])))`;
// An env-style name with one of the words as one of its parts (KEY, not MAX_TOKENS), or a name that says it holds a
// secret, then its value. Only the value is hidden.
const named = (kind: string, words: string, names: string): string =>
  raw`(?:\b(?:[A-Z0-9]+_)*(?:${words})(?:_[A-Z0-9]+)*|${names})["']?\s*[:=]\s*["']?(?!${CODE})(?<${kind}>[^${END}]{6,})`;
// PGPASSWORD counts. PWD alone is the current folder.
const PASSWORD = named("password0", "[A-Z0-9]*PASS(?:WORD|WD|PHRASE)|(?<=_)PWD|PASS", "[pP]ass(?:word|wd|phrase)");
const NAMED = named(
  "key1",
  "(?:API|AUTH|ACCESS|PRIVATE|SECRET)?(?:KEY|TOKEN)|SECRET",
  "[aA]pi[_-]?[kK]ey|[aA]ccess[_-]?[tT]oken|[aA]uth[_-]?[tT]oken|[rR]efresh[_-]?[tT]oken|[cC]lient[_-]?[sS]ecret|[sS]ecret[_-]?[kK]ey",
);
// A line that is nothing but 40 or more base64 characters: each line of a private key in a code block, where every
// line is a box of its own. It needs capital and small letters and a digit, so a commit hash stays.
const BLOB = raw`(?<![^\n])[+-]?[ \t]*(?<key4>(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{40,}={0,2})[ \t]*(?![^\n])`;
const BEARER = raw`\b(?:[bB]earer|Basic)\s+(?<key2>[\w.~+/=-]{16,})`;
// A login inside a link, like postgres://user:password@host.
const URL_LOGIN = raw`\b[a-z][a-z0-9+.-]*:\/\/(?<password1>[^\s/?#@]+)@`;
// Not git@host remotes or image@2x.png files. Unfinished at the end of the text counts, as for keys, unless it reads
// as a package's version or tag: react@19.2.4, next@latest.
const EMAIL = raw`(?<![\w.+-])(?!git@)[\w.+-]+@(?!(?:[\w-]+\.)*(?:png|jpe?g|gif|webp|svg|avif|ico)\b)(?:(?:[\w-]+\.)+[a-zA-Z]{2,}\b|(?!\d|(?:latest|next|canary|beta|alpha|rc)\b)[\w.-]*$)`;
const OCTET = raw`(?:25[0-5]|2[0-4]\d|1?\d?\d)`;
const HEX = raw`[0-9a-fA-F]{1,4}`;
// Not this computer's own 127.x and 0.0.0.0. IPv6 needs its full eight groups, or a "::" and a digit, so fe80::1 and
// 2a01:4f8::/64 count and a::b in code doesn't.
const IP = [
  raw`(?<![\w.])(?!(?:127|0)\.)(?:${OCTET}\.){3}${OCTET}(?![\w]|\.\d)`,
  raw`(?<![\w:])(?:${HEX}:){7}${HEX}(?![\w:])`,
  raw`(?<![\w:])(?=[0-9a-fA-F:]*\d)(?:${HEX}:){1,6}:(?:${HEX}(?::${HEX}){0,5})?(?![\w:])`,
].join("|");

/** One of the user's own entries. Capital letters don't matter, and any run of spaces or line breaks matches a space.
 *  Short entries and numbers only match whole, so "42" is not hidden inside "1420". */
function hiddenSource(item: string): string {
  const body = Array.from(item, (char) => {
    if (char === " ") return raw`\s+`;
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    const one = (text: string) => text.replace(/[\\^$.*+?()[\]{}|\-/]/g, raw`\$&`);
    return lower !== upper && lower.length === 1 && upper.length === 1 ? `[${one(lower)}${one(upper)}]` : one(char);
  }).join("");
  return item.length <= 3 || /^[\d\s.,:/+-]+$/.test(item) ? raw`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])` : body;
}

const BUILT_IN = new RegExp([`(?<key0>${TOKENS})`, PASSWORD, NAMED, BLOB, BEARER, URL_LOGIN, `(?<email0>${EMAIL})`, `(?<ip0>${IP})`].join("|"), "dg");
/** A model's name, whole, however it is written: "nova-7", "Nova 7" and "Nova7". */
const modelSource = (name: string): string =>
  raw`(?<![A-Za-z0-9])${name.split(/[\s_-]+/).filter(Boolean).map(hiddenSource).join(raw`[\s_-]*`)}(?![A-Za-z0-9])`;

let own: { hidden: readonly string[]; models: readonly string[]; pattern: RegExp | null } | null = null;

/** The user's own list and the remembered model names as one pattern, longest entry first, so "Acme Corp" wins over
 *  "Acme". The same pattern comes back until either changes. */
export function streamerModePattern(): RegExp | null {
  const [hidden, models] = [streamerModeHidden(), storedList(MODELS)];
  if (own?.hidden !== hidden || own.models !== models) {
    const group = (kind: PrivateKind, items: readonly string[], source: (item: string) => string) =>
      items.some(Boolean) ? [`(?<${kind}0>${items.filter(Boolean).sort((a, b) => b.length - a.length).map(source).join("|")})`] : [];
    const sources = [...group("hidden", hidden, hiddenSource), ...group("model", models.filter((name) => /\p{L}/u.test(name)), modelSource)];
    own = { hidden, models, pattern: sources.length ? new RegExp(sources.join("|"), "dg") : null };
  }
  return own.pattern;
}

/** Every private thing in a text, in order: keys and other secrets, emails, IP addresses, and what `mine` finds
 *  (streamerModePattern). A model's name keeps its first letter, so its user still knows which one it is. */
export function findPrivate(text: string, mine: RegExp | null = null): PrivateMatch[] {
  const found: PrivateMatch[] = [];
  for (const pattern of mine ? [BUILT_IN, mine] : [BUILT_IN]) {
    for (const match of text.matchAll(pattern)) {
      for (const [name, span] of Object.entries(match.indices?.groups ?? {})) {
        const kind = name.replace(/\d$/, "") as PrivateKind;
        const start = span ? span[0] + (kind === "model" ? 1 : 0) : 0;
        if (span && start < span[1]) found.push({ start, end: span[1], kind });
      }
    }
  }
  if (!mine) return found;
  // The user's own entries are found apart, so a name inside "STRIPE_SECRET_KEY=..." is hidden too. Overlaps become one.
  const merged: PrivateMatch[] = [];
  for (const match of found.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (last && match.start < last.end) last.end = Math.max(last.end, match.end);
    else merged.push(match);
  }
  return merged;
}

/** The text with every private thing replaced, for places the mask can't draw on, like a window title. */
export function hidePrivate(text: string, mine: RegExp | null = null): string {
  let out = "";
  let from = 0;
  for (const { start, end } of findPrivate(text, mine)) {
    out += `${text.slice(from, start)}•••`;
    from = end;
  }
  return out + text.slice(from);
}

const BRAILLE = "⠁⠃⠇⠏⠟⠿⡿⣿⢿⣻⣽⣾⣷⣯⣟⡷⢾⠾⠷⠯⠽⠻";

/** Braille noise seeded by the whole text, so it stays put but reveals no letters. The website's Privacy mode uses the
 *  same (`scramble` in web/lib/model.ts). */
function scramble(text: string): string {
  let hash = 2166136261;
  for (const char of text)
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return Array.from(text, () => {
    hash = Math.imul(hash ^ (hash >>> 15), 2246822507) >>> 0;
    return hash % 7 ? BRAILLE[hash % BRAILLE.length] : " ";
  }).join("");
}

/** Set by the app once its on-screen mask is installed (apps/app/src/lib/streamer-mode-mask.ts). */
export const STREAMER_MASK_FLAG = "__cloudroomStreamerMask";

/** An email for a place where Streamer mode is on. The app's mask draws over it on screen, so it is returned as it is.
 *  Where no mask can draw (an old browser), it becomes noise instead. Other text stays: users write account names. */
export function hideEmail(text: string, on: boolean): string {
  const masked = typeof window !== "undefined" && STREAMER_MASK_FLAG in window;
  return on && !masked && text.includes("@") ? scramble(text) : text;
}
