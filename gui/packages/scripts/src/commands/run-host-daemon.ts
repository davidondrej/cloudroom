import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createCallerProofFetch } from "@cloudroom/config/caller-proof";
import { loadHostDaemonEntrypointConfig } from "@cloudroom/config/host-daemon-entrypoint";
import {
  ROOM_PROD_HOST_DAEMON_PORT,
  resolvePortFromEnv,
  resolveRuntimeDataDir,
  resolveRuntimeMode,
  type RoomRuntimeMode,
} from "@cloudroom/config/runtime";
import { loadServerUrlValue } from "@cloudroom/config/server-url";
import {
  HOST_AUTH_FILE_NAME,
  HOST_ID_FILE_NAME,
  hostDaemonEnrollKeyResponseSchema,
} from "@cloudroom/host-daemon-contract";
import { resolveDevHostDaemonPort } from "../lib/dev-restart-utils.js";
import {
  toHostDaemonProcessEnv,
  type HostDaemonRuntimeEnvironment,
} from "../lib/host-daemon-runtime.js";
import { pathExists } from "../lib/legacy-dev-data-migration.js";
import { runScriptProcess } from "../lib/process-helpers.js";
import { repoRoot, runMainIfEntrypoint } from "../lib/script-entry.js";
import { waitForServerHealth } from "../lib/wait-for-server-health.js";

export function resolveHostDaemonRuntimeEnvironment(
  mode: RoomRuntimeMode,
): HostDaemonRuntimeEnvironment {
  if (mode === "dev") {
    const hasDir = process.env.ROOM_DATA_DIR !== undefined;
    const hasUrl = process.env.ROOM_SERVER_URL !== undefined;
    if (hasDir !== hasUrl) {
      throw new Error(
        "Dev host-daemon overrides must set both ROOM_DATA_DIR and ROOM_SERVER_URL, or neither.",
      );
    }
  }

  const isDefaultDevExtra =
    mode === "dev" && process.env.ROOM_DATA_DIR === undefined;
  if (isDefaultDevExtra && process.env.ROOM_HOST_DAEMON_PORT === undefined) {
    throw new Error(
      "ROOM_HOST_DAEMON_PORT is required when running a dev extra-host daemon without ROOM_DATA_DIR. Set it to a port distinct from pnpm dev's host daemon port.",
    );
  }

  const baseDir = resolveRuntimeDataDir({
    env: process.env,
    homeDir: homedir(),
    mode,
    repoRoot: mode === "dev" ? repoRoot : undefined,
  });
  const port = resolvePortFromEnv({
    defaultPort:
      mode === "dev" ? resolveDevHostDaemonPort() : ROOM_PROD_HOST_DAEMON_PORT,
    env: process.env,
    name: "ROOM_HOST_DAEMON_PORT",
  });

  return {
    ...loadHostDaemonEntrypointConfig(),
    ROOM_DATA_DIR: isDefaultDevExtra ? join(baseDir, "extra-host") : baseDir,
    ROOM_HOST_DAEMON_PORT: String(port),
    ROOM_SERVER_URL: loadServerUrlValue({
      env: process.env,
      homeDir: homedir(),
      mode,
      repoRoot,
    }),
    NODE_ENV: mode === "dev" ? "development" : "production",
  };
}

export function resolveHostDaemonProcessCommand(mode: RoomRuntimeMode): {
  command: string;
  args: string[];
} {
  return {
    command: process.execPath,
    args:
      mode === "dev"
        ? [
            "--conditions=source",
            "--import",
            "tsx",
            "apps/host-daemon/src/index.ts",
          ]
        : ["apps/host-daemon/dist/index.js"],
  };
}

async function loadSavedHostId(dataDir: string): Promise<string | null> {
  try {
    const id = (
      await readFile(join(dataDir, HOST_ID_FILE_NAME), "utf8")
    ).trim();
    return id || null;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT")
      return null;
    throw err;
  }
}

export async function maybeAddAutoJoinEnv(
  env: HostDaemonRuntimeEnvironment,
  autoJoin: boolean,
): Promise<HostDaemonRuntimeEnvironment> {
  if (!autoJoin || env.ROOM_HOST_ENROLL_KEY) return env;
  if (await pathExists(join(env.ROOM_DATA_DIR, HOST_AUTH_FILE_NAME)))
    return env;

  await waitForServerHealth(env.ROOM_SERVER_URL);
  const hostId =
    env.ROOM_HOST_ID?.trim() || (await loadSavedHostId(env.ROOM_DATA_DIR));

  const res = await createCallerProofFetch(fetch)(
    `${env.ROOM_SERVER_URL}/internal/hosts/enroll-key`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(hostId ? { hostId } : {}),
    },
  );

  if (res.status !== 201) {
    const body = await res.text();
    throw new Error(
      `Failed to request host enroll key: ${res.status} ${res.statusText}${body ? ` - ${body}` : ""}`,
    );
  }

  const parsed = hostDaemonEnrollKeyResponseSchema.parse(await res.json());
  if (hostId && parsed.hostId !== hostId) {
    throw new Error(
      `Enroll key response host ID ${parsed.hostId} does not match persisted host ID ${hostId}`,
    );
  }

  return {
    ...env,
    ROOM_HOST_ENROLL_KEY: parsed.enrollKey,
    ROOM_HOST_ID: parsed.hostId,
  };
}

async function main(): Promise<void> {
  const mode = resolveRuntimeMode();
  const env = await maybeAddAutoJoinEnv(
    resolveHostDaemonRuntimeEnvironment(mode),
    process.argv.includes("--auto-join"),
  );
  const cmd = resolveHostDaemonProcessCommand(mode);
  process.exitCode = await runScriptProcess({
    command: cmd.command,
    args: cmd.args,
    cwd: repoRoot,
    env: toHostDaemonProcessEnv(env),
    stdio: "inherit",
  });
}

runMainIfEntrypoint(import.meta.url, main);
