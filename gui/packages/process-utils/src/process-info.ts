import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProcessIdentity {
  command: string | null;
  startedAt: number | null;
}

export async function readProcessIdentity(
  pid: number,
): Promise<ProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return readWindowsProcess(pid);
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-p", String(pid), "-o", "etime=", "-o", "command="],
      {
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
      },
    );
    const match = stdout.trim().match(/^(\S+)\s+([\s\S]+)$/u);
    if (match === null) return null;
    const elapsed = parseElapsedSeconds(match[1] ?? "");
    return {
      command: match[2] ?? null,
      startedAt: elapsed === null ? null : Date.now() - elapsed * 1_000,
    };
  } catch {
    return null;
  }
}

async function readWindowsProcess(pid: number) {
  try {
    const pending = execFileAsync(
      path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | ForEach-Object { @{ command = $_.CommandLine; startedAt = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress }`,
        ].join("; "),
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      },
    );
    pending.child.stdin?.end();
    const { stdout } = await pending;
    const value: unknown = JSON.parse(stdout);
    if (
      typeof value !== "object" ||
      value === null ||
      !("command" in value) ||
      !("startedAt" in value) ||
      (typeof value.command !== "string" && value.command !== null) ||
      typeof value.startedAt !== "number" ||
      !Number.isFinite(value.startedAt)
    )
      return null;
    return { command: value.command, startedAt: value.startedAt };
  } catch {
    return null;
  }
}

export function parseElapsedSeconds(rawElapsed: string): number | null {
  const match = rawElapsed
    .trim()
    .match(/^(?:(?:(\d+)-)?(\d+):)?(\d{1,2}):(\d{2})$/u);
  if (match === null) {
    return null;
  }
  const days = Number(match[1] ?? "0");
  const hours = Number(match[2] ?? "0");
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** Linux cgroup v2 counters, by file, of limits that stop processes. */
export type ProcessLimitCounters = Readonly<Record<string, number>>;

/**
 * This process's cgroup v2 counters (#2432): its `memory.events` `oom_kill`
 * and `pids.events` `max`, plus each parent's own `pids.events.local` `max`
 * (from Linux 6.13 a parent's pids.max counts there, not in the child). Empty
 * off Linux, on cgroup v1, or where the files can't be read. Read-only.
 */
export function readProcessLimitCounters(
  root = "/sys/fs/cgroup",
  selfCgroupFile = "/proc/self/cgroup",
): ProcessLimitCounters {
  const counters: Record<string, number> = {};
  const add = (file: string, key: "max" | "oom_kill"): void => {
    try {
      const match = readFileSync(file, "utf8").match(
        new RegExp(`^${key} (\\d+)$`, "mu"),
      );
      if (match) counters[file] = Number(match[1]);
    } catch {}
  };
  let parts: string[] = [];
  try {
    const cgroup = readFileSync(selfCgroupFile, "utf8").match(/^0::(\/.*)$/mu);
    if (!cgroup) return counters;
    parts = cgroup[1]!.split("/").filter((part) => part.length > 0);
  } catch {
    return counters;
  }
  // Outside its cgroup namespace a process sees "/../..": nothing to read.
  if (parts.includes("..")) return counters;
  add(path.join(root, ...parts, "memory.events"), "oom_kill");
  add(path.join(root, ...parts, "pids.events"), "max");
  for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
    add(path.join(root, ...parts.slice(0, depth), "pids.events.local"), "max");
  }
  return counters;
}

/**
 * Which limits stopped processes between two reads, for the error of a
 * provider process that died by a signal; null when none did. A file the
 * first read missed has no baseline, so it proves nothing.
 */
export function describeProcessLimitHits(
  before: ProcessLimitCounters,
  after: ProcessLimitCounters,
): string | null {
  let pids = 0;
  let oomKills = 0;
  for (const [file, value] of Object.entries(after)) {
    const rise = value - (before[file] ?? value);
    if (file.endsWith("memory.events")) oomKills = Math.max(oomKills, rise);
    else pids = Math.max(pids, rise);
  }
  const hits: string[] = [];
  if (pids > 0) {
    hits.push(
      `Since it started, the system hit its process limit (cgroup pids.max) ${pids} time${pids === 1 ? "" : "s"}: new processes and threads could not start, which makes programs abort. Raise the limit or run fewer threads at once.`,
    );
  }
  if (oomKills > 0) {
    hits.push(
      `Since it started, the system ran out of memory and killed ${oomKills} process${oomKills === 1 ? "" : "es"}. Free memory or raise the memory limit.`,
    );
  }
  return hits.length === 0 ? null : hits.join("\n");
}
