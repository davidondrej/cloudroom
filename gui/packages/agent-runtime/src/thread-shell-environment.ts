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

export interface ResolvedThreadEnvironmentEntry {
  name: string;
  reason?: string;
  source:
    | "shell"
    | { plugin: string }
    | { core: "machine-git" | "machine-environment" };
  value: string | { masked: true };
}

export interface DroppedThreadEnvironmentContribution {
  name: string;
  plugin: string;
}

interface ThreadEnvIdentity {
  environmentId: string;
  projectId?: string;
  threadId: string;
  threadStoragePath?: string;
}

interface BuildThreadShellEnvironmentParams extends ThreadEnvIdentity {
  baseShellEnv: AgentRuntimeShellEnvironment | undefined;
}

interface ResolveThreadEnvironmentParams extends ThreadEnvIdentity {
  baseShellEnv: AgentRuntimeShellEnvironment | undefined;
  contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
  /** The environment the agent starts with on this computer: its user's own variables. */
  ownEnv?: Readonly<Record<string, string | undefined>>;
}

const DEEPAPI_ENV_FILES = ["env", "env.ps1"] as const;

/**
 * fnm gives every shell its own link to the selected Node, so `fnm use`
 * changes only that shell. Each thread gets its own link the same way (#1026).
 */
function buildIsolatedFnmOverrides(
  rawPath: string | undefined,
  threadId: string,
): ReadonlyArray<readonly [string, string]> {
  const sharedLink = rawPath?.match(FNM_SHELL_LINK)?.[0];
  if (!rawPath || !sharedLink) return [];
  const isolatedLink = `${sharedLink}_${threadId}`;
  try {
    if (!lstatSync(isolatedLink, { throwIfNoEntry: false })) {
      symlinkSync(readlinkSync(sharedLink), isolatedLink);
    }
    return [
      ["PATH", rawPath.replace(sharedLink, isolatedLink)],
      ["FNM_MULTISHELL_PATH", isolatedLink],
    ];
  } catch {
    return [];
  }
}

export function buildThreadShellEnvironment({
  baseShellEnv,
  environmentId,
  projectId,
  threadId,
  threadStoragePath,
}: BuildThreadShellEnvironmentParams): Record<string, string> {
  const pairs: Array<readonly [string, string]> = [
    ...Object.entries(baseShellEnv ?? {}),
    ...buildIsolatedFnmOverrides(baseShellEnv?.PATH, threadId),
    ...(projectId ? ([["ROOM_PROJECT_ID", projectId]] as const) : []),
    ...(threadStoragePath
      ? ([["ROOM_THREAD_STORAGE", threadStoragePath]] as const)
      : []),
    ["ROOM_THREAD_ID", threadId],
    ["ROOM_ENVIRONMENT_ID", environmentId],
  ];
  return Object.fromEntries(pairs);
}

/** This computer's own DeepAPI setup, in its user's environment or `~/.deepapi`, wins over the key Cloudroom sends (#3119). */
function hasLocalDeepapiSetup(
  baseShellEnv: AgentRuntimeShellEnvironment | undefined,
  ownEnv: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  // The login shell's env counts too: a key exported in the user's shell profile is theirs.
  // An explicit DEEPAPI_API_KEY in ownEnv (even empty) overrides baseShellEnv.
  const effectiveKey =
    ownEnv !== undefined && Object.hasOwn(ownEnv, "DEEPAPI_API_KEY")
      ? ownEnv.DEEPAPI_API_KEY
      : baseShellEnv?.DEEPAPI_API_KEY;
  if (effectiveKey) return true;
  const deepapiDir = join(homedir(), ".deepapi");
  return DEEPAPI_ENV_FILES.some((file) => existsSync(join(deepapiDir, file)));
}

function contributionOwner(
  source: AgentRuntimeContributedEnvEntry["source"],
): string {
  return "plugin" in source ? source.plugin : source.core;
}

export function resolveThreadEnvironment(
  params: ResolveThreadEnvironmentParams,
): {
  droppedContributions: DroppedThreadEnvironmentContribution[];
  entries: ResolvedThreadEnvironmentEntry[];
  envVars: Record<string, string>;
} {
  const envVars = buildThreadShellEnvironment(params);
  const droppedContributions: DroppedThreadEnvironmentContribution[] = [];
  const entries: ResolvedThreadEnvironmentEntry[] = Object.entries(envVars).map(
    ([name, val]) => ({
      name,
      source: "shell",
      value: diagnosticShellEnvValue(name, val),
    }),
  );

  let cachedOwnDeepapi: boolean | undefined;
  const serverUrl = params.baseShellEnv?.ROOM_SERVER_URL;

  for (const contribution of params.contributedEnv) {
    if (contribution.deepapiFallback) {
      cachedOwnDeepapi ??= hasLocalDeepapiSetup(
        params.baseShellEnv,
        params.ownEnv,
      );
      if (cachedOwnDeepapi) continue;
    }

    const resolvedValue =
      typeof contribution.value === "string"
        ? contribution.value
        : serverUrl === undefined
          ? null
          : `${serverUrl}${contribution.value.serverPath}`;

    if (resolvedValue === null) {
      entries.push({
        name: contribution.name,
        reason: `${contribution.reason} (dropped: no ROOM_SERVER_URL)`,
        source: contribution.source,
        value: { masked: true },
      });
      droppedContributions.push({
        name: contribution.name,
        plugin: contributionOwner(contribution.source),
      });
      continue;
    }

    envVars[contribution.name] = resolvedValue;
    const priorIdx = entries.findIndex((row) => row.name === contribution.name);
    if (priorIdx >= 0) {
      entries.splice(priorIdx, 1);
    }
    entries.push({
      name: contribution.name,
      reason: contribution.reason,
      source: contribution.source,
      value: { masked: true },
    });
  }

  return { droppedContributions, entries, envVars };
}
