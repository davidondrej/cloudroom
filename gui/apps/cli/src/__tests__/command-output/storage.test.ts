import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerStorageCommands } from "../../commands/hosting.js";
import { runCommand, setupCommandOutputTestEnvironment } from "../helpers/command-output-harness.js";

// The upload goes to R2 over HTTPS; here R2 is a plain local server.
vi.mock("node:https", async () => ({ request: (await import("node:http")).request }));

describe("room-cli storage put", () => {
  setupCommandOutputTestEnvironment();

  it("tries again when the connection drops after the last byte, then fails instead of quitting silently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "room-storage-"));
    let tries = 0;
    const r2 = createServer((req) => req.resume().on("end", () => { tries++; req.socket.destroy(); }));
    await new Promise<void>((done) => r2.listen(0, "127.0.0.1", done));
    vi.mocked(fetch).mockImplementation(async () => Response.json({ key: "cut.mp4", contentType: "video/mp4", uploadUrl: `http://127.0.0.1:${(r2.address() as AddressInfo).port}/` }));
    try {
      await writeFile(join(dir, "cut.mp4"), "video");
      await runCommand(["storage", "put", join(dir, "cut.mp4")], (program) => registerStorageCommands(program, () => "http://server")).catch(() => {});
      expect(tries).toBe(3);
      expect(vi.mocked(console.error).mock.calls.join()).toContain("Upload failed for cut.mp4");
      expect(console.log).not.toHaveBeenCalled();
    } finally {
      r2.close();
      await rm(dir, { recursive: true });
      process.exitCode = 0;
    }
  });
});
