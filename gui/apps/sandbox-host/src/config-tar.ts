// The skills and instructions tarball the app uploads. It is unpacked inside a sandbox, so every entry is checked first:
// only the app's own sync locations, only plain files, directories and hard links.
import { gunzipSync } from "node:zlib";
import { HttpError } from "./http.js";

/** The app's sync roots (gui/apps/server/src/services/cloudroom/sandboxes.ts:201,205). Keep in step. */
export const SKILL_ROOTS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".pi/agent/skills",
  ".cloudroom/skills",
];
export const INSTRUCTION_FILES = [
  ".claude/CLAUDE.md",
  ".codex/AGENTS.md",
  ".pi/agent/AGENTS.md",
  ".config/opencode/AGENTS.md",
];

export type TarEntry = {
  path: string;
  type: "file" | "dir" | "link";
  size: number;
  link?: string;
};

const BLOCK = 512;
const MAX_TAR_BYTES = 200 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;

export const allowedPath = (path: string): boolean =>
  INSTRUCTION_FILES.includes(path) ||
  SKILL_ROOTS.some(
    (root) =>
      path === root || path === `${root}/` || path.startsWith(`${root}/`),
  );

/** Whether a path is safe to unpack and to put in a shell command or a one-per-line list. */
export function safePath(path: string): boolean {
  if (!path || Buffer.byteLength(path) > MAX_PATH_BYTES) return false;
  // Control characters include NUL and newline.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  if (path.startsWith("/")) return false;
  const parts = path.replace(/\/$/, "").split("/");
  return parts.every((part) => part !== "" && part !== "..");
}

/** A path from the sandbox's own list file: it sits in the agent-writable home, so it is checked again. */
export const trustedPath = (path: string): boolean =>
  safePath(path) && allowedPath(path);

const text = (block: Buffer, from: number, to: number): string => {
  const field = block.subarray(from, to);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
};

function octal(block: Buffer, from: number, to: number): number | null {
  const field = block.subarray(from, to);
  // A set high bit is base-256, for sizes no sync needs.
  if (field[0]! & 0x80) return null;
  const digits = text(block, from, to).trim();
  if (!/^[0-7]+$/.test(digits)) return digits === "" ? 0 : null;
  return parseInt(digits, 8);
}

function checksumOk(block: Buffer): boolean {
  const stored = octal(block, 148, 156);
  if (stored === null) return false;
  let sum = 0;
  for (let at = 0; at < BLOCK; at += 1) {
    sum += at >= 148 && at < 156 ? 0x20 : block[at]!;
  }
  return sum === stored;
}

const isZero = (buffer: Buffer): boolean => buffer.every((byte) => byte === 0);

/** Gunzips (at most 200 MiB out) and walks ustar headers. Throws HttpError 400 naming the first bad entry. */
export function readConfigTar(gz: Buffer): TarEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: MAX_TAR_BYTES });
  } catch {
    throw new HttpError(400, "The upload is not a valid gzip file.");
  }
  const entries: TarEntry[] = [];
  let at = 0;
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK);
    if (isZero(header)) {
      if (!isZero(tar.subarray(at))) {
        throw new HttpError(400, "The archive has data after its end.");
      }
      return entries;
    }
    if (!checksumOk(header)) {
      throw new HttpError(400, `Bad tar header checksum at byte ${at}.`);
    }
    const name = text(header, 0, 100);
    // Only POSIX ustar ("ustar\0" and version "00") has a path prefix. GNU tar reads those bytes as other
    // fields in its own format ("ustar  \0"), so a prefix there would be checked here but never used on extraction.
    const posix =
      header.subarray(257, 263).equals(Buffer.from("ustar\0")) &&
      header.subarray(263, 265).equals(Buffer.from("00"));
    const prefix = posix ? text(header, 345, 500) : "";
    const full = prefix ? `${prefix}/${name}` : name;
    const flag = String.fromCharCode(header[156] || 0x30);
    const size = octal(header, 124, 136);
    if (size === null) {
      throw new HttpError(400, `Bad size for ${JSON.stringify(full)}.`);
    }
    const fail = (why: string): never => {
      throw new HttpError(
        400,
        `${JSON.stringify(full)} is not allowed in the upload: ${why}.`,
      );
    };
    if (!safePath(full)) fail("unsafe path");
    if (!allowedPath(full.replace(/\/$/, ""))) {
      fail("outside the skills and instruction files");
    }
    const path = full.replace(/\/$/, "");
    if (flag === "0") {
      entries.push({ path, type: "file", size });
    } else if (flag === "5") {
      entries.push({ path, type: "dir", size: 0 });
    } else if (flag === "1") {
      const link = text(header, 157, 257);
      if (!safePath(link) || !allowedPath(link.replace(/\/$/, ""))) {
        fail("a link to a path outside the skills and instruction files");
      }
      entries.push({ path, type: "link", size: 0, link });
    } else {
      fail(`entry type ${JSON.stringify(flag)}`);
    }
    const data = flag === "0" ? Math.ceil(size / BLOCK) * BLOCK : 0;
    at += BLOCK + data;
    if (at > tar.length) {
      throw new HttpError(
        400,
        `The archive ends inside ${JSON.stringify(full)}.`,
      );
    }
  }
  return entries;
}
