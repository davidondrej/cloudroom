import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  experimental_claudeUnsavedSessionsDirName as CLAUDE_UNSAVED_SESSIONS_DIR_NAME,
  experimental_ensureDataPrivateDir as ensureDataPrivateDir,
  experimental_existingDataPrivateDir as existingDataPrivateDir,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { claudeConfigDir } from "./project-instructions.js";
import { logBridgeMessage } from "./sdk-message-helpers.js";

/**
 * Claude Code saves a session only once it takes a prompt, so a session ID
 * Cloudroom picks for a new thread can't be resumed before then: every retry
 * failed with "No conversation found" (#568). The bridge notes each session it
 * starts fresh, after the IDs it replaced, in Cloudroom's private data folder
 * (`<ROOM_DATA_DIR>/claude-unsaved-sessions/<threadId>.json`, outside every
 * agent sandbox's read and write access; permanent deletion removes it and
 * archive keeps it), until Claude really answers in it. A request for any noted
 * ID resumes the newest one, or starts a new session if Claude's transcript
 * shows that one unsaved or Claude found no conversation for it. Once Claude
 * took a prompt, a missing transcript shows nothing: a `claude` wrapper can
 * save elsewhere. Any other ID resumes as before.
 * Once Claude answered, a note that replaced IDs stays, marked saved, so an ID
 * the server still holds keeps leading to the session Claude saved.
 */
export interface UnsavedClaudeSession {
  configDir: string;
  /**
   * Claude took a prompt in the newest session (true), so it may have saved it
   * where the bridge doesn't look, like a `claude` wrapper's own
   * CLAUDE_CONFIG_DIR. False: Claude said it has no such conversation.
   */
  prompted?: boolean;
  /** Claude answered in the newest session: the older IDs only lead to it. */
  saved?: true;
  /** Every ID the thread had before Claude answered, newest last. */
  sessionIds: string[];
}

export type ClaudeConversationState = "saved" | "unsaved" | "unknown";

const SAFE_NAME = /^[\w-]{1,128}$/u;
const MAX_NOTED_IDS = 20;
// Claude 2.1.357 writes these before it takes a prompt; with only these, it
// finds no conversation to resume and refuses the ID as already in use.
const PRE_PROMPT_LINE_TYPES = new Set(["api-request-route", "queue-operation"]);
const NOTE_READ_LIMIT = 64 * 1024;
const TRANSCRIPT_READ_LIMIT = 64 * 1024;

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function noteFile(
  env: NodeJS.ProcessEnv,
  threadId: string,
  create: boolean,
): string | null {
  const dataDir = env.ROOM_DATA_DIR?.trim();
  if (!dataDir || !SAFE_NAME.test(threadId)) return null;
  const dir = create
    ? ensureDataPrivateDir(dataDir, CLAUDE_UNSAVED_SESSIONS_DIR_NAME)
    : existingDataPrivateDir(dataDir, CLAUDE_UNSAVED_SESSIONS_DIR_NAME);
  return join(dir, `${threadId}.json`);
}

function logNoteError(action: string, err: unknown): void {
  logBridgeMessage(
    `Could not ${action} unsaved Claude session note: ${err instanceof Error ? err.message : String(err)}`,
  );
}

function readNoteFile(file: string): UnsavedClaudeSession | null {
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size === 0 || info.size > NOTE_READ_LIMIT) {
      return null;
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const parsed = JSON.parse(buffer.toString("utf8", 0, offset)) as unknown;
    const { configDir, prompted, saved, sessionIds } = (parsed ?? {}) as Record<
      string,
      unknown
    >;
    return typeof configDir === "string" &&
      Array.isArray(sessionIds) &&
      sessionIds.length > 0 &&
      sessionIds.every((id) => typeof id === "string" && SAFE_NAME.test(id))
      ? {
          configDir,
          sessionIds: sessionIds as string[],
          ...(typeof prompted === "boolean" ? { prompted } : {}),
          ...(saved === true ? { saved } : {}),
        }
      : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function readUnsavedSession(
  env: NodeJS.ProcessEnv,
  threadId: string,
): UnsavedClaudeSession | null {
  try {
    const file = noteFile(env, threadId, false);
    return file === null ? null : readNoteFile(file);
  } catch {
    return null;
  }
}

function writeNote(
  env: NodeJS.ProcessEnv,
  threadId: string,
  note: UnsavedClaudeSession,
): void {
  try {
    const file = noteFile(env, threadId, true);
    if (file === null) return;
    // Overwrite only our own note, never a link or someone else's file. An
    // empty file is a note a full disk cut off: nothing in it to lose.
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (
      existing &&
      !(existing.isFile() && existing.size === 0) &&
      !readNoteFile(file)
    ) {
      throw new Error(`${file} is not Cloudroom's note`);
    }
    const fd = openSync(
      file,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, JSON.stringify(note));
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    logNoteError("write", err);
  }
}

/** Notes `sessionId` as the thread's newest unsaved session, after `replaced`. */
export function rememberUnsavedSession(
  env: NodeJS.ProcessEnv,
  threadId: string,
  sessionId: string,
  replaced: readonly string[] = [],
): UnsavedClaudeSession {
  const ids = [...replaced, sessionId];
  const session = {
    configDir: claudeConfigDir(env),
    // Keep the first ID: the server holds it when it never heard of the rest.
    sessionIds:
      ids.length > MAX_NOTED_IDS
        ? [ids[0]!, ...ids.slice(1 - MAX_NOTED_IDS)]
        : ids,
  };
  writeNote(env, threadId, session);
  return session;
}

/**
 * Claude answered in `sessionId`, the note's newest session. A note that
 * replaced nothing goes. Otherwise it stays, marked saved: the server may never
 * have stored the new ID (a crash, or a restart while disconnected), and
 * nothing tells the bridge when it has, so the link lasts until permanent
 * deletion or until the thread starts over.
 */
export function rememberSavedSession(
  env: NodeJS.ProcessEnv,
  threadId: string,
  sessionId: string,
): void {
  let file: string | null;
  try {
    file = noteFile(env, threadId, false);
  } catch (err) {
    if (!isMissing(err)) logNoteError("clear", err);
    return;
  }
  if (file === null) return;
  const note = readNoteFile(file);
  if (note?.sessionIds.at(-1) !== sessionId || note.saved) return;
  if (note.sessionIds.length > 1) {
    writeNote(env, threadId, { ...note, saved: true });
    return;
  }
  try {
    unlinkSync(file);
  } catch (err) {
    if (!isMissing(err)) logNoteError("clear", err);
  }
}

/**
 * Whether a message of `sessionId` shows Claude took a prompt in it (true) or
 * has no conversation for it (false). Claude 2.1.358 starts the prompt's
 * command and inits only once it took one, before it saves it; hooks can
 * come before a prompt.
 */
export function promptTaken(
  message: SDKMessage,
  sessionId: string,
): boolean | undefined {
  if (message.type === "result") {
    return message.subtype !== "success" &&
      message.errors?.includes(
        `No conversation found with session ID: ${sessionId}`,
      )
      ? false
      : undefined;
  }
  const { state, subtype, type } = message as {
    state?: unknown;
    subtype?: unknown;
    type: string;
  };
  return (type === "system" && subtype === "init") ||
    (type === "command_lifecycle" && state === "started")
    ? true
    : undefined;
}

/** Notes in host-private storage whether Claude took a prompt in the note's newest session. */
export function rememberPrompt(
  env: NodeJS.ProcessEnv,
  threadId: string,
  note: UnsavedClaudeSession,
  prompted: boolean,
): UnsavedClaudeSession {
  if (note.prompted === prompted) return note;
  const marked = { ...note, prompted };
  const stored = readUnsavedSession(env, threadId);
  const newest = note.sessionIds.at(-1);
  if (stored && !stored.saved && stored.sessionIds.at(-1) === newest) {
    writeNote(env, threadId, marked);
  }
  return marked;
}

function transcriptState(file: string): ClaudeConversationState | "missing" {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    return isMissing(err) ? "missing" : "unknown";
  }
  try {
    const buffer = Buffer.alloc(TRANSCRIPT_READ_LIMIT);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const whole = length < buffer.length;
    const lines = buffer.toString("utf8", 0, length).split("\n");
    for (const line of whole ? lines : lines.slice(0, -1)) {
      if (line.trim() === "") continue;
      const type = (JSON.parse(line) as { type?: unknown } | null)?.type;
      if (typeof type !== "string" || !PRE_PROMPT_LINE_TYPES.has(type)) {
        return "saved";
      }
    }
    return whole ? "unsaved" : "unknown";
  } catch {
    return "unknown";
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether Claude saved a conversation for the note's newest session, in the
 * folder it started in or the one Claude uses now. Read-only. Anything unclear
 * is "unknown", and so is no transcript once Claude took a prompt: a missing
 * transcript proves nothing was saved only for a prompt Claude never took.
 */
export function claudeConversationState(
  note: UnsavedClaudeSession,
  env: NodeJS.ProcessEnv,
): ClaudeConversationState {
  if (note.prompted === false) return "unsaved";
  const sessionId = note.sessionIds.at(-1) ?? "";
  if (!SAFE_NAME.test(sessionId)) return "unknown";
  let state: ClaudeConversationState | "missing" = "missing";
  for (const configDir of new Set([note.configDir, claudeConfigDir(env)])) {
    const projects = join(configDir, "projects");
    let names: string[];
    try {
      names = readdirSync(projects);
    } catch (err) {
      if (isMissing(err)) continue;
      state = "unknown";
      continue;
    }
    for (const name of names) {
      const found = transcriptState(join(projects, name, `${sessionId}.jsonl`));
      if (found === "saved") return "saved";
      if (found === "unknown") state = "unknown";
      else if (found === "unsaved" && state === "missing") state = "unsaved";
    }
  }
  if (state !== "missing") return state;
  return note.prompted ? "unknown" : "unsaved";
}
