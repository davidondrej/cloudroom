import { posix } from "node:path";
import { ApiError } from "../../errors.js";
import { CACHES, CLEAR_DISK } from "./clear-disk.js";
import { CHECKOUT_READ_TIMEOUT_MS } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { binding } from "./store.js";

/** The caches, then the size in KB of every folder over 50 MB. du counts nothing twice, so a cache is left out of the
 *  folder around it. uv's comes after the projects: their .venv shares its files, and clearing it frees only the rest. No hidden home folders but ~/.cache: they hold the agents, their chats and their logins. */
export const DISK_USE = String.raw`${CACHES}
caches | tr '\0' '\n' | sed 's/^/cache\t/'
{ caches | grep -zv '/.cache/uv$'; for d in /code/*/ /repos/*/ /tmp/ ~/*/ ~/.cache/uv ~/.cache/; do printf '%s\0' "$d"; done; } | du -xk --max-depth=5 --files0-from=- 2>/dev/null | awk '$1 >= 51200'`;

/** `DISK_USE`'s answer as the four biggest folders, and what `CLEAR_DISK` would free. A project counts as the folders in it,
 *  and a folder that is mostly one folder as that one, so the list names what to delete. */
export function readDiskUse(output: string): { folders: { path: string; bytes: number; cache: boolean }[]; cacheBytes: number } {
  const caches = new Set<string>(), sizes = new Map<string, number>();
  for (const line of output.split("\n")) {
    const [, head, path = ""] = /^(cache|\d+)\t(.+?)\/?$/.exec(line) ?? [];
    if (head === "cache") caches.add(path);
    else if (head) sizes.set(path, Number(head) * 1024);
  }
  const size = (path: string) => sizes.get(path) ?? 0, total = (paths: string[]) => paths.reduce((sum, path) => sum + size(path), 0);
  const inside = (folder: string) => [...sizes.keys()].filter((path) => posix.dirname(path) === folder && !caches.has(path));
  const narrow = (folder: string): string => {
    const most = inside(folder).find((path) => size(path) >= size(folder) * 0.8);
    return most ? narrow(most) : folder;
  };
  const folders = [...sizes.keys()].filter((path) => !caches.has(path) && !sizes.has(posix.dirname(path))).flatMap((top) => {
    const parts = inside(top);
    return /^\/(?:code|repos)\//.test(top) && total(parts) * 2 > size(top) ? parts.map(narrow) : [narrow(top)];
  });
  const rows = [...folders, ...caches].map((path) => ({ path, bytes: size(path), cache: caches.has(path) }));
  return { folders: rows.filter(({ bytes }) => bytes >= 1e8).sort((a, b) => b.bytes - a.bytes).slice(0, 4), cacheBytes: total([...caches]) };
}

/** Runs `CLEAR_DISK` through Core's emergency access, which still works while a full disk pauses the agent.
 *  Once space is back, Core resumes work and the waiting message sends by itself. */
export async function clearDisk(rt: CloudRuntime, threadId: string): Promise<{ freedBytes: number }> {
  const result = await rt.runOnVm({ command: CLEAR_DISK }, threadId, AbortSignal.timeout(10 * 60_000), "clearDisk");
  const output = Buffer.from(result.stdout, "hex").toString().trim();
  const freed = Number(output.split("\n").at(-1));
  if (result.code !== 0 || result.truncated || !output || !Number.isFinite(freed)) {
    throw new ApiError(503, "cloud_disk_clear", "Caches and builds could not be cleared. Try again.");
  }
  const saved = binding(rt.host.db, threadId);
  if (saved) void rt.client(saved).then((client) => rt.hooks.measureDisk?.(threadId, client), () => {});
  return { freedBytes: Math.max(0, freed) };
}

/** What fills a Cloud thread's disk. Like `clearDisk`, it works while a full disk pauses the agent. */
export async function diskUse(rt: CloudRuntime, threadId: string) {
  const result = await rt.runOnVm({ command: DISK_USE }, threadId, AbortSignal.timeout(CHECKOUT_READ_TIMEOUT_MS), "clearDisk");
  if (result.code !== 0 || result.truncated) throw new ApiError(503, "cloud_disk_use", "The folders could not be measured. Try again.");
  return readDiskUse(Buffer.from(result.stdout, "hex").toString());
}
