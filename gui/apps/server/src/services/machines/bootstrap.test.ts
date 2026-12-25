import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MachineExecutor } from "@cloudroom/plugin-sdk";
import type { MachineEnrollments, EnrollmentBootstrap } from "./enrollments.js";
import { createMachineBootstrapApi } from "./bootstrap.js";

const bootstrap: EnrollmentBootstrap = {
  hostId: "host_1",
  serverUrl: "https://server.example",
  credential: "private-credential",
  expiresAt: Date.now() + 60_000,
};

function harness(prepared: EnrollmentBootstrap = bootstrap) {
  const enrollments: MachineEnrollments = {
    clearPending: vi.fn(),
    prepare: vi.fn<MachineEnrollments["prepare"]>(async () => ({
      id: "enrollment",
      hostId: "host_1",
      state: "pending",
      bootstrap: prepared,
    })),
    waitForConnection: vi.fn(async () => ({ hostId: "host_1" })),
  };
  const api = createMachineBootstrapApi(enrollments);
  const exec = vi.fn<MachineExecutor["exec"]>(async () => ({
    exitCode: 0,
  }));
  const report = { step: vi.fn(), log: vi.fn() };
  return { api, enrollments, exec, report };
}

describe("machine bootstrap", () => {
  it("delivers credentials through stdin and forwards streamed executor output", async () => {
    const h = harness();
    h.exec.mockImplementation(async (request) => {
      request.onOutput("installing\nstart");
      request.onOutput("ed\n");
      return {
        exitCode: 0,
      };
    });
    const result = await h.api.bootstrap({
      key: "key",
      executor: { exec: h.exec },
      report: h.report,
      signal: new AbortController().signal,
    });
    const request = vi.mocked(h.exec).mock.calls[0];
    expect(JSON.stringify(request)).toContain(bootstrap.credential);
    expect(JSON.stringify(h.report.step.mock.calls)).not.toContain(
      bootstrap.credential,
    );
    expect(h.report.log.mock.calls).toEqual([["installing\n"], ["started\n"]]);
    expect(h.enrollments.waitForConnection).toHaveBeenCalledOnce();
    expect(result).toEqual({ hostId: "host_1" });
    expect(request[0].command.join(" ")).not.toContain(bootstrap.credential);
  });

  it("pipes the bundle to node and curl, and only sh gets it in its environment", async () => {
    const h = harness({
      ...bootstrap,
      headers: { "x-bb-connect-machine": "private-relay-key" },
    });
    await h.api.bootstrap({
      key: "key",
      executor: { exec: h.exec },
      report: h.report,
      signal: new AbortController().signal,
    });
    const { command, stdin } = vi.mocked(h.exec).mock.calls[0]![0];
    const dir = mkdtempSync(join(tmpdir(), "bb-machine-bootstrap-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const write = (name: string, body: string) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      write(
        "node",
        `#!/bin/sh\nif env | grep -q private-relay-key; then echo "$*" >>"${dir}/node-env-leaks"; fi\nexec "${process.execPath}" "$@"\n`,
      );
      write("sleep", "#!/bin/sh\n");
      // The first download is cut off without a curl error: it must be retried, never run.
      write(
        "curl",
        `#!/bin/sh\ncat >"${dir}/curl-config"\nwhile [ "$1" != --output ]; do shift; done\nif [ ! -e "${dir}/cut" ]; then touch "${dir}/cut"; echo 'touch "${dir}/ran-partial"' >"$2"; exit 0; fi\ncat >"$2" <<'EOF'\nprintf '%s %s' "$ROOM_ENROLLMENT" "$*" >"${dir}/installer-input"\nprintf '%s' "$0" >"${dir}/installer-path"\n# end of install.sh\nEOF\n`,
      );
      const result = spawnSync(command[0]!, command.slice(1), {
        input: stdin,
        env: { PATH: `${bin}:/usr/bin:/bin` },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(dir, "curl-config"), "utf8")).toBe(
        'header = "x-bb-connect-machine: private-relay-key"\n',
      );
      expect(readFileSync(join(dir, "installer-input"), "utf8")).toBe(
        `${stdin} --bootstrap-env ROOM_ENROLLMENT`,
      );
      expect(existsSync(join(dir, "node-env-leaks"))).toBe(false);
      expect(existsSync(join(dir, "ran-partial"))).toBe(false);
      // sh runs the installer outside any sandbox, so it waits in the home
      // folder (found without HOME here), never the OS temp folder, and is
      // gone afterwards.
      const installer = readFileSync(join(dir, "installer-path"), "utf8");
      expect(dirname(installer)).toBe(userInfo().homedir);
      expect(basename(installer)).toMatch(/^\.room-machine-install\./u);
      expect(existsSync(installer)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["0 https://server.example/install.sh", ""],
    [
      "1 https://login.example/sso?token=private-redirect-token",
      " after a redirect to https://login.example",
    ],
    [
      "1 https://server.example/login?token=private-redirect-token",
      " after a redirect to https://server.example",
    ],
    // Longer than one command argument may be on Linux: the exit code must stay 1.
    [
      `3 https://server.example/${"a".repeat(200_000)}`,
      " after a redirect to https://server.example",
    ],
  ])("reports a refused installer download by origin only (#4541) %#", async (written, via) => {
    const h = harness();
    await h.api.bootstrap({
      key: "key",
      executor: { exec: h.exec },
      report: h.report,
      signal: new AbortController().signal,
    });
    const { command, stdin } = vi.mocked(h.exec).mock.calls[0]![0];
    const bin = mkdtempSync(join(tmpdir(), "bb-machine-bootstrap-"));
    try {
      writeFileSync(join(bin, "sleep"), "#!/bin/sh\n");
      // What real curl does with --fail, --location and --write-out on a 401.
      writeFileSync(join(bin, "curl"), `#!/bin/sh\ncat >/dev/null\necho 'curl: (22) The requested URL returned error: 401' >&2\nprintf '401 ${written}'\nexit 22\n`);
      chmodSync(join(bin, "sleep"), 0o755);
      chmodSync(join(bin, "curl"), 0o755);
      const result = spawnSync(command[0]!, command.slice(1), {
        input: stdin,
        env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: bin },
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr.match(/error: 401/gu)).toHaveLength(4);
      expect(result.stderr).toContain(
        `The installer download from https://server.example/install.sh was refused with HTTP 401${via}.`,
      );
      expect(result.stderr).not.toMatch(/private-(credential|redirect-token)/u);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("includes the last 20 streamed lines when the command exits non-zero", async () => {
    const h = harness();
    h.exec.mockImplementation(async (request) => {
      request.onOutput(
        Array.from({ length: 25 }, (_, index) => `line ${index + 1}`).join(
          "\n",
        ) + "\n",
      );
      return { exitCode: 9 };
    });
    const error = await h.api
      .bootstrap({
        key: "key",
        executor: { exec: h.exec },
        report: h.report,
        signal: new AbortController().signal,
      })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("line 6\nline 7");
    expect(error.message).toContain("line 25");
    expect(error.message).not.toContain("line 5\n");
  });

  it("keeps a redacted transport failure reason and clears pending enrollment", async () => {
    const h = harness({
      ...bootstrap,
      headers: { relay: "private-relay-key" },
    });
    h.exec.mockRejectedValue(
      new Error(
        `spawn ssh ENOENT ${bootstrap.credential} private-relay-key\nmore`,
      ),
    );
    await expect(
      h.api.bootstrap({
        key: "key",
        executor: { exec: h.exec },
        report: h.report,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(
      /^Bootstrapping machine: Machine bootstrap command failed: spawn ssh ENOENT \[redacted\] \[redacted\]$/,
    );
    expect(h.enrollments.waitForConnection).not.toHaveBeenCalled();
    expect(h.enrollments.clearPending).toHaveBeenCalledWith("key");
  });

  it("starts an already enrolled machine before waiting after snapshot restore", async () => {
    const h = harness();
    vi.mocked(h.enrollments.prepare).mockResolvedValue({
      id: "enrollment",
      hostId: "host_1",
      state: "enrolled",
    });
    await h.api.bootstrap({
      key: "key",
      executor: { exec: h.exec },
      report: h.report,
      signal: new AbortController().signal,
    });
    expect(h.exec).toHaveBeenCalledWith(
      expect.objectContaining({
        command: ["sh", "-s", "--", "--start", "--host-id", "host_1"],
        stdin: expect.stringContaining("Usage: install.sh"),
      }),
    );
    expect(h.enrollments.waitForConnection).toHaveBeenCalledOnce();
  });

  it("does no work after abort", async () => {
    const h = harness();
    await expect(
      h.api.bootstrap({
        key: "key",
        executor: { exec: h.exec },
        report: h.report,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(h.enrollments.prepare).not.toHaveBeenCalled();
    expect(h.exec).not.toHaveBeenCalled();
  });
});

it("cancels pending preparation without executing or waiting for enrollment", async () => {
  const h = harness();
  const controller = new AbortController();
  vi.mocked(h.enrollments.prepare).mockImplementation(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  const pending = h.api.bootstrap({
    key: "pending",
    executor: { exec: h.exec },
    report: h.report,
    signal: controller.signal,
  });
  controller.abort(new Error("cancelled"));
  await expect(pending).rejects.toThrow("cancelled");
  expect(h.exec).not.toHaveBeenCalled();
  expect(h.enrollments.waitForConnection).not.toHaveBeenCalled();
  expect(h.enrollments.clearPending).toHaveBeenCalledWith("pending");
});
