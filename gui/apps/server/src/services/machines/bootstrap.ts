import type { MachineBootstrapApi } from "@cloudroom/plugin-sdk";
import type { PluginMachineProviderProgress } from "@cloudroom/plugin-sdk/machine-provider";
import type { EnrollmentBootstrap, MachineEnrollments } from "./enrollments.js";
import { readFile } from "node:fs/promises";
import { insecureMachineUrlAllowed } from "./server-access.js";
import { INSTALL_MACHINE_SCRIPT_PATH } from "../../install-machine-asset.js";

const installerScript = `
set -eu
umask 077
bundle=$(cat)
installer_url=$1
# sh runs this file outside any sandbox, so it stays in the home folder, never the OS temp folder, which Read-only
# Mac commands and sandboxed agents can change. Without HOME, find it as the installer does.
home=\${HOME:-}
[ -n "$home" ] || home=$(node -e 'const home = require("node:os").homedir(); if (!require("node:path").isAbsolute(home)) process.exit(1); process.stdout.write(home);')
installer_file=$(mktemp "$home/.room-machine-install.XXXXXX")
trap 'rm -f "$installer_file"' EXIT HUP INT TERM
# A stalled or cut download is retried. Run it only when complete: --output lets
# curl overwrite a partial file, and the end marker catches a body cut without error.
attempt=1
until download=$(printf '%s' "$bundle" | node -e 'for (const [name,value] of Object.entries(JSON.parse(require("node:fs").readFileSync(0, "utf8")).headers ?? {})) console.log("header = " + JSON.stringify(name + ": " + value))' | curl --config - --fail --silent --show-error --location --write-out '%{http_code} %{num_redirects} %{url_effective}' --connect-timeout 10 --max-time 30 --output "$installer_file" "$installer_url") &&
  [ "$(tail -n 1 "$installer_file")" = "# end of install.sh" ]; do
  if [ "$attempt" -ge 4 ]; then
    # Say which server refused, by origin only: a redirect's path or query can carry a token (#4541).
    # Only shell expansion touches the final URL, which can be too long for a command argument.
    http_status=\${download%% *}
    redirects=\${download#* }
    final_url=\${redirects#* }
    redirects=\${redirects%% *}
    case $http_status in
      401|403)
        via=
        if [ "$redirects" != 0 ]; then
          via=" after a redirect"
          case $final_url in
            *://*)
              authority=\${final_url#*://}
              authority=\${authority%%[/?#]*}
              via="$via to \${final_url%%://*}://\${authority##*@}" ;;
          esac
        fi
        echo "The installer download from $installer_url was refused with HTTP $http_status$via. If this server address is wrong, check Settings → Machines → Advanced → Connection method." >&2 ;;
    esac
    echo "The installer download from $installer_url failed or was cut off 4 times" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  echo "Retrying the installer download (attempt $attempt of 4)" >&2
  sleep 2
done
ROOM_ENROLLMENT=$bundle sh "$installer_file" --bootstrap-env ROOM_ENROLLMENT
`;

function installerCommand(bootstrap: EnrollmentBootstrap) {
  return {
    command: [
      ...(insecureMachineUrlAllowed(bootstrap.serverUrl)
        ? ["env", "ROOM_ALLOW_INSECURE_SERVER_URL=1"]
        : []),
      "sh",
      "-c",
      installerScript,
      "room-machine-install",
      new URL("/install.sh", bootstrap.serverUrl).href,
    ],
    stdin: JSON.stringify(bootstrap),
  };
}

const installerSource = readFile(INSTALL_MACHINE_SCRIPT_PATH, "utf8");

function createOutputReporter(report: PluginMachineProviderProgress) {
  let pending = "";
  const tail: string[] = [];
  const emit = (line: string, terminated: boolean): void => {
    report.log(line + (terminated ? "\n" : ""));
    tail.push(line);
    if (tail.length > 20) tail.shift();
  };
  return {
    onOutput(chunk: string): void {
      pending += chunk;
      for (;;) {
        const match = /\r\n|\r|\n/u.exec(pending);
        if (match === null) return;
        emit(pending.slice(0, match.index), true);
        pending = pending.slice(match.index + match[0].length);
      }
    },
    finish(): void {
      if (pending.length === 0) return;
      emit(pending, false);
      pending = "";
    },
    failureMessage(): string {
      return tail.length === 0
        ? "Machine bootstrap command failed"
        : `Machine bootstrap command failed:\n${tail.join("\n")}`;
    },
  };
}

// Executor errors can echo their input: keep one bounded line with the
// enrollment credential and access header values removed.
function safeReason(error: unknown, secrets: readonly string[]): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret.length > 0) text = text.replaceAll(secret, "[redacted]");
  }
  return (
    (text.trim().split(/\r?\n/u)[0] ?? "").slice(0, 300) || "unknown error"
  );
}

async function installerStartCommand(hostId: string) {
  return {
    command: ["sh", "-s", "--", "--start", "--host-id", hostId],
    stdin: await installerSource,
  };
}

export function createMachineBootstrapApi(
  enrollments: MachineEnrollments,
): MachineBootstrapApi {
  return {
    async bootstrap(request) {
      request.signal.throwIfAborted();
      let stage = "Preparing machine enrollment";
      const step = (text: string) => {
        stage = text;
        request.report.step(text);
      };
      step(stage);
      try {
        const enrollment = await enrollments.prepare({
          key: request.key,
          signal: request.signal,
        });
        request.signal.throwIfAborted();
        step(
          enrollment.state === "enrolled"
            ? "Starting enrolled machine"
            : "Bootstrapping machine",
        );
        const execution = await (enrollment.state === "enrolled"
          ? installerStartCommand(enrollment.hostId)
          : installerCommand(enrollment.bootstrap));
        const output = createOutputReporter(request.report);
        let result;
        try {
          result = await request.executor.exec({
            ...execution,
            timeoutMs: 600_000,
            signal: request.signal,
            onOutput: output.onOutput,
          });
        } catch (error) {
          request.signal.throwIfAborted();
          const secrets =
            enrollment.state === "enrolled"
              ? []
              : [
                  enrollment.bootstrap.credential,
                  ...Object.values(enrollment.bootstrap.headers ?? {}),
                ];
          throw new Error(
            `Machine bootstrap command failed: ${safeReason(error, secrets)}`,
          );
        }
        output.finish();
        if (result.exitCode !== 0) throw new Error(output.failureMessage());
        request.signal.throwIfAborted();
        step("Waiting for machine connection");
        await enrollments.waitForConnection({
          enrollmentId: enrollment.id,
          timeoutMs: 120_000,
          signal: request.signal,
        });
        return { hostId: enrollment.hostId };
      } catch (error) {
        enrollments.clearPending(request.key);
        if (request.signal.aborted || !(error instanceof Error)) throw error;
        throw new Error(`${stage}: ${error.message}`, { cause: error });
      }
    },
  };
}
