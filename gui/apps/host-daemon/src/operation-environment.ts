import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import { sanitizeInheritedChildProcessEnv } from "@cloudroom/process-utils";

export function operationEnvironment(
  contributions: readonly HostDaemonContributedEnvEntry[],
  baseEnv: NodeJS.ProcessEnv,
  sanitizeInherited = false,
): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = sanitizeInherited
    ? sanitizeInheritedChildProcessEnv({ env: baseEnv })
    : { ...baseEnv };

  for (const contribution of contributions) {
    if (typeof contribution.value === "string") {
      output[contribution.name] = contribution.value;
      continue;
    }
    const serverOrigin = baseEnv.ROOM_SERVER_URL;
    if (!serverOrigin) {
      throw new Error("Host environment requires ROOM_SERVER_URL");
    }
    output[contribution.name] =
      `${serverOrigin}${contribution.value.serverPath}`;
  }

  return output;
}
