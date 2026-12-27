import { execPortableFile, findCliExecutable } from "@cloudroom/process-utils";
import { AGY_NO_AUTO_UPDATE } from "@cloudroom/process-utils/antigravity-status";
import type { AppDeps } from "../../types.js";
import { claudeBinary } from "./claude-token.js";
import type { CloudroomClient } from "./client.js";

/** Cloud runs the same CLI versions as Local (ADR 0133). */
const binaries = { codex: "codex", claude: "claude", opencode: "opencode", fx: "fx", openclaw: "openclaw", antigravity: "agy" };
export type HarnessVersions = Partial<Record<keyof typeof binaries, string>>;

function versionOf(binary: string | undefined, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!binary) return Promise.resolve(undefined);
  // A spawn error (an Intel binary on a Mac without Rosetta) rejects too.
  return execPortableFile(binary, ["--version"], { timeoutMs: 10_000, maxBuffer: 1024 * 1024, ...(env ? { env } : {}) })
    .then(({ stdout }) => /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(stdout)?.[1], () => undefined);
}

let cached: { at: number; versions: Promise<HarnessVersions> } | undefined;
/** Read at most once a minute, from the same binaries Local threads run. */
export function macHarnessVersions(): Promise<HarnessVersions> {
  if (!cached || Date.now() - cached.at > 60_000) {
    const versions = Promise.all(Object.entries(binaries).map(async ([name, command]) => {
      const binary = name === "claude" ? claudeBinary() : findCliExecutable(command);
      const env = name === "antigravity" ? { ...process.env, ...AGY_NO_AUTO_UPDATE } : undefined;
      return [name, await versionOf(binary ?? undefined, env)] as const;
    })).then(entries => Object.fromEntries(entries.filter(([, version]) => version)));
    cached = { at: Date.now(), versions };
  }
  return cached.versions;
}

/** Accounts on a shared VM (not sandboxes) keep its Claude Code on the Mac's version. */
export function startClaudeVersionSync(deps: AppDeps, vm: () => Promise<CloudroomClient>): void {
  let reported: string | undefined;
  const sync = async () => {
    try {
      const client = await vm(); // Throws without a VM, before any CLI starts.
      const version = await versionOf(claudeBinary());
      if (!version) return;
      const result = await client.matchClaudeVersion(version);
      const problem = result.error ? `${result.state}: ${result.error}` : undefined;
      if (problem && problem !== reported) deps.logger?.warn({ target: version, state: result.state, error: result.error }, "Cloud Claude Code version could not match this Mac");
      reported = problem;
    } catch {
      return;
    }
  };
  setTimeout(() => void sync(), 30_000).unref();
  setInterval(() => void sync(), 5 * 60_000).unref();
}
