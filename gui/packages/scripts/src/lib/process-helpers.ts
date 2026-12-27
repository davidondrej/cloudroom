import type { ChildProcess, StdioOptions } from "node:child_process";
import { spawnPortableProcess } from "@cloudroom/process-utils";

export type ForwardedSignal = "SIGINT" | "SIGTERM";

export interface ProcessExitResult {
  code: number;
  signal: NodeJS.Signals | null;
}

export interface ScriptProcessRequest {
  args: string[];
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdio: StdioOptions;
}

export function killProcessIfRunning(
  proc: ChildProcess,
  sig: NodeJS.Signals,
): void {
  if (proc.exitCode === null && proc.signalCode === null) proc.kill(sig);
}

export function installTerminationSignalForwarding(
  onSignal: (sig: ForwardedSignal) => void,
): () => void {
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  };
}

export function waitForProcessExit(
  proc: ChildProcess,
): Promise<ProcessExitResult> {
  return new Promise((done) => {
    proc.once("error", () => done({ code: 1, signal: null }));
    proc.once("exit", (code, signal) => done({ code: code ?? 1, signal }));
  });
}

export async function runScriptProcess(
  req: ScriptProcessRequest,
): Promise<number> {
  const proc = spawnPortableProcess(req);
  const detach = installTerminationSignalForwarding((sig) =>
    killProcessIfRunning(proc, sig),
  );
  try {
    const res = await waitForProcessExit(proc);
    return res.signal ? 1 : res.code;
  } finally {
    detach();
  }
}
