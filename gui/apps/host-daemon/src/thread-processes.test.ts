import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  coalesceProcessList,
  currentProcessTable,
  macRows,
  pickThreadProcesses,
  stopStaleThreadAgents,
  stopThreadProcesses,
  type ProcessRow,
} from "./thread-processes.js";

const URL = "http://127.0.0.1:1";
const tags = (id: string, url = URL) => [
  "PATH=/bin",
  `ROOM_THREAD_ID=${id}`,
  `ROOM_SERVER_URL=${url}`,
];
const row = (
  pid: number,
  ppid: number,
  env: string[],
  exe?: string,
  command?: string,
) => ({
  pid,
  ppid,
  env,
  started: "1",
  ...(exe ? { exe } : {}),
  ...(command ? { command } : {}),
});

afterEach(() => vi.restoreAllMocks());

describe("pickThreadProcesses", () => {
  it("picks only what escaped, never apps, the harness tree, or the daemon's ancestors", () => {
    const rows = [
      row(1, 0, []),
      row(10, 1, tags("thr_abc")),
      row(20, 10, []),
      row(30, 20, []),
      row(40, 30, tags("thr_abc")),
      row(41, 40, tags("thr_abc")),
      row(50, 1, tags("thr_abc")),
      row(51, 1, tags("thr_abcd")),
      row(52, 1, []),
      row(
        53,
        1,
        tags("thr_abc"),
        "/Applications/Ollama.app/Contents/MacOS/Ollama",
      ),
      row(
        57,
        1,
        tags("thr_abc"),
        "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/MacOS/Resolve",
      ),
      row(
        58,
        1,
        tags("thr_abc"),
        "/System/Applications/Utilities/Activity Monitor.app/Contents/MacOS/Activity Monitor",
      ),
      row(54, 1, tags("thr_abc", "http://127.0.0.1:2")),
      row(
        56,
        1,
        tags("thr_abc"),
        "/opt/homebrew/Cellar/python@3.15/3.15.0_1/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python",
      ),
      row(55, 1, ["FOO=x ROOM_THREAD_ID=thr_abc", `ROOM_SERVER_URL=${URL}`]),
      row(60, 20, tags("thr_abc")), // The thread's terminal and its job.
      row(61, 60, tags("thr_abc")),
    ];
    const pick = (threadId: string, serverUrl: string | undefined) =>
      pickThreadProcesses(rows, { threadId, serverUrl, selfPid: 20 }).map(
        (picked) => picked.pid,
      );
    expect(pick("thr_abc", URL)).toEqual([50, 56]);
    // A stop ends the agent (40, under bridge 30) and what it runs, never the terminal.
    const agent = { threadId: "thr_abc", serverUrl: URL, selfPid: 20 };
    expect(
      pickThreadProcesses(rows, { ...agent, scope: "agent" }).map((p) => p.pid),
    ).toEqual([40, 41]);
    // The memory guard also kills what still runs under the daemon, but never
    // the daemon's own line, another thread, or another profile's processes.
    expect(
      pickThreadProcesses(rows, {
        threadId: "thr_abc",
        serverUrl: URL,
        selfPid: 20,
        includeLive: true,
      }).map((picked) => picked.pid),
    ).toEqual([40, 41, 50, 56, 60, 61]);
    expect(pick("not a thread", URL)).toEqual([]);
    expect(pick("thr_abc", undefined)).toEqual([]);
    expect(pick("thr_abc", "")).toEqual([]);
  });

  it("reads macOS environments without the command line", () => {
    const command = `grep ROOM_THREAD_ID=thr_abc ROOM_SERVER_URL=${URL}`;
    const rows = macRows(
      new Map([[7, "    1 Mon Nov  2 04:27:48 2026 /usr/bin/grep"]]),
      new Map([[7, command]]),
      new Map([[7, `${command} PATH=/bin ROOM_THREAD_ID=thr_other`]]),
    );
    expect(rows).toEqual([
      {
        pid: 7,
        ppid: 1,
        env: ["PATH=/bin", "ROOM_THREAD_ID=thr_other"],
        started: "Mon Nov  2 04:27:48 2026",
        exe: "/usr/bin/grep",
        command,
      },
    ]);
    expect(
      pickThreadProcesses(rows, {
        threadId: "thr_abc",
        serverUrl: URL,
        selfPid: 99,
      }),
    ).toEqual([]);
  });

  it("never picks shared local inference workers, but still stops CLI clients, thread-owned test servers, and non-inference app children (#4059)", () => {
    const t = tags("thr_abc");
    const testOllamaEnv = [...t, "OLLAMA_HOST=127.0.0.1:19999"];
    const rows = [
      row(1, 0, []),
      row(10, 1, [], "/Applications/Cloudroom.app/Contents/MacOS/Cloudroom"),
      row(20, 10, []), // host-daemon (selfPid)
      row(30, 20, []), // provider bridge
      row(40, 30, t, "/opt/homebrew/bin/node"), // thread agent
      row(41, 40, t, "/bin/zsh"), // thread shell
      row(100, 1, [], "/Applications/LM Studio.app/Contents/MacOS/LM Studio"),
      row(101, 100, t, "/Users/alice/.lmstudio/.internal/utils/node"),
      row(102, 1, t, "/Users/alice/.cache/lm-studio/.internal/utils/node"),
      row(103, 100, t, "/Volumes/SSD/custom-lmstudio/worker"),
      row(
        104,
        1,
        t,
        "/opt/homebrew/bin/ollama",
        "/opt/homebrew/bin/ollama serve",
      ),
      row(105, 104, t, "/opt/homebrew/bin/ollama", "ollama runner --model x"),
      row(
        106,
        1,
        t,
        "/Users/alice/.cloudroom/local-models/bin/llama-b13019/llama-server",
        "llama-server --port 9931",
      ),
      row(
        107,
        106,
        t,
        "/Users/alice/.cloudroom/local-models/bin/llama-b13019/llama-server",
        "llama-server --port 54322",
      ),
      row(
        108,
        1,
        t,
        "/opt/homebrew/bin/llama-server",
        "llama-server --port 8080",
      ),
      // Thread-owned CLI commands and temporary servers under the thread shell: must stop on Stop/archive.
      row(
        204,
        41,
        t,
        "/Users/alice/.lmstudio/bin/lms",
        "/Users/alice/.lmstudio/bin/lms log stream",
      ),
      row(
        205,
        41,
        testOllamaEnv,
        "/opt/homebrew/bin/ollama",
        "/opt/homebrew/bin/ollama serve",
      ),
      row(
        206,
        205,
        testOllamaEnv,
        "/opt/homebrew/bin/ollama",
        "ollama runner --model test",
      ),
      row(
        207,
        41,
        t,
        "/opt/homebrew/bin/llama-server",
        "/opt/homebrew/bin/llama-server --port 8080",
      ),
      // Escaped CLI clients, detached custom-port test servers, repo builds, and non-inference app children.
      row(200, 1, t, "/Applications/Xcode.app/Contents/Developer/usr/bin/make"),
      row(201, 200, t, "/usr/bin/python3", "python3 runaway.py"),
      row(
        202,
        1,
        t,
        "/opt/homebrew/bin/ollama",
        "/opt/homebrew/bin/ollama run qwen3:8b",
      ),
      row(203, 1, t, "/Users/alice/code/llama.cpp/build/bin/llama-server"),
      row(
        208,
        1,
        t,
        "/Users/alice/.lmstudio/bin/lms",
        "/Users/alice/.lmstudio/bin/lms log stream",
      ),
      row(
        209,
        1,
        testOllamaEnv,
        "/opt/homebrew/bin/ollama",
        "/opt/homebrew/bin/ollama serve",
      ),
      row(
        210,
        209,
        testOllamaEnv,
        "/opt/homebrew/bin/ollama",
        "ollama runner --model test",
      ),
      row(
        211,
        1,
        t,
        "/opt/homebrew/bin/llama-server",
        "/opt/homebrew/bin/llama-server --port 18080",
      ),
    ];
    // Thread stop (agent scope) stops lms log stream and thread-owned temporary servers under the thread shell.
    expect(
      pickThreadProcesses(rows, {
        threadId: "thr_abc",
        serverUrl: URL,
        selfPid: 20,
        scope: "agent",
      }).map((p) => p.pid),
    ).toEqual([40, 41, 204, 205, 206, 207]);
    // Thread archive (default escaped scope) stops escaped CLI clients and detached custom-port test servers,
    // never shared LM Studio / launchd Ollama / managed llama-server workers.
    expect(
      pickThreadProcesses(rows, {
        threadId: "thr_abc",
        serverUrl: URL,
        selfPid: 20,
      }).map((p) => p.pid),
    ).toEqual([201, 202, 203, 208, 209, 210, 211]);
    // Memory guard kill (includeLive) picks both, still never touching shared inference workers.
    expect(
      pickThreadProcesses(rows, {
        threadId: "thr_abc",
        serverUrl: URL,
        selfPid: 20,
        includeLive: true,
      }).map((p) => p.pid),
    ).toEqual([40, 41, 204, 205, 206, 207, 201, 202, 203, 208, 209, 210, 211]);
  });
});

describe("stopThreadProcesses", () => {
  it("never signals a process ID that now belongs to another process", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const escaped: ProcessRow = row(4242, 1, tags("thr_abc"));
    const table = {
      list: async () => [escaped],
      started: async () => new Map([[4242, "2"]]),
    };
    expect(await stopThreadProcesses("thr_abc", URL, table)).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it("ends a stale writer: only the thread's agent under a bridge (#1717)", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const rows = [
      row(30, process.pid, []), // A provider bridge.
      row(40, 30, tags("thr_abc")), // The thread's Codex.
      row(41, 40, tags("thr_abc")), // What it runs.
      row(42, 30, tags("thr_other")),
      row(60, process.pid, tags("thr_abc")), // The thread's terminal.
    ];
    let checks = 0;
    const table = {
      list: async () => rows,
      started: async (pids: readonly number[]) =>
        new Map(checks++ === 0 ? pids.map((pid) => [pid, "1"]) : []),
    };
    expect(await stopStaleThreadAgents("thr_abc", URL, table)).toBe(1);
    expect(kill.mock.calls).toEqual([[40, "SIGTERM"]]);
  });

  it.runIf(process.platform === "linux")(
    "stops a server that escaped with nohup",
    async () => {
      const env = {
        ...process.env,
        ROOM_THREAD_ID: "thr_processtest",
        ROOM_SERVER_URL: URL,
      };
      const pid = Number(
        execFileSync("sh", ["-c", "nohup sleep 60 >/dev/null 2>&1 & echo $!"], {
          env,
        }).toString(),
      );
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(alive()).toBe(true);
      expect(await stopThreadProcesses("thr_processtest", URL)).toBe(1);
      expect(alive()).toBe(false);
    },
  );
});

describe("coalesceProcessList", () => {
  it("runs one listing at a time and serves waiting callers the next fresh snapshot (#261)", async () => {
    let active = 0;
    let maxActive = 0;
    let seq = 0;
    const resolvers: Array<() => void> = [];
    const list = coalesceProcessList(async () => {
      const id = ++seq;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      active--;
      return [row(id, 1, [])];
    });

    // First caller starts listing #1 immediately.
    const a = list();
    expect(seq).toBe(1);
    expect(active).toBe(1);

    // A burst arriving during listing #1 must wait for listing #2, never #1.
    const waiters = Array.from({ length: 50 }, () => list());
    expect(seq).toBe(1);

    // Finish listing #1; listing #2 starts automatically for all 50 waiters.
    resolvers.shift()!();
    expect((await a).map((r) => r.pid)).toEqual([1]);
    await vi.waitFor(() => expect(seq).toBe(2));
    expect(maxActive).toBe(1);

    // A caller arriving during listing #2 must wait for listing #3.
    const late = list();
    expect(seq).toBe(2);

    resolvers.shift()!();
    for (const r of await Promise.all(waiters)) {
      expect(r.map((item) => item.pid)).toEqual([2]);
    }
    await vi.waitFor(() => expect(seq).toBe(3));
    expect(maxActive).toBe(1);

    resolvers.shift()!();
    expect((await late).map((r) => r.pid)).toEqual([3]);
    expect(maxActive).toBe(1);

    // When idle, the next call starts a fresh listing immediately.
    const afterIdle = list();
    expect(seq).toBe(4);
    resolvers.shift()!();
    expect((await afterIdle).map((r) => r.pid)).toEqual([4]);
  });

  it("still runs queued callers and recovers after a rejected or throwing listing", async () => {
    let attempt = 0;
    const deferred: Array<{ reject: (err: Error) => void }> = [];
    const list = coalesceProcessList(() => {
      attempt++;
      if (attempt === 1) {
        return new Promise<ProcessRow[]>((_, reject) => {
          deferred.push({ reject });
        });
      }
      if (attempt === 2) {
        return Promise.resolve([row(2, 1, [])]);
      }
      if (attempt === 3) {
        throw new Error("sync boom");
      }
      return Promise.resolve([row(4, 1, [])]);
    });

    const first = list();
    const second = list();
    deferred[0]!.reject(new Error("async boom"));

    await expect(first).rejects.toThrow("async boom");
    expect((await second).map((r) => r.pid)).toEqual([2]);
    await expect(list()).rejects.toThrow("sync boom");
    expect((await list()).map((r) => r.pid)).toEqual([4]);
  });

  it.runIf(process.platform === "darwin")(
    "returns current process rows across concurrent macOS callers",
    async () => {
      const results = await Promise.all(
        Array.from({ length: 12 }, () => currentProcessTable!.list()),
      );
      for (const rows of results) {
        expect(rows.some((r) => r.pid === process.pid)).toBe(true);
      }
    },
  );
});
