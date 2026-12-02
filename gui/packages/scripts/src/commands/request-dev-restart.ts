import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import { statusResponseSchema } from "@cloudroom/host-daemon-contract/local";
import {
  createTurboBuildCommand,
  resolveDevHostDaemonPort,
  resolveSupervisorPidPath,
} from "../lib/dev-restart-utils.js";
import { readRunningPid } from "../lib/pid-file.js";
import { runScriptProcess } from "../lib/process-helpers.js";
import { runMainIfEntrypoint } from "../lib/script-entry.js";

type RestartTarget = "both" | "host-daemon" | "server";

const TARGETS: Record<
  RestartTarget,
  { filters: string[]; label: string; services: string[] }
> = {
  both: {
    filters: ["@cloudroom/server", "@cloudroom/host-daemon"],
    label: "server and host-daemon",
    services: ["server", "host-daemon"],
  },
  "host-daemon": {
    filters: ["@cloudroom/host-daemon"],
    label: "host-daemon",
    services: ["host-daemon"],
  },
  server: {
    filters: ["@cloudroom/server"],
    label: "server",
    services: ["server"],
  },
};

export function parseTarget(raw: string): RestartTarget {
  if (raw === "both" || raw === "host-daemon" || raw === "server") return raw;
  throw new Error('Expected one of: "both", "server", "host-daemon"');
}

async function daemonProtocolMatches(
  fetchFn: typeof fetch,
  port: number,
): Promise<boolean | null> {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/status`);
    if (!res.ok) return null;
    const parsed = statusResponseSchema.safeParse(await res.json());
    if (!parsed.success) return false;
    return parsed.data.protocolVersion === HOST_DAEMON_PROTOCOL_VERSION;
  } catch {
    return null;
  }
}

export async function resolveEffectiveRestartTarget(
  target: RestartTarget,
  opts: {
    fetchFn?: typeof fetch;
    hostDaemonLocalPort?: number;
    output?: { write(text: string): void };
  } = {},
): Promise<RestartTarget> {
  if (target !== "server") return target;
  const matches = await daemonProtocolMatches(
    opts.fetchFn ?? fetch,
    opts.hostDaemonLocalPort ?? resolveDevHostDaemonPort(),
  );
  if (matches !== false) return target;

  (opts.output ?? process.stdout).write(
    "[dev] Host-daemon protocol differs from the rebuilt server; restarting host-daemon too.\n",
  );
  return "both";
}

export function readRunningSupervisorPid(opts: {
  pidPath?: string;
  serviceName: string;
}): Promise<number> {
  return readRunningPid({
    pidPath: opts.pidPath ?? resolveSupervisorPidPath(opts.serviceName),
    serviceName: opts.serviceName,
  });
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const target = await resolveEffectiveRestartTarget(
    parseTarget(argv[0] ?? "both"),
  );
  const cfg = TARGETS[target];

  const pids = new Map<string, number>();
  for (const serviceName of cfg.services) {
    pids.set(serviceName, await readRunningSupervisorPid({ serviceName }));
  }

  process.stdout.write(`[dev] Building ${cfg.label} before restart.\n`);
  const build = createTurboBuildCommand(cfg.filters);
  const code = await runScriptProcess({
    command: build.command,
    args: build.args,
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
  if (code !== 0) {
    process.exitCode = 1;
    return;
  }

  for (const [serviceName, pid] of pids) {
    process.kill(pid, "SIGUSR1");
    process.stdout.write(`[dev] Requested ${serviceName} restart.\n`);
  }
}

runMainIfEntrypoint(import.meta.url, main);
