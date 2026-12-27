import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { ApiError } from "../../errors.js";
import { runInstallCommand } from "../plugins/install-sources.js";

// Matches the 32 MB gunzip cap in web/lib/marketplace.ts so oversized or sparse files fail before reading into memory.
const MAX_UNCOMPRESSED_TAR_BYTES = 32 * 1024 * 1024;
const TAR_END_BLOCKS_BYTES = 1024;
const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const UNPACKED_TOO_LARGE_MESSAGE =
  "A published plugin must be under 32 MB unpacked. Keep node_modules and other large files out of it with .gitignore.";

function invalidPluginError(message: string): ApiError {
  return new ApiError(400, "cloud_plugins", message);
}

async function resolvePluginRoot(rootDir: string): Promise<string> {
  if (!isAbsolute(rootDir) || rootDir.includes("\0")) {
    throw invalidPluginError("Plugin path must be an absolute directory path.");
  }
  try {
    const stats = await stat(rootDir);
    if (!stats.isDirectory()) {
      throw invalidPluginError("Plugin path must be a directory.");
    }
    return await realpath(rootDir);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalidPluginError("Plugin directory does not exist.");
  }
}

function validateRelativePath(path: string): string[] {
  if (
    !path ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.startsWith("/")
  ) {
    throw invalidPluginError(`Refusing to pack invalid path: ${path}`);
  }
  const segments = path.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw invalidPluginError(`Refusing to pack invalid path: ${path}`);
  }
  return segments;
}

async function collectDistFiles(realRoot: string): Promise<string[]> {
  const distDir = join(realRoot, "dist");
  let distStat;
  try {
    distStat = await lstat(distDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (distStat.isSymbolicLink()) {
    throw invalidPluginError("Refusing to pack symbolic link: dist");
  }
  if (!distStat.isDirectory()) return [];

  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(realRoot, full).replaceAll("\\", "/");
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) {
        throw invalidPluginError(`Refusing to pack symbolic link: ${rel}`);
      }
      if (stats.isDirectory()) {
        await walk(full);
      } else if (stats.isFile()) {
        files.push(rel);
      } else {
        throw invalidPluginError(`Refusing to pack non-regular file: ${rel}`);
      }
    }
  }
  await walk(distDir);
  return files;
}

async function readContainedRegularFile(
  realRoot: string,
  path: string,
  maxBytes: number,
): Promise<Buffer> {
  const segments = validateRelativePath(path);
  const fullPath = join(realRoot, ...segments);
  let entryStat;
  try {
    entryStat = await lstat(fullPath);
  } catch {
    throw invalidPluginError(`Refusing to pack unreadable file: ${path}`);
  }
  if (entryStat.isSymbolicLink()) {
    throw invalidPluginError(`Refusing to pack symbolic link: ${path}`);
  }
  if (!entryStat.isFile()) {
    throw invalidPluginError(`Refusing to pack non-regular file: ${path}`);
  }
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(fullPath);
  } catch {
    throw invalidPluginError(`Refusing to pack unreadable file: ${path}`);
  }
  const fromRoot = relative(realRoot, resolvedPath);
  if (
    !fromRoot ||
    fromRoot === ".." ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    throw invalidPluginError(
      `Refusing to pack file outside plugin directory: ${path}`,
    );
  }
  if (maxBytes < 0) {
    throw invalidPluginError(UNPACKED_TOO_LARGE_MESSAGE);
  }
  let handle;
  try {
    handle = await open(fullPath, OPEN_NOFOLLOW_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw invalidPluginError(`Refusing to pack symbolic link: ${path}`);
    }
    throw invalidPluginError(`Refusing to pack unreadable file: ${path}`);
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw invalidPluginError(`Refusing to pack non-regular file: ${path}`);
    }
    if (fdStat.size > maxBytes) {
      throw invalidPluginError(UNPACKED_TOO_LARGE_MESSAGE);
    }
    const data = await handle.readFile();
    if (data.length > maxBytes) {
      throw invalidPluginError(UNPACKED_TOO_LARGE_MESSAGE);
    }
    return data;
  } finally {
    await handle.close();
  }
}

/** A plugin folder as an npm package tarball for `room-cli plugin publish` (docs/scopes/plugins.md): the files npm would
 *  pack, so the author's .gitignore or .npmignore still keeps secrets out, plus the built dist/, which a scaffolded
 *  plugin gitignores but an install needs. Same folder, same bytes: no timestamps. */
export async function packPlugin(rootDir: string): Promise<Buffer> {
  const realRoot = await resolvePluginRoot(rootDir);
  const built = await collectDistFiles(realRoot);
  const listed = JSON.parse(
    await runInstallCommand(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts", "--", realRoot],
      { maxStdoutBytes: 8 * 1024 * 1024 },
    ),
  ) as { files: { path: string }[] }[];
  const blocks: Buffer[] = [];
  let tarBytes = TAR_END_BLOCKS_BYTES;
  for (const path of [
    ...new Set([
      ...(listed[0]?.files ?? []).map((file) => file.path),
      ...built,
    ]),
  ].sort()) {
    // A tar header holds 100 bytes of name, with up to 155 more before a "/" in its prefix field.
    const full = `package/${path}`,
      cut =
        Buffer.byteLength(full) > 100
          ? full.indexOf("/", full.length - 101)
          : -1;
    const name = full.slice(cut + 1),
      prefix = full.slice(0, Math.max(cut, 0));
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155)
      throw invalidPluginError(
        `This file's path is too long to publish: ${path}`,
      );
    const data = await readContainedRegularFile(
      realRoot,
      path,
      MAX_UNCOMPRESSED_TAR_BYTES - tarBytes - 512,
    );
    const pad = (512 - (data.length % 512)) % 512;
    tarBytes += 512 + data.length + pad;
    if (tarBytes > MAX_UNCOMPRESSED_TAR_BYTES) {
      throw invalidPluginError(UNPACKED_TOO_LARGE_MESSAGE);
    }
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(
      `0000644\0${"0000000\0".repeat(2)}${data.length.toString(8).padStart(11, "0")}\0${"0".repeat(11)}\0${" ".repeat(8)}0`,
      100,
    );
    header.write("ustar\x0000", 257);
    header.write(prefix, 345);
    header.write(
      `${header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, "0")}\0 `,
      148,
    );
    blocks.push(header, data, Buffer.alloc(pad));
  }
  return gzipSync(
    Buffer.concat([...blocks, Buffer.alloc(TAR_END_BLOCKS_BYTES)]),
  );
}
