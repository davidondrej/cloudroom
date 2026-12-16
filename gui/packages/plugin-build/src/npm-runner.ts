import {
  killProcessGroup,
  omitNpmScriptPolicyEnv,
  spawnPortableOutputProcess,
} from "@cloudroom/process-utils";
import {
  createPackageToolResolver,
  resolvePackageTool,
  type PackageTool,
  type ResolvedPackageTool,
} from "./npm-cli.js";

export type PackageToolResolver = (tool: PackageTool) => ResolvedPackageTool;

export type PackageToolRunFailureReason = "missing" | "timeout" | "failed";

export interface PackageToolRunRequest {
  tool: PackageTool;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** With `maxOutputBytes`, fail and kill the child instead of keeping the tail. */
  failOnOutputOverflow?: boolean;
}

export interface PackageToolRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  reason?: PackageToolRunFailureReason;
  /** True when `failOnOutputOverflow` stopped the run. */
  overflowed?: boolean;
}

export interface PackageToolInvocation {
  command: string;
  args: string[];
}

export interface PackageToolRunnerOptions {
  /** Resolve a tool. Tests inject a fake; production uses the shared resolver. */
  resolve?: PackageToolResolver;
  platform?: NodeJS.Platform;
  /** Spawn function. Tests inject a fake; production uses the portable helper. */
  spawn?: typeof spawnPortableOutputProcess;
}

function buildInvocation(
  resolved: ResolvedPackageTool,
  args: readonly string[],
): PackageToolInvocation {
  return {
    command: resolved.command,
    args: [...resolved.argsPrefix, ...args],
  };
}

/** The exact argv the runner spawns for a resolved tool, with no shell string. */
export function packageToolInvocation(
  tool: PackageTool,
  args: readonly string[],
  resolve: PackageToolResolver = resolvePackageTool,
): PackageToolInvocation {
  return buildInvocation(resolve(tool), args);
}

interface BoundedOutput {
  /** Returns true when this chunk took the stream over its byte cap. */
  push(chunk: Buffer): boolean;
  text(): string;
}

function boundedOutput(maxBytes: number | undefined): BoundedOutput {
  let chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      if (maxBytes === undefined) {
        chunks.push(chunk);
        size += chunk.length;
        return false;
      }
      if (maxBytes <= 0) return chunk.length > 0;
      chunks.push(chunk);
      size += chunk.length;
      const overflowed = size > maxBytes;
      while (size > maxBytes) {
        const first = chunks[0];
        if (first === undefined) return overflowed;
        const excess = size - maxBytes;
        if (first.length <= excess) {
          chunks.shift();
          size -= first.length;
        } else {
          chunks[0] = first.subarray(excess);
          size -= excess;
        }
      }
      return overflowed;
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

interface SpawnAttempt {
  result: PackageToolRunResult;
  enoent: boolean;
}

function runAttempt(
  invocation: PackageToolInvocation,
  request: PackageToolRunRequest,
  spawn: typeof spawnPortableOutputProcess,
): Promise<SpawnAttempt> {
  return new Promise((resolveRun) => {
    const stdout = boundedOutput(request.maxOutputBytes);
    const stderr = boundedOutput(request.maxOutputBytes);
    let child;
    try {
      child = spawn({
        command: invocation.command,
        args: invocation.args,
        cwd: request.cwd,
        env: omitNpmScriptPolicyEnv(request.env ?? process.env),
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolveRun({
        enoent: false,
        result: {
          ok: false,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          reason: "failed",
        },
      });
      return;
    }

    let timedOut = false;
    let overflowed = false;
    let settled = false;
    const finish = (attempt: SpawnAttempt): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveRun(attempt);
    };
    const failure = (reason: PackageToolRunFailureReason): SpawnAttempt => ({
      enoent: false,
      result: {
        ok: false,
        stdout: stdout.text(),
        stderr: stderr.text(),
        reason,
      },
    });
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            killProcessGroup({ child, signal: "SIGKILL" });
          }, request.timeoutMs);
    timer?.unref?.();

    child.stdout.on("data", (chunk: Buffer | string) => {
      if (
        stdout.push(Buffer.from(chunk)) &&
        request.failOnOutputOverflow &&
        !overflowed
      ) {
        overflowed = true;
        killProcessGroup({ child, signal: "SIGKILL" });
      }
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr.push(Buffer.from(chunk));
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finish({
          enoent: true,
          result: {
            ok: false,
            stdout: stdout.text(),
            stderr: stderr.text(),
            reason: "missing",
          },
        });
        return;
      }
      finish({
        enoent: false,
        result: {
          ok: false,
          stdout: stdout.text(),
          stderr: stderr.text() || error.message,
          reason: "failed",
        },
      });
    });
    child.once("close", (code) => {
      if (overflowed) {
        finish({
          enoent: false,
          result: {
            ok: false,
            overflowed: true,
            stdout: stdout.text(),
            stderr: stderr.text(),
            reason: "failed",
          },
        });
        return;
      }
      if (timedOut) {
        const detail = stderr.text();
        const timeoutMessage = `${request.tool} timed out after ${request.timeoutMs ?? 0}ms`;
        finish({
          enoent: false,
          result: {
            ok: false,
            stdout: stdout.text(),
            stderr:
              detail.length === 0
                ? timeoutMessage
                : `${detail}\n${timeoutMessage}`,
            reason: "timeout",
          },
        });
        return;
      }
      if (code === 0) {
        finish({
          enoent: false,
          result: { ok: true, stdout: stdout.text(), stderr: stderr.text() },
        });
        return;
      }
      finish(failure("failed"));
    });
  });
}

function missingResult(): PackageToolRunResult {
  return {
    ok: false,
    stdout: "",
    stderr:
      "npm/npx is missing from this install: no bundled npm/npx and none on PATH.",
    reason: "missing",
  };
}

export function createPackageToolRunner(
  options: PackageToolRunnerOptions = {},
): (request: PackageToolRunRequest) => Promise<PackageToolRunResult> {
  const resolveTool = options.resolve ?? resolvePackageTool;
  const platform = options.platform ?? process.platform;
  const spawnTool = options.spawn ?? spawnPortableOutputProcess;
  const pathResolver = createPackageToolResolver({
    probeBundled: () => null,
    platform,
  });

  return async (request) => {
    const resolved = resolveTool(request.tool);
    const first = await runAttempt(
      buildInvocation(resolved, request.args),
      request,
      spawnTool,
    );
    if (!first.enoent) return first.result;
    if (resolved.source === "path") return missingResult();

    const fallback = await runAttempt(
      buildInvocation(pathResolver(request.tool), request.args),
      request,
      spawnTool,
    );
    return fallback.enoent ? missingResult() : fallback.result;
  };
}

const runDefaultPackageTool = createPackageToolRunner();

export function runPackageTool(
  request: PackageToolRunRequest,
): Promise<PackageToolRunResult> {
  return runDefaultPackageTool(request);
}
