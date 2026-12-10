import { describe, expect, it, vi } from "vitest";
import {
  parseCompressedBytes,
  parseTopFootprints,
  startMemoryGuard,
  threadOverLimit,
} from "./memory-guard.js";

const { execFile, list } = vi.hoisted(() => ({
  execFile: vi.fn(),
  list: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile }));
vi.mock("./thread-processes.js", async (original) => ({
  ...(await original<typeof import("./thread-processes.js")>()),
  currentProcessTable: { list, started: async () => new Map() },
}));

const GIB = 2 ** 30;
const URL = "http://127.0.0.1:39886";
const tags = (threadId: string, url = URL) => [
  `ROOM_THREAD_ID=${threadId}`,
  `ROOM_SERVER_URL=${url}`,
];
const row = (
  pid: number,
  env: string[],
  exe?: string,
  extra?: { ppid?: number; command?: string },
) => ({
  pid,
  ppid: extra?.ppid ?? 1,
  env,
  started: "1",
  ...(exe ? { exe } : {}),
  ...(extra?.command ? { command: extra.command } : {}),
});

describe("memory guard", () => {
  it("reads compressed memory from vm_stat and footprints from top", () => {
    expect(
      parseCompressedBytes(
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n" +
          "Pages free:                                  912.\n" +
          "Pages stored in compressor:             35000000.\n",
      ),
    ).toBe(35_000_000 * 16_384);
    expect(parseCompressedBytes("garbage")).toBeNull();
    expect(
      parseTopFootprints(
        "Processes: 991 total\n\nPID    MEM\n50007  246G+\n633    1116M\n1318   480K-\n9      N/A\n",
      ),
    ).toEqual(
      new Map([
        [50007, 246 * GIB],
        [633, 1116 * 2 ** 20],
        [1318, 480 * 2 ** 10],
      ]),
    );
  });

  it("names the thread from the 2026-11-02 panic, and nothing else", () => {
    // Footprints from the panic report: one thread's git processes held 600+ GB
    // on a 128 GB Mac, next to a normal thread, an app, and another profile.
    const rows = [
      row(39953, tags("thr_k678gz6mvd")),
      row(50007, tags("thr_k678gz6mvd")),
      row(50501, tags("thr_k678gz6mvd")),
      row(50815, tags("thr_k678gz6mvd")),
      row(6116, tags("thr_7vq6edxw74")),
      row(633, []),
      row(700, tags("thr_otherprofile", "http://127.0.0.1:1")),
      row(
        800,
        tags("thr_ollama"),
        "/Applications/Ollama.app/Contents/MacOS/Ollama",
      ),
    ];
    const footprints = new Map([
      [39953, 0.2 * GIB],
      [50007, 246.55 * GIB],
      [50501, 191.42 * GIB],
      [50815, 164.14 * GIB],
      [6116, 2 * GIB],
      [633, 1.09 * GIB],
      [700, 900 * GIB],
      [800, 900 * GIB],
    ]);
    const limitBytes = 64 * GIB;
    const hit = threadOverLimit({
      rows,
      footprints,
      serverUrl: URL,
      limitBytes,
    });
    expect(hit?.threadId).toBe("thr_k678gz6mvd");
    expect(hit?.usedBytes).toBeCloseTo((0.2 + 246.55 + 191.42 + 164.14) * GIB);
    // An installed app is never killed, so it never counts, and a thread that
    // was just killed never hides the next offender.
    expect(
      threadOverLimit({
        rows,
        footprints,
        serverUrl: URL,
        limitBytes,
        skipThreadIds: new Set(["thr_k678gz6mvd"]),
      }),
    ).toBeNull();
    // A busy but normal thread stays untouched.
    expect(
      threadOverLimit({
        rows: rows.filter((r) => r.pid === 6116),
        footprints,
        serverUrl: URL,
        limitBytes,
      }),
    ).toBeNull();
  });

  it("excludes external local inference workers from thread memory without weakening runaway protection (#4059)", () => {
    const t = tags("thr_h8avjfwqgf");
    const limitBytes = 64 * GIB;
    const baseRows = [
      row(100, [], "/Applications/LM Studio.app/Contents/MacOS/LM Studio"),
      row(200, t, "/Users/alice/.lmstudio/.internal/utils/node", { ppid: 100 }),
      row(201, t, "/Users/alice/.cache/lm-studio/.internal/utils/node"),
      row(202, t, "/Volumes/SSD/lmstudio-custom/.internal/utils/node", {
        ppid: 100,
      }),
      row(203, t, "/opt/homebrew/Cellar/ollama/0.40.21/bin/ollama", {
        command: "/opt/homebrew/Cellar/ollama/0.40.21/bin/ollama serve",
      }),
      row(204, t, "/opt/homebrew/Cellar/ollama/0.40.21/bin/ollama", {
        ppid: 203,
        command:
          "/opt/homebrew/Cellar/ollama/0.40.21/bin/ollama runner --model qwen",
      }),
      row(
        205,
        t,
        "/Users/alice/.cloudroom/local-models/bin/llama-b13019/llama-server",
        { command: "llama-server --port 9931" },
      ),
      row(
        207,
        t,
        "/Users/alice/.cloudroom/local-models/bin/llama-b13019/llama-server",
        { ppid: 205, command: "llama-server --port 54322" },
      ),
      row(206, t, "/opt/homebrew/bin/llama-server"),
      row(300, t, "/opt/homebrew/bin/node"),
    ];
    const baseFootprints = new Map([
      [100, 0.5 * GIB],
      [200, 40 * GIB],
      [201, 31 * GIB],
      [202, 20 * GIB],
      [203, 0.2 * GIB],
      [204, 35 * GIB],
      [205, 0.5 * GIB],
      [207, 25 * GIB],
      [206, 25 * GIB],
      [300, 0.2 * GIB],
    ]);
    expect(
      threadOverLimit({
        rows: baseRows,
        footprints: baseFootprints,
        serverUrl: URL,
        limitBytes,
      }),
    ).toBeNull();

    // Real runaway agent commands, repo-local builds, CLI clients (lms/ollama run),
    // thread-owned test servers, and .. traversal paths still trigger.
    const testOllamaEnv = [...t, "OLLAMA_HOST=127.0.0.1:19999"];
    const runawayCases = [
      row(301, t, "/usr/bin/git", { ppid: 300, command: "git grep foo" }),
      row(302, t, "/Users/alice/code/llama.cpp/build/bin/llama-server", {
        ppid: 300,
      }),
      row(303, t, "/opt/homebrew/bin/ollama", {
        ppid: 300,
        command: "ollama run qwen3:8b",
      }),
      row(304, t, "/Users/alice/.lmstudio/../code/runaway", { ppid: 300 }),
      row(305, t, "/Users/alice/.lmstudio/bin/lms", {
        ppid: 300,
        command: "lms log stream",
      }),
      row(306, t, "/Users/alice/.cache/lm-studio/bin/lms", {
        ppid: 300,
        command: "lms log stream",
      }),
      row(307, testOllamaEnv, "/opt/homebrew/bin/ollama", {
        ppid: 300,
        command: "/opt/homebrew/bin/ollama serve",
      }),
      row(308, testOllamaEnv, "/opt/homebrew/bin/ollama", {
        ppid: 1,
        command: "/opt/homebrew/bin/ollama serve",
      }),
      row(309, t, "/opt/homebrew/bin/ollama", {
        ppid: 300,
        command: "/opt/homebrew/bin/ollama serve",
      }),
      row(310, t, "/opt/homebrew/bin/llama-server", {
        ppid: 300,
        command: "llama-server --port 8080",
      }),
      row(311, t, "/opt/homebrew/bin/llama-server", {
        ppid: 1,
        command: "llama-server --port 18080",
      }),
    ];
    for (const offender of runawayCases) {
      const hit = threadOverLimit({
        rows: [...baseRows, offender],
        footprints: new Map([...baseFootprints, [offender.pid, 70 * GIB]]),
        serverUrl: URL,
        limitBytes,
      });
      expect(hit?.threadId).toBe("thr_h8avjfwqgf");
      expect(hit?.usedBytes).toBeCloseTo(70.2 * GIB);
    }
  });

  it("skips the system-wide top sample when no thread process could be stopped (#2946)", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.useFakeTimers();
    // Under pressure: far more memory compressed than the Mac has.
    execFile.mockImplementation((command: string, _a, _o, done) =>
      done(null, {
        stdout:
          command === "vm_stat"
            ? `page size of 16384 bytes\nPages stored in compressor: ${2 ** 40}\n`
            : "",
      }),
    );
    const topRuns = () =>
      execFile.mock.calls.filter(([command]) => command === "top").length;
    const guard = startMemoryGuard({
      logger: { warn: vi.fn() },
      serverUrl: () => URL,
      reportThread: vi.fn(),
    });
    try {
      list.mockResolvedValue([
        row(633, []),
        row(700, tags("thr_x", "http://o")),
      ]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(topRuns()).toBe(0);
      list.mockResolvedValue([row(6116, tags("thr_7vq6edxw74"))]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(topRuns()).toBe(1);
    } finally {
      guard.stop();
      vi.useRealTimers();
      Object.defineProperty(process, "platform", platform);
    }
  });
});
