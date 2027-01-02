import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";

export interface ProcessRow {
  pid: number;
  ppid: number;
  env: readonly string[];
  started: string;
  exe?: string;
  command?: string;
}

export interface ProcessTable {
  list(): Promise<ProcessRow[]>;
  started(pids: readonly number[]): Promise<Map<number, string>>;
}

const THREAD_ID = /^thr_[a-z0-9]+$/u;
const THREAD_ID_ENV = /^ROOM_THREAD_ID=thr_[a-z0-9]+$/u;
const USER_HOME_PREFIX = "/(?:Users/[^/]+|home/[^/]+|root)";
// Any app bundle under /Applications, /System/Applications or ~/Applications,
// also in a subfolder: "DaVinci Resolve/", "Utilities/".
const INSTALLED_APP =
  /^(?:\/System|\/Users\/[^/]+)?\/Applications\/(?:[^/]+\/)*?[^/]+\.app\//u;
// Installed local inference apps whose worker subprocesses can live outside the .app bundle.
const INSTALLED_INFERENCE_APP =
  /^(?:\/System|\/Users\/[^/]+)?\/Applications\/(?:[^/]+\/)*?(?:LM Studio(?:\s[^/]+)?|Ollama)\.app\//iu;
// LM Studio daemon/worker locations (excludes ~/.lmstudio/bin/lms and ~/.cache/lm-studio/bin/lms
// so thread-owned CLI commands like `lms log stream` stay stoppable and counted).
const LM_STUDIO_WORKER_EXE = new RegExp(
  `^${USER_HOME_PREFIX}/(?:\\.lmstudio/(?:\\.internal|llmster|extensions)/|\\.cache/lm-studio/(?!bin(?:/|$))|Library/Application Support/LM Studio/)`,
  "u",
);
const INSTALLED_BIN_DIR = `/(?:opt/homebrew/(?:bin|opt/[^/]+/bin|Cellar/[^/]+/[^/]+/bin)|usr/local/(?:bin|opt/[^/]+/bin|Cellar/[^/]+/[^/]+/bin)|opt/local/bin|usr/bin|${USER_HOME_PREFIX.slice(1)}/\\.local/bin)`;
const MANAGED_LLAMA_SERVER_EXE = new RegExp(
  `^${USER_HOME_PREFIX}/\\.cloudroom/local-models/bin(?:/[^/]+)*/llama-server$`,
  "u",
);
const INSTALLED_LLAMA_SERVER_EXE = new RegExp(
  `^${INSTALLED_BIN_DIR}/llama-server$`,
  "u",
);
const OLLAMA_EXE = new RegExp(`^${INSTALLED_BIN_DIR}/ollama$`, "u");
const STANDARD_LLAMA_SERVER_PORTS = new Set(["8080", "9931"]);
const PARENT_SEGMENT = /(?:^|\/)\.\.(?:\/|$)/u;
const STOP_GRACE_MS = 3_000;
const PS_TIMEOUT_MS = 10_000;

/** Installed apps are never killed (the user's own Ollama, Python.app...). */
export function isInstalledApp(row: ProcessRow): boolean {
  const exe = row.exe?.trim() ?? "";
  return !PARENT_SEGMENT.test(exe) && INSTALLED_APP.test(exe);
}

function hasThreadIdTag(row: ProcessRow): boolean {
  return row.env.some((entry) => THREAD_ID_ENV.test(entry));
}

function firstCommandArg(row: ProcessRow): string | undefined {
  const command = row.command?.trim();
  if (!command) return undefined;
  const exe = row.exe?.trim();
  if (exe && command.startsWith(exe)) {
    const rest = command.slice(exe.length);
    if (rest === "" || /^\s/u.test(rest)) {
      return rest.trimStart().split(/\s+/u)[0] || undefined;
    }
  }
  return command.split(/\s+/u)[1];
}

/** True when OLLAMA_HOST targets a non-default port (e.g. a thread-local test server). */
function hasCustomOllamaHost(env: readonly string[]): boolean {
  const entry = env.find((item) => item.startsWith("OLLAMA_HOST="));
  if (!entry) return false;
  const raw = entry.slice("OLLAMA_HOST=".length).trim();
  if (!raw) return false;
  const normalized = raw.startsWith(":")
    ? `http://127.0.0.1${raw}`
    : /^https?:\/\//iu.test(raw)
      ? raw
      : `http://${raw}`;
  try {
    const port = new URL(normalized).port;
    if (port) return port !== "11434";
    // URL drops explicit default scheme ports (:80, :443), which are still non-11434.
    return /:\d+(?:\/|$)/u.test(raw);
  } catch {
    return true;
  }
}

/** True when llama-server is pointed at a non-standard port (neither 8080 nor managed 9931). */
function hasCustomLlamaServerPort(row: ProcessRow): boolean {
  const command = row.command ?? "";
  const cliPort = [...command.matchAll(/(?:^|\s)--port(?:=|\s+)(\S+)/gu)].at(
    -1,
  )?.[1];
  const envEntry = row.env.find((entry) => entry.startsWith("LLAMA_ARG_PORT="));
  const envPort = envEntry?.slice("LLAMA_ARG_PORT=".length).trim() || undefined;
  const port = cliPort ?? envPort;
  return port !== undefined && !STANDARD_LLAMA_SERVER_PORTS.has(port);
}

function isSharedLocalInferenceProcess(
  row: ProcessRow,
  byPid?: ReadonlyMap<number, ProcessRow>,
): boolean {
  const exe = row.exe?.trim() ?? "";
  if (!exe || PARENT_SEGMENT.test(exe)) return false;
  if (LM_STUDIO_WORKER_EXE.test(exe)) return true;
  if (MANAGED_LLAMA_SERVER_EXE.test(exe)) {
    if (hasCustomLlamaServerPort(row)) return false;
    const parent = byPid?.get(row.ppid);
    return row.ppid === 1 || !parent || !hasThreadIdTag(parent);
  }
  if (INSTALLED_LLAMA_SERVER_EXE.test(exe)) {
    return row.ppid === 1 && !hasCustomLlamaServerPort(row);
  }
  if (OLLAMA_EXE.test(exe)) {
    const subcommand = firstCommandArg(row);
    return (
      (subcommand === "serve" || subcommand === "runner") &&
      row.ppid === 1 &&
      !hasCustomOllamaHost(row.env)
    );
  }
  return false;
}

function isLocalInferenceRoot(
  row: ProcessRow,
  byPid?: ReadonlyMap<number, ProcessRow>,
): boolean {
  const exe = row.exe?.trim() ?? "";
  if (!exe || PARENT_SEGMENT.test(exe)) return false;
  return (
    INSTALLED_INFERENCE_APP.test(exe) ||
    isSharedLocalInferenceProcess(row, byPid)
  );
}

/**
 * Processes Cloudroom never counts toward a thread's memory or kills:
 * installed apps, plus shared external local inference daemons/workers
 * (LM Studio runtimes/workers, launchd-parented Ollama serve/runner,
 * managed/shared llama-server) and their child workers.
 */
export function isProtectedProcess(
  row: ProcessRow,
  byPid?: ReadonlyMap<number, ProcessRow>,
): boolean {
  if (isInstalledApp(row) || isSharedLocalInferenceProcess(row, byPid))
    return true;
  if (!byPid) return false;
  const seen = new Set<number>([row.pid]);
  let parent = byPid.get(row.ppid);
  while (parent && !seen.has(parent.pid)) {
    seen.add(parent.pid);
    if (isLocalInferenceRoot(parent, byPid)) return true;
    parent = byPid.get(parent.ppid);
  }
  return false;
}

/**
 * The thread's processes, by its tags. By default those it left running
 * outside the daemon (#530). `agent`: its agent and what that runs, under a
 * provider bridge; a thread terminal hangs directly off the daemon and is left
 * alone (#607). `all`: both.
 */
export function pickThreadProcesses(
  rows: readonly ProcessRow[],
  args: {
    threadId: string;
    serverUrl: string | undefined;
    selfPid: number;
    scope?: "agent" | "all";
    /** Also pick the thread's processes that still run under this daemon. */
    includeLive?: boolean;
  },
): ProcessRow[] {
  if (!THREAD_ID.test(args.threadId) || !args.serverUrl) return [];
  const tags = [
    `ROOM_THREAD_ID=${args.threadId}`,
    `ROOM_SERVER_URL=${args.serverUrl}`,
  ];
  const tagged = (row: ProcessRow) =>
    tags.every((tag) => row.env.includes(tag));
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestors = new Set<number>();
  for (
    let pid = args.selfPid;
    pid > 0 && !ancestors.has(pid);
    pid = byPid.get(pid)?.ppid ?? 0
  )
    ancestors.add(pid);
  // The daemon's own child each process descends from, if any.
  const top = (row: ProcessRow): ProcessRow | undefined => {
    let at: ProcessRow | undefined = row;
    for (let hops = 0; at && hops < rows.length; hops++) {
      if (at.ppid === args.selfPid) return at;
      at = byPid.get(at.ppid);
    }
    return undefined;
  };
  return rows.filter((row) => {
    if (
      !tagged(row) ||
      ancestors.has(row.pid) ||
      isProtectedProcess(row, byPid)
    )
      return false;
    if (args.includeLive === true) return true;
    const under = top(row);
    const agent = under !== undefined && !tagged(under);
    if (args.scope === "all") return under === undefined || agent;
    if (args.scope === "agent") return agent;
    return under === undefined;
  });
}

async function linuxStat(pid: number | string) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { state: fields[0], ppid: Number(fields[1]), started: fields[19]! };
}

const linux: ProcessTable = {
  async list() {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
    const rows = await Promise.all(
      pids.map(async (pid): Promise<ProcessRow | null> => {
        try {
          const [stat, env, exe, cmdline] = await Promise.all([
            linuxStat(pid),
            readFile(`/proc/${pid}/environ`, "utf8"),
            readlink(`/proc/${pid}/exe`).catch(() => undefined),
            readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => undefined),
          ]);
          const normalizedExe = exe?.replace(/ \(deleted\)$/u, "");
          const command = cmdline?.split("\0").filter(Boolean).join(" ");
          return {
            pid: Number(pid),
            ppid: stat.ppid,
            env: env.split("\0").filter(Boolean),
            started: stat.started,
            ...(normalizedExe ? { exe: normalizedExe } : {}),
            ...(command ? { command } : {}),
          };
        } catch {
          return null;
        }
      }),
    );
    return rows.filter((row) => row !== null);
  },
  async started(pids) {
    const entries = await Promise.all(
      pids.map(async (pid) => {
        const stat = await linuxStat(pid).catch(() => null);
        return stat && stat.state !== "Z" ? [[pid, stat.started] as const] : [];
      }),
    );
    return new Map(entries.flat());
  },
};

async function ps(args: string[]): Promise<Map<number, string>> {
  const { stdout } = await promisify(execFile)("ps", ["-ww", ...args], {
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: PS_TIMEOUT_MS,
  }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return new Map(
    stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+) (.*)$/u.exec(line);
      return match ? [[Number(match[1]), match[2]!] as const] : [];
    }),
  );
}

const LSTART = /^\s*(\d+) (\w{3} \w{3} [ \d]\d [\d:]{8} \d{4})\s+(.*)$/u;

export function macRows(
  details: ReadonlyMap<number, string>,
  commands: ReadonlyMap<number, string>,
  withEnv: ReadonlyMap<number, string>,
): ProcessRow[] {
  return [...details].flatMap(([pid, rest]) => {
    const match = LSTART.exec(rest);
    const command = commands.get(pid);
    const full = withEnv.get(pid);
    if (!match || command === undefined || !full?.startsWith(command))
      return [];
    return [
      {
        pid,
        ppid: Number(match[1]),
        env: full.slice(command.length).split(" ").filter(Boolean),
        started: match[2]!,
        exe: match[3]!.trim(),
        command: command.trim(),
      },
    ];
  });
}

/**
 * Runs at most one process-table listing at a time. Callers arriving while a
 * listing is in flight share the next one, started after it finishes, so no
 * caller receives a snapshot that began before its request.
 */
export function coalesceProcessList(
  read: () => Promise<ProcessRow[]>,
): () => Promise<ProcessRow[]> {
  let running: Promise<ProcessRow[]> | null = null;
  let next: Promise<ProcessRow[]> | null = null;

  const start = () => {
    let work: Promise<ProcessRow[]>;
    try {
      work = read();
    } catch (error) {
      work = Promise.reject(error);
    }
    const mine = work.finally(() => {
      if (running === mine) running = null;
    });
    return (running = mine);
  };

  return () => {
    if (next) return next;
    if (!running) return start();
    const go = () => {
      next = null;
      return start();
    };
    return (next = running.then(go, go));
  };
}

const listMacProcesses = coalesceProcessList(async () => {
  const [details, commands, withEnv] = await Promise.all([
    ps(["-A", "-o", "pid=,ppid=,lstart=,comm="]),
    ps(["-A", "-o", "pid=,command="]),
    ps(["-A", "-E", "-o", "pid=,command="]),
  ]);
  return macRows(details, commands, withEnv);
});

const mac: ProcessTable = {
  list: listMacProcesses,
  async started(pids) {
    if (pids.length === 0) return new Map();
    const rows = await ps(["-o", "pid=,lstart=", "-p", pids.join(",")]);
    return new Map([...rows].map(([pid, started]) => [pid, started.trim()]));
  },
};

const TABLES: Partial<Record<NodeJS.Platform, ProcessTable>> = {
  linux,
  darwin: mac,
};

export const currentProcessTable = TABLES[process.platform];

// Bulk archives share one scan at a time. Only join a scan that hasn't started
// yet, so checks after releasing an agent always see a fresh process table.
function batchCleanupScans(table: ProcessTable): ProcessTable {
  let tail = Promise.resolve();
  let queued: Promise<ProcessRow[]> | undefined;
  return {
    list() {
      if (queued) return queued;
      queued = tail.then(() => {
        queued = undefined;
        return table.list();
      });
      tail = queued.then(
        () => undefined,
        () => undefined,
      );
      return queued;
    },
    started: (pids) => table.started(pids),
  };
}

const cleanupTable =
  currentProcessTable && batchCleanupScans(currentProcessTable);

/** After a stop or archive (#607): processes the thread still runs, its agent's included. */
export async function countThreadProcesses(
  threadId: string,
  serverUrl: string | undefined,
  table = cleanupTable,
): Promise<number> {
  if (!table) return 0;
  const rows = await table.list();
  return pickThreadProcesses(rows, {
    threadId,
    serverUrl,
    selfPid: process.pid,
    scope: "all",
  }).length;
}

/**
 * Stops a thread's processes. By default only what escaped its harness, with a
 * grace period. The memory guard passes `includeLive` and `graceMs: 0` to kill
 * everything the thread runs, at once.
 */
export async function stopThreadProcesses(
  threadId: string,
  serverUrl: string | undefined,
  table = cleanupTable,
  options: { includeLive?: boolean; graceMs?: number } = {},
): Promise<number> {
  if (!table) return 0;
  const picked = pickThreadProcesses(await table.list(), {
    threadId,
    serverUrl,
    selfPid: process.pid,
    includeLive: options.includeLive,
  });
  return endProcesses(picked, table, options.graceMs);
}

/**
 * Ends the thread's own agent CLIs that provider bridges still run, not what
 * they run: only an explicit stop ends those (#607). Call it only when no
 * runtime holds the thread, so such a CLI is a leftover, like a Codex that
 * keeps the thread's writer lock (#1717).
 */
export async function stopStaleThreadAgents(
  threadId: string,
  serverUrl: string | undefined,
  table = TABLES[process.platform],
): Promise<number> {
  if (!table) return 0;
  const rows = await table.list();
  const bridges = new Set(
    rows.filter((row) => row.ppid === process.pid).map((row) => row.pid),
  );
  const agents = pickThreadProcesses(rows, {
    threadId,
    serverUrl,
    selfPid: process.pid,
    scope: "agent",
  }).filter((row) => bridges.has(row.ppid));
  return endProcesses(agents, table);
}

/**
 * Before a stop releases the thread's agent: lists the agent and what it runs
 * while they are still attached, and answers a function that ends whichever of
 * them outlive the release (#607).
 */
export async function listAgentTree(
  threadId: string,
  serverUrl: string | undefined,
  table = cleanupTable,
): Promise<() => Promise<number>> {
  if (!table) return async () => 0;
  // A listing error never blocks the stop itself.
  const rows = await table.list().catch(() => []);
  const picked = pickThreadProcesses(rows, {
    threadId,
    serverUrl,
    selfPid: process.pid,
    scope: "agent",
  });
  return () => endProcesses(picked, table);
}

/**
 * SIGTERM, then SIGKILL after a grace, only to processes whose start time
 * still matches, so a reused PID is never hit.
 */
async function endProcesses(
  picked: readonly ProcessRow[],
  table: ProcessTable,
  graceMs = STOP_GRACE_MS,
): Promise<number> {
  if (picked.length === 0) return 0;
  const same = async () => {
    const now = await table.started(picked.map((row) => row.pid));
    return picked.filter((row) => now.get(row.pid) === row.started);
  };
  const signal = (rows: readonly ProcessRow[], name: NodeJS.Signals) =>
    rows.forEach((row) => {
      try {
        process.kill(row.pid, name);
      } catch {}
    });
  const stopping = await same();
  if (graceMs <= 0) {
    signal(stopping, "SIGKILL");
    return stopping.length;
  }
  signal(stopping, "SIGTERM");
  for (
    const end = Date.now() + graceMs;
    Date.now() < end && (await same()).length > 0;
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  signal(await same(), "SIGKILL");
  return stopping.length;
}
