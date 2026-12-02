import type { HostDaemonEntrypointConfig } from "@cloudroom/config/host-daemon-entrypoint";

export interface HostDaemonRuntimeEnvironment extends HostDaemonEntrypointConfig {
  ROOM_DATA_DIR: string;
  ROOM_HOST_DAEMON_PORT: string;
  ROOM_SERVER_URL: string;
  NODE_ENV: "development" | "production";
}

export function toHostDaemonProcessEnv(
  envMap: HostDaemonRuntimeEnvironment,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(envMap)) {
    if (v !== undefined)
      merged[k] = typeof v === "boolean" ? (v ? "1" : "0") : v;
  }
  return merged;
}
