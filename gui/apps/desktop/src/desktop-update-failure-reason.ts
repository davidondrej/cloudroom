import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** Squirrel.Mac writes this next to its state in ~/Library/Caches. */
export const SHIPIT_STDERR_FILE = "ShipIt_stderr.log";
export const SHIPIT_CACHE_DIR = "dev.cloudroom.gui.ShipIt";

/** Long enough to hold the error line, short enough for a banner. */
const MAX_REASON_LENGTH = 200;
/** Only the end of the log matters; a multi-megabyte log stays cheap. */
const TAIL_BYTES = 64 * 1024;

const REASON_LINE = /Error Domain=|Too many attempts/iu;

/** Collapses whitespace and cuts a line down to banner size. */
function shorten(line: string): string {
  const flat = line.replace(/\s+/gu, " ").trim();
  if (flat.length <= MAX_REASON_LENGTH) {
    return flat;
  }
  return `${flat.slice(0, MAX_REASON_LENGTH - 1)}…`;
}

/**
 * The last reason Squirrel.Mac gave for an update that didn't install, or null.
 * Prefers the final `Error Domain=` or `Too many attempts` line; never throws.
 */
export function parseInstallFailureReason(text: string | null | undefined): string | null {
  if (typeof text !== "string") {
    return null;
  }
  let reason: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    if (REASON_LINE.test(line)) {
      const shortened = shorten(line);
      if (shortened.length > 0) {
        reason = shortened;
      }
    }
  }
  return reason;
}

/** The reason in the tail of a ShipIt_stderr.log file; a missing or unreadable file is null. */
export function readInstallFailureReason(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(TAIL_BYTES, size));
    const length = readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return parseInstallFailureReason(buffer.subarray(0, length).toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore: a close failure must not hide the log.
      }
    }
  }
}

/** Where Squirrel.Mac keeps its stderr log on this Mac. */
export function shipItStderrPath(cacheRoot: string): string {
  return join(cacheRoot, SHIPIT_CACHE_DIR, SHIPIT_STDERR_FILE);
}
