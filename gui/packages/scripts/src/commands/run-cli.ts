import { resolveCurrentDevProcessEnv } from "@cloudroom/config/runtime";
import { runScriptProcess } from "../lib/process-helpers.js";
import { repoRoot, runMainIfEntrypoint } from "../lib/script-entry.js";

export function resolveCliExecution(argv = process.argv.slice(2)): {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  const passArgs = argv[0] === "--" ? argv.slice(1) : argv;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ROOM_CLI;
  delete env.ROOM_CLI_REEXEC;

  if (process.env.NODE_ENV === "production") {
    return {
      command: process.execPath,
      args: ["apps/cli/dist/index.js", ...passArgs],
      cwd: repoRoot,
      env,
    };
  }

  const devEnv = resolveCurrentDevProcessEnv(repoRoot, process.env);
  env.ROOM_SERVER_URL = process.env.ROOM_SERVER_URL ?? devEnv.ROOM_SERVER_URL;
  env.ROOM_HOST_DAEMON_PORT =
    process.env.ROOM_HOST_DAEMON_PORT ?? devEnv.ROOM_HOST_DAEMON_PORT;
  env.ROOM_DATA_DIR = process.env.ROOM_DATA_DIR ?? devEnv.ROOM_DATA_DIR;

  return {
    command: process.execPath,
    args: [
      "--conditions=source",
      "--import",
      "tsx",
      "apps/cli/src/index.ts",
      ...passArgs,
    ],
    cwd: repoRoot,
    env,
  };
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const exec = resolveCliExecution(argv);
  process.exitCode = await runScriptProcess({ ...exec, stdio: "inherit" });
}

runMainIfEntrypoint(import.meta.url, main);
