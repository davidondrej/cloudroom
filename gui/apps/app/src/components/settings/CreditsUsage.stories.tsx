import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { AnalyticsTabs } from "@/components/settings/AnalyticsTabs";
import { creditsWaveKey, type CreditsWave } from "@/components/settings/CreditsUsageSection";
import { projectSkillsQueryKey, systemSkillUsageQueryKey, systemUsageAnalyticsQueryKey } from "@/hooks/queries/query-keys";
import { SettingsStoryChrome } from "../../../.ladle/story-settings-chrome";

// Settings → Analytics with sample data, one sub tab per stat. Add `&tab=models` to the story URL to open a tab.
export default { title: "settings/Credits usage" };

const rand = (i: number) => 0.8 + 0.4 * (((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1);
const work = (h: number) => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 1, 1.2, 0.8, 0.7, 1.2, 1.3, 1.2, 1, 0.7, 0.5][h] ?? 0;
const THREADS: [string, (d: number, h: number) => number][] = [
  ["Fix the billing webhook", (d, h) => (d <= 4 ? 190 * work(h) : 0)],
  ["Speed up cold starts", (d, h) => (d === 3 && h >= 20 && h <= 22 ? 520 : d <= 4 && (h >= 20 || h <= 0) ? 120 : 0)],
  ["Fine-tune the ranker", (d, h) => (d === 1 && h >= 14 && h <= 16 ? 900 : 0)],
  ["Write the checkout tests", (d, h) => (d <= 2 ? 110 * work(h) : 0)],
  ["nightly-tests", (_d, h) => (h === 2 ? 146 : 0)],
];
/** The last 7 days, Mon 12 AM to now, ending 7 days of whole hours ago from this hour. */
function sampleWave(): CreditsWave {
  const end = Math.floor(Date.now() / 3_600_000) * 3_600_000, start = end - 167 * 3_600_000;
  const hours = Array.from({ length: 168 }, (_, i) => {
    const top = THREADS.map(([name, at], k) => ({ name, credits: Math.round(at(Math.floor(i / 24), i % 24) * rand(i + k * 300)) }))
      .filter((thread) => thread.credits > 0).sort((a, b) => b.credits - a.credits);
    return { credits: top.reduce((sum, thread) => sum + thread.credits, 0), top: top.slice(0, 3), threads: top };
  });
  // Threads per day exist for the last 7 days only, as on a new account.
  const day = (i: number) => 29 - Math.floor((167 - i) / 24);
  const days = Array.from({ length: 30 }, (_, i) => i >= 23 ? 0 : Math.round(1100 * (0.4 + rand(i * 7)) * ([0, 6].includes(new Date(Date.now() - (29 - i) * 86_400_000).getUTCDay()) ? 0.3 : 1)));
  hours.forEach((hour, i) => { days[day(i)]! += hour.credits; });
  /** The website's split: threads ranked by credits, the top 4 with a series, plus 9 small threads not shown. */
  const splitOf = (series: { name: string; points: number[] }[], since: string) => {
    const ranked = series.map((thread) => ({ id: `thr_${thread.name.length}demo`, name: thread.name, credits: thread.points.reduce((a, b) => a + b, 0), points: thread.points }))
      .filter((thread) => thread.credits > 0).sort((a, b) => b.credits - a.credits);
    return { since, threads: ranked.length + 9, credits: ranked.reduce((total, thread) => total + thread.credits, 0) + 380, top: ranked.slice(0, 8).map((thread, k) => (k < 4 ? thread : { ...thread, points: undefined })) };
  };
  const perHour = (from: number) => THREADS.map(([name]) => ({ name, points: hours.slice(from).map((hour) => hour.threads.find((thread) => thread.name === name)?.credits ?? 0) }));
  const perDay = THREADS.map(([name]) => ({ name, points: Array.from({ length: 30 }, (_, d) => hours.reduce((total, hour, i) => total + (day(i) === d ? hour.threads.find((thread) => thread.name === name)?.credits ?? 0 : 0), 0)) }));
  const breakdownOf = (total: number, since: string, idleShare: number) => {
    const categories = [
      { key: "subagents", name: "Subagents", credits: Math.round(total * 0.44) },
      { key: "threads", name: "Threads", credits: Math.round(total * 0.28) },
      { key: "loops", name: "Loops", credits: Math.round(total * 0.16) },
      { key: "deepapi", name: "DeepAPI", credits: Math.round(total * 0.12) },
    ];
    return { since, total, categories, idleBurn: Math.round(total * idleShare) };
  };
  const split24 = splitOf(perHour(144), new Date(start + 144 * 3_600_000).toISOString());
  const split7 = splitOf(perHour(0), new Date(start).toISOString());
  const split30 = splitOf(perDay, new Date(start).toISOString());
  return { start: new Date(start).toISOString(), hours: hours.map(({ credits, top }) => ({ credits, top })), days, daysStart: new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10),
    standouts: [{ at: 24 + 15, name: "Fine-tune the ranker", credits: 2700 }, { at: 3 * 24 + 21, name: "Speed up cold starts", credits: 1560 }], standouts24h: [],
    split: { "24h": split24, "7d": split7, "30d": split30 },
    breakdown: { "24h": breakdownOf(split24.credits, split24.since, 0.09), "7d": breakdownOf(split7.credits, split7.since, 0.12), "30d": breakdownOf(split30.credits, split30.since, 0.11) } };
}

const SKILLS: [string, number][] = [["self-archive", 1907], ["room-cli", 1503], ["read-prod-database", 1290], ["deepapi", 942], ["rename", 913], ["triage-bug-reports", 681], ["gpt-review", 490], ["state", 389]];
function skillUsage() {
  return {
    startDate: "2026-08-11",
    days: 90,
    skills: SKILLS.map(([name, total], s) => {
      const raw = Array.from({ length: 90 }, (_, d) => (d < 45 + s * 2 ? 0 : (1 + Math.sin(d / (3 + s) + s)) * rand(d + s * 90)));
      const sum = raw.reduce((a, b) => a + b, 0);
      return { name, total, daily: raw.map((v) => Math.round((v / sum) * total)) };
    }),
  };
}

const DAYS = 30, START = new Date(Date.now() - (DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
const days = (at: (day: number) => number) => Array.from({ length: DAYS }, (_, day) => at(day));
const MODELS: [string, number][] = [["Opus 5.5", 1840], ["GPT-6.1 Sol", 420], ["Sonnet 5.5", 180], ["Kimi K3.1 Pro", 64]];
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
/** One model's tokens on one day, in proportion to how much it is used. */
function tokenDay(model: number, day: number) {
  const written = Math.round((MODELS[model]![1] / 1840) * 2_400_000 * rand(day + model * 40) * (day === 12 ? 2.2 : 1) * (model === 3 && day < 20 ? 0 : 1));
  return { written, read: written * 9, cached: written * 260 };
}
const RANKED: [string, string, number, number][] = [
  ["Billing refactor", "Claude Code", 0.31, 8],
  ["Nightly audit (loop)", "Claude Code", 0.17, 0],
  ["Speed up the search ranker", "Codex", 0.12, 2],
  ["Fix flaky login test", "Claude Code", 0.08, 0],
  ["Docs cleanup", "Codex", 0.06, 0],
  ["Write the checkout tests", "Claude Code", 0.05, 0],
  ["Recipe site redesign", "Claude Code", 0.04, 3],
  ["Upgrade dependencies", "Codex", 0.03, 0],
];
/** The range's tokens written, shared out as the server ranks threads: the top 8, then the rest as one row. */
function rankedThreads(wrote: number) {
  const threads = RANKED.map(([name, agent, part, children], i) => ({
    id: `thr-${i}`,
    projectId: PERSONAL_PROJECT_ID,
    name,
    agent,
    written: Math.round(wrote * part),
    children,
  }));
  return {
    threads,
    otherThreads: {
      count: 23,
      written: wrote - sum(threads.map((thread) => thread.written)),
    },
  };
}
/** The four stats worked out from thread history, as the server sends them. */
function usageAnalytics() {
  const base = { startDate: START, days: DAYS };
  return {
    agentHours: {
      ...base,
      agentHours: {
        local: days((d) => 9 * rand(d)),
        cloud: days((d) => (d === 22 ? 26 : 7 * rand(d + 50))),
        you: days((d) => (d === 22 ? 1.2 : 5 * rand(d + 90))),
      },
    },
    models: {
      ...base,
      models: {
        local: 1502,
        cloud: 1002,
        list: MODELS.map(([name, total], m) => ({
          name,
          total,
          daily: days((d) =>
            Math.round(
              (total / DAYS) * rand(d + m * 40) * (m === 3 && d < 20 ? 0 : 1),
            ),
          ),
        })),
      },
    },
    tokens: {
      ...base,
      tokens: {
        // Two ranges of days: the one before, then this one.
        written: [
          ...days((d) => Math.round(1_600_000 * rand(d + 30))),
          ...days((d) => sum(MODELS.map((_, m) => tokenDay(m, d).written))),
        ],
        read: [
          ...days((d) => Math.round(9_000_000 * rand(d + 60))),
          ...days((d) => sum(MODELS.map((_, m) => tokenDay(m, d).read))),
        ],
        cached: [
          ...days((d) => Math.round(260_000_000 * rand(d + 90))),
          ...days((d) => sum(MODELS.map((_, m) => tokenDay(m, d).cached))),
        ],
        models: MODELS.map(([name], m) => ({
          name,
          written: days((d) => tokenDay(m, d).written),
          read: days((d) => tokenDay(m, d).read),
          cached: days((d) => tokenDay(m, d).cached),
        })),
        top: Array.from({ length: DAYS }, (_, d) =>
          THREADS.slice(0, 3).map(([name], k) => {
            const written = Math.round(
              (d === 12 && k === 0 ? 3_100_000 : 700_000 / (k + 1)) *
                rand(d + k),
            );
            return { name, written, read: written * 8, cached: written * 240 };
          }),
        ),
        // Every thread ranked by tokens written in the range; a parent counts its children.
        ...rankedThreads(
          sum(days((d) => sum(MODELS.map((_, m) => tokenDay(m, d).written)))),
        ),
      },
    },
    prompts: {
      ...base,
      prompts: {
        daily: days((d) => Math.round(70 * rand(d))),
        hours: Array.from({ length: 168 }, (_, i) =>
          Math.round(18 * work(i % 24) * rand(i) * (i >= 120 ? 0.3 : 1)),
        ),
      },
    },
  };
}

export function Analytics() {
  const client = useQueryClient(), navigate = useNavigate();
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab) navigate(`?tab=${tab}`, { replace: true });
  }, [navigate]);
  useState(() => {
    client.setQueryData(["cloudroom-account"], { account: { id: "demo", email: "demo@example.invalid" }, planUsage: { plan: "pro", credits: 31_240, creditsLimit: 50_000, resetsAt: null, extraCredits: 0, extraCreditsTotal: 0 } });
    client.setQueryData(creditsWaveKey("demo"), sampleWave());
    client.setQueryData(systemSkillUsageQueryKey("90"), skillUsage());
    client.setQueryData(projectSkillsQueryKey(PERSONAL_PROJECT_ID), { skills: SKILLS.map(([name]) => ({ name })) });
    for (const [metric, usage] of Object.entries(usageAnalytics())) client.setQueryData(systemUsageAnalyticsQueryKey(metric, "30"), usage);
    return null;
  });
  return (
    <SettingsStoryChrome activeSection="analytics">
      <div>
        <nav aria-label="Settings pages" className="mb-6 flex flex-wrap gap-1 border-b border-border pb-2">
          {["Account", "Analytics"].map((label) => (
            <span key={label} className={cn("rounded-md px-2.5 py-1 text-sm text-muted-foreground", label === "Analytics" && "bg-accent text-foreground")}>{label}</span>
          ))}
        </nav>
        <AnalyticsTabs />
      </div>
    </SettingsStoryChrome>
  );
}
