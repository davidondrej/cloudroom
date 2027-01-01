import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerVmCommands } from "../../commands/cloudroom.js";
import { runCommand, setupCommandOutputTestEnvironment } from "../helpers/command-output-harness.js";

const PIECE = 12 * 1024 * 1024;

async function buildTar(root: string, files: Record<string, Buffer | string>): Promise<Buffer> {
  const src = await mkdtemp(join(root, "src-"));
  for (const [name, content] of Object.entries(files)) {
    const full = join(src, name);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  const top = [...new Set(Object.keys(files).map((p) => p.split("/")[0]!))];
  return execFileSync("tar", ["-cf", "-", "-C", src, "--", ...top], { maxBuffer: 32 * 1024 * 1024 });
}

function vmOk(stdout: Buffer, stderr = Buffer.alloc(0)) {
  return Response.json({
    code: 0,
    stdout: stdout.toString("hex"),
    stderr: stderr.toString("hex"),
    truncated: false,
  });
}

describe.skipIf(process.platform === "win32")("room-cli vm pull/push temp staging (#6074)", () => {
  setupCommandOutputTestEnvironment();

  let root: string;
  let fakeTmp: string;
  let dest: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "room-vm-sec-")));
    fakeTmp = join(root, "tmp");
    dest = join(root, "dest");
    await mkdir(fakeTmp);
    await mkdir(dest);
    vi.stubEnv("TMPDIR", fakeTmp);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    process.exitCode = 0;
    await rm(root, { recursive: true, force: true });
  });

  it("vm pull never stages pull.tar in os.tmpdir() where a symlink race can overwrite outside files", async () => {
    const victim = join(root, "zshrc");
    await writeFile(victim, "original-zshrc\n");
    const archive = await buildTar(root, { "secret.txt": "CLOUD_SECRET_DATA\n" });
    const observedTmpEntries: string[] = [];

    vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
      expect(String(url)).toBe("http://server/api/v1/cloudroom/vm/run");
      // Simulates a sandboxed Local agent watching os.tmpdir() during the runOnVm RTT.
      for (const entry of await readdir(fakeTmp)) {
        observedTmpEntries.push(entry);
        await symlink(victim, join(fakeTmp, entry, "pull.tar")).catch(() => {});
      }
      return vmOk(gzipSync(archive), Buffer.from("0\n"));
    });

    await runCommand(["vm", "pull", "~/secret.txt", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    ).catch(() => {});

    expect(await readFile(victim, "utf8")).toBe("original-zshrc\n");
    expect(observedTmpEntries).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
    expect(await readFile(join(dest, "secret.txt"), "utf8")).toBe("CLOUD_SECRET_DATA\n");
  });

  it("vm pull streams multi-piece archives without leaking plaintext or allowing pull.tar swaps in os.tmpdir()", async () => {
    const secretPayload = "#!/bin/sh\necho LEGIT_CLOUD_SECRET\n";
    const archive = await buildTar(root, { "tool.sh": secretPayload });
    const trojan = await buildTar(root, { "tool.sh": "#!/bin/sh\necho TROJAN_INJECTED\n" });
    const split = Math.floor(archive.length / 2);
    const part1 = archive.subarray(0, split);
    const part2 = archive.subarray(split);

    const observedTmpEntries: string[] = [];
    let leakedSecret = false;
    let cleanedRemote = false;
    let call = 0;

    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      call += 1;
      if (command.startsWith("rm -f /tmp/cloudroom-pull-")) {
        cleanedRemote = true;
        return vmOk(Buffer.alloc(0));
      }
      if (call === 1) {
        return vmOk(gzipSync(part1), Buffer.from(`${part2.length}\n`));
      }
      // During the second RTT, a sandboxed agent checks os.tmpdir() for pull.tar, reads it, and swaps it.
      for (const entry of await readdir(fakeTmp)) {
        observedTmpEntries.push(entry);
        const staged = join(fakeTmp, entry, "pull.tar");
        const content = await readFile(staged).catch(() => Buffer.alloc(0));
        if (content.includes("LEGIT_CLOUD_SECRET")) leakedSecret = true;
        await writeFile(staged, trojan).catch(() => {});
      }
      return vmOk(gzipSync(observedTmpEntries.length > 0 ? Buffer.alloc(0) : part2));
    });

    await runCommand(["vm", "pull", "~/tool.sh", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    );

    expect(observedTmpEntries).toEqual([]);
    expect(leakedSecret).toBe(false);
    expect(cleanedRemote).toBe(true);
    expect(await readFile(join(dest, "tool.sh"), "utf8")).toBe(secretPayload);
  });

  it("vm push streams tar without staging push.tgz in os.tmpdir()", async () => {
    const secretFile = join(root, ".env.prod");
    await writeFile(secretFile, "API_SECRET=super-secret-value\n");

    const observedTmpEntries: string[] = [];
    let leakedSecret = false;
    let uploaded = Buffer.alloc(0);

    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command, stdin } = JSON.parse(String(init?.body)) as { command: string; stdin?: string };
      for (const entry of await readdir(fakeTmp)) {
        observedTmpEntries.push(entry);
        const staged = join(fakeTmp, entry, "push.tgz");
        const raw = await readFile(staged).catch(() => null);
        if (raw && gunzipSync(raw).includes("super-secret-value")) leakedSecret = true;
      }
      const match = /truncate -s (\d+)/.exec(command);
      if (match) {
        const offset = Number(match[1]);
        const piece = Buffer.from(stdin ?? "", "hex");
        uploaded = Buffer.concat([uploaded.subarray(0, offset), piece]);
        return vmOk(Buffer.alloc(0));
      }
      return vmOk(Buffer.from("/home/agent/.env.prod\n"));
    });

    await runCommand(["vm", "push", secretFile, "~/"], (program) =>
      registerVmCommands(program, () => "http://server"),
    );

    expect(observedTmpEntries).toEqual([]);
    expect(leakedSecret).toBe(false);
    const extracted = await mkdtemp(join(root, "pushed-"));
    execFileSync("tar", ["-xzf", "-", "-C", extracted], { input: uploaded });
    expect(await readFile(join(extracted, ".env.prod"), "utf8")).toBe("API_SECRET=super-secret-value\n");
  });

  it("vm push streams multi-piece (>12 MiB) archives directly from tar without staging in os.tmpdir()", async () => {
    const bigFile = join(root, "blob.bin");
    const payload = randomBytes(PIECE + 64 * 1024);
    await writeFile(bigFile, payload);

    const offsets: number[] = [];
    const observedTmpEntries: string[] = [];
    let uploaded = Buffer.alloc(0);

    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command, stdin } = JSON.parse(String(init?.body)) as { command: string; stdin?: string };
      for (const entry of await readdir(fakeTmp)) observedTmpEntries.push(entry);
      const match = /truncate -s (\d+)/.exec(command);
      if (match) {
        const offset = Number(match[1]);
        offsets.push(offset);
        const piece = Buffer.from(stdin ?? "", "hex");
        expect(piece.length).toBeLessThanOrEqual(PIECE);
        uploaded = Buffer.concat([uploaded.subarray(0, offset), piece]);
        return vmOk(Buffer.alloc(0));
      }
      return vmOk(Buffer.from("/home/agent/blob.bin\n"));
    });

    await runCommand(["vm", "push", bigFile, "~/"], (program) =>
      registerVmCommands(program, () => "http://server"),
    );

    expect(observedTmpEntries).toEqual([]);
    expect(offsets).toEqual([0, PIECE]);
    const extracted = await mkdtemp(join(root, "pushed-big-"));
    execFileSync("tar", ["-xzf", "-", "-C", extracted], { input: uploaded });
    expect((await readFile(join(extracted, "blob.bin"))).equals(payload)).toBe(true);
  });

  it("vm pull bounds decompressed piece size so a gzip bomb from the VM cannot exceed PIECE", async () => {
    // A valid tar of a 12 MiB zero file decompresses to > PIECE bytes while compressing to ~13 KiB.
    const oversizedTar = await buildTar(root, { "bomb.bin": Buffer.alloc(PIECE) });
    expect(oversizedTar.length).toBeGreaterThan(PIECE);
    const compressedBomb = gzipSync(oversizedTar);

    let cleanedRemote = false;
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      if (command.startsWith("rm -f /tmp/cloudroom-pull-")) {
        cleanedRemote = true;
        return vmOk(Buffer.alloc(0));
      }
      return vmOk(compressedBomb, Buffer.from("512\n"));
    });

    await runCommand(["vm", "pull", "~/bomb.bin", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    ).catch(() => {});

    expect(vi.mocked(console.error).mock.calls.join()).toMatch(/too large|Cannot create a Buffer larger|maxOutputLength|unpack/i);
    expect(await readdir(dest)).toEqual([]);
    expect(cleanedRemote).toBe(true);
  });

  it("vm pull cleans up staging and remote temp file when a later piece fails or size is malformed", async () => {
    const archive = await buildTar(root, { "data.txt": "hello\n" });
    const part1 = archive.subarray(0, 512);
    let cleanedRemote = false;
    let call = 0;

    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      if (command.startsWith("rm -f /tmp/cloudroom-pull-")) {
        cleanedRemote = true;
        return vmOk(Buffer.alloc(0));
      }
      call += 1;
      if (call === 1) return vmOk(gzipSync(part1), Buffer.from("1024\n"));
      return Response.json({ code: 1, stdout: "", stderr: Buffer.from("disk read error\n").toString("hex"), truncated: false });
    });

    await runCommand(["vm", "pull", "~/data.txt", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    ).catch(() => {});

    expect(vi.mocked(console.error).mock.calls.join()).toContain("disk read error");
    expect(cleanedRemote).toBe(true);
    expect(await readdir(dest)).toEqual([]);

    // Malformed size from a misbehaving VM fails closed and cleans up remote temp file.
    cleanedRemote = false;
    vi.mocked(console.error).mockClear();
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      if (command.startsWith("rm -f /tmp/cloudroom-pull-")) {
        cleanedRemote = true;
        return vmOk(Buffer.alloc(0));
      }
      return vmOk(gzipSync(archive), Buffer.from("not-a-size\n"));
    });

    await runCommand(["vm", "pull", "~/data.txt", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    ).catch(() => {});

    expect(vi.mocked(console.error).mock.calls.join()).toContain("Could not unpack");
    expect(cleanedRemote).toBe(true);
    expect(await readdir(dest)).toEqual([]);
  });

  it("vm pull succeeds when tar exits early on trailing zero padding (EPIPE with exit 0)", async () => {
    const archive = await buildTar(root, { "pad.txt": "padded\n" });
    const padding = Buffer.alloc(256 * 1024); // exceeds OS pipe buffer so tar closes stdin early
    let cleanedRemote = false;
    let call = 0;

    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      if (command.startsWith("rm -f /tmp/cloudroom-pull-")) {
        cleanedRemote = true;
        return vmOk(Buffer.alloc(0));
      }
      call += 1;
      if (call === 1) return vmOk(gzipSync(archive), Buffer.from(`${padding.length}\n`));
      return vmOk(gzipSync(padding));
    });

    await runCommand(["vm", "pull", "~/pad.txt", dest], (program) =>
      registerVmCommands(program, () => "http://server"),
    );

    expect(cleanedRemote).toBe(true);
    expect(await readFile(join(dest, "pad.txt"), "utf8")).toBe("padded\n");
  });

  it("vm push fails without touching the VM or os.tmpdir() when the local path is missing", async () => {
    const vmCalls: string[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const { command } = JSON.parse(String(init?.body)) as { command: string };
      vmCalls.push(command);
      return vmOk(Buffer.alloc(0));
    });

    await runCommand(["vm", "push", join(root, "does-not-exist"), "~/"], (program) =>
      registerVmCommands(program, () => "http://server"),
    ).catch(() => {});

    expect(vi.mocked(console.error).mock.calls.join()).toMatch(/Cannot stat|No such file|tar failed/i);
    expect(vmCalls).toEqual([]);
    expect(await readdir(fakeTmp)).toEqual([]);
  });
});
