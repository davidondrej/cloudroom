import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { timeInApp } from "./time-in-app.js";

// "New in v222", the card after an update (docs/scopes/release-notes.md). The website sends the newest releases' short
// lines, and the fixes in them that this account reported. This computer keeps the version whose notes it saw last, so
// they show once, and the website is asked only right after an update.
export type ReleaseNotes = { version: string; fixed: string[]; lines: string[] };
export const releasesSchema = z.array(z.object({ version: z.coerce.number(), lines: z.array(z.string()), fixed: z.array(z.string()) })).catch([]);
export type Releases = z.infer<typeof releasesSchema>;
const seenSchema = z.object({ version: z.number(), at: z.number() });
const ROWS = 3;
/** Everyday notes come once a day at most. A fix this account reported never waits. */
const EVERYDAY_MS = 20 * 60 * 60_000;

const file = (deps: AppDeps) => join(deps.config.dataDir, "cloudroom-release-notes.json");
const save = (deps: AppDeps, seen: z.infer<typeof seenSchema>) => writeFile(file(deps), JSON.stringify(seen), { mode: 0o600 });
/** 222 for v222. NaN in a dev build, which shows no notes. */
const running = () => Number(process.env.ROOM_DESKTOP_VERSION?.slice(1));

/** The version running now and the one whose notes this computer saw last, or null once it saw these. */
async function unseen(deps: AppDeps) {
  const now = running();
  if (!now) return null;
  let seen = seenSchema.safeParse(await readFile(file(deps), "utf8").then(JSON.parse).catch(() => null)).data;
  if (!seen) {
    // The first time: someone new starts at this version. Everyone else still sees what it brought.
    seen = { version: Object.keys((await timeInApp(deps)).days).length > 1 ? now - 1 : now, at: 0 };
    await save(deps, seen).catch(() => undefined); // A full disk must not break the other pop-ups.
  }
  return now > seen.version ? { now, seen } : null;
}

export const releaseNotesDue = async (deps: AppDeps) => await unseen(deps) !== null;

/** What the card says now, or null: this account's fixes first, then the newest titles, then their extra lines. */
export async function releaseNotes(deps: AppDeps, releases: Releases): Promise<ReleaseNotes | null> {
  const due = await unseen(deps);
  if (!due) return null;
  const news = releases.filter(({ version }) => version > due.seen.version && version <= due.now);
  const fixed = [...new Set(news.flatMap((release) => release.fixed))].slice(0, ROWS);
  if (!news.length || (!fixed.length && Date.now() - due.seen.at < EVERYDAY_MS)) return null;
  const lines = new Set([...news.flatMap((release) => release.lines.slice(0, 1)), ...news.flatMap((release) => release.lines.slice(1))]);
  return { version: `v${due.now}`, fixed, lines: [...lines].slice(0, ROWS - fixed.length) };
}

export async function saveReleaseNotesSeen(deps: AppDeps): Promise<void> {
  if (running()) await save(deps, { version: running(), at: Date.now() });
}
