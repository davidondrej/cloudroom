import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const exec = vi.hoisted(() => vi.fn());
vi.mock("../src/index.js", () => ({ execPortableFile: exec }));

const { readAntigravityStatus } = await import("../src/antigravity-status.js");

// Shape of `agy usage --json` from agy 1.5.30 (#3904), trimmed.
const bucket = (id: string, remaining: number, reset?: string) => ({
  id,
  name: id,
  window: id.endsWith("weekly") ? "weekly" : "5h",
  remaining_fraction: remaining,
  ...(reset === undefined ? {} : { reset_time: reset }),
});
const report = (groups: unknown) =>
  JSON.stringify({
    status: "SUCCESS",
    command: { name: "usage", data: { groups } },
  });

describe("readAntigravityStatus on Windows", () => {
  const platform = process.platform;
  let root: string;
  beforeEach(async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    exec.mockReset();
    root = await mkdtemp(path.join(tmpdir(), "agy-root-"));
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", { value: platform });
    // Each read removes its folder, after a report or an error.
    expect(await readdir(root)).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });

  it("maps `agy usage --json` buckets by ID with auto-update off", async () => {
    exec.mockResolvedValue({
      stdout: report([
        {
          name: "Gemini Models",
          buckets: [
            bucket("gemini-weekly", 0.57, "2026-12-18T16:22:23Z"),
            bucket("gemini-5h", 0, "1970-01-01T00:00:00Z"),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            bucket("3p-weekly", 1),
            { ...bucket("3p-5h", 1), disabled: true },
          ],
        },
      ]),
      stderr: "",
    });
    await expect(
      readAntigravityStatus("agy", root, { HOME: "/home/a" }),
    ).resolves.toEqual({
      quota: {
        "gemini-weekly": {
          remaining_fraction: 0.57,
          reset_time: "2026-12-18T16:22:23Z",
        },
        "gemini-5h": { remaining_fraction: 0, reset_time: null },
        "3p-weekly": { remaining_fraction: 1, reset_time: null },
      },
    });
    expect(exec).toHaveBeenCalledWith(
      "agy",
      ["usage", "--json"],
      expect.objectContaining({
        env: { HOME: "/home/a", AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      }),
    );
    // A fresh folder in the private root, never the OS temp folder (#5667).
    const { cwd } = exec.mock.calls[0]![2];
    expect(path.dirname(cwd)).toBe(root);
    expect(path.basename(cwd)).toMatch(/^agy-usage-/);
  });

  it("rejects a failed or empty report instead of returning no limits", async () => {
    exec.mockResolvedValueOnce({
      stdout: JSON.stringify({ status: "ERROR" }),
      stderr: "",
    });
    await expect(readAntigravityStatus("agy", root)).rejects.toThrow(
      "invalid usage report",
    );
    exec.mockResolvedValueOnce({ stdout: report([]), stderr: "" });
    await expect(readAntigravityStatus("agy", root)).rejects.toThrow(
      "did not report any usage limits",
    );
  });
});
