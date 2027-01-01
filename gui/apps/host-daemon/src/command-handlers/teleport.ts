import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract";
import { runGit } from "@cloudroom/host-workspace";
import {
  ensureDataTempDir,
  execPortableFile,
  findCliExecutable,
  resolveContainedPath,
} from "@cloudroom/process-utils";
import { userExecutableProcessOptions } from "../user-executable-env.js";
import { requireResolvedWorkspaceForCommand } from "../workspace-resolution.js";
import type {
  CommandDispatchOptions,
  CommandOf,
} from "../command-dispatch-support.js";

const excluded = new Set([
  ".git",
  "node_modules",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".turbo",
  ".pnpm-store",
  "target",
  ".DS_Store",
  ".cloudroom",
  ".cloudroom-imported",
]);
type Source = {
  path: string;
  source: string;
  size: number;
  sha256: string;
  kind: "native" | "lineage" | "context" | "project" | "attachment";
  executable: boolean;
  frozen?: string;
  symlink?: boolean;
};
type Capture = { nativeId: string; files: Source[]; omitted: string[] };
// A mentioned file is read on a handle that no link anywhere in its path led to
// (macOS: O_NOFOLLOW_ANY, which Node has no name for; Linux: the kernel's own
// path for the handle), and O_NONBLOCK keeps a FIFO from hanging the open, as
// in site-files.ts. macOS rejects O_NOFOLLOW together with O_NOFOLLOW_ANY
// (EINVAL), and O_NOFOLLOW_ANY already covers the last part.
const TRANSFER_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0));
const signature = (s: Awaited<ReturnType<typeof stat>>) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** Agents that keep each conversation in one SQLite file, and the query that finds its ID there. */
const DATABASES: Partial<Record<string, { name: string; path: (id: string) => string; identity: string }>> = {
  antigravity: {
    name: "Antigravity",
    path: (id) => join(homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`),
    identity: "SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1",
  },
  grok: {
    name: "Grok Build",
    path: (id) => join(process.env.GROK_HOME || join(homedir(), ".grok"), "agent-host", "sessions", id, "session.sqlite"),
    identity: "SELECT 1 FROM ItemTable WHERE key='agentHost:sessionManifest' AND json_extract(value,'$.sessionId')=?",
  },
};

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of file.createReadStream({ autoClose: false }))
      hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

async function nativePath(
  command: CommandOf<"thread.teleport">,
  harness: string,
  threadId: string,
  nativeId: string,
  optional = false,
): Promise<string | null> {
  let found: string[] = [];
  if (harness === "pi") {
    const configured =
      process.env.ROOM_PI_BRIDGE_SESSION_DIR?.trim() ||
      process.env.BB_PI_BRIDGE_SESSION_DIR?.trim();
    const roots = configured
      ? [resolve(configured)]
      : [
          join(homedir(), ".gui-cloudroom", "pi-bridge-sessions"),
          join(homedir(), ".bb", "pi-bridge-sessions"),
        ];
    for (const root of roots) {
      for (const id of [nativeId, threadId]) {
        const path = join(root, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
        if (
          await stat(path).then(
            (s) => s.isFile(),
            () => false,
          )
        ) {
          found = [path];
          break;
        }
      }
      if (found.length) break;
    }
  } else if (harness === "claude-code") {
    const root = join(
      process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      "projects",
    );
    for (const entry of await readdir(root, { withFileTypes: true }).catch(
      () => [],
    )) {
      const path = join(root, entry.name, `${nativeId}.jsonl`);
      if (
        entry.isDirectory() &&
        (await stat(path).then(
          (s) => s.isFile(),
          () => false,
        ))
      )
        found.push(path);
    }
    // Teleport to Local leaves the old worktree's copy behind. Only the parent's workspace is known here.
    if (found.length > 1 && threadId === command.threadId) {
      const cwd = command.workspaceContext.workspacePath;
      const resolved = await realpath(cwd).catch(() => cwd);
      const folders = [cwd, resolved].map((path) => path.replace(/[^a-zA-Z0-9]/g, "-"));
      const current = found.filter((path) => folders.includes(basename(dirname(path))));
      if (current.length === 1) return current[0]!;
    }
  } else if (harness === "cursor") {
    const path = join(
      homedir(),
      ".cursor",
      "acp-sessions",
      nativeId,
      "meta.json",
    );
    if (
      /^[a-f0-9-]{36}$/.test(nativeId) &&
      (await stat(path).then(
        (s) => s.isFile(),
        () => false,
      ))
    )
      found = [path];
  } else {
    found = await codexRollouts((name) => name.endsWith(`-${nativeId}.jsonl`));
  }
  if (found.length === 1) return found[0]!;
  // An archived child that never started saved no conversation; there is nothing to lose (#1767).
  if (!found.length && optional) return null;
  throw new Error(
    `Saved ${harness} conversation is unavailable for ${threadId}; local history was not changed`,
  );
}

/** Codex rollout files whose names match, searched in Codex's order: active sessions, then archived ones. */
async function codexRollouts(match: (name: string) => boolean) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  const found: string[] = [];
  async function visit(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && match(entry.name)) found.push(path);
    }
  }
  for (const directory of ["sessions", "archived_sessions"]) {
    await visit(join(home, directory)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  return found;
}

/** Each saved conversation's size, and a Codex fork's parents', read before anything stops so the check refuses
 *  what capture would (#2280). A missing file is left to capture, which says why. */
async function nativeSizes(command: CommandOf<"thread.teleport">) {
  const files: Omit<Source, "source">[] = [];
  const fits = async (path: string, source: string, kind: Source["kind"]) => {
    const { size } = await lstat(source);
    files.push({ path, size, sha256: "", kind, executable: false });
    return size <= HOST_ARTIFACT_MAX_BYTES;
  };
  for (const session of command.sessions ?? []) {
    // Its export is the slow part, and capture bounds it.
    if (session.harness === "opencode") continue;
    const parent = session.threadId === command.threadId;
    const kind = parent ? "native" : "context";
    const database = DATABASES[session.harness];
    const source =
      database
        ? CONVERSATION_ID.test(session.nativeId)
          ? database.path(session.nativeId)
          : null
        : await nativePath(command, session.harness, session.threadId, session.nativeId, true);
    if (!source || !(await fits(session.threadId, source, kind).catch(() => false))) continue;
    if (!parent || session.harness !== "codex") continue;
    let path: string = source;
    for (let depth = 0; depth < 64; depth++) {
      const base = await firstLine(path).then(
        (line) => JSON.parse(line).payload?.history_base,
        () => undefined,
      );
      const id = base?.thread_id === undefined ? "" : String(base.thread_id);
      const [found] = id
        ? await codexRollouts(
            (name) =>
              name.endsWith(`-${id}.jsonl`) || name.endsWith(`_${id}.jsonl`),
          )
        : [];
      if (!found || !(await fits(basename(found), found, "lineage"))) break;
      path = found;
    }
  }
  return files;
}

async function firstLine(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const line of file.readLines({ autoClose: false })) return line;
    return "";
  } finally {
    await file.close();
  }
}

/** `<data folder>/.cloudroom-tmp/teleport/<thread>[/<transfer>]`: owner-only and on the deny-read list. */
export const teleportStagingPath = (dataDir: string, threadId: string, transferId = "") =>
  join(ensureDataTempDir(dataDir), "teleport", threadId, transferId);

const captures = new Map<string, Promise<unknown>>();
export function captureTeleport(
  command: CommandOf<"thread.teleport">,
  options: CommandDispatchOptions,
) {
  const key = `${command.threadId}:${command.transferId}`;
  const work = (captures.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => runCapture(command, options));
  captures.set(key, work);
  const release = () => {
    if (captures.get(key) === work) captures.delete(key);
  };
  void work.then(release, release);
  return work;
}

async function runCapture(
  command: CommandOf<"thread.teleport">,
  options: CommandDispatchOptions,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(command.threadId))
    throw new Error("Invalid thread identity");
  if (command.action === "size") return { files: await nativeSizes(command) };
  // Staged outside every sandbox's reach: a sandboxed agent can write its
  // thread storage, so it could edit capture.json there and have the daemon
  // copy any file (docs/scopes/security.md, chat image copies).
  const root = teleportStagingPath(
    options.dataDir,
    command.threadId,
    command.transferId,
  );
  await mkdir(root, { recursive: true, mode: 0o700 });
  const capturePath = join(root, "capture.json");
  if (command.action === "import") {
    const session = command.sessions?.[0];
    if (session?.harness !== "opencode" || !command.file)
      throw new Error("Unsupported Teleport import");
    const cwd = await realpath(command.workspaceContext.workspacePath);
    const imported = await runOpenCode("import", command.file, cwd, root, options);
    // OpenCode 2 keeps a chat it already has instead of adding its new
    // messages. Only a copy with the same messages, as a retried move leaves,
    // counts as imported; resuming an older one would lose turns.
    if (imported.stderr.includes("Session already exists")) {
      const messages = (text: string) => {
        const list = (JSON.parse(text) as OpenCodeExport).messages;
        return Array.isArray(list) ? JSON.stringify(list) : undefined;
      };
      const local = messages(
        (await runOpenCode("export", session.nativeId, cwd, root, options)).stdout,
      );
      if (!local || local !== messages(await readFile(command.file, "utf8")))
        throw new Error(
          `OpenCode already has an older copy of this chat and can't update it, so the thread stays in Cloud. To move it, delete that copy with \`opencode session delete ${session.nativeId}\`, then try again.`,
        );
    }
    return { nativeId: session.nativeId };
  }
  if (command.action === "read") {
    const capture = JSON.parse(await readFile(capturePath, "utf8")) as Capture;
    const index = command.index;
    const file = index === undefined ? undefined : capture.files[index];
    if (!file) throw new Error("Transfer file does not exist");
    if (!file.frozen) {
      const frozen = join(root, `file-${index}`);
      const existing = await lstat(frozen).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        },
      );
      if (!existing) {
        // Read through a handle that follows no link, and only while the real
        // path capture saw still leads to it: a folder swapped for a link since
        // then could lead out of the workspace.
        const unsupported = new Error(`Unsupported transfer file: ${file.path}`);
        const source = await open(file.source, TRANSFER_READ_FLAGS).catch(
          (error: NodeJS.ErrnoException) => {
            if (["ELOOP", "EMLINK", "ENOTDIR"].includes(error.code ?? ""))
              throw unsupported;
            throw error;
          },
        );
        const temporary = `${frozen}.${randomUUID()}`;
        try {
          const before = await source.stat();
          const named = await lstat(file.source);
          if (
            !before.isFile() ||
            before.size > 4 * 1024 ** 3 ||
            // A second name could be a file the agent may not read.
            (file.kind === "project" && before.nlink !== 1) ||
            (process.platform === "linux" &&
              (await readlink(`/proc/self/fd/${source.fd}`)) !== file.source) ||
            (await realpath(file.source)) !== file.source ||
            named.dev !== before.dev ||
            named.ino !== before.ino
          )
            throw unsupported;
          await writeFile(
            temporary,
            source.createReadStream({ start: 0, autoClose: false }),
            { flag: "wx", mode: 0o600 },
          );
          if (signature(await source.stat()) !== signature(before))
            return { pending: true };
          await syncPath(temporary);
          await rename(temporary, frozen);
          await syncPath(root);
        } finally {
          await source.close();
          await rm(temporary, { force: true });
        }
      }
      const info = await lstat(frozen);
      if (!info.isFile() || info.size > 4 * 1024 ** 3)
        throw new Error("Invalid staged transfer file");
      file.size = info.size;
      file.sha256 = await digest(frozen);
      file.frozen = frozen;
      const metadataTemporary = `${capturePath}.${randomUUID()}`;
      await writeSnapshot(metadataTemporary, JSON.stringify(capture));
      await rename(metadataTemporary, capturePath);
      await syncPath(root);
    }
    const handle = await open(
      file.frozen,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const offset = command.offset ?? 0;
      if (offset > file.size) throw new Error("Invalid transfer offset");
      const buffer = Buffer.alloc(Math.min(1024 * 1024, file.size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return {
        data: buffer.subarray(0, bytesRead).toString("base64"),
        sha256: file.sha256,
        size: file.size,
      };
    } finally {
      await handle.close();
    }
  }
  // A capture.json an older host cut short counts as missing.
  const cached = await readFile(capturePath, "utf8").then(
    (text) => {
      try {
        return JSON.parse(text) as Capture;
      } catch {
        return null;
      }
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  );
  // Older hosts saved Antigravity captures without the GUI history, which the
  // server rejects before reading any file; recapture them on retry.
  if (
    cached &&
    (command.extraText === undefined ||
      cached.files.some((file) => file.path === "gui-history.json"))
  )
    return publicCapture(cached);
  // No saved capture: files a stopped capture staged (maybe by an older host) may differ, so restage them all.
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  const entry = await requireResolvedWorkspaceForCommand({
    environmentId: command.environmentId,
    targetThreadId: command.threadId,
    workspaceContext: command.workspaceContext,
    runtimeManager: options.runtimeManager,
  });
  const workspace = await realpath(entry.workspace.path);
  const capture: Capture = { nativeId: "", files: [], omitted: [] };
  const add = async (
    source: string,
    path: string,
    kind: Source["kind"],
    frozen?: string,
  ) => {
    const info = await lstat(frozen ?? source);
    if (!info.isFile() || info.size > 4 * 1024 ** 3)
      throw new Error(`Unsupported transfer file: ${path}`);
    capture.files.push({
      path,
      source,
      size: info.size,
      sha256: frozen ? await digest(frozen) : "",
      kind,
      executable: Boolean(info.mode & 0o111),
      ...(frozen ? { frozen } : {}),
    });
  };
  const sessions = [...(command.sessions ?? [])];
  const texts: string[] = [];
  const knownCodexSessions = new Set(
    sessions
      .filter((session) => session.harness === "codex")
      .map((session) => session.nativeId),
  );
  for (const session of sessions) {
    const database = DATABASES[session.harness];
    if (database) {
      if (!CONVERSATION_ID.test(session.nativeId)) throw new Error(`Invalid ${database.name} conversation ID`);
      const name = session.nativeId + ".db";
      const source = database.path(session.nativeId);
      const info = await lstat(source).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; });
      if (!info && session.optional && session.threadId !== command.threadId) {
        capture.omitted.push(`${session.threadId} has no saved ${database.name} conversation`);
        continue;
      }
      if (!info?.isFile()) throw new Error(`${database.name} conversation unavailable`);
      // The server ends a transfer on this exact text like a Cancel (#2280).
      if (info.size > HOST_ARTIFACT_MAX_BYTES) throw new Error("Native history exceeds the bounded capture size");
      const frozen = join(root, session.threadId + ".db");
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        db.exec("PRAGMA trusted_schema=OFF");
        if (!db.prepare(database.identity).get(session.nativeId)) throw new Error(`${database.name} conversation identity mismatch`);
        await backup(db, frozen);
      } finally { db.close(); }
      const parent = session.threadId === command.threadId;
      if (parent) capture.nativeId = session.nativeId;
      await add(source, parent ? name : session.threadId + "/" + name, parent ? "native" : "context", frozen);
      continue;
    }
    const opencode = session.harness === "opencode";
    const source = opencode
      ? await exportOpenCode(session.nativeId, root, workspace, options)
      : await nativePath(
          command,
          session.harness,
          session.threadId,
          session.nativeId,
          session.optional === true && session.threadId !== command.threadId,
        );
    if (!source) {
      capture.omitted.push(
        `${session.threadId}'s conversation (archived child that never started; it saved none)`,
      );
      continue;
    }
    const info = await lstat(source);
    if (!info.isFile() || info.size > HOST_ARTIFACT_MAX_BYTES)
      throw new Error("Native history exceeds the bounded capture size");
    const cursor = session.harness === "cursor";
    const exported = opencode
      ? (JSON.parse(await readFile(source, "utf8")) as OpenCodeExport)
      : null;
    const lines =
      cursor || exported
        ? []
        : (await readFile(source, "utf8")).trimEnd().split("\n");
    if (lines.length > 1)
      try {
        JSON.parse(lines.at(-1)!);
      } catch {
        lines.pop();
      }
    const header = cursor || exported ? {} : JSON.parse(lines[0]!);
    const id = exported
      ? exported.info?.id
      : cursor ||
          (session.harness === "claude-code" &&
            lines.some(
              (line) => JSON.parse(line).sessionId === session.nativeId,
            ))
        ? session.nativeId
        : session.harness === "pi"
          ? header.id
          : header.payload?.id;
    if (
      typeof id !== "string" ||
      (session.harness !== "pi" && id !== session.nativeId)
    )
      throw new Error("Native history has no matching session identity");
    if (session.threadId === command.threadId) capture.nativeId = id;
    // A Codex fork stores only its new turns and reads the rest from its parents' files at saved byte
    // offsets, so every parent travels too, byte-for-byte.
    if (session.harness === "codex" && session.threadId === command.threadId)
      for (let base = header.payload?.history_base, depth = 0; base; depth++) {
        const parentId = String(base.thread_id);
        const [parent] = await codexRollouts(
          (name) =>
            name.endsWith(`-${parentId}.jsonl`) ||
            name.endsWith(`_${parentId}.jsonl`),
        );
        if (!parent || depth === 64)
          throw new Error(
            `The parent conversation ${parentId} of this forked Codex chat is missing or loops; local history was not changed`,
          );
        if ((await lstat(parent)).size > HOST_ARTIFACT_MAX_BYTES)
          throw new Error("Native history exceeds the bounded capture size");
        const data = await readFile(parent);
        // A parent still running locally may be mid-write; its forks never read past a full line.
        const frozen = join(root, `lineage-${depth}.jsonl`);
        await rm(frozen, { force: true }); // A failed earlier capture may have frozen an older copy.
        await writeSnapshot(frozen, data.subarray(0, data.lastIndexOf(10) + 1));
        await add(parent, basename(parent), "lineage", frozen);
        base = JSON.parse(data.subarray(0, data.indexOf(10)).toString("utf8"))
          .payload?.history_base;
      }
    const { separateImages, images } = imageSeparator(
      root,
      session.threadId,
      command.transferId,
    );
    const frozen = join(root, `${session.threadId}.jsonl`);
    for (const message of exported?.messages ?? []) {
      collectText(message.text, texts);
      for (const part of [
        ...(message.parts ?? []),
        ...(message.content ?? []),
      ])
        if (part.type === "text") collectText(part.text, texts);
    }
    const text = cursor
      ? await cursorSnapshot(dirname(source), session.nativeId, root)
      : exported
        ? await readFile(source, "utf8")
        : lines
            .map((line) => {
              const record = JSON.parse(line);
              if (session.harness === "codex" && record.type === "event_msg") {
                const payload = record.payload;
                const item = payload?.item;
                const children =
                  item?.type === "SubAgentActivity" && item.kind === "started"
                    ? [item.agent_thread_id]
                    : item?.type === "CollabAgentToolCall" &&
                        item.tool === "spawn"
                      ? (item.receiver_thread_ids ?? [])
                      : payload?.type === "collab_agent_spawn_end"
                        ? [payload.new_agent_id]
                        : [];
                for (const child of children) {
                  if (
                    typeof child !== "string" ||
                    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
                      child,
                    ) ||
                    knownCodexSessions.has(child)
                  )
                    continue;
                  knownCodexSessions.add(child);
                  sessions.push({
                    threadId: child,
                    nativeId: child,
                    harness: "codex",
                  });
                }
              }
              const separated = command.keepImages ? record : separateImages(record);
              collectText(
                spoken(session.harness, separated as Record<string, any>),
                texts,
              );
              return JSON.stringify(separated);
            })
            .join("\n") + "\n";
    await writeSnapshot(frozen, text);
    await add(
      source,
      session.threadId === command.threadId
        ? cursor
          ? `${session.nativeId}.jsonl`
          : basename(source)
        : `${session.threadId}.jsonl`,
      session.threadId === command.threadId ? "native" : "context",
      frozen,
    );
    for (const image of images) {
      await writeSnapshot(image.file, image.data);
      await add(image.file, image.name, "attachment", image.file);
    }
  }
  if (!capture.nativeId)
    throw new Error("Parent conversation was not captured");
  // Every harness needs the GUI history: the server won't finish the move without it.
  if (command.extraText !== undefined) {
    const { separateImages, images } = imageSeparator(
      root,
      "gui-history",
      command.transferId,
    );
    const history = join(root, "gui-history.json");
    const separated = separateImages(JSON.parse(command.extraText)) as {
      queued?: unknown;
      threads?: {
        events?: { type?: string; data?: { input?: unknown } }[];
      }[];
    };
    collectText(separated.queued, texts);
    for (const thread of separated.threads ?? [])
      for (const event of thread.events ?? [])
        if (event.type === "client/turn/requested")
          collectText(event.data?.input, texts);
    await writeSnapshot(history, JSON.stringify(separated) + "\n");
    await add(history, "gui-history.json", "context", history);
    for (const image of images) {
      await writeSnapshot(image.file, image.data);
      await add(image.file, image.name, "attachment", image.file);
    }
  }
  // Pi discovers these instructions at startup; they are not in its transcript.
  if (sessions.some((session) => session.harness === "pi")) {
    const ancestors: string[] = [];
    for (let dir = workspace; ; dir = dirname(dir)) {
      ancestors.unshift(dir);
      if (dirname(dir) === dir) break;
    }
    const configured =
      process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const agentDir = resolve(
      workspace,
      configured.startsWith("~/")
        ? join(homedir(), configured.slice(2))
        : configured,
    );
    const seen = new Set<string>();
    for (const dir of [agentDir, ...ancestors]) {
      for (const name of [
        "AGENTS.override.md",
        "AGENTS.md",
        "AGENTS.MD",
        "CLAUDE.md",
        "CLAUDE.MD",
      ]) {
        const path = join(dir, name);
        const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!info?.isFile()) continue;
        const source = await realpath(path);
        if (!seen.has(source)) {
          if (info.size > HOST_ARTIFACT_MAX_BYTES)
            throw new Error(
              "Instruction file exceeds the bounded capture size",
            );
          seen.add(source);
          const label = `instructions-${seen.size}-${name}`;
          const frozen = join(root, label);
          await writeSnapshot(frozen, await readFile(source));
          await add(source, label, "context", frozen);
        }
        break;
      }
    }
  }
  // Tracked files reach the cloud through Git, and ignored files are build
  // output or secrets. Copy only new, unignored files the conversation
  // mentions, plus the local Git state so the agent can match it.
  const gitOptions = {
    cwd: workspace,
    ...userExecutableProcessOptions(options.runtimeManager.getShellEnv()),
  };
  // Any folder in a repo, not just its top: a monorepo package's ignored files
  // (`.env`) must stay here too, and its Git state goes along (#626).
  const git =
    (
      await runGit(["rev-parse", "--is-inside-work-tree"], gitOptions).catch(
        () => null,
      )
    )?.stdout.trim() === "true";
  const untracked = git
    ? new Set(
        (
          await runGit(
            ["ls-files", "-z", "--others", "--exclude-standard"],
            gitOptions,
          )
        ).stdout.split("\0"),
      )
    : null;
  if (git) {
    const gitState = join(root, "git-state.txt");
    const status = await runGit(
      [
        "status",
        "--short",
        "--branch",
        "--untracked-files=no",
        "--ignore-submodules=dirty",
      ],
      gitOptions,
    );
    const head = await runGit(["log", "-1", "--format=HEAD %H %s"], {
      ...gitOptions,
      allowFailure: true,
    });
    await writeSnapshot(gitState, status.stdout + head.stdout);
    await add(gitState, "git-state.txt", "context", gitState);
  }
  for (const path of mentionedPaths(workspace, texts)) {
    if (
      (untracked && !untracked.has(path)) ||
      path
        .split("/")
        .some(
          (part) => excluded.has(part) || part.startsWith(".cloudroom-sync-"),
        )
    )
      continue;
    const source = join(workspace, path);
    const info = await lstat(source).catch(() => null);
    // A linked folder on the way, or a hard link (a second name), can lead to
    // files the local sandbox hides, like Cloudroom's logins.
    const real =
      info?.isFile() && info.size <= 4 * 1024 ** 3 && info.nlink === 1
        ? await realpath(source).catch(() => null)
        : null;
    if (
      real &&
      resolveContainedPath({ rootPath: workspace, candidatePath: real })
    )
      await add(real, path, "project");
  }
  for (const source of command.attachments ?? []) {
    const path = await realpath(source).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (!path) {
      capture.omitted.push(source);
      continue;
    }
    if (!capture.files.some((file) => file.source === path))
      await add(
        path,
        `${capture.files.length}-${basename(path)}`,
        "attachment",
      );
  }
  // Saved last and atomically: a whole capture.json means every staged file is complete.
  const temporary = `${capturePath}.${randomUUID()}`;
  await writeSnapshot(temporary, JSON.stringify(capture));
  await rename(temporary, capturePath);
  await syncPath(root);
  return publicCapture(capture);
}

// Only what the user and agent said or did counts as a mention, not tool output.
function spoken(harness: string, record: Record<string, any>): unknown {
  if (harness === "claude-code") {
    const content = ["user", "assistant"].includes(record.type)
      ? record.message?.content
      : undefined;
    return Array.isArray(content)
      ? content.filter((block) => block?.type !== "tool_result")
      : content;
  }
  if (harness === "pi")
    return record.type === "message" &&
      ["user", "assistant"].includes(record.message?.role)
      ? record.message.content
      : undefined;
  const payload = record.type === "response_item" ? record.payload : undefined;
  if (payload?.type === "message")
    return ["user", "assistant"].includes(payload.role)
      ? payload.content
      : undefined;
  return ["function_call", "custom_tool_call"].includes(payload?.type)
    ? payload
    : undefined;
}

type OpenCodePart = { type?: string; text?: unknown };
/** OpenCode 1 keeps a message's text in `parts`; OpenCode 2 in `text` and `content`. */
type OpenCodeExport = {
  info?: { id?: unknown };
  messages?: {
    parts?: OpenCodePart[];
    text?: unknown;
    content?: OpenCodePart[];
  }[];
};

async function runOpenCode(
  action: "export" | "import",
  arg: string,
  cwd: string,
  root: string,
  options: CommandDispatchOptions,
): Promise<{ stdout: string; stderr: string }> {
  const env = {
    ...process.env,
    ...options.runtimeManager.getShellEnv(),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  // Found the way agent startup finds it: OpenCode's installer folder is often
  // off PATH, and Windows runs its .exe or .cmd (#2277).
  const cli = findCliExecutable("opencode", env) ?? "opencode";
  const run = (args: string[], command = cli) =>
    execPortableFile(command, args, {
      cwd,
      env,
      maxBuffer: HOST_ARTIFACT_MAX_BYTES,
      timeoutMs: 60_000,
    });
  // OpenCode 2 moved export and import under `session` (#2686); `--standalone`
  // runs them on a private server that exits with them, not on a background
  // service left running. An unreadable version runs OpenCode 1's.
  const version = await run(["--version"]).then(
    (out) => out.stdout,
    () => "",
  );
  const args = Number(/(\d+)\.\d+\.\d+/.exec(version)?.[1] ?? 1) < 2
    ? [action, arg]
    : ["session", action, "--standalone", arg];
  if (action !== "export" || process.platform === "win32") return run(args);

  // OpenCode can exit before a large write to a pipe drains (#5395). Give
  // stdout a private file, as Teleport from Cloud does. Pass paths as arguments.
  const path = join(root, `opencode-${randomUUID()}.json`);
  await writeFile(path, "", { flag: "wx", mode: 0o600 });
  try {
    const { stderr } = await run(["-c", 'exec "$@" > "$0"', path, cli, ...args], "/bin/sh");
    if ((await stat(path)).size > HOST_ARTIFACT_MAX_BYTES)
      throw new Error("Native history exceeds the bounded capture size");
    return { stdout: await readFile(path, "utf8"), stderr };
  } finally {
    await rm(path, { force: true });
  }
}

async function exportOpenCode(
  nativeId: string,
  root: string,
  workspace: string,
  options: CommandDispatchOptions,
): Promise<string> {
  const { stdout: exported } = await runOpenCode(
    "export",
    nativeId,
    workspace,
    root,
    options,
  ).catch((error: unknown) => {
    // Too big for the buffer: the server ends the transfer on this text like a Cancel (#2280).
    if ((error as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Error("Native history exceeds the bounded capture size");
    throw error;
  });
  JSON.parse(exported);
  const path = join(root, `${nativeId}.json`);
  await rm(path, { force: true });
  await writeSnapshot(path, exported);
  return path;
}

// Same JSONL snapshot format the core's cursor-history.py restores.
async function cursorSnapshot(
  directory: string,
  sessionId: string,
  scratch: string,
): Promise<string> {
  const meta = await readFile(join(directory, "meta.json"));
  const parsed = JSON.parse(meta.toString("utf8"));
  if (parsed.schemaVersion !== 1 || typeof parsed.cwd !== "string")
    throw new Error("Unsupported Cursor session metadata");
  const files: [string, Buffer][] = [["meta.json", meta]];
  const store = join(directory, "store.db");
  if (
    await stat(store).then(
      () => true,
      () => false,
    )
  ) {
    // VACUUM INTO takes a consistent copy that includes unmerged WAL pages.
    const copy = join(scratch, `cursor-${randomUUID()}.db`);
    const database = new DatabaseSync(store, { readOnly: true });
    try {
      database.prepare("VACUUM INTO ?").run(copy);
    } finally {
      database.close();
    }
    files.push(["store.db", await readFile(copy)]);
    await rm(copy, { force: true });
  }
  const lines = [
    JSON.stringify({
      type: "cursor_snapshot",
      version: 1,
      session_id: sessionId,
    }),
  ];
  for (const [name, data] of files)
    for (let offset = 0; offset < data.length; offset += 64 * 1024)
      lines.push(
        JSON.stringify({
          file: name,
          offset,
          data: data.subarray(offset, offset + 64 * 1024).toString("base64"),
        }),
      );
  const digest = createHash("sha256");
  for (const line of lines) digest.update(`${line}\n`);
  lines.push(JSON.stringify({ end: true, sha256: digest.digest("hex") }));
  return `${lines.join("\n")}\n`;
}

function collectText(value: unknown, out: string[]) {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object")
    for (const child of Object.values(value)) collectText(child, out);
}

function mentionedPaths(workspace: string, texts: string[]): Set<string> {
  const paths = new Set<string>();
  for (const text of texts)
    for (const token of text.split(/[\s"'`()[\]{}<>,;:|=*]+/)) {
      if (token.length > 1024 || !/[/.]/.test(token)) continue;
      const cleaned = token.replace(/^@/, "").replace(/[.!?]+$/, "");
      const absolute = cleaned.startsWith("~/")
        ? join(homedir(), cleaned.slice(2))
        : resolve(workspace, cleaned);
      const path = relative(workspace, absolute).split(sep).join("/");
      if (path && !path.startsWith("..") && !isAbsolute(path)) paths.add(path);
    }
  return paths;
}

async function syncPath(path: string) {
  // Windows flushes only through a writable handle and can't open a folder to flush it; NTFS journals the rename itself.
  if (process.platform === "win32" && (await lstat(path)).isDirectory()) return;
  const file = await open(
    path,
    process.platform === "win32" ? "r+" : constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function writeSnapshot(path: string, value: string | Buffer) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  try {
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !(await readFile(path)).equals(bytes)
    )
      throw error;
  }
  await syncPath(path);
  await syncPath(dirname(path));
}

// Moves embedded images out of a transcript into separate attachment files.
function imageSeparator(root: string, prefix: string, transferId: string) {
  const images: { file: string; name: string; data: Buffer }[] = [];
  let imageIndex = 0;
  function separateImages(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(separateImages);
    if (!value || typeof value !== "object") return value;
    const item = value as Record<string, unknown>;
    const url = typeof item.image_url === "string" ? item.image_url : null;
    const base64 = item.source as Record<string, unknown> | undefined;
    const embedded =
      item.type === "image" && typeof item.data === "string"
        ? { data: item.data, mime: String(item.mimeType ?? "image/png") }
        : item.type === "image" &&
            base64?.type === "base64" &&
            typeof base64.data === "string"
          ? {
              data: base64.data,
              mime: String(base64.media_type ?? "image/png"),
            }
          : item.type === "input_image" && url?.startsWith("data:")
            ? {
                data: url.slice(url.indexOf(",") + 1),
                mime: url.slice(5, url.indexOf(";")),
              }
            : null;
    if (embedded) {
      const extension =
        (
          {
            "image/jpeg": "jpg",
            "image/jpg": "jpg",
            "image/png": "png",
            "image/webp": "webp",
            "image/gif": "gif",
          } as Record<string, string>
        )[embedded.mime] ?? "bin";
      const name = `${prefix}-image-${imageIndex++}.${extension}`;
      const file = join(root, name);
      images.push({ file, name, data: Buffer.from(embedded.data, "base64") });
      return {
        type: item.type === "input_image" ? "input_text" : "text",
        // Where Core installs it in the cloud workspace (transfer_destination), so the agent can check for it.
        text: `[Teleport attachment pending: .cloudroom/teleport/${transferId}/attachment/${name}. It is uploading separately; do not assume it has arrived.]`,
      };
    }
    return Object.fromEntries(
      Object.entries(item).map(([key, child]) => [key, separateImages(child)]),
    );
  }
  return { separateImages, images };
}

function publicCapture(capture: Capture) {
  return {
    nativeId: capture.nativeId,
    omitted: capture.omitted,
    files: capture.files.map(({ source, frozen: _frozen, ...entry }) => ({
      ...entry,
      origin: source,
    })),
  };
}
