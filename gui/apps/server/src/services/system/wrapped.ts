import { THREAD_IMPORT_OPERATION } from "@cloudroom/domain";
import { GIT_NO_FETCH_ENV, runGit } from "@cloudroom/host-workspace";
import { sql } from "drizzle-orm";
import type { AppDeps } from "../../types.js";
import { cloudroom } from "../cloudroom/commands.js";
import { githubAccount } from "../cloudroom/github-login.js";
import { macGithubAccount } from "../cloudroom/sandboxes.js";
import { timeInApp } from "../cloudroom/time-in-app.js";
import { readSkillUseRows, skillNameFromUse } from "./skill-usage.js";
import { models, prompts, readPrompts, tokenTotalsDetailed, type Range } from "./usage-analytics.js";

// Monthly & Yearly Wrapped (docs/scopes/wrapped.md): one month (`YYYY-MM`) or full year (`YYYY`) of this computer's
// thread history as a few numbers, worked out on demand like Settings → Analytics. Only the "Top N%" rank comes from
// the website, which gets the period and nothing else.

const DAY_MS = 24 * 60 * 60 * 1000;
const WEBSITE_WAIT_MS = 4000;
const GIT_TIMEOUT_MS = 1500;
const MAX_GIT_REPOS = 40;
const MONTH_LABELS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

export interface WrappedTopModel {
  name: string;
  /** Share of prompts among the user's known models, 0–100. */
  share: number;
}

export interface WrappedMonthPoint {
  /** `2026-09`. */
  month: string;
  /** `SEP`. */
  label: string;
  agents: number;
  commits: number;
  /** Output tokens written in this month. */
  written: number;
}

export interface Wrapped {
  /** `2026-10` for a month, or `2026` for a full year. */
  month: string;
  agents: number;
  cloud: number;
  /** Agents started by other agents. */
  subagents: number;
  /** Prompts you sent. */
  prompts: number;
  /** One entry per day of the period: minutes in the app (at least 1 on a day you sent a prompt), or your prompts when the app counted no time. */
  days: number[];
  /** Hours in the app, 0 when it counted no time. */
  hours: number;
  topModel: string | null;
  /** Top 3 known models with rounded percentage shares. */
  topModels?: WrappedTopModel[];
  topHarness: string | null;
  topSkill: string | null;
  /** The hour you sent the most prompts, 0–23. */
  peakHour: number | null;
  /** Tokens used in the period, from thread running totals. Null when none were reported. */
  tokens: { written: number; read: number; cached: number } | null;
  /** Local git commits across Cloudroom projects in a full year. */
  commits?: number;
  /** Monthly breakdown for a full year, trimmed to active months so pre-launch months stay hidden. */
  monthly?: WrappedMonthPoint[];
  /** "Top N%" of all accounts by agents started. Null when unknown or outside the top half. */
  top: number | null;
}

/** Which rows of `threads AS t` are agents: visible ones. An imported chat counts once its agent has run here (ADR 20261102-073449). */
export const countsAsAgent = sql`t.visibility = 'visible' AND NOT EXISTS (
  SELECT 1 FROM events AS i
  WHERE i.thread_id = t.id AND i.type = 'system/operation'
    AND json_extract(i.data, '$.operation') = ${THREAD_IMPORT_OPERATION}
    AND NOT EXISTS (SELECT 1 FROM events AS r WHERE r.thread_id = t.id AND r.type = 'turn/started' AND r.sequence > i.sequence))`;

// A finished period's rank never changes, so each account asks the website once per app run.
const ranks = new Map<string, number | null>();

async function rank(deps: AppDeps, period: string): Promise<number | null> {
  const account = await cloudroom(deps).sandboxes.account().catch(() => null);
  if (!account) return null;
  const key = `${account.userId}\n${period}`;
  if (!ranks.has(key)) {
    const top = await Promise.race([
      cloudroom(deps).sandboxes.wrappedTop(period).catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(resolve, WEBSITE_WAIT_MS)),
    ]);
    if (top === undefined) return null;
    ranks.set(key, top);
  }
  return ranks.get(key) ?? null;
}

/**
 * Wrapped runs Git in every project folder with no click, so it gets the guard of Cloudroom's other automatic Git
 * reads: no program the folder's own Git config names, and no lazy fetch (docs/scopes/security.md). One time limit
 * covers all of a call's Git processes, the guard's config read included.
 */
async function gitOutput(args: string[], cwd: string): Promise<string | null> {
  try {
    const result = await runGit(args, {
      cwd,
      env: GIT_NO_FETCH_ENV,
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
      maxBufferBytes: 4 * 1024 * 1024,
      allowFailure: true,
    });
    return result.exitCode === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}

const userEmail = async (cwd: string) => (await gitOutput(["config", "--get", "user.email"], cwd))?.trim() || null;

/**
 * `git log --author` texts for the user's own commits: this computer's email, and the private addresses GitHub gives
 * their accounts. Cloud agents commit with those (web/lib/sandbox-secrets.ts).
 */
async function readMyAuthors(deps: AppDeps): Promise<string[]> {
  const [email, local, cloud] = await Promise.all([
    userEmail(process.cwd()),
    macGithubAccount(),
    Promise.race([githubAccount(deps), new Promise<null>((resolve) => setTimeout(resolve, WEBSITE_WAIT_MS, null))]),
  ]);
  const logins = new Set([local?.login, cloud?.login].flatMap((login) => login ? [login.toLowerCase()] : []));
  return [
    ...(email ? [`<${email}>`] : []),
    // `<id>+<login>@`, or `<login>@` on accounts from before July 2017.
    ...[...logins].flatMap((login) => [`+${login}@users.noreply.github.com>`, `<${login}@users.noreply.github.com>`]),
  ];
}

/** Counts local git commits authored by this user across Cloudroom projects, bucketed by local month (0–11). */
async function readYearlyGitCommits(deps: AppDeps, year: number, range: Range, end: number): Promise<number[]> {
  const counts = new Array<number>(12).fill(0);
  const paths = deps.db.all<{ path: string }>(sql`
    SELECT DISTINCT path FROM project_sources
    WHERE type = 'local_path' AND path IS NOT NULL AND path != ''
    LIMIT ${MAX_GIT_REPOS}
  `);
  if (paths.length === 0) return counts;

  const mine = await readMyAuthors(deps);
  const sinceSec = Math.floor(range.start / 1000);
  const untilSec = Math.floor((end - 1) / 1000);
  const seenRepos = new Set<string>();
  const seenCommits = new Set<string>();

  for (const { path } of paths) {
    const root = (await gitOutput(["rev-parse", "--show-toplevel"], path))?.trim();
    if (!root || seenRepos.has(root)) continue;
    seenRepos.add(root);

    // A project can set its own email, like a work address.
    const email = await userEmail(root);
    const authors = [...new Set([...mine, ...(email ? [`<${email}>`] : [])])];
    // Without a known author, Git would list everyone's commits.
    if (authors.length === 0) continue;

    const args = [
      "log",
      "--all",
      "--no-merges",
      `--since=@${sinceSec}`,
      `--until=@${untilSec}`,
      "--fixed-strings",
      "--regexp-ignore-case",
      ...authors.map((author) => `--author=${author}`),
      "--format=%ct %at %ae %s",
    ];
    const out = await gitOutput(args, root);
    if (!out) continue;
    for (const line of out.split("\n")) {
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      // A rebase or cherry-pick makes a new commit but keeps its author, author time, and title: count it once.
      const commit = line.slice(space + 1);
      if (seenCommits.has(commit)) continue;
      const sec = Number(line.slice(0, space));
      if (!Number.isFinite(sec)) continue;
      const ms = sec * 1000;
      if (ms < range.start || ms >= end) continue;
      seenCommits.add(commit);
      const local = new Date(ms + range.offset);
      if (local.getUTCFullYear() === year) {
        counts[local.getUTCMonth()]! += 1;
      }
    }
  }
  return counts;
}

// A finished period's numbers are worked out once per app run. They block the event loop for seconds on a big
// history, so a request sent again after Connect drops gets them at once instead of dropping Connect again (#3123).
const finished = new Map<string, Promise<Omit<Wrapped, "top">>>();

/** `monthEnd`: the period's real end (next month's or year's local midnight), from the app. Its offset, taken mid-period, can be an hour off after a clock change. */
export async function readWrapped(deps: AppDeps, query: { month: string; utcOffsetMinutes: number; monthEnd?: number }, now = Date.now()): Promise<Wrapped> {
  const { range, end } = periodRange(query.month, query.utcOffsetMinutes);
  const key = `${query.month}\n${query.utcOffsetMinutes}`;
  // The real end lies within 14 hours of the offset's end. One further off is ignored.
  const over = (query.monthEnd !== undefined && Math.abs(query.monthEnd - end) <= 14 * 3_600_000 ? query.monthEnd : end) <= now;
  let numbers = over ? finished.get(key) : undefined;
  if (!numbers) {
    numbers = readNumbers(deps, query.month, range, end);
    if (over) { finished.set(key, numbers); numbers.catch(() => finished.delete(key)); }
  }
  const wrapped = await numbers;
  // The website ranks finished periods only.
  return { ...wrapped, top: wrapped.agents > 0 && end <= now ? await rank(deps, query.month) : null };
}

function periodRange(period: string, utcOffsetMinutes: number): { range: Range; end: number } {
  const offset = utcOffsetMinutes * 60_000;
  let range: Range;
  if (/^\d{4}$/.test(period)) {
    const year = Number(period);
    const startUtc = Date.UTC(year, 0, 1);
    const endUtc = Date.UTC(year + 1, 0, 1);
    range = { start: startUtc - offset, days: Math.round((endUtc - startUtc) / DAY_MS), offset };
  } else {
    const [y, month] = period.split("-").map(Number) as [number, number];
    range = { start: Date.UTC(y, month - 1, 1) - offset, days: new Date(Date.UTC(y, month, 0)).getUTCDate(), offset };
  }
  return { range, end: range.start + range.days * DAY_MS };
}

async function readNumbers(deps: AppDeps, period: string, range: Range, end: number): Promise<Omit<Wrapped, "top">> {
  const isYear = /^\d{4}$/.test(period);
  const year = Number(period.slice(0, 4));
  const offset = range.offset;

  // Every thread started in the period is one agent.
  const harnesses = deps.db.all<{ provider: string; agents: number; cloud: number; subagents: number }>(sql`
    SELECT t.provider_id AS provider, count(*) AS agents,
      sum(t.execution_target = 'cloud') AS cloud, sum(t.parent_thread_id IS NOT NULL) AS subagents
    FROM threads AS t
    WHERE t.created_at >= ${range.start} AND t.created_at < ${end} AND ${countsAsAgent}
    GROUP BY t.provider_id ORDER BY agents DESC
  `);
  const total = (pick: (row: (typeof harnesses)[number]) => number) => harnesses.reduce((sum, row) => sum + pick(row), 0);
  const agents = total((row) => row.agents);

  const sent = readPrompts(deps.db, range), mine = prompts(sent, range);
  const byHour = new Array<number>(24).fill(0);
  mine.hours.forEach((count, hour) => { byHour[hour % 24]! += count; });
  const busiest = Math.max(...byHour);

  // Time in the app is saved per server-local day, in minutes.
  const active = (await timeInApp(deps)).days;
  const minutes = mine.daily.map((_, day) => active[new Date(range.start + offset + day * DAY_MS).toISOString().slice(0, 10)] ?? 0);
  const timed = minutes.reduce((sum, value) => sum + value, 0);

  const runs = new Map<string, number>(), seen = new Set<string>();
  for (const row of await readSkillUseRows(deps.db, range.start, end)) {
    const name = skillNameFromUse(row);
    if (!name || seen.has(`${row.key}\n${name}`)) continue;
    seen.add(`${row.key}\n${name}`);
    runs.set(name, (runs.get(name) ?? 0) + 1);
  }

  const knownModels = models(sent, range).list.filter((model) => model.name !== "Unknown" && model.name !== "Other");
  const knownTotal = knownModels.reduce((sum, model) => sum + model.total, 0);
  const topModels: WrappedTopModel[] = knownTotal > 0
    ? knownModels.slice(0, 3).map((model) => ({
        name: model.name,
        share: Math.max(1, Math.round((model.total / knownTotal) * 100)),
      }))
    : [];

  const tokenData = tokenTotalsDetailed(deps.db, range);

  let commits: number | undefined;
  let monthly: WrappedMonthPoint[] | undefined;
  if (isYear) {
    const monthlyAgents = new Array<number>(12).fill(0);
    const createdRows = deps.db.all<{ createdAt: number }>(sql`
      SELECT t.created_at AS createdAt
      FROM threads AS t
      WHERE t.created_at >= ${range.start} AND t.created_at < ${end} AND ${countsAsAgent}
    `);
    for (const row of createdRows) {
      const local = new Date(row.createdAt + offset);
      if (local.getUTCFullYear() === year) {
        monthlyAgents[local.getUTCMonth()]! += 1;
      }
    }

    const monthlyWritten = new Array<number>(12).fill(0);
    tokenData.dailyWritten.forEach((written, day) => {
      if (written <= 0) return;
      const local = new Date(range.start + offset + day * DAY_MS);
      if (local.getUTCFullYear() === year) {
        monthlyWritten[local.getUTCMonth()]! += written;
      }
    });

    const monthlyCommits = await readYearlyGitCommits(deps, year, range, end);
    commits = monthlyCommits.reduce((sum, value) => sum + value, 0);

    const allMonths: WrappedMonthPoint[] = MONTH_LABELS.map((label, m) => ({
      month: `${year}-${String(m + 1).padStart(2, "0")}`,
      label,
      agents: monthlyAgents[m]!,
      commits: monthlyCommits[m]!,
      written: monthlyWritten[m]!,
    }));
    const isActive = (m: WrappedMonthPoint) => m.agents > 0 || m.commits > 0 || m.written > 0;
    const firstActive = allMonths.findIndex(isActive);
    let lastActive = -1;
    for (let i = allMonths.length - 1; i >= 0; i -= 1) {
      if (isActive(allMonths[i]!)) { lastActive = i; break; }
    }
    monthly = firstActive >= 0 ? allMonths.slice(firstActive, lastActive + 1) : [];
  }

  return {
    month: period,
    agents,
    cloud: total((row) => row.cloud),
    subagents: total((row) => row.subagents),
    prompts: mine.daily.reduce((sum, count) => sum + count, 0),
    // A day with a prompt counts even when the app wasn't counting time yet.
    days: timed > 0 ? minutes.map((value, day) => value || Math.min(mine.daily[day]!, 1)) : mine.daily,
    hours: Math.round(timed / 60),
    topModel: knownModels[0]?.name ?? null,
    ...(topModels.length > 0 ? { topModels } : {}),
    topHarness: harnesses[0] ? deps.providerRegistry.get(harnesses[0].provider)?.info.displayName ?? harnesses[0].provider : null,
    topSkill: [...runs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null,
    peakHour: busiest > 0 ? byHour.indexOf(busiest) : null,
    tokens: tokenData.totals,
    ...(commits !== undefined ? { commits } : {}),
    ...(monthly !== undefined ? { monthly } : {}),
  };
}
