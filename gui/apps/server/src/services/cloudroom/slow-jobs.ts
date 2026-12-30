import { events, getThread, readSingleSetting, upsertSettingValue, type DbQueryConnection } from "@cloudroom/db";
import { extractShellCommandFromString } from "@cloudroom/thread-view";
import { and, desc, eq, gt, lt, sql, type SQL } from "drizzle-orm";
import { binding } from "./store.js";

// Which commands in Cloud threads look like GPU work, and the slow ones this computer saw. When one starts again in any
// chat of its project, the GPU chip shows right away (gpu-offer.ts; docs/scopes/gpus.md, "Slow jobs offer a GPU").

/** Broad on purpose (David, 2026-12-20): anything that smells like 3D, AI models, speech, images or video. A missed word
 *  means no offer, while a wrong match costs one cheap check. */
const WORDS =
  /blend|render|\b3d\b|bpy|cycles|\bscene|\bframes?\b|export|train|epoch|\bloss\b|fine-?tun|lora|\bmodels?\b|checkpoint|ckpt|weights|inference|embed|llm|llama|gguf|transformers|torch|tensor|cuda|\bgpu\b|neural|whisper|transcri|speech|audio|\bstems?\b|diffusion|sdxl|flux|comfy|images?\b|photos?\b|video|upscal|yolo|detect|segment|colmap|splat|rembg|learning rate|subtitl|caption|\bsrt\b|qwen|gemma|mi[sx]tral|deepseek|hugging ?face|\bbert|esrgan|gfpgan|controlnet|inpaint|img2|txt2|dreambooth|demucs|vocals|musicgen|diari[sz]|pyannote|nerf|gaussian|photogrammetry|denois|depth map|\bposes?\b|pictures?\b|keras|\bjax\b|resnet|\bu-?net\b|\bcnn\b|\bgan\b|reinforcement/i;
const ON_GPU_ALREADY = /room-cli gpu/;
// Like thread-view's MAC_REMOTE_CMD_RE, match a command, not a mention in a model prompt.
const ON_USER_COMPUTER =
  /(?:^|[;&|\n(])\s*(?:\w+=(?:"[^"]*"|'[^']*'|[^\s"']\S*)\s+)*(?:timeout\s+(?:-\S+\s+)*\S+\s+)?(?:\S*\/)?(?:room-cli|cloudroom)\s+(?:mac|local)\s+run\b/;
/** What the check gets to read. `said` is the agent's last sentence or two: without them, `python run.py` could be anything. */
const MAX_COMMAND = 4_000, MAX_SAID = 400;
const KEY = "cloudroom_slow_gpu_jobs", SLOW_MS = 5 * 60_000, KEPT = 50, KEPT_MS = 30 * 86_400_000;

export type Item = { threadId: string; itemId: string };
type Run = { threadId: string; command: string };
type SlowRun = Run & { ms: number; at: number };

/** A command that looks like GPU work, and what the agent said right before it. Only in the same turn: older words may be
 *  about other work. Null for other commands, and for one that started after `startedBy`. */
export function gpuJobOf(db: DbQueryConnection, { threadId, itemId }: Item, startedBy = Infinity): { command: string; said: string; startedAt: number } | null {
  const field = (path: string) => sql<string | null>`json_extract(${events.data}, ${path})`;
  const command = sql<string | null>`coalesce(${field("$.item.command")}, ${field("$.item.arguments.command")}, ${field("$.item.description")})`;
  const newest = (...is: SQL[]) =>
    db.select({ sequence: events.sequence, at: events.createdAt, text: field("$.item.text"), command }).from(events)
      .where(and(eq(events.threadId, threadId), ...is)).orderBy(desc(events.sequence)).limit(1).get();
  // Written out as in schema.ts, so SQLite uses the item's own indexes.
  const task = itemId.startsWith("task:");
  const start = newest(eq(events.itemId, itemId), task ? sql`${events.type} = 'item/backgroundTask/progress' AND ${events.itemKind} = 'backgroundTask'` : sql`${events.type} IN ('item/started', 'item/completed', 'item/backgroundTask/completed')`);
  if (typeof start?.command !== "string" || start.at > startedBy) return null;
  const before = lt(events.sequence, start.sequence);
  const inTurn = gt(events.sequence, newest(before, eq(events.type, "turn/started"))?.sequence ?? 0);
  const text = newest(before, inTurn, eq(events.type, "item/completed"), eq(events.itemKind, "agentMessage"))?.text ?? "";
  // A background job only shows Claude's name for it. The call it came from has that name and the real command.
  const real = task && newest(before, inTurn, eq(events.type, "item/started"), eq(field("$.item.arguments.description"), start.command))?.command;
  const job = { command: (extractShellCommandFromString(real || start.command) ?? "").slice(0, MAX_COMMAND), said: (real ? `${text}\n${start.command}` : text).trim().slice(-MAX_SAID), startedAt: start.at };
  if (ON_GPU_ALREADY.test(job.command) || ON_USER_COMPUTER.test(job.command)) return null;
  return WORDS.test(job.command) || WORDS.test(job.said) ? job : null;
}

/** What a command runs: Blender, else its script (`train.py`), else its first real word (`whisper`). */
const programOf = (command: string) => {
  const words = command.replace(/^\s*#.*$/gm, "").replace(/(^|[;&\n])\s*(cd|source|\.|export|set|mkdir)\s[^;&\n]*/g, " ").split(/[\s;&|()'"]+/).map((word) => word.split("/").pop()!)
    .filter((word) => word && !/^-|=|^([\d.]+[smh]?|sudo|env|time|timeout|nice|nohup|exec|bash|sh|python[\d.]*|uv|run|poetry|conda|npx)$/.test(word));
  return words.find((word) => word === "blender") ?? words.find((word) => /\.(py|sh|[cm]?[jt]s)$/.test(word)) ?? words[0];
};

/** The same program in the same project and account. Never true for a deleted thread's runs. */
function alike(db: DbQueryConnection, a: Run, b: Run): boolean {
  const home = ({ threadId }: Run) => { const thread = getThread(db, threadId); return thread && !thread.deletedAt ? `${thread.projectId} ${binding(db, threadId)?.accountId}` : threadId; };
  const program = programOf(a.command);
  return program !== undefined && program === programOf(b.command) && home(a) === home(b);
}

const kept = (db: DbQueryConnection) => ((readSingleSetting(db, KEY) ?? []) as SlowRun[]).filter((run) => run.at > Date.now() - KEPT_MS && !ON_USER_COMPUTER.test(run.command));

/** A command in a Cloud thread worked: one that looks like GPU work and took minutes is kept, instead of its last run. */
export function noteSlowRun(db: DbQueryConnection, item: Item, endedAt: number): void {
  try {
    const job = gpuJobOf(db, item, endedAt - SLOW_MS);
    if (!job) return;
    const run = { threadId: item.threadId, command: job.command.slice(0, 500), ms: endedAt - job.startedAt, at: endedAt };
    upsertSettingValue(db, KEY, [run, ...kept(db).filter((old) => !alike(db, old, run))].slice(0, KEPT), Date.now());
  } catch { /* Runs while the chat is saved. An error would freeze that chat, all for a faster chip. */ }
}

/** The last slow run of this program in this project. */
export function lastSlowRun(db: DbQueryConnection, now: Run): Pick<SlowRun, "command" | "ms"> | undefined {
  const last = kept(db).find((run) => alike(db, run, now));
  return last && { command: last.command, ms: last.ms };
}
