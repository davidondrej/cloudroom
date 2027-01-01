import { getThread, type DbConnection } from "@cloudroom/db";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { cloudroom, isCloudThread } from "./commands.js";
import { onPaidPlan } from "./gpu-offer.js";
import { memoryOffer, savedOffers } from "./memory-offer.js";
import { sandboxThread } from "./sandboxes.js";
import { binding } from "./store.js";

// "CPU maxed out | Click to double" on a running command in a Cloud thread (docs/scopes/sandboxes.md, "Slow commands
// offer more CPUs"). The open chat asks once a command has run a minute (CpuOffer.tsx). Core already writes down where
// each minute's CPU went, so one small read says how long the agent has waited on a full CPU. That read goes straight
// to the sandbox. The click is the approval, as on the memory chip, and the sandbox restarts once the agent stops.

const MINUTE = 60_000, DAY = 86_400_000, MAX_CPUS = 16;
/** How long the agent waited on a full CPU in this sandbox before the chip shows. A click only helps the next command,
 *  and after 10 minutes, 3 in 4 threads had more slow ones coming (a week of real threads, 2026-12-26). */
const ENOUGH_MINUTES = 10;
/** Every CPU over 90% busy, with memory under 90%: more CPUs don't help a sandbox that is short of memory. */
const FULL = 0.9;

/** `cpus`: what the click gives. */
const saved = savedOffers<{ threadId: string; cpus: number; at: number; open: boolean }>("cpu_offer");
/** One new thread a day. It keeps its offer on every slow command until the user answers. */
const mayOffer = (db: DbConnection, threadId: string) => {
  const { quietUntil, offers } = saved.read(db), mine = saved.find(db, threadId);
  return Date.now() >= quietUntil && (mine ? mine.open : !offers.some((offer) => Date.now() - offer.at < DAY));
};

/** Core's line for one minute (core/src/observability/system.rs, `cpu_minute`). */
const minuteSchema = z.object({
  timestamp_ms: z.number(),
  memory_total_bytes: z.number(),
  memory_used_bytes: z.number(),
  agents: z.object({ working: z.number(), waiting: z.number() }),
  cpu_minute: z.object({ total_ms: z.number(), idle_burn: z.boolean().optional() }),
});
/** Prints the CPU count and clock, the full minutes, and last the newest minute, full or not. Only our own servers'
 *  sandboxes, which run metal-agent, can be resized. */
const READ = `[ -e /usr/local/lib/metal/metal-agent ] || exit 1
cpus=$(nproc); echo "$cpus $(date +%s%3N)"; sudo -n cat /var/lib/cloudroom/history/diagnostics.previous.jsonl /var/lib/cloudroom/history/diagnostics.jsonl 2>/dev/null |
grep '"cpu_minute":' | awk -F '"total_ms":' -v full=$((cpus * ${MINUTE * FULL})) '{ last = $0 } $2 + 0 >= full { print } END { print last }' | tail -n 100`;

/** Core may be writing the last line right now. */
const parsed = (line: string): unknown => { try { return JSON.parse(line); } catch { return null; } };

/** What the chip offers now, or when to ask again. Neither: not for this command. */
export async function cpuOffer(deps: AppDeps, threadId: string): Promise<{ cpus?: number; againMs?: number }> {
  const { db } = deps, thread = getThread(db, threadId), sandbox = sandboxThread(binding(db, threadId)?.coreUrl ?? "");
  // Only while the agent works: with only a background job left, a click would restart the sandbox at once and stop it.
  const may = () => mayOffer(db, threadId) && !memoryOffer(db, threadId);
  if (!thread || !isCloudThread(thread) || thread.status !== "active" || !sandbox || cloudroom(deps).sandboxes.onVps(sandbox) || !may() || !(await onPaidPlan(deps))) return {};

  const [head = "", ...lines] = String(await cloudroom(deps).runInCheckout(threadId, READ)).trim().split("\n");
  const [cpus = 0, now = 0] = head.split(" ").map(Number);
  if (!lines.length || !(cpus < MAX_CPUS)) return {};
  const minutes = lines.map((line) => minuteSchema.safeParse(parsed(line)).data).map((minute) => minute
    && minute.cpu_minute.total_ms >= cpus * MINUTE * FULL && minute.memory_used_bytes < minute.memory_total_bytes * FULL
    && !minute.cpu_minute.idle_burn && minute.agents.working + minute.agents.waiting > 0 ? minute.timestamp_ms : 0);
  const newest = minutes.pop() ?? 0, missing = ENOUGH_MINUTES - minutes.filter(Boolean).length;
  if (missing > 0) return { againMs: missing * MINUTE };
  // This command may be a light one: the chip waits for a minute that was full just now.
  if (now - newest > 2 * MINUTE) return { againMs: MINUTE };
  if (!may()) return {};
  const target = Math.min(cpus * 2, MAX_CPUS);
  // New here, or the sandbox has another size since.
  if (saved.find(db, threadId)?.cpus !== target) saved.add(db, { threadId, cpus: target, at: Date.now(), open: true });
  return { cpus: target };
}

export const answerCpuOffer = (deps: AppDeps, threadId: string, action: "accepted" | "dismissed") =>
  saved.answer(deps.db, cloudroom(deps).sandboxes, threadId, action, ({ cpus }) => ({ vcpus: cpus }));
