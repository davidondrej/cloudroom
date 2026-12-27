import { getAppSettings, type DbConnection } from "@cloudroom/db";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import {
  decryptMachineEnvironment,
  readMachineEnvironment,
} from "./environment-storage.js";
import { machineGitHealth } from "./git-credentials.js";

export { replaceMachineEnvironment } from "./environment-storage.js";

const ENV_SOURCE = { core: "machine-environment" } as const;

async function inspectBuiltInGitCredentials(
  conn: DbConnection,
  configuredNames: ReadonlySet<string>,
) {
  if (configuredNames.has("GH_TOKEN")) {
    return {
      status: "overridden" as const,
      statusMessage:
        "The built-in gh token is overridden by Machine environment.",
    };
  }
  if (!getAppSettings(conn).machineGitCredentialsEnabled) {
    return {
      status: "disabled" as const,
      statusMessage: "Automatic GitHub credentials are disabled.",
    };
  }
  const gh = await machineGitHealth();
  return {
    status:
      gh.status === "ready"
        ? ("logged in" as const)
        : ("not logged in" as const),
    statusMessage: gh.statusMessage,
  };
}

export async function resolveUserMachineEnvironment(
  conn: DbConnection,
  storageDir: string,
): Promise<HostDaemonContributedEnvEntry[]> {
  const stored = readMachineEnvironment(conn);
  const resolved: HostDaemonContributedEnvEntry[] = [];
  for (const item of stored) {
    const plaintext = await decryptMachineEnvironment(storageDir, item);
    resolved.push({
      name: item.name,
      reason: item.note ?? "Machine environment setting",
      source: ENV_SOURCE,
      value: plaintext,
    });
  }
  return resolved;
}

export async function machineEnvironmentView(
  conn: DbConnection,
  _storageDir: string,
) {
  const stored = readMachineEnvironment(conn);
  const nameSet = new Set<string>();
  const variables = stored.map((item) => {
    nameSet.add(item.name);
    return {
      name: item.name,
      note: item.note,
      secret: true as const,
      value: null,
    };
  });
  const builtInGit = await inspectBuiltInGitCredentials(conn, nameSet);
  return { builtInGit, variables };
}
