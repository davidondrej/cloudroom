import Database from "better-sqlite3";
import { existsSync, statSync } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { missingDir, scanFiles, type FileScan } from "./session-files.js";
import { compact, headLines, parseLine, readLines, shorten, type Found, type Line, type Turn } from "./session-import.js";

export type AgentHarness = "acp-antigravity" | "acp-opencode" | "acp-cursor";
type ChatRow = { role: "user" | "assistant"; text: string | null; at: number; model?: string };

const READ_OPTS = { readonly: true, fileMustExist: true, timeout: 0 } as const;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OWN_PROMPT = /\[Cloudroom system prompt\]|<system_instructions>\s*You are working inside (?:Cloudroom|bb)\b/;
const PROBE_DIR = /[\\/](?:\.gui-cloudroom(?:-dev)?|\.bb)[\\/]provider-maintenance-workspace(?:[\\/]|$)/;
const SCRIPT = "run by a script or another app, Cloudroom included", EMPTY = "with no messages", SUBAGENT = "from subagents";
const CURSOR_LEGACY_KEYS = [
  ["composer.composerData", "allComposers", "composerId", "conversation"],
  ["workbench.panel.aichat.view.aichat.chatdata", "tabs", "tabId", "bubbles"],
] as const;

export const isAgentHarness = (harness: string): harness is AgentHarness =>
  harness === "acp-antigravity" || harness === "acp-opencode" || harness === "acp-cursor";

function withDb<T>(path: string, read: (db: Database.Database) => T): T {
  const db = new Database(path, READ_OPTS);
  try { return read(db); } finally { db.close(); }
}

const tableNames = (db: Database.Database) => new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
const columnNames = (db: Database.Database, table: string) => new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((r) => r.name));
const existingOrHome = (dir: string | null | undefined, { exists }: FileScan) => (dir && exists(dir) ? dir : homedir());

function fileUriToPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  if (value.startsWith("file://")) { try { return fileURLToPath(value); } catch { return null; } }
  return isAbsolute(value) ? value : null;
}

function toMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  if (typeof value !== "string" || !value.trim()) return null;
  const iso = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, "$1T$2");
  const at = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(at) ? null : at;
}

function textOf(content: unknown): string | null {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.filter((p: Line) => p?.type === "text" && typeof p.text === "string").map((p: Line) => p.text).join("\n") : "";
  return text.trim() || null;
}

function buildTurns(rows: ChatRow[]): Turn[] {
  const turns: Turn[] = [];
  let model = "unknown";
  for (const row of rows) {
    if (row.model) model = row.model;
    if (!row.text) continue;
    if (row.role === "user") turns.push({ at: row.at, text: row.text, model, replies: [] });
    else {
      const last = turns.at(-1);
      if (!last) continue;
      if (last.replies.length === 0 && row.model) last.model = row.model;
      last.replies.push({ at: row.at, text: row.text });
    }
  }
  return turns;
}

// --- 1. Google Antigravity CLI (`agy`) ---

const antigravityDir = () => process.env.ANTIGRAVITY_CLI_DIR?.trim() || join(homedir(), ".gemini", "antigravity-cli");
// The CLI's folder first, then the Antigravity app's (~/.gemini/antigravity).
const antigravityRoots = () => [...new Set([resolve(antigravityDir()), join(homedir(), ".gemini", "antigravity")])];
const cleanAntigravityUser = (raw: unknown) => textOf(raw)?.replace(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/i, "$1").trim() || null;

function antigravityWorkspace(uris: unknown, { exists }: FileScan): string {
  const list = typeof uris === "string" ? parseLine(uris) : uris;
  if (Array.isArray(list)) for (const uri of list) { const dir = fileUriToPath(uri); if (dir && exists(dir)) return dir; }
  return homedir();
}

function antigravitySummaries(dbPath: string) {
  return withDb(dbPath, (db) => {
    if (!tableNames(db).has("conversation_summaries")) return [];
    const cols = columnNames(db, "conversation_summaries"), opt = (n: string) => (cols.has(n) ? n : "NULL");
    return db.prepare(`SELECT conversation_id AS id, ${opt("title")} AS title, ${opt("preview")} AS preview, ${opt("step_count")} AS steps,
      ${opt("last_modified_time")} AS updatedAt, ${opt("workspace_uris")} AS workspaces, ${opt("parent_conversation_id")} AS parentId, ${opt("nesting_depth")} AS depth
      FROM conversation_summaries`).all() as { id: string; title: string | null; preview: string | null; steps: number | null; updatedAt: unknown; workspaces: unknown; parentId: string | null; depth: number | null }[];
  });
}

export async function antigravitySessions(options: FileScan): Promise<Found[]> {
  const roots = antigravityRoots();
  const rows = roots.flatMap((root, index) => {
    const dbPath = join(root, "conversation_summaries.db");
    if (!existsSync(dbPath)) return [];
    // An unreadable app database must not hide the CLI's chats.
    try {
      return antigravitySummaries(dbPath).map((row) => ({ ...row, root }));
    } catch (error) {
      if (index === 0) throw error;
      return [];
    }
  });

  // Prefer each summary's own transcripts, CLI first. A file can contain only system messages,
  // so wait until after scanning to pick a copy and count each missing chat once.
  const byPath = new Map<string, (typeof rows)[number]>(), pending = new Map<string, string>();
  const candidatePaths = new Set<string>();
  const candidateEntries: Array<{ path: string; row: (typeof rows)[number] }> = [];
  for (const own of [true, false]) for (const row of rows) {
    if (typeof row.id !== "string" || !SAFE_ID.test(row.id) || (options.ids && !options.ids.has(row.id))) continue;
    const subagent = row.parentId?.trim() || (row.depth ?? 0) > 0;
    if (!pending.has(row.id)) pending.set(row.id, subagent ? SUBAGENT : EMPTY);
    if (subagent || (row.steps !== null && row.steps <= 0)) continue;
    for (const root of roots) {
      if ((root === row.root) !== own) continue;
      const logs = join(root, "brain", row.id, ".system_generated", "logs");
      for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
        const path = join(logs, name);
        if (!candidatePaths.has(path)) {
          candidatePaths.add(path);
          candidateEntries.push({ path, row });
        }
      }
    }
  }
  const existsFlags = new Array<boolean>(candidateEntries.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(16, candidateEntries.length) }, async () => {
      while (!options.signal?.aborted && cursor < candidateEntries.length) {
        const idx = cursor++;
        existsFlags[idx] = await access(candidateEntries[idx]!.path).then(() => true, () => false);
      }
    }),
  );
  for (let i = 0; i < candidateEntries.length; i++) {
    if (existsFlags[i]) byPath.set(candidateEntries[i]!.path, candidateEntries[i]!.row);
  }
  const chats = await scanFiles([...byPath.keys()], options, async (path, info) => {
    const row = byPath.get(path)!;
    const lines = await headLines(path, 128 * 1024, info.size).catch(() => [] as Line[]);
    const firstLine = lines.find((line) => line.type === "USER_INPUT" && line.source !== "SYSTEM" && cleanAntigravityUser(line.content));
    if (!firstLine) return null;
    return {
      id: row.id,
      title: shorten(cleanAntigravityUser(firstLine.content)!),
      cwd: homedir(),
      updatedAt: info.mtimeMs,
      path,
      ...(OWN_PROMPT.test(String(firstLine.content ?? "")) ? { skip: SCRIPT } : {}),
    };
  }, 4);
  const found: Found[] = [];
  for (const chat of chats) {
    if (!pending.delete(chat.id)) continue;
    if (chat.skip) { options.exclude(chat.skip); continue; }
    const row = byPath.get(chat.path)!;
    chat.title = shorten(row.title?.trim() || row.preview?.trim() || chat.title);
    chat.updatedAt = toMs(row.updatedAt) ?? chat.updatedAt;
    chat.cwd = antigravityWorkspace(row.workspaces, options);
    found.push(chat);
  }
  for (const reason of pending.values()) options.exclude(reason);
  return found;
}

async function antigravityTurns(path: string): Promise<Turn[]> {
  const rows: ChatRow[] = [];
  for await (const line of readLines(path)) {
    const at = toMs(line.created_at) ?? Date.now();
    if (line.type === "USER_INPUT" && line.source !== "SYSTEM") rows.push({ role: "user", text: cleanAntigravityUser(line.content), at });
    else if (line.type === "PLANNER_RESPONSE") rows.push({ role: "assistant", text: textOf(line.content ?? line.response), at, model: typeof line.model === "string" && line.model ? line.model : undefined });
  }
  return buildTurns(rows);
}

// --- 2. OpenCode (`acp-opencode`) ---

function opencodeDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR?.trim()) return process.env.OPENCODE_DATA_DIR.trim();
  if (process.env.XDG_DATA_HOME?.trim()) return join(process.env.XDG_DATA_HOME.trim(), "opencode");
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "opencode");
  return join(homedir(), ".local", "share", "opencode");
}

const opencodeDbPath = () => {
  const custom = process.env.OPENCODE_DB?.trim();
  return custom && custom !== ":memory:" ? custom : join(opencodeDataDir(), "opencode.db");
};

function opencodeModel(data: Line | null): string | undefined {
  const provider = data?.model?.providerID ?? data?.providerID, id = data?.model?.id ?? data?.modelID;
  if (typeof provider === "string" && typeof id === "string" && provider && id) return `${provider}/${id}`;
  return typeof id === "string" && id ? id : undefined;
}

const opencodeAutoTitle = (title: string | null | undefined) => !title?.trim() || /^New session(?:\s+-|$)/i.test(title.trim());

function opencodeV1Text(msg: { id: string; data: string }, partsStmt: Database.Statement | null): string | null {
  const parsed = parseLine(msg.data);
  const direct = textOf(parsed?.text ?? parsed?.content);
  if (direct || !partsStmt) return direct;
  return textOf((partsStmt.all(msg.id) as { data: string }[]).map((p) => parseLine(p.data)).filter(Boolean));
}

function opencodeDbSessions(dbPath: string, seen: Set<string>, options: FileScan): Found[] {
  if (!existsSync(dbPath)) return [];
  return withDb(dbPath, (db) => {
    const tables = tableNames(db), out: Found[] = [];
    const partsStmt = tables.has("part") ? db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created, id") : null;
    const firstV1 = tables.has("message") ? db.prepare("SELECT id, data FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'user' ORDER BY time_created, id LIMIT 1") : null;
    const firstV2 = tables.has("session_message") ? db.prepare("SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq, time_created, id LIMIT 1") : null;
    for (const table of ["session_v2", "session"] as const) {
      if (!tables.has(table)) continue;
      const cols = columnNames(db, table), opt = (n: string) => (cols.has(n) ? n : "NULL");
      const rows = db.prepare(`SELECT id, ${opt("title")} AS title, ${opt("directory")} AS cwd, ${opt("parent_id")} AS parentId, ${opt("time_updated")} AS updatedAt, ${opt("time_created")} AS createdAt FROM "${table}"`).all() as { id: string; title: string | null; cwd: string | null; parentId: string | null; updatedAt: unknown; createdAt: unknown }[];
      for (const row of rows) {
        if (options.signal?.aborted) return out;
        if (!row.id || seen.has(row.id)) continue;
        seen.add(row.id);
        if (options.ids && !options.ids.has(row.id)) continue;
        if (row.parentId) { options.exclude(SUBAGENT); continue; }
        if (row.cwd && PROBE_DIR.test(row.cwd)) { options.exclude(SCRIPT); continue; }
        const v2Row = table === "session_v2" && firstV2 ? firstV2.get(row.id) as { data: string } | undefined : undefined;
        let first = v2Row ? textOf(parseLine(v2Row.data)?.text ?? parseLine(v2Row.data)?.content) : null;
        if (!first && firstV1) {
          const v1Row = firstV1.get(row.id) as { id: string; data: string } | undefined;
          if (v1Row) first = opencodeV1Text(v1Row, partsStmt);
        }
        if (!first) { options.exclude(EMPTY); continue; }
        if (OWN_PROMPT.test(first)) { options.exclude(SCRIPT); continue; }
        out.push({
          harness: "acp-opencode", id: row.id, title: shorten(opencodeAutoTitle(row.title) ? first : row.title!),
          cwd: existingOrHome(row.cwd, options), updatedAt: toMs(row.updatedAt) ?? toMs(row.createdAt) ?? Date.now(),
          path: dbPath, native: { harness: "acp-opencode", id: row.id, path: dbPath },
        });
      }
    }
    return out;
  });
}

async function opencodeLegacyTurns(storageRoot: string, id: string): Promise<Turn[]> {
  if (!SAFE_ID.test(id)) return [];
  const msgDir = join(storageRoot, "message", id);
  const files = (await readdir(msgDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
  const rows: ChatRow[] = [];
  for (const file of files) {
    const msg = parseLine(await readFile(join(msgDir, file), "utf8").catch(() => ""));
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const mid = typeof msg.id === "string" && SAFE_ID.test(msg.id) ? msg.id : basename(file, ".json");
    let text = textOf(msg.text ?? msg.content);
    if (!text) {
      const partDir = join(storageRoot, "part", mid);
      const partFiles = (await readdir(partDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
      text = textOf(compact(await Promise.all(partFiles.map(async (pf) => parseLine(await readFile(join(partDir, pf), "utf8").catch(() => ""))))));
    }
    rows.push({ role: msg.role, text, at: toMs(msg.time?.created) ?? Date.now(), model: opencodeModel(msg) });
  }
  return buildTurns(rows.sort((a, b) => a.at - b.at));
}

export async function opencodeSessions(options: FileScan): Promise<Found[]> {
  const seen = new Set<string>(), out = opencodeDbSessions(opencodeDbPath(), seen, options);
  const storage = join(opencodeDataDir(), "storage"), sessionRoot = join(storage, "session");
  const files = (await readdir(sessionRoot, { recursive: true }).catch(missingDir)).filter((f) => f.endsWith(".json")).map((f) => join(sessionRoot, f));
  const legacy = await scanFiles(files, options, async (path, info) => {
    const meta = parseLine(await readFile(path, "utf8").catch(() => ""));
    const id = typeof meta?.id === "string" ? meta.id : basename(path, ".json");
    if (!meta || !SAFE_ID.test(id) || seen.has(id)) return null;
    if (meta.parentID || meta.parent_id) return SUBAGENT;
    if (typeof meta.directory === "string" && PROBE_DIR.test(meta.directory)) return SCRIPT;
    const first = (await opencodeLegacyTurns(storage, id))[0]?.text;
    if (!first) return EMPTY;
    if (OWN_PROMPT.test(first)) return SCRIPT;
    return { id, title: shorten(opencodeAutoTitle(meta.title) ? first : meta.title), cwd: typeof meta.directory === "string" ? meta.directory : homedir(), updatedAt: toMs(meta.time?.updated) ?? toMs(meta.time?.created) ?? info.mtimeMs, path: join(storage, `${id}.legacy`), native: { harness: "acp-opencode", moved: true } };
  }, 4);
  return [...out, ...legacy.filter((chat) => !seen.has(chat.id)).map((chat) => ({ ...chat, cwd: existingOrHome(chat.cwd, options) }))];
}

async function opencodeTurns(path: string, id: string): Promise<Turn[]> {
  if (path.endsWith(".legacy")) return opencodeLegacyTurns(dirname(path), id);
  return withDb(path, (db) => {
    const tables = tableNames(db), rows: ChatRow[] = [];
    if (tables.has("session_message")) {
      const v2 = db.prepare("SELECT id, type, data, time_created FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq, time_created, id").all(id) as { id: string; type: "user" | "assistant"; data: string; time_created: unknown }[];
      if (v2.length) {
        const partsStmt = tables.has("session_part") ? db.prepare("SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal") : null;
        for (const row of v2) {
          const data = parseLine(row.data);
          let text = textOf(data?.content ?? data?.text);
          if (!text && row.type === "assistant" && partsStmt) {
            const parts = partsStmt.all(row.id) as { data: string }[];
            text = textOf(parts.map((part) => parseLine(part.data)));
          }
          rows.push({ role: row.type, text, at: toMs(row.time_created) ?? Date.now(), model: opencodeModel(data) });
        }
        return buildTurns(rows);
      }
    }
    if (!tables.has("message")) return [];
    const partsStmt = tables.has("part") ? db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY time_created, id") : null;
    for (const row of db.prepare("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id").all(id) as { id: string; data: string; time_created: unknown }[]) {
      const data = parseLine(row.data), role = data?.role;
      if (role === "user" || role === "assistant") rows.push({ role, text: opencodeV1Text(row, partsStmt), at: toMs(row.time_created) ?? Date.now(), model: opencodeModel(data) });
    }
    return buildTurns(rows);
  });
}

// --- 3. Cursor / Grok Build (`acp-cursor` — IDE + CLI) ---

function cursorUserDir(): string {
  if (process.env.CURSOR_USER_DIR?.trim()) return process.env.CURSOR_USER_DIR.trim();
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Cursor", "User");
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Cursor", "User");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Cursor", "User");
}

const cursorConfigDir = () => process.env.CURSOR_CONFIG_DIR?.trim() || join(homedir(), ".cursor");

function cleanCursorText(raw: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.replace(/<user_info>[\s\S]*?<\/user_info>/gi, "").replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, "").trim();
  const query = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i.exec(stripped);
  return (query ? query[1]!.trim() : stripped) || null;
}

function cursorWorkspaceHint(raw: string): string | null {
  const dir = /Workspace Path:\s*([^\r\n]+)/i.exec(raw)?.[1]?.trim();
  return dir && isAbsolute(dir) ? dir : null;
}

function protoFields(buf: Buffer): { num: number; wire: number; val: Buffer | number }[] {
  const out: { num: number; wire: number; val: Buffer | number }[] = [];
  let i = 0;
  const varint = () => {
    let res = 0n, shift = 0n;
    while (i < buf.length && shift < 70n) {
      const b = buf[i++]!;
      res |= BigInt(b & 127) << shift;
      if (b < 128) return Number(res);
      shift += 7n;
    }
    throw new Error("bad varint");
  };
  while (i < buf.length) {
    const tag = varint(), num = tag >>> 3, wire = tag & 7;
    if (!num) throw new Error("bad tag");
    if (wire === 0) out.push({ num, wire, val: varint() });
    else if (wire === 2 || wire === 1 || wire === 5) {
      const len = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (len < 0 || i + len > buf.length) throw new Error("truncated");
      out.push({ num, wire, val: buf.subarray(i, i + len) });
      i += len;
    } else throw new Error("unsupported wire");
  }
  return out;
}

function readCursorCliStore(dbPath: string, previewOnly = false) {
  return withDb(dbPath, (db) => {
    const empty = (meta: Line) => ({ meta, cwd: null as string | null, rows: [] as ChatRow[], own: false, updatedAt: null as number | null });
    const metaRow = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value: string | Buffer } | undefined;
    const rawMeta = metaRow ? (Buffer.isBuffer(metaRow.value) ? metaRow.value.toString("utf8") : metaRow.value) : "";
    const meta = parseLine(rawMeta.trimStart().startsWith("{") ? rawMeta : Buffer.from(rawMeta, "hex").toString("utf8")) ?? {};
    const getBlob = (id: string | Buffer): Buffer | null => {
      const row = db.prepare("SELECT data FROM blobs WHERE id = ?").get(Buffer.isBuffer(id) ? id.toString("hex") : id) as { data: string | Buffer } | undefined;
      return row ? (Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data)) : null;
    };
    const root = typeof meta.latestRootBlobId === "string" ? getBlob(meta.latestRootBlobId) : null;
    if (!root) return empty(meta);
    let rootFields: ReturnType<typeof protoFields>;
    try { rootFields = protoFields(root); } catch { return empty(meta); }

    const updatedAt = toMs(rootFields.find((f) => f.num === 26 && f.wire === 0)?.val);
    let cwd: string | null = null, own = false;
    const rows: ChatRow[] = [], seen = new Set<string>();
    const push = (role: "user" | "assistant", raw: string | null, at: number) => {
      if (raw) { cwd ??= cursorWorkspaceHint(raw); if (role === "user" && OWN_PROMPT.test(raw)) own = true; }
      const text = role === "user" ? cleanCursorText(raw) : raw?.trim() || null;
      rows.push({ role, text, at });
      return previewOnly && (own || (role === "user" && Boolean(text) && Boolean(cwd)));
    };

    for (const f of rootFields) {
      if (f.num !== 8 || f.wire !== 2 || !Buffer.isBuffer(f.val)) continue;
      const turnBlob = getBlob(f.val);
      if (!turnBlob) continue;
      try {
        for (const tf of protoFields(turnBlob)) {
          if (tf.num !== 1 || tf.wire !== 2 || !Buffer.isBuffer(tf.val)) continue;
          for (const item of protoFields(tf.val)) {
            if (item.wire !== 2 || (item.num !== 1 && item.num !== 2) || !Buffer.isBuffer(item.val)) continue;
            const key = `${item.num}:${item.val.toString("hex")}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const body = getBlob(item.val);
            if (!body) continue;
            const bFields = protoFields(body);
            const texts = bFields.filter((bf) => bf.num === 1 && bf.wire === 2 && Buffer.isBuffer(bf.val)).flatMap((bf) => {
              const part = bf.val as Buffer;
              if (item.num === 2 && part[0] === 0x0a) {
                try { return protoFields(part).filter((sf) => sf.num === 1 && sf.wire === 2 && Buffer.isBuffer(sf.val)).map((sf) => (sf.val as Buffer).toString("utf8")); }
                catch { return [part.toString("utf8")]; }
              }
              return [part.toString("utf8")];
            });
            const stamp = toMs(bFields.find((bf) => (bf.num === 25 || bf.num === 26) && bf.wire === 0)?.val) ?? toMs(meta.createdAt) ?? Date.now();
            if (push(item.num === 1 ? "user" : "assistant", texts.join("\n"), stamp)) return { meta, cwd, rows, own, updatedAt };
          }
        }
      } catch { /* skip malformed turn */ }
    }

    if (!rows.length) {
      for (const f of rootFields) {
        if (f.num !== 1 || f.wire !== 2 || !Buffer.isBuffer(f.val)) continue;
        const hex = f.val.toString("hex");
        if (seen.has(hex)) continue;
        seen.add(hex);
        const msg = parseLine(getBlob(f.val)?.toString("utf8") ?? "");
        if (msg && (msg.role === "user" || msg.role === "assistant")) {
          if (push(msg.role, textOf(msg.content), toMs(msg.timestamp) ?? toMs(meta.createdAt) ?? Date.now())) return { meta, cwd, rows, own, updatedAt };
        }
      }
    }
    return { meta, cwd, rows, own, updatedAt };
  });
}

function cursorIdeMessages(entries: Line[]): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const entry of entries) {
    const kind = entry?.type ?? entry?.role;
    const role = kind === 1 || kind === "user" || kind === "human" ? "user" : kind === 2 || kind === "assistant" || kind === "ai" ? "assistant" : null;
    if (!role) continue;
    const raw = textOf(entry.text ?? entry.content);
    rows.push({ role, text: role === "user" ? cleanCursorText(raw) : raw, at: toMs(entry.createdAt ?? entry.timestamp) ?? Date.now() });
  }
  return rows;
}

function readCursorGlobalTurns(dbPath: string, id: string): Turn[] {
  return withDb(dbPath, (db) => {
    if (!tableNames(db).has("cursorDiskKV")) return [];
    const data = parseLine((db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${id}`) as { value: string } | undefined)?.value ?? "");
    if (!data) return [];
    const headers = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : [];
    if (headers.length) {
      const stmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
      const bubbles = compact(headers.map((h: Line) => h?.bubbleId ? parseLine((stmt.get(`bubbleId:${id}:${h.bubbleId}`) as { value: string } | undefined)?.value ?? "") : null));
      return buildTurns(cursorIdeMessages(bubbles));
    }
    return Array.isArray(data.conversation) ? buildTurns(cursorIdeMessages(data.conversation)) : [];
  });
}

function readCursorLegacyTurns(dbPath: string, id: string): Turn[] {
  return withDb(dbPath, (db) => {
    if (!tableNames(db).has("ItemTable")) return [];
    for (const [key, arr, idField, convField] of CURSOR_LEGACY_KEYS) {
      const items = parseLine((db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? "")?.[arr];
      const match = Array.isArray(items) ? items.find((item: Line) => String(item?.[idField]) === id && Array.isArray(item?.[convField]) && item[convField].length) : null;
      if (match) return buildTurns(cursorIdeMessages(match[convField]));
    }
    return [];
  });
}

async function cursorJsonlTurns(path: string): Promise<Turn[]> {
  const rows: ChatRow[] = [];
  for await (const line of readLines(path)) {
    if (line.role !== "user" && line.role !== "assistant") continue;
    const raw = textOf(line.message?.content ?? line.content);
    rows.push({ role: line.role, text: line.role === "user" ? cleanCursorText(raw) : raw, at: toMs(line.timestamp) ?? Date.now() });
  }
  return buildTurns(rows);
}

export async function cursorSessions(options: FileScan): Promise<Found[]> {
  const found = new Map<string, Found>();
  const keep = (session: Found) => {
    const prev = found.get(session.id);
    if (!prev) { found.set(session.id, session); return; }
    const cwd = session.cwd !== homedir() ? session.cwd : prev.cwd;
    if ((prev.cwd === homedir() && session.cwd !== homedir()) || session.updatedAt > prev.updatedAt) found.set(session.id, { ...session, cwd });
    else if (cwd !== prev.cwd) found.set(session.id, { ...prev, cwd });
  };

  // A. Cursor IDE workspaceStorage (composerId -> folder map + legacy inline chats)
  const userDir = cursorUserDir(), wsMap = new Map<string, string>(), wsRoot = join(userDir, "workspaceStorage");
  for (const dir of await readdir(wsRoot).catch(missingDir)) {
    if (options.signal?.aborted) return [...found.values()];
    const dbPath = join(wsRoot, dir, "state.vscdb");
    if (!existsSync(dbPath)) continue;
    const wsJson = parseLine(await readFile(join(wsRoot, dir, "workspace.json"), "utf8").catch(() => ""));
    const folder = fileUriToPath(wsJson?.folder ?? wsJson?.workspace);
    try {
      withDb(dbPath, (db) => {
        if (!tableNames(db).has("ItemTable")) return;
        for (const [key, arr, idField, convField] of CURSOR_LEGACY_KEYS) {
          const items = parseLine((db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? "")?.[arr];
          if (!Array.isArray(items)) continue;
          for (const entry of items as Line[]) {
            const id = typeof entry?.[idField] === "string" ? entry[idField] : null;
            if (!id) continue;
            if (folder && !wsMap.has(id)) wsMap.set(id, folder);
            if (!Array.isArray(entry[convField]) || !entry[convField].length) continue;
            const msgs = cursorIdeMessages(entry[convField]), first = msgs.find((m) => m.role === "user" && m.text)?.text;
            if (first) keep({ harness: "acp-cursor", id, title: shorten(entry.name || entry.title || first), cwd: existingOrHome(folder, options), updatedAt: toMs(entry.lastUpdatedAt ?? entry.createdAt) ?? msgs.at(-1)?.at ?? Date.now(), path: dbPath });
          }
        }
      });
    } catch { /* ignore unreadable workspace DB */ }
  }

  // B. Cursor IDE globalStorage/state.vscdb (indexed composerData: range only)
  const globalDb = join(userDir, "globalStorage", "state.vscdb");
  if (!options.signal?.aborted && existsSync(globalDb)) {
    try {
      withDb(globalDb, (db) => {
        if (!tableNames(db).has("cursorDiskKV")) return;
        const composers = db.prepare(`SELECT key, json_extract(value, '$.name') AS name, json_extract(value, '$.createdAt') AS createdAt,
          json_extract(value, '$.lastUpdatedAt') AS lastUpdatedAt, json_array_length(value, '$.fullConversationHeadersOnly') AS headerCount,
          json_array_length(value, '$.conversation') AS convCount, json_extract(value, '$.fullConversationHeadersOnly[0].bubbleId') AS firstBubbleId
          FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'`).all() as { key: string; name: string | null; createdAt: unknown; lastUpdatedAt: unknown; headerCount: number | null; convCount: number | null; firstBubbleId: string | null }[];
        const kv = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
        const getJson = (key: string) => parseLine((kv.get(key) as { value: string } | undefined)?.value ?? "");
        for (const row of composers) {
          if (options.signal?.aborted) break;
          const id = row.key.slice("composerData:".length);
          if (!id || id === "empty-state-draft") continue;
          if (options.ids && !options.ids.has(id)) continue;
          if ((row.headerCount ?? 0) === 0 && (row.convCount ?? 0) === 0) { options.exclude(EMPTY); continue; }
          let first = (row.headerCount ?? 0) > 0 && row.firstBubbleId ? (() => { const b = getJson(`bubbleId:${id}:${row.firstBubbleId}`); return b?.type === 1 ? cleanCursorText(textOf(b.text)) : null; })() : null;
          if (!first) {
            const full = getJson(row.key), headers = Array.isArray(full?.fullConversationHeadersOnly) ? full.fullConversationHeadersOnly : [];
            for (const h of headers.slice(0, 8)) {
              if (h?.type !== undefined && h.type !== 1) continue;
              const b = getJson(`bubbleId:${id}:${h?.bubbleId}`);
              if (b?.type === 1) { first = cleanCursorText(textOf(b.text)); if (first) break; }
            }
            if (!first && Array.isArray(full?.conversation)) first = cursorIdeMessages(full.conversation).find((m) => m.role === "user" && m.text)?.text ?? null;
          }
          if (!first) { options.exclude(EMPTY); continue; }
          keep({ harness: "acp-cursor", id, title: shorten(row.name?.trim() || first), cwd: existingOrHome(wsMap.get(id), options), updatedAt: toMs(row.lastUpdatedAt) ?? toMs(row.createdAt) ?? statSync(globalDb).mtimeMs, path: globalDb });
        }
      });
    } catch { /* ignore unreadable global DB */ }
  }

  // C. Cursor CLI JSONL transcripts (~/.cursor/projects/*/agent-transcripts/**/*.jsonl)
  const cfg = cursorConfigDir(), projectsRoot = join(cfg, "projects"), jsonls: string[] = [];
  for (const proj of await readdir(projectsRoot).catch(missingDir)) {
    const txDir = join(projectsRoot, proj, "agent-transcripts");
    for (const file of (await readdir(txDir, { recursive: true }).catch(missingDir)).filter((f) => f.endsWith(".jsonl"))) jsonls.push(join(txDir, file));
  }
  for (const session of await scanFiles(jsonls, options, async (path, info) => {
    const id = basename(path, ".jsonl"), lines = await headLines(path, 128 * 1024, info.size).catch(() => [] as Line[]);
    let first: string | null = null, cwd: string | null = null;
    for (const line of lines) {
      if (line.role !== "user") continue;
      const raw = textOf(line.message?.content ?? line.content);
      if (!raw) continue;
      cwd ??= cursorWorkspaceHint(raw);
      if (OWN_PROMPT.test(raw)) return SCRIPT;
      first = cleanCursorText(raw);
      if (first) break;
    }
    return first ? { id, title: shorten(first), cwd: cwd ?? homedir(), updatedAt: info.mtimeMs, path } : EMPTY;
  }, 4)) keep({ ...session, cwd: existingOrHome(session.cwd, options) });

  // D. Cursor CLI store.db (~/.cursor/chats/**/store.db — skips ~/.cursor/acp-sessions/)
  const chatsRoot = join(cfg, "chats");
  for (const file of (await readdir(chatsRoot, { recursive: true }).catch(missingDir)).filter((f) => basename(f) === "store.db")) {
    if (options.signal?.aborted) break;
    const dbPath = join(chatsRoot, file), id = basename(dirname(dbPath));
    if (options.ids && !options.ids.has(id)) continue;
    try {
      const parsed = readCursorCliStore(dbPath, true);
      if (parsed.own) { options.exclude(SCRIPT); continue; }
      const first = parsed.rows.find((r) => r.role === "user" && r.text)?.text;
      if (!first) { options.exclude(EMPTY); continue; }
      const name = typeof parsed.meta.name === "string" && parsed.meta.name.trim() ? parsed.meta.name.trim() : first;
      keep({ harness: "acp-cursor", id, title: shorten(name), cwd: existingOrHome(parsed.cwd, options), updatedAt: parsed.updatedAt ?? toMs(parsed.meta.createdAt) ?? statSync(dbPath).mtimeMs, path: dbPath });
    } catch { /* skip unreadable store.db */ }
  }

  return [...found.values()];
}

async function cursorTurns(session: Found): Promise<Turn[]> {
  if (session.path.endsWith(".jsonl")) return cursorJsonlTurns(session.path);
  if (basename(session.path) === "store.db") return buildTurns(readCursorCliStore(session.path).rows);
  if (session.path.includes("workspaceStorage")) return readCursorLegacyTurns(session.path, session.id);
  return readCursorGlobalTurns(session.path, session.id);
}

export async function agentTurns(session: Found): Promise<Turn[]> {
  if (session.harness === "acp-antigravity") return antigravityTurns(session.path);
  if (session.harness === "acp-opencode") return opencodeTurns(session.path, session.id);
  return cursorTurns(session);
}
