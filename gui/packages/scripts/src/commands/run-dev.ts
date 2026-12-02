import { access } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import {
  resolveCurrentDevInstanceConfig,
  resolveSharedDevInstanceConfig,
  toDevProcessEnv,
  type DevInstanceConfig,
} from "@cloudroom/config/runtime";
import { migrateLegacyDevData } from "../lib/legacy-dev-data-migration.js";
import { runScriptProcess } from "../lib/process-helpers.js";
import { repoRoot, runMainIfEntrypoint } from "../lib/script-entry.js";

export type DevLaunchMode = "vite" | "worktree" | "shared";

export function createDevTurboCommand(shared = false): {
  command: string;
  args: string[];
} {
  const filters = shared
    ? ["--filter=@cloudroom/app"]
    : [
        "--filter=@cloudroom/app",
        "--filter=@cloudroom/server",
        "--filter=@cloudroom/host-daemon",
      ];
  return {
    command: "pnpm",
    args: [
      "exec",
      "turbo",
      "run",
      "dev",
      ...filters,
      "--ui",
      "tui",
      "--concurrency",
      "20",
      "--no-update-notifier",
    ],
  };
}

export function createStartWorktreeCommand(dryRun = false): {
  command: string;
  args: string[];
} {
  return {
    command: process.execPath,
    args: [
      "--conditions=source",
      "--import",
      "tsx",
      resolve(repoRoot, "scripts", "start-app.mjs"),
      "--worktree-runtime-policy",
      ...(dryRun ? ["--dryrun"] : []),
    ],
  };
}

export function resolveDevLaunchMode(argv: string[]): DevLaunchMode {
  if (argv.length === 0) return "vite";
  if (argv.length === 1 && argv[0] === "--worktree") return "worktree";
  if (argv.length === 1 && argv[0] === "--shared") return "shared";
  throw new Error(
    `[dev] Unknown arguments: ${argv.join(" ")}. Expected no arguments, --worktree, or --shared.`,
  );
}

export function toDevLaunchProcessEnv(opts: {
  baseEnv: NodeJS.ProcessEnv;
  config: DevInstanceConfig;
  mode: DevLaunchMode;
}): NodeJS.ProcessEnv {
  const env = toDevProcessEnv({ baseEnv: opts.baseEnv, config: opts.config });
  if (opts.mode === "worktree") {
    delete env.ROOM_DEV_APP_PORT;
    env.ROOM_TELEMETRY = "false";
    env.NODE_ENV = "production";
  }
  return env;
}

function probePort(label: string, port: number): Promise<void> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    const onErr = (err: Error) =>
      fail(
        new Error(`[dev] ${label} port ${port} is unavailable: ${err.message}`),
      );
    srv.once("error", onErr);
    srv.listen(port, "127.0.0.1", () => {
      srv.off("error", onErr);
      srv.close((err) => (err ? fail(err) : ok()));
    });
  });
}

function summarize(config: DevInstanceConfig, mode: DevLaunchMode): string {
  const tag =
    mode === "shared"
      ? "[dev:shared — REAL HISTORY]"
      : mode === "worktree"
        ? "[start:worktree]"
        : "[dev]";
  const appUrl =
    mode === "worktree"
      ? config.serverUrl
      : `http://localhost:${config.ports.appPort}`;
  return [
    `${tag} Instance ${config.instanceId}`,
    `${tag} Data dir ${config.dataDir}`,
    `${tag} App ${appUrl}`,
    `${tag} Server ${config.serverUrl}`,
    `${tag} Host daemon http://127.0.0.1:${config.ports.hostDaemonPort}`,
  ].join("\n");
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  const dryRun = raw.includes("--dryrun");
  const mode = resolveDevLaunchMode(raw.filter((a) => a !== "--dryrun"));
  if (dryRun && mode !== "worktree") {
    throw new Error(
      "--dryrun is supported by pnpm start and pnpm start:worktree.",
    );
  }

  await access(repoRoot);
  const isolated = resolveCurrentDevInstanceConfig(repoRoot);
  const config =
    mode === "shared" ? resolveSharedDevInstanceConfig(isolated) : isolated;

  if (mode === "shared") {
    const res = await fetch(`${config.serverUrl}/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok || (await res.json()).ok !== true) {
      throw new Error(
        `Shared backend unavailable at ${config.serverUrl}. Start cloudroom-backend first.`,
      );
    }
    await probePort("app", config.ports.appPort);
    process.stdout.write(`${summarize(config, mode)}\n`);
  } else if (!dryRun) {
    const migrated = await migrateLegacyDevData({
      config,
      output: process.stdout,
    });
    if (migrated.skippedReason === "legacy-dev-process-running") {
      throw new Error(
        "[dev] Legacy ~/.gui-cloudroom-dev data was found, but an old dev server or host-daemon is still running. Stop the old dev process and rerun pnpm dev to migrate it.",
      );
    }
    const checks: Array<[string, number]> = [
      ...(mode === "vite"
        ? ([["app", config.ports.appPort]] as Array<[string, number]>)
        : []),
      ["server", config.ports.serverPort],
      ["host-daemon", config.ports.hostDaemonPort],
    ];
    await Promise.all(checks.map(([label, port]) => probePort(label, port)));
    process.stdout.write(`${summarize(config, mode)}\n`);
  }

  const cmd =
    mode === "worktree"
      ? createStartWorktreeCommand(dryRun)
      : createDevTurboCommand(mode === "shared");
  process.exitCode = await runScriptProcess({
    command: cmd.command,
    args: cmd.args,
    cwd: config.repoRoot,
    env: toDevLaunchProcessEnv({ baseEnv: process.env, config, mode }),
    stdio: "inherit",
  });
}

runMainIfEntrypoint(import.meta.url, main);
