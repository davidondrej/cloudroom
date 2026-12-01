import { existsSync, lstatSync, readlinkSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { diagnosticShellEnvValue } from "@cloudroom/domain";
import type {
  AgentRuntimeContributedEnvEntry,
  AgentRuntimeShellEnvironment,
} from "./types.js";

/** fnm's per-shell link to the selected Node, as a PATH entry. */
export const FNM_SHELL_LINK = /[^:]*fnm_multishells\/[^/:]+/gu;

interface ThreadShellEnvironmentArgs {
  environmentId: string;
  projectId?: string;
  threadStoragePath?: string;
  threadId: string;
}

interface BuildThreadShellEnvironmentArgs extends ThreadShellEnvironmentArgs {
  baseShellEnv: AgentRuntimeShellEnvironment | undefined;
}

/**
 * fnm gives every shell its own link to the selected Node, so `fnm use`
 * changes only that shell. Each thread gets its own link the same way (#1026).
 */
function threadFnmEnv(
  path: string | undefined,
  threadId: string,
): Record<string, string> {
  const shared = path?.match(FNM_SHELL_LINK)?.[0];
  if (path === undefined || shared === undefined) return {};
  const own = `${shared}_${threadId}`;
  try {
    if (!lstatSync(own, { throwIfNoEntry: false })) {
      symlinkSync(readlinkSync(shared), own);
    }
  } catch {
    return {};
  }
  return { PATH: path.replace(shared, own), FNM_MULTISHELL_PATH: own };
}

export function buildThreadShellEnvironment(
  args: BuildThreadShellEnvironmentArgs,
): Record<string, string> {
  return {
    ...(args.baseShellEnv ?? {}),
    ...threadFnmEnv(args.baseShellEnv?.PATH, args.threadId),
    ...(args.projectId ? { ROOM_PROJECT_ID: args.projectId } : {}),
    ...(args.threadStoragePath
      ? { ROOM_THREAD_STORAGE: args.threadStoragePath }
      : {}),
    ROOM_THREAD_ID: args.threadId,
    ROOM_ENVIRONMENT_ID: args.environmentId,
  };
}

export interface ResolvedThreadEnvironmentEntry {
  name: string;
  source:
    | "shell"
    | { plugin: string }
    | { core: "machine-git" | "machine-environment" };
  value: string | { masked: true };
  reason?: string;
}

export interface DroppedThreadEnvironmentContribution {
  name: string;
  plugin: string;
}

interface ResolveThreadEnvironmentArgs extends ThreadShellEnvironmentArgs {
  baseShellEnv: AgentRuntimeShellEnvironment | undefined;
  contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
  /** The environment the agent starts with on this computer: its user's own variables. */
  ownEnv?: Readonly<Record<string, string | undefined>>;
}

/** This computer's own DeepAPI setup, in its user's environment or `~/.deepapi`, wins over the key Cloudroom sends (#3119). */
function hasOwnDeepapi(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    Boolean(env.DEEPAPI_API_KEY) ||
    ["env", "env.ps1"].some((name) =>
      existsSync(join(homedir(), ".deepapi", name)),
    )
  );
}

export function resolveThreadEnvironment(args: ResolveThreadEnvironmentArgs): {
  droppedContributions: DroppedThreadEnvironmentContribution[];
  envVars: Record<string, string>;
  entries: ResolvedThreadEnvironmentEntry[];
} {
  const envVars = buildThreadShellEnvironment(args);
  const droppedContributions: DroppedThreadEnvironmentContribution[] = [];
  const entries: ResolvedThreadEnvironmentEntry[] = Object.entries(envVars).map(
    ([name, value]) => ({
      name,
      source: "shell",
      value: diagnosticShellEnvValue(name, value),
    }),
  );
  let ownDeepapi: boolean | undefined;
  for (const contribution of args.contributedEnv) {
    if (contribution.deepapiFallback) {
      // The login shell's env counts too: a key exported in the user's shell profile is theirs.
      ownDeepapi ??= hasOwnDeepapi({ ...args.baseShellEnv, ...args.ownEnv });
      if (ownDeepapi) continue;
    }
    let value: string;
    if (typeof contribution.value === "string") {
      value = contribution.value;
    } else {
      const serverUrl = args.baseShellEnv?.ROOM_SERVER_URL;
      if (serverUrl === undefined) {
        entries.push({
          name: contribution.name,
          source: contribution.source,
          value: { masked: true },
          reason: `${contribution.reason} (dropped: no ROOM_SERVER_URL)`,
        });
        droppedContributions.push({
          name: contribution.name,
          plugin:
            "plugin" in contribution.source
              ? contribution.source.plugin
              : contribution.source.core,
        });
        continue;
      }
      value = `${serverUrl}${contribution.value.serverPath}`;
    }
    envVars[contribution.name] = value;
    const existingIndex = entries.findIndex(
      (entry) => entry.name === contribution.name,
    );
    if (existingIndex !== -1) entries.splice(existingIndex, 1);
    entries.push({
      name: contribution.name,
      source: contribution.source,
      value: { masked: true },
      reason: contribution.reason,
    });
  }
  return { droppedContributions, envVars, entries };
}
