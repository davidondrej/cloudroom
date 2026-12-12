import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseInstallFailureReason,
  readInstallFailureReason,
  shipItStderrPath,
} from "../src/desktop-update-failure-reason.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cloudroom-shipit-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

const realLog = `2026-07-19 10:00:00.000 ShipIt[1] starting
2026-07-19 10:00:01.000 ShipIt[1] Error Domain=NSCocoaErrorDomain Code=4 "old failure"
2026-07-19 10:00:02.000 ShipIt[1] Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"
2026-07-19 10:00:03.000 ShipIt[1] Couldn't abort install and restore owned bundle to previous location file:///Users/me/Desktop/Cloudroom.app/
2026-07-19 10:00:04.000 ShipIt[1] Too many attempts to install, aborting update
2026-07-19 10:00:05.000 ShipIt[1] done
`;

describe("parseInstallFailureReason", () => {
  it("returns the last error line from the log tail", () => {
    expect(parseInstallFailureReason(realLog)).toBe(
      "2026-07-19 10:00:04.000 ShipIt[1] Too many attempts to install, aborting update",
    );
  });

  it("prefers Error Domain= when it is the only reason", () => {
    expect(
      parseInstallFailureReason(
        'Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"\n',
      ),
    ).toBe('Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"');
  });

  it("returns null for empty or unrelated text", () => {
    expect(parseInstallFailureReason("")).toBeNull();
    expect(parseInstallFailureReason("   \n\n")).toBeNull();
    expect(parseInstallFailureReason("nothing failed here\n")).toBeNull();
    expect(parseInstallFailureReason(null)).toBeNull();
  });

  it("shortens a long reason to banner size", () => {
    const reason = parseInstallFailureReason(`Error Domain=X ${"a".repeat(400)}`);
    expect(reason).not.toBeNull();
    expect(reason?.length).toBeLessThanOrEqual(200);
    expect(reason?.endsWith("…")).toBe(true);
  });
});

describe("readInstallFailureReason", () => {
  it("reads the file when it exists", () => {
    const path = join(tempDir(), "ShipIt_stderr.log");
    writeFileSync(path, realLog);
    expect(readInstallFailureReason(path)).toContain("Too many attempts");
  });

  it("returns null for a missing file", () => {
    expect(
      readInstallFailureReason(join(tempDir(), "missing", "ShipIt_stderr.log")),
    ).toBeNull();
  });

  it("returns null for an empty file", () => {
    const path = join(tempDir(), "ShipIt_stderr.log");
    writeFileSync(path, "");
    expect(readInstallFailureReason(path)).toBeNull();
  });

  it("reads only the tail of a large log", () => {
    const path = join(tempDir(), "ShipIt_stderr.log");
    writeFileSync(
      path,
      `${"noise\n".repeat(20_000)}Error Domain=X Code=1 "tail failure"\n`,
    );
    expect(readInstallFailureReason(path)).toBe(
      'Error Domain=X Code=1 "tail failure"',
    );
  });

  it("uses the last failure when the file has several", () => {
    const path = join(tempDir(), "ShipIt_stderr.log");
    writeFileSync(
      path,
      [
        'Error Domain=NSCocoaErrorDomain Code=4 "first"',
        'Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"',
      ].join("\n"),
    );
    expect(readInstallFailureReason(path)).toBe(
      'Error Domain=NSPOSIXErrorDomain Code=66 "Directory not empty"',
    );
  });
});

describe("shipItStderrPath", () => {
  it("points into Squirrel.Mac's cache folder", () => {
    expect(shipItStderrPath("/Users/me/Library/Caches")).toBe(
      "/Users/me/Library/Caches/dev.cloudroom.gui.ShipIt/ShipIt_stderr.log",
    );
  });
});
