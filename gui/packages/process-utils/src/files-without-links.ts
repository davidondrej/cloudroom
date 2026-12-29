import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

// Code outside every sandbox that copies, reads or removes files in a folder a sandboxed agent can write (a checkout, a
// worktree, a project's skills) reaches each file through one handle that no link led to, and copies or reads only from
// that handle (docs/scopes/security.md). The agent can swap a folder of the path for a link at any moment, so a path is
// never checked and then used again.
// - macOS: O_NOFOLLOW_ANY, which Node has no name for, fails an open on a link anywhere in the path. Never together
//   with O_NOFOLLOW, which macOS rejects.
// - Linux: O_NOFOLLOW covers the last part, and the kernel's own path for the handle (/proc/self/fd) covers the
//   folders. Steps below a folder go through its open handle, so a link swapped in later can't redirect them.
// - Windows has neither, but no Windows agent sandbox hides a file from reads (site-files.ts). A link is still
//   left out as a link.
// A file must have one name: a hard link can be a file the agent may not read (chat-file-copies.ts).
// The roots are resolved once by the caller, before anything is listed: a root swapped for a link later fails the
// same checks, and a legitimate alias above it (/tmp, a linked ~/code) still works.
// Off Linux, Node has no *at calls, so steps in the target folder (mkdir, and in "mirror" a rename or symlink) go by
// path. A link swapped into the target meanwhile could redirect them, so "mirror" is only for a target no agent can
// write during the copy, like a new worktree. "add" creates each file with one open that follows no link, and never
// removes a half copy by path.
// A removal can't go by path either, and Node has no unlinkat. So a removal runs in a child with Cloudroom's own
// runtime, whose working folder must be the folder opened with no link on the way (same device and inode). A working
// folder is held by inode, so a link swapped in later can't move it. The child goes down with chdir, checks each
// folder's device and inode after reaching it, and unlinks only relative to a checked folder. `rm -rf` can't do this:
// macOS's fts follows a folder swapped for a link mid-walk. Linux uses the same child, so CI tests it. Windows
// resolves even relative paths from the working folder's name, so it checks each folder with lstat and removes by
// path: a junction swapped in between the two is still followed there.

const LINUX = process.platform === "linux";
const WINDOWS = process.platform === "win32";
const NO_FOLLOW =
  process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0);
// O_NONBLOCK: a FIFO can't hang the open.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | NO_FOLLOW;
const FOLDER_FLAGS =
  constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NO_FOLLOW;
const NEW_FILE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
const CHUNK_BYTES = 256 * 1024;

/** Why a path was not copied. */
export type CopySkipReason =
  /** The source is a link ("add" copies no links). */
  | "link"
  /** A folder of the source path is a link, or it changed while it was copied. */
  | "link_in_path"
  /** The source has more than one name (a hard link). */
  | "many_names"
  /** The source is not a regular file: a FIFO, a socket, a device, or (for "add") a folder. */
  | "not_a_file"
  /** The target already has something at that name that this mode keeps. */
  | "exists"
  /** The path leaves its root, or a folder of the target path is a link. */
  | "outside"
  /** The source is gone. */
  | "missing";

export interface CopyWithoutLinksResult {
  /** Copied paths, relative to the source root. */
  copied: string[];
  skipped: { path: string; reason: CopySkipReason }[];
}

export interface CopyWithoutLinksArgs {
  /** The real path of the folder to copy from, resolved once by the caller before it lists what to copy. */
  sourceRoot: string;
  /** Relative to `sourceRoot`. */
  sourcePath: string;
  /** The real path of the folder to copy into. */
  targetRoot: string;
  /** Relative to `targetRoot`. */
  targetPath: string;
  /** "add": a regular file, only to a name the target doesn't have yet; anything else is left out.
   *  "mirror": the target is made to match. A file or link there is replaced, never written through, a link is made
   *  again as the same link, and a folder's entries are copied the same way. Only for a target no agent can write
   *  during the copy (see above). */
  mode: "add" | "mirror";
}

class Skip extends Error {
  constructor(readonly reason: CopySkipReason) {
    super(reason);
  }
}

const errorCode = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? "";
const isLinkError = (error: unknown) =>
  ["ELOOP", "EMLINK"].includes(errorCode(error));

/** A folder reached from its root with no link on the way. */
interface Folder {
  /** Where `name` in this folder is: through the open handle on Linux, by path elsewhere. */
  at(name: string): string;
  names(): Promise<string[]>;
  close(): Promise<void>;
  /** "device:inode" from the handle no link led to ("" on Windows, which opens no handle). */
  id: string;
}

/** Opens the folder at `where`, whose path is `expected`. Throws ELOOP for a link and ENOTDIR for a file. */
async function openFolder(where: string, expected: string): Promise<Folder> {
  const byPath: Folder = {
    at: (name) => path.join(expected, name),
    names: () => readdir(expected),
    close: async () => {},
    id: "",
  };
  if (WINDOWS) {
    const info = await lstat(where);
    if (info.isSymbolicLink())
      throw Object.assign(new Error(where), { code: "ELOOP" });
    if (!info.isDirectory())
      throw Object.assign(new Error(where), { code: "ENOTDIR" });
    return byPath;
  }
  const handle = await open(where, FOLDER_FLAGS).catch(
    async (error: unknown) => {
      // Linux gives ENOTDIR for a link here, as O_DIRECTORY is checked first.
      if (
        errorCode(error) === "ENOTDIR" &&
        (await lstat(where).catch(() => null))?.isSymbolicLink()
      )
        throw Object.assign(new Error(where), { code: "ELOOP" });
      throw error;
    },
  );
  let id: string;
  try {
    const { dev, ino } = await handle.stat({ bigint: true });
    id = `${dev}:${ino}`;
  } catch (error) {
    await handle.close();
    throw error;
  }
  // Kept open until the caller is done, so no other folder can get its inode meanwhile.
  if (!LINUX) return { ...byPath, id, close: () => handle.close() };
  const pinned = `/proc/self/fd/${handle.fd}`;
  if (where === expected && (await readlink(pinned)) !== expected) {
    await handle.close();
    throw Object.assign(new Error(where), { code: "ELOOP" });
  }
  return {
    at: (name) => `${pinned}/${name}`,
    names: () => readdir(pinned),
    close: () => handle.close(),
    id,
  };
}

/** The folder `parts` below `root`, each part reached with no link. `create` makes missing folders on the way. */
async function walk(
  root: string,
  parts: readonly string[],
  create: boolean,
): Promise<Folder> {
  let folder = await openFolder(root, root);
  let expected = root;
  try {
    for (const part of parts) {
      const where = folder.at(part);
      expected = path.join(expected, part);
      if (create)
        await mkdir(where).catch((error: unknown) => {
          if (errorCode(error) !== "EEXIST") throw error;
        });
      const next = await openFolder(where, expected);
      await folder.close();
      folder = next;
    }
    return folder;
  } catch (error) {
    await folder.close();
    throw error;
  }
}

async function sourceFolder(root: string, parts: readonly string[]) {
  return walk(root, parts, false).catch((error: unknown) => {
    if (isLinkError(error)) throw new Skip("link_in_path");
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error)))
      throw new Skip("missing");
    throw error;
  });
}

async function targetFolder(root: string, parts: readonly string[]) {
  return walk(root, parts, true).catch((error: unknown) => {
    if (isLinkError(error)) throw new Skip("outside");
    if (["EEXIST", "ENOTDIR"].includes(errorCode(error)))
      throw new Skip("exists");
    throw error;
  });
}

type Source =
  | { kind: "file"; handle: FileHandle; mode: number; size: number }
  | { kind: "link"; text: string }
  | { kind: "folder" };

/** A source link's own text, read in its checked folder, when the last part is the only link. */
async function linkSource(
  root: string,
  parts: readonly string[],
): Promise<Source> {
  const folder = await sourceFolder(root, parts.slice(0, -1));
  try {
    const where = folder.at(parts.at(-1)!);
    if (!(await lstat(where)).isSymbolicLink()) throw new Skip("link_in_path");
    return { kind: "link", text: await readlink(where) };
  } catch (error) {
    if (error instanceof Skip) throw error;
    throw new Skip("link_in_path");
  } finally {
    await folder.close();
  }
}

async function folderNames(
  root: string,
  parts: readonly string[],
): Promise<string[]> {
  const folder = await sourceFolder(root, parts);
  try {
    return await folder.names();
  } finally {
    await folder.close();
  }
}

async function openSource(
  root: string,
  parts: readonly string[],
): Promise<Source> {
  const full = path.join(root, ...parts);
  if (WINDOWS) {
    const info = await lstat(full).catch(() => null);
    if (info === null) throw new Skip("missing");
    if (info.isSymbolicLink()) return linkSource(root, parts);
    if (info.isDirectory()) return { kind: "folder" };
  }
  let handle: FileHandle;
  try {
    handle = await open(full, READ_FLAGS);
  } catch (error) {
    if (isLinkError(error)) return linkSource(root, parts);
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error)))
      throw new Skip("missing");
    // A socket can't be opened (Linux: ENXIO, macOS: EOPNOTSUPP).
    if (["ENXIO", "EOPNOTSUPP"].includes(errorCode(error)))
      throw new Skip("not_a_file");
    throw error;
  }
  let keep = false;
  try {
    if (LINUX && (await readlink(`/proc/self/fd/${handle.fd}`)) !== full)
      throw new Skip("link_in_path");
    const info = await handle.stat({ bigint: true });
    // Its entries are each opened the same way, from the root.
    if (info.isDirectory()) return { kind: "folder" };
    if (!info.isFile()) throw new Skip("not_a_file");
    if (info.nlink !== 1n) throw new Skip("many_names");
    keep = true;
    return {
      kind: "file",
      handle,
      mode: Number(info.mode & 0o777n),
      size: Number(info.size),
    };
  } finally {
    if (!keep) await handle.close();
  }
}

/** Copies the first `size` bytes of `from`, its size when it was checked, into `to`. A file that keeps growing can't
 *  keep the copy going. */
async function copyBytes(
  from: FileHandle,
  to: FileHandle,
  size: number,
): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size));
  for (let position = 0; position < size;) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await from.read(buffer, 0, length, position);
    if (bytesRead === 0) return;
    for (let written = 0; written < bytesRead;) {
      written += (await to.write(buffer, written, bytesRead - written))
        .bytesWritten;
    }
    position += bytesRead;
  }
}

/** Writes `source` to `where`, a name that must not exist yet. */
async function writeNewFile(
  where: string,
  source: Extract<Source, { kind: "file" }>,
): Promise<void> {
  const out = await open(where, NEW_FILE_FLAGS, 0o600);
  try {
    await copyBytes(source.handle, out, source.size);
    await out.chmod(source.mode);
  } catch (error) {
    // A half copy goes only on Linux, through its folder's handle and while its name still leads to it. Elsewhere a
    // removal by path could follow a link swapped in meanwhile (prompt-attachments.ts).
    const made = await out.stat({ bigint: true }).catch(() => null);
    await out.close().catch(() => {});
    const named = LINUX
      ? await lstat(where, { bigint: true }).catch(() => null)
      : null;
    if (made && named && made.ino === named.ino && made.dev === named.dev)
      await rm(where, { force: true }).catch(() => {});
    throw error;
  }
  await out.close();
}

async function addFile(
  folder: Folder,
  name: string,
  source: Extract<Source, { kind: "file" }>,
): Promise<void> {
  const where = folder.at(name);
  // Only picks the reason: O_EXCL below is what never replaces or follows anything.
  if ((await lstat(where).catch(() => null)) !== null) throw new Skip("exists");
  await writeNewFile(where, source).catch((error: unknown) => {
    if (errorCode(error) === "EEXIST") throw new Skip("exists");
    if (isLinkError(error) || errorCode(error) === "ENOTDIR")
      throw new Skip("outside");
    throw error;
  });
}

/** Makes `name` with `make` under a fresh name in the same folder, then renames it over whatever `name` holds. The
 *  rename replaces a file or link there and never writes through it. A fresh name a link swapped in later can't
 *  know, so a rename it redirects finds nothing to move. */
async function replace(
  folder: Folder,
  name: string,
  make: (where: string) => Promise<void>,
): Promise<void> {
  const temporary = folder.at(`.cloudroom-${randomUUID()}.tmp`);
  try {
    await make(temporary);
    await rename(temporary, folder.at(name));
  } catch (error) {
    // Its fresh name can only be ours.
    await rm(temporary, { force: true }).catch(() => {});
    if (["EISDIR", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(errorCode(error)))
      throw new Skip("exists");
    if (isLinkError(error)) throw new Skip("outside");
    throw error;
  }
}

async function copyEntry(
  args: CopyWithoutLinksArgs,
  sourceParts: readonly string[],
  targetParts: readonly string[],
  result: CopyWithoutLinksResult,
): Promise<void> {
  const relative = sourceParts.join("/");
  try {
    const source = await openSource(args.sourceRoot, sourceParts);
    if (source.kind === "folder") {
      if (args.mode === "add") throw new Skip("not_a_file");
      const names = await folderNames(args.sourceRoot, sourceParts);
      await (await targetFolder(args.targetRoot, targetParts)).close();
      for (const name of names)
        await copyEntry(
          args,
          [...sourceParts, name],
          [...targetParts, name],
          result,
        );
      return;
    }
    try {
      if (source.kind === "link" && args.mode === "add") throw new Skip("link");
      const folder = await targetFolder(
        args.targetRoot,
        targetParts.slice(0, -1),
      );
      try {
        const name = targetParts.at(-1)!;
        if (source.kind === "link")
          await replace(folder, name, (where) => symlink(source.text, where));
        else if (args.mode === "add") await addFile(folder, name, source);
        else
          await replace(folder, name, (where) => writeNewFile(where, source));
      } finally {
        await folder.close();
      }
    } finally {
      if (source.kind === "file") await source.handle.close();
    }
    result.copied.push(relative);
  } catch (error) {
    if (!(error instanceof Skip)) throw error;
    result.skipped.push({ path: relative, reason: error.reason });
  }
}

/** A relative path's parts, or null when it could leave its root. */
function partsOf(relative: string): string[] | null {
  const parts = relative
    .split(WINDOWS ? /[\\/]/u : /\//u)
    .filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || path.isAbsolute(relative) || parts.includes(".."))
    return null;
  return parts;
}

/** Copies `sourcePath` below `sourceRoot` to `targetPath` below `targetRoot`, for code outside the sandbox copying
 *  out of a folder a sandboxed agent can write. Errors other than the skip reasons (a full disk, no permission) are
 *  thrown. */
export async function copyWithoutLinks(
  args: CopyWithoutLinksArgs,
): Promise<CopyWithoutLinksResult> {
  const result: CopyWithoutLinksResult = { copied: [], skipped: [] };
  const sourceParts = partsOf(args.sourcePath);
  const targetParts = partsOf(args.targetPath);
  if (sourceParts === null || targetParts === null) {
    result.skipped.push({ path: args.sourcePath, reason: "outside" });
    return result;
  }
  await copyEntry(args, sourceParts, targetParts, result);
  return result;
}

/** Runs `run`, and gives `onSkip`'s answer when it skips. */
async function orSkip<T>(
  run: () => Promise<T>,
  onSkip: (reason: CopySkipReason) => T,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Skip) return onSkip(error.reason);
    throw error;
  }
}

/** Whether something is at `relative` below `root` with no link on the way to it. Like lstat, it may be a link, a FIFO
 *  or a folder itself. */
export async function existsWithoutLinks(
  root: string,
  relative: string,
): Promise<boolean> {
  const parts = partsOf(relative);
  if (parts === null) return false;
  return orSkip(
    async () => {
      const source = await openSource(root, parts);
      if (source.kind === "file") await source.handle.close();
      return true;
    },
    (reason) => reason !== "missing" && reason !== "link_in_path",
  );
}

/** Up to `maxBytes` of the regular file at `relative` below `root`, read from one handle opened with no link anywhere
 *  in its path. Null for anything else: nothing, a link, a folder, a file with more than one name, or a FIFO (never
 *  waited on). */
export async function readWithoutLinks(
  root: string,
  relative: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const parts = partsOf(relative);
  if (parts === null) return null;
  const source = await orSkip<Source | null>(
    () => openSource(root, parts),
    () => null,
  );
  if (source?.kind !== "file") return null;
  try {
    return await readHandleBytes(
      source.handle,
      Math.min(source.size, maxBytes),
    );
  } finally {
    await source.handle.close();
  }
}

/** The first `size` bytes of an open file, read from its start: a file that grows after its size was checked can't
 *  use more memory. */
export async function readHandleBytes(
  handle: FileHandle,
  size: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      size - filled,
      filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** The file `openFileWithoutLinks` opened, or why it opened none. */
export type OpenWithoutLinksResult =
  | { handle: FileHandle }
  | { skipped: CopySkipReason | "folder" };

/** The regular file at `relative` below `root`, opened once with no link anywhere in its path, `root`'s own included,
 *  and never waiting on a FIFO: for code outside the sandbox that serves a file from a folder an agent can write. So
 *  `root` must be a real path. Only a file with one name. The caller reads only from the handle, and closes it. Errors
 *  other than the skip reasons (no permission) are thrown. */
export async function openFileWithoutLinks(
  root: string,
  relative: string,
): Promise<OpenWithoutLinksResult> {
  const result = await openFileOrLinkWithoutLinks(root, relative);
  return "link" in result ? { skipped: "link" } : result;
}

/** Like `openFileWithoutLinks`, but a link at the end of the path gives its own text instead, read in its folder once
 *  that folder was reached with no link: for an archive that carries links as links. Off Linux that read goes by path
 *  after the check, as in "mirror", so a folder swapped in between can show another link's text, never a file's. */
export async function openFileOrLinkWithoutLinks(
  root: string,
  relative: string,
): Promise<OpenWithoutLinksResult | { link: string }> {
  const parts = partsOf(relative);
  if (parts === null) return { skipped: "outside" };
  return orSkip<OpenWithoutLinksResult | { link: string }>(
    async () => {
      const source = await openSource(root, parts);
      if (source.kind === "file") return { handle: source.handle };
      if (source.kind === "link") return { link: source.text };
      return { skipped: "folder" };
    },
    (reason) => ({ skipped: reason }),
  );
}

export type MeasureWithoutLinksResult =
  | { kind: "size"; bytes: number }
  | { kind: "too_big" }
  | { kind: "link_in_path" }
  | { kind: "outside" };

/** Sums the sizes of `relative` (and any folders under it) below `root`, stopping as soon as the total exceeds
 *  `maxBytes`. Follows no symlink on the way or inside; a leaf symlink counts only its own size. Other errors
 *  (missing entry, EACCES) are thrown. */
export async function measureBytesWithoutLinks(
  root: string,
  relative: string,
  maxBytes: number,
): Promise<MeasureWithoutLinksResult> {
  const startParts = partsOf(relative);
  if (startParts === null) return { kind: "outside" };
  let bytes = 0;
  const dirs: string[][] = [];
  const statChild = async (
    parent: Folder,
    parts: string[],
  ): Promise<boolean> => {
    const info = await lstat(parent.at(parts.at(-1)!));
    if (info.isDirectory()) {
      dirs.push(parts);
      return false;
    }
    bytes += info.size;
    return bytes > maxBytes;
  };
  try {
    const parent = await walk(root, startParts.slice(0, -1), false);
    let tooBig: boolean;
    try {
      tooBig = await statChild(parent, startParts);
    } finally {
      await parent.close();
    }
    if (tooBig) return { kind: "too_big" };
    for (let parts = dirs.pop(); parts !== undefined; parts = dirs.pop()) {
      const dir = await walk(root, parts, false);
      try {
        for (const name of await dir.names()) {
          if (await statChild(dir, [...parts, name])) {
            return { kind: "too_big" };
          }
        }
      } finally {
        await dir.close();
      }
    }
  } catch (error) {
    if (isLinkError(error)) return { kind: "link_in_path" };
    throw error;
  }
  return { kind: "size", bytes };
}

/** What removeWithoutLinks did. "link_in_path": a folder on the way is a link, or turned into one during the removal,
 *  which then stopped. */
export type RemoveResult = "removed" | "missing" | "link_in_path" | "outside";

// Runs in a child whose working folder should be the checked folder. Arguments: that folder's "device:inode", then the
// name to remove in it. Every step is relative to a working folder whose device and inode were checked after the
// chdir that reached it, so a link swapped in anywhere only makes it stop (exit 3) before it acts there. A link or
// file is unlinked as itself. Exit 1: something couldn't be removed.
const REMOVE_TREE = String.raw`
const fs = require("node:fs");
const id = (info) => info.dev + ":" + info.ino;
const here = () => id(fs.statSync(".", { bigint: true }));
const [start, name] = process.argv.slice(-2);
if (here() !== start) process.exit(3);
let failed = false;
const remove = (entry) => {
  const info = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
  if (info === undefined) return;
  if (!info.isDirectory()) {
    try { fs.unlinkSync(entry); } catch { failed = true; }
    return;
  }
  const parent = here();
  process.chdir(entry);
  if (here() !== id(info)) process.exit(3);
  for (const child of fs.readdirSync(".")) remove(child);
  process.chdir("..");
  if (here() !== parent) process.exit(3);
  try { fs.rmdirSync(entry); } catch { failed = true; }
};
remove(name);
process.exit(failed ? 1 : 0);
`;
const REMOVE_TIMEOUT_MS = 120_000;

/** Runs REMOVE_TREE with Cloudroom's own runtime (the app's binary as Node, or Node in development). */
function removeTreeIn(
  folder: string,
  id: string,
  name: string,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", REMOVE_TREE, "--", id, name], {
      cwd: folder,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      stdio: "ignore",
      timeout: REMOVE_TIMEOUT_MS,
    });
    child.once("error", reject);
    child.once("close", resolve);
  });
}

/** Removes `relative` below `root`: a link or file as itself, a folder with everything in it. On macOS and Linux it
 *  follows no link, on the way or inside, even one an agent swaps in meanwhile. On Windows a junction swapped in after
 *  its lstat checks is still followed, so don't use it there where a sandbox can write. Errors other than the results
 *  (no permission, a timeout) are thrown. */
export async function removeWithoutLinks(
  root: string,
  relative: string,
): Promise<RemoveResult> {
  const parts = partsOf(relative);
  if (parts === null) return "outside";
  const above = parts.slice(0, -1);
  const name = parts.at(-1)!;
  const folder = await orSkip<Folder | RemoveResult>(
    () => sourceFolder(root, above),
    (reason) => (reason === "missing" ? "missing" : "link_in_path"),
  );
  if (typeof folder === "string") return folder;
  const where = path.join(root, ...above);
  try {
    if (WINDOWS) {
      await rm(path.join(where, name), {
        recursive: true,
        force: true,
        maxRetries: 5,
      });
      return "removed";
    }
    const code = await removeTreeIn(where, folder.id, name).catch(
      (error: unknown) => {
        // Its working folder is gone.
        if (errorCode(error) === "ENOENT") return -1;
        throw error;
      },
    );
    if (code === 0) return "removed";
    if (code === 3) return "link_in_path";
    if (code === -1) return "missing";
    throw new Error(
      `Couldn't remove ${name} in ${where} (${code === null ? "timed out" : `exit ${code}`})`,
    );
  } finally {
    await folder.close();
  }
}
