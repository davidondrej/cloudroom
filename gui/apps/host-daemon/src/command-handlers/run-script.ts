import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import {
  ensureDataTempDir,
  killProcessGroup,
  nodeModeExecPath,
  sanitizeInheritedChildProcessEnv,
  spawnPortablePipedProcess,
  supportsProcessGroups,
} from "@cloudroom/process-utils";
import type {
  CommandDispatchOptions,
  CommandOf,
} from "../command-dispatch-support.js";

/**
 * Runs one of the server's own Node scripts on this computer and returns what
 * it prints. Cloudroom's bundled Node runs it, so it works without Node
 * installed. It runs outside every sandbox, so nothing a sandboxed agent can
 * write may take part (docs/scopes/security.md): the script comes in on stdin,
 * never as a file in a temp folder; it starts in Cloudroom's own temp folder,
 * never a project's; and Node gets no NODE_OPTIONS, whose `--require` or
 * `--import` could load a module from the folder it starts in.
 */
export async function runHostScript(
  command: CommandOf<"host.run_script">,
  options: Pick<CommandDispatchOptions, "dataDir">,
): Promise<HostDaemonOnlineRpcResult<"host.run_script">> {
  const env = sanitizeInheritedChildProcessEnv({ env: process.env });
  delete env.NODE_OPTIONS;
  const child = spawnPortablePipedProcess({
    command: nodeModeExecPath(),
    args: ["--input-type=module", "-"],
    cwd: ensureDataTempDir(options.dataDir),
    detached: supportsProcessGroups(),
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
  });
  // A script that exits before reading all of itself closes stdin.
  child.stdin.on("error", () => {});
  child.stdin.end(command.script);
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.resume();
  const timer = setTimeout(
    () => killProcessGroup({ child, signal: "SIGKILL" }),
    command.timeoutMs,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
  } finally {
    clearTimeout(timer);
  }
  return { stdout };
}
