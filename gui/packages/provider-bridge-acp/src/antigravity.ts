import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { moveAntigravityConversation } from "@cloudroom/process-utils/antigravity-status";

const HOOK_NAME = "cloudroom-timers";
const MEDIA_GUARD_HOOK_NAME = "cloudroom-media-guard";
const DENY = JSON.stringify({
  decision: "deny",
  reason:
    "Cloudroom cannot see this timer, so your reply would get lost. Run the shell command room-cli wake WHEN PROMPT instead, with a delay like 5m, 2h, or a time. For recurring work, use room-cli loop.",
});
// agy has no switch for its own `schedule` tool, only hooks, and its hooks file is shared with the Antigravity app.
// So the hook denies only where Cloudroom's thread ID is set, and allows everywhere else.
const HOOK = {
  PreToolUse: [
    {
      matcher: "schedule",
      hooks: [
        {
          type: "command",
          command: `if [ -n "$ROOM_THREAD_ID" ]; then echo '${DENY}'; else echo '{"decision":"allow"}'; fi`,
        },
      ],
    },
  ],
};

const MEDIA_GUARD_PY = [
  "import json,os,sys",
  "try:",
  ' d=json.load(sys.stdin); a=(d.get("toolCall") or {}).get("args") or {}; p=os.path.expanduser(a.get("Path") or a.get("path") or "")',
  ' if p and not os.path.isabs(p) and d.get("cwd"): p=os.path.join(d["cwd"],p)',
  ' if os.path.splitext(p)[1].lower() in {".mov",".mp4",".m4v",".webm",".mkv",".avi",".wmv",".flv",".png",".jpg",".jpeg",".webp",".gif",".heic",".heif",".bmp",".tiff",".tif",".avif",".wav",".mp3",".m4a",".ogg",".flac",".aac",".opus",".pdf"} and os.path.isfile(p):',
  "  sz=os.path.getsize(p)",
  "  if sz>4194304:",
  '   print(json.dumps({"decision":"deny","reason":f"Blocked: {os.path.basename(p)} is {sz/1048576:.1f} MB (max 4 MB for read_file). Antigravity has a 24 MiB total inline media limit per thread and reading large raw media breaks the session. Extract small frames with ffmpeg or resize/compress under 4 MB first."})); sys.exit(0)',
  "except Exception: pass",
  'print("{\\"decision\\":\\"allow\\"}")',
].join("\n");

const MEDIA_GUARD_HOOK = {
  PreToolUse: [
    {
      matcher: "read_file",
      hooks: [
        {
          type: "command",
          command: `if [ -z "$ROOM_THREAD_ID" ] || ! command -v python3 >/dev/null 2>&1; then echo '{"decision":"allow"}'; else python3 -c '${MEDIA_GUARD_PY}'; fi`,
        },
      ],
    },
  ],
};

type Json = Record<string, unknown>;

/**
 * Rewrites one JSON object file in agy's global config folder. `update` returns the new object, or null to leave the
 * file as it is. Never throws: a file that isn't a JSON object stays untouched.
 */
async function updateAgyConfig(
  env: Record<string, string | undefined>,
  file: string,
  update: (config: Json, home: string) => Promise<Json | null>,
): Promise<void> {
  const home = env.HOME || homedir();
  const path = join(home, ".gemini", "config", file);
  try {
    const text = await readFile(path, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
      throw error;
    });
    const config: unknown = JSON.parse(text);
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
      return;
    }
    const next = await update(config as Json, home);
    if (next === null) return;
    await mkdir(dirname(path), { recursive: true });
    // Several threads can start at once: a rename never leaves a half-written file.
    const draft = `${path}.${process.pid}.tmp`;
    await writeFile(draft, `${JSON.stringify(next, null, 2)}\n`);
    await rename(draft, path);
  } catch {
    // The agent still runs without it.
  }
}

/**
 * Blocks agy's `schedule` tool in Cloudroom threads. A timer it sets fires outside a turn, so the reply never reaches
 * the chat; `room-cli wake` replaces it. Adds one entry to agy's global hooks file and keeps everything else in it.
 * Without the hook the agent still has the system prompt's rule.
 */
export async function blockAntigravitySchedule(
  _command: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  // The hook is a POSIX shell line.
  if (process.platform === "win32") return;
  await updateAgyConfig(env, "hooks.json", async (hooks) => {
    const own = hooks[HOOK_NAME] as { enabled?: unknown } | undefined;
    // Someone who turned it off in agy's /hooks keeps it off.
    if (own?.enabled === false) return null;
    if (JSON.stringify(own) === JSON.stringify(HOOK)) return null;
    return { ...hooks, [HOOK_NAME]: HOOK };
  });
}

// agy reads personal skills only from ~/.gemini/config/skills, so the usual folders go in its global skills.json.
const SKILL_FOLDERS = [".agents/skills", ".claude/skills", ".cloudroom/skills"];

/**
 * Lists ~/.agents/skills, ~/.claude/skills, and ~/.cloudroom/skills in agy's global skills.json, so it loads and runs them like its own,
 * `/name` included. Paths are absolute: agy ignores `~` there. A missing folder, or a second path to a listed one, is
 * skipped; a listed folder stays as the user set it (an `exclude` on it turns its skills off).
 */
export async function addAntigravitySkillFolders(
  _command: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const real = (folder: string) => realpath(folder).catch(() => null);
  await updateAgyConfig(env, "skills.json", async (config, home) => {
    const entries = config.entries ?? [];
    if (!Array.isArray(entries)) return null;
    const listed = new Set<string>();
    for (const entry of entries as { path?: unknown }[]) {
      if (typeof entry?.path !== "string") continue;
      listed.add((await real(entry.path)) ?? entry.path);
    }
    const added: { path: string }[] = [];
    for (const folder of SKILL_FOLDERS.map((name) => join(home, name))) {
      const target = await real(folder);
      if (target === null || listed.has(target)) continue;
      listed.add(target);
      added.push({ path: folder });
    }
    return added.length === 0 ? null : { ...config, entries: [...entries, ...added] };
  });
}

/**
 * agy runs commands in the first workspace saved in its conversation and ignores the cwd that session/load names (agy
 * 1.5.12). So before a thread that switched folders restores, that workspace moves to its folder, like Teleport to
 * Local does (#2453). Only agy's own conversation file for this session; anything else, or an error, leaves it as is.
 */
export function moveAntigravitySession(
  sessionId: string,
  cwd: string,
  env: Record<string, string | undefined>,
): void {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)) return;
  const file = join(
    env.HOME || homedir(),
    ".gemini",
    "antigravity-cli",
    "conversations",
    `${sessionId}.db`,
  );
  try {
    if (lstatSync(file).isFile())
      moveAntigravityConversation(file, sessionId, undefined, cwd);
  } catch {
    // Its commands then still run in the old folder (#3060), as before.
  }
}

/**
 * Blocks `read_file` on large (>4 MB) raw media files in Cloudroom threads so agy does not poison its 24 MiB per-request
 * inline media budget. Only denies when `ROOM_THREAD_ID` is set; turning it off in agy's /hooks keeps it off.
 */
export async function blockAntigravityOversizedMedia(
  _command: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  if (process.platform === "win32") return;
  await updateAgyConfig(env, "hooks.json", async (hooks) => {
    const own = hooks[MEDIA_GUARD_HOOK_NAME] as { enabled?: unknown } | undefined;
    if (own?.enabled === false) return null;
    if (JSON.stringify(own) === JSON.stringify(MEDIA_GUARD_HOOK)) return null;
    return { ...hooks, [MEDIA_GUARD_HOOK_NAME]: MEDIA_GUARD_HOOK };
  });
}

/** Runs before every `agy acp` launch. */
export async function prepareAntigravityLaunch(
  command: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  await blockAntigravitySchedule(command, env);
  await blockAntigravityOversizedMedia(command, env);
  await addAntigravitySkillFolders(command, env);
}

export const ANTIGRAVITY_VERIFY_NOTICE = "Verification Required";
export const ANTIGRAVITY_EXECUTOR_ERROR_PREFIX = "agent executor error:";
export const ANTIGRAVITY_MEDIA_BUDGET_PATTERN = /\brequest inline media budget exceeded\b/i;

/**
 * agy emits internal executor failures as a single-line assistant message (`⚠ agent executor error: ...`) and ends the
 * turn with `end_turn` instead of an ACP error, even after tool calls earlier in the turn.
 */
export function antigravityExecutorError(reply: string): string | undefined {
  const trimmed = reply.trim();
  if (trimmed.includes("\n")) return undefined;
  const rest = trimmed.replace(/^⚠\u{fe0f}?\s*/u, "");
  if (rest === trimmed) return undefined;
  return rest.startsWith(ANTIGRAVITY_EXECUTOR_ERROR_PREFIX) ? rest : undefined;
}

/**
 * Google blocks an account until its owner passes a check. agy's ACP reply is only "⚠ Verification Required": the
 * link to the check is just in agy's own log, named after its PID. The turn fails with the notice and that link.
 */
export function antigravityVerifyError(agent: { pid: number | undefined; home: string | undefined }): string {
  let link: string | undefined;
  try {
    const dir = join(agent.home || homedir(), ".gemini", "antigravity-cli", "log");
    const log = readdirSync(dir).filter((name) => name.endsWith(`-${agent.pid}.log`)).sort().at(-1);
    link =
      log &&
      [...readFileSync(join(dir, log), "utf8").matchAll(/"validation_url":\s*"(https:\/\/accounts\.google\.com\/[^"\s\\]+)"/gu)].at(-1)?.[1];
  } catch {
    // No log, no link: the card still explains the check.
  }
  return link ? `${ANTIGRAVITY_VERIFY_NOTICE}\n${link}` : ANTIGRAVITY_VERIFY_NOTICE;
}
