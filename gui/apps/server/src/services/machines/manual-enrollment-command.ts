import type { EnrollmentBootstrap } from "./enrollments.js";
import { insecureMachineUrlAllowed } from "./server-access.js";

function shSingleQuote(raw: string): string {
  return `'${raw.replaceAll("'", "'\"'\"'")}'`;
}

export function manualEnrollmentCommand(
  bootstrap: EnrollmentBootstrap,
): string {
  const installerEndpoint = new URL("/install.sh", bootstrap.serverUrl).href;
  const headerArg = shSingleQuote(`X-Room-Enrollment: ${bootstrap.credential}`);
  const urlArg = shSingleQuote(installerEndpoint);
  const envPrefix = insecureMachineUrlAllowed(installerEndpoint)
    ? "ROOM_ALLOW_INSECURE_SERVER_URL=1 "
    : "";
  // -q (first) ignores ~/.curlrc and no -L: a redirect could carry the enrollment header elsewhere (#2194).
  return `curl -q -fsS -H ${headerArg} ${urlArg} | ${envPrefix}sh`;
}

export function enrolledInstallerScript(
  script: string,
  bootstrap: EnrollmentBootstrap,
): string {
  const serialized = shSingleQuote(JSON.stringify(bootstrap));
  return [
    `export ROOM_ENROLLMENT=${serialized}`,
    "set -- --bootstrap-env ROOM_ENROLLMENT",
    script,
  ].join("\n");
}
