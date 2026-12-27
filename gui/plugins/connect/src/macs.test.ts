import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PREFLIGHT_SCRIPT, SetupJobs } from "./macs.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function finished(jobs: SetupJobs, jobId: string) {
  let output = "";
  for (;;) {
    const status = jobs.status(jobId, output.length);
    output += status.output;
    if (status.exitCode !== null) return { output, exitCode: status.exitCode };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("setup jobs another Mac starts here", () => {
  it("runs the installer with stdin, reports output and exit code, and keeps Cloudroom's own settings out", async () => {
    vi.stubEnv("ROOM_DATA_DIR", "/Users/me/.cloudroom");
    vi.stubEnv("ROOM_THREAD_ID", "thr_secret");
    const jobs = new SetupJobs();
    const { jobId } = jobs.start(
      ["sh", "-c", 'cat; echo "data=${ROOM_DATA_DIR:-none} thread=${ROOM_THREAD_ID:-none}"; exit 3'],
      "payload\n",
    );
    expect(() => jobs.start(["sh", "-c", "true"], "")).toThrow(/already being set up/);
    expect(await finished(jobs, jobId)).toEqual({
      output: "payload\ndata=none thread=none\n",
      exitCode: 3,
    });
    expect(() => jobs.status("nope", 0)).toThrow(/Unknown setup job/);
  });

  it("names the computer and the Node.js it found when that Node.js is too old (#2086)", async () => {
    const bin = mkdtempSync(join(tmpdir(), "preflight-"));
    writeFileSync(join(bin, "curl"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(bin, "node"), "#!/bin/sh\nprintf 20.11.0\nexit 3\n", { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    const jobs = new SetupJobs();
    const { jobId } = jobs.start(["sh", "-c", PREFLIGHT_SCRIPT, "sh", "ubuntu-vm"], "");
    expect(await finished(jobs, jobId)).toEqual({
      output: `ubuntu-vm has Node 20.11.0 at ${join(bin, "node")}, and Cloudroom needs 22.19 or newer (it uses the first node on PATH). Install Node.js 22.19 or newer on ubuntu-vm (nodejs.org/en/download), then try again. If you install it with a version manager like nvm, quit and reopen Cloudroom on ubuntu-vm first.\n`,
      exitCode: 1,
    });
    writeFileSync(join(bin, "node"), "#!/bin/sh\necho 'Fatal: out of memory'\nexit 134\n", { mode: 0o755 });
    const crashed = jobs.start(["sh", "-c", PREFLIGHT_SCRIPT, "sh", "ubuntu-vm"], "");
    expect(await finished(jobs, crashed.jobId)).toEqual({ output: "Fatal: out of memory\n", exitCode: 134 });
  });
});
