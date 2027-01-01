import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { AnalyticsTabs } from "@/components/settings/AnalyticsTabs";
import { creditsMapKey, type CreditsMap } from "@/components/settings/CreditsUsageSection";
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
const named = (rows: [string, number][]) => rows.map(([name, credits], i) => ({ id: `thr_demo${i}`, name, credits }));
/** One range as the website sends it (web/lib/credit-map.ts), scaled to its length. */
function sampleRange(scale: number, before: number | null): CreditsMap["30d"] {
  const group = (items: CreditsMap["30d"]["loops"]["items"]) => {
    const scaled = items.map((item) => ({ ...item, credits: item.credits * scale, parts: item.parts.map((part) => ({ ...part, credits: part.credits * scale })) }));
    return { credits: sum(scaled.map((item) => item.credits)), count: scaled.length, items: scaled };
  };
  const loop = (name: string, cron: string, runs: number, agents: number, subagents: number, script: number) => ({ name, cron, runs, credits: agents + subagents + script,
    parts: [{ name: "Its agents", credits: agents }, { name: "Their subagents", credits: subagents }, { name: "Checking for work", credits: script }].filter((part) => part.credits > 0) });
  const model = (name: string, threads: number, extra: number, parts: [string, number][]) => ({ name, threads, credits: extra + sum(parts.map(([, credits]) => credits)), parts: named(parts) });
  const loops = group([loop("PR review (every 15 min)", "*/15 * * * *", 412, 5_200, 3_100, 900), loop("nightly-tests", "0 2 * * *", 30, 4_100, 0, 0), loop("Health watch", "*/10 * * * *", 64, 700, 0, 1_900),
    loop("Sort new issues", "0 * * * *", 88, 1_600, 0, 200), loop("Docs sweep", "0 9 * * 1,4", 9, 900, 300, 0), ...["Changelog", "Dependency check", "Stale branches", "Uptime ping", "Weekly report"].map((name, i) => loop(name, "0 8 * * *", 30, 700 - i * 90, 0, 0))]);
  const threads = group([model("Opus 5.6", 41, 3_200, [["Fix the billing webhook", 2_900], ["Speed up cold starts", 2_100], ["Write the checkout tests", 1_400], ["Recipe site redesign", 900]]),
    model("GPT-6.3 Astra", 22, 1_500, [["Fine-tune the ranker", 2_700], ["Upgrade dependencies", 640]]), model("Gemini 4 Neon", 35, 1_900, [["Docs cleanup", 420]]), model("Haiku 5.5", 12, 300, [["Rename the flags", 120]])]);
  const other = group([{ name: "DeepAPI", credits: 2_400, parts: [{ name: "Web search", credits: 1_500 }, { name: "Scrape", credits: 900 }] }, { name: "GPU", credits: 1_300, parts: [] }, { name: "AI checks", credits: 210, parts: [] }, { name: "Live voice", credits: 90, parts: [] }]);
  const credits = loops.credits + threads.credits + other.credits;
  return { credits, before: before === null ? null : credits * before, loops, threads, other };
}
const sampleMap = (): CreditsMap => ({ perDay: 1_900, "24h": sampleRange(0.04, 0.7), "7d": sampleRange(0.3, 1.2), "30d": sampleRange(1, 0.4) });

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
    client.setQueryData(["cloudroom-account"], { account: { id: "demo", email: "demo@example.invalid" }, planUsage: { plan: "pro", credits: 31_240, creditsLimit: 50_000, resetsAt: new Date(Date.now() + 14 * 86_400_000).toISOString(), extraCredits: 0, extraCreditsTotal: 0 } });
    client.setQueryData(creditsMapKey("demo"), sampleMap());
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
