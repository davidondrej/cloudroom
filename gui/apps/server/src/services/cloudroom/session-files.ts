import { existsSync, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { macAsksFirst } from "./local-repos.js";
import type { Found, SessionHarness } from "./session-import.js";

export interface FileScan {
  harness: SessionHarness;
  ids?: Set<string>;
  signal?: AbortSignal;
  exclude(reason: string): null;
  /** `folderExists`, for the chats' own folders. Never call it inside `scanFiles`' `read`: its answers are cached. */
  exists(folder: string, look?: (folder: string) => boolean): boolean;
}
/** Until the user clicks Import, a folder macOS would ask about counts as there, without a look. */
export const folderExists = (folder: string, clicked = false, look: (folder: string) => boolean = existsSync) => (!clicked && macAsksFirst(folder)) || look(folder);
type FileChat = Found & { moved?: string; fromT3?: boolean };
type Result = Omit<FileChat, "harness"> | string | null; // Strings explain exclusions to the CLI.
type Entry = { stamp: string; result: Result };
const previous = new Map<SessionHarness, Map<string, Entry>>();

export function missingDir(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
  throw error;
}

// Cache only file-derived metadata. Titles from indexes, folder moves and import status are checked on each scan.
// Six readers each for Claude and Codex, plus four for Pi.
export async function scanFiles(paths: string[], { harness, ids, signal, exclude }: FileScan, read: (path: string, info: Stats) => Promise<Result>, limit = 6) {
  const last = previous.get(harness), next = new Map<string, Entry>();
  // During a batch, revisit its files and any new paths. A missing ID needs a full lookup (CLI or moved chat).
  if (ids && last) {
    const missing = new Set(ids);
    const candidates = paths.filter(path => {
      const hit = last.get(path);
      if (!hit) return true;
      if (!hit.result || typeof hit.result === "string" || !ids.has(hit.result.id)) return false;
      missing.delete(hit.result.id);
      return true;
    });
    if (!missing.size) paths = candidates;
  }
  const chats: FileChat[] = new Array(paths.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, async () => {
    while (!signal?.aborted && cursor < paths.length) {
      const index = cursor++, path = paths[index]!;
      try {
        const info = await stat(path);
        if (!info.isFile()) continue;
        const stamp = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
        const hit = last?.get(path);
        // Detach short titles sliced from potentially multi-megabyte prompts.
        const entry = hit?.stamp === stamp ? hit : { stamp, result: structuredClone(await read(path, info)) };
        if (next.size < 10_000) next.set(path, entry);
        if (typeof entry.result === "string") exclude(entry.result);
        else if (entry.result) chats[index] = { harness, ...entry.result };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }));
  if (!ids && !signal?.aborted) previous.set(harness, next);
  return chats.filter(Boolean);
}
