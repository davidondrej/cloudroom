import { readFile } from "node:fs/promises";
import type { MachineBootstrapApi } from "@cloudroom/plugin-sdk";
import type { PluginMachineProviderProgress } from "@cloudroom/plugin-sdk/machine-provider";
import { INSTALL_MACHINE_SCRIPT_PATH } from "../../install-machine-asset.js";
import type { EnrollmentBootstrap, MachineEnrollments } from "./enrollments.js";
import { insecureMachineUrlAllowed } from "./server-access.js";

const EXEC_TIMEOUT_MS = 600_000;
const CONNECTION_WAIT_TIMEOUT_MS = 120_000;
const MAX_TAIL_LINES = 20;
const MAX_ERROR_REASON_CHARS = 300;

const DOWNLOAD_AND_RUN_SCRIPT = `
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

let cachedInstallerAsset: Promise<string> | null = null;

function loadInstallerAsset(): Promise<string> {
  if (cachedInstallerAsset === null) {
    cachedInstallerAsset = readFile(INSTALL_MACHINE_SCRIPT_PATH, "utf8").catch(
      (err: unknown) => {
        cachedInstallerAsset = null;
        throw err;
      },
    );
  }
  return cachedInstallerAsset;
}

class LineBufferedTailReporter {
  private buffer = "";
  private readonly recentLines: string[] = [];

  constructor(private readonly progress: PluginMachineProviderProgress) {}

  readonly handleChunk = (chunk: string): void => {
    this.buffer += chunk;
    let boundary = /\r\n|\r|\n/u.exec(this.buffer);
    while (boundary !== null) {
      this.recordLine(this.buffer.slice(0, boundary.index), true);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      boundary = /\r\n|\r|\n/u.exec(this.buffer);
    }
  };

  flush(): void {
    if (this.buffer.length === 0) {
      return;
    }
    this.recordLine(this.buffer, false);
    this.buffer = "";
  }

  formatFailure(): string {
    if (this.recentLines.length === 0) {
      return "Machine bootstrap command failed";
    }
    return `Machine bootstrap command failed:\n${this.recentLines.join("\n")}`;
  }

  private recordLine(line: string, withNewline: boolean): void {
    this.progress.log(withNewline ? `${line}\n` : line);
    this.recentLines.push(line);
    if (this.recentLines.length > MAX_TAIL_LINES) {
      this.recentLines.shift();
    }
  }
}

// Executor errors can echo their input: keep one bounded line with the
// enrollment credential and access header values removed.
function scrubExecutorReason(
  error: unknown,
  redactions: readonly string[],
): string {
  let raw = error instanceof Error ? error.message : String(error);
  for (const secret of redactions) {
    if (secret.length > 0) {
      raw = raw.replaceAll(secret, "[redacted]");
    }
  }
  const firstLine = (raw.trim().split(/\r?\n/u)[0] ?? "").slice(
    0,
    MAX_ERROR_REASON_CHARS,
  );
  return firstLine.length > 0 ? firstLine : "unknown error";
}

function buildInstallPayload(bootstrap: EnrollmentBootstrap) {
  const envPrefix = insecureMachineUrlAllowed(bootstrap.serverUrl)
    ? ["env", "ROOM_ALLOW_INSECURE_SERVER_URL=1"]
    : [];
  return {
    command: [
      ...envPrefix,
      "sh",
      "-c",
      DOWNLOAD_AND_RUN_SCRIPT,
      "room-machine-install",
      new URL("/install.sh", bootstrap.serverUrl).href,
    ],
    stdin: JSON.stringify(bootstrap),
  };
}

async function buildStartPayload(hostId: string) {
  return {
    command: ["sh", "-s", "--", "--start", "--host-id", hostId],
    stdin: await loadInstallerAsset(),
  };
}

export function createMachineBootstrapApi(
  enrollments: MachineEnrollments,
): MachineBootstrapApi {
  return {
    async bootstrap(request) {
      request.signal.throwIfAborted();
      let currentStage = "Preparing machine enrollment";
      const advanceStage = (label: string) => {
        currentStage = label;
        request.report.step(label);
      };

      advanceStage(currentStage);
      try {
        const prepared = await enrollments.prepare({
          key: request.key,
          signal: request.signal,
        });
        request.signal.throwIfAborted();

        const alreadyEnrolled = prepared.state === "enrolled";
        advanceStage(
          alreadyEnrolled
            ? "Starting enrolled machine"
            : "Bootstrapping machine",
        );

        const payload = alreadyEnrolled
          ? await buildStartPayload(prepared.hostId)
          : buildInstallPayload(prepared.bootstrap);

        const reporter = new LineBufferedTailReporter(request.report);
        let execOutcome: { exitCode: number };
        try {
          execOutcome = await request.executor.exec({
            ...payload,
            timeoutMs: EXEC_TIMEOUT_MS,
            signal: request.signal,
            onOutput: reporter.handleChunk,
          });
        } catch (execErr) {
          request.signal.throwIfAborted();
          const secrets = alreadyEnrolled
            ? []
            : [
                prepared.bootstrap.credential,
                ...Object.values(prepared.bootstrap.headers ?? {}),
              ];
          throw new Error(
            `Machine bootstrap command failed: ${scrubExecutorReason(execErr, secrets)}`,
          );
        }

        reporter.flush();
        if (execOutcome.exitCode !== 0) {
          throw new Error(reporter.formatFailure());
        }

        request.signal.throwIfAborted();
        advanceStage("Waiting for machine connection");
        await enrollments.waitForConnection({
          enrollmentId: prepared.id,
          timeoutMs: CONNECTION_WAIT_TIMEOUT_MS,
          signal: request.signal,
        });
        return { hostId: prepared.hostId };
      } catch (err) {
        enrollments.clearPending(request.key);
        if (request.signal.aborted || !(err instanceof Error)) {
          throw err;
        }
        throw new Error(`${currentStage}: ${err.message}`, { cause: err });
      }
    },
  };
}
