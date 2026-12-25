import { getAppSettings, getHost } from "@cloudroom/db";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import {
  buildA0LiteCloudroomEnv,
  buildOpenCodeCloudroomEnv,
  buildPiCloudroomProviderEnv,
  CLOUDROOM_INFERENCE_ENV_KEY,
  parseCloudroomInferenceGrant,
  supportsCloudroomInference,
  syncHermesCloudroomConfig,
  syncKimiCloudroomConfig,
  syncOmpCloudroomConfig,
  type CloudroomInferenceGrant,
  type CloudroomInferenceProviderId,
} from "@cloudroom/process-utils/cloudroom-inference";
import type { AppDeps } from "../../types.js";
import { cloudroom } from "../cloudroom/commands.js";
import type { CloudHostDeps } from "../cloudroom/host-bridge.js";
import { cloudClaudeEnvironment } from "../cloudroom/sandboxes.js";
import { resolveUserMachineEnvironment } from "../machines/environment-settings.js";
import {
  githubGitConfiguration,
  resolveGitCredentials,
  withAiCoAuthorStripping,
} from "../machines/git-credentials.js";
import { resolvePluginProviderEnv } from "../plugins/plugin-agent-contributions.js";
import { readPrimaryHostIdFromDataDir } from "./primary-host.js";

type HostEnvDeps = {
  db: AppDeps["db"];
  config: Pick<AppDeps["config"], "dataDir">;
};

type InferenceEnvBuilder = (
  grant: CloudroomInferenceGrant,
) => Promise<Record<string, string>> | Record<string, string>;

const INFERENCE_ENV_BUILDERS: Record<
  CloudroomInferenceProviderId,
  InferenceEnvBuilder
> = {
  pi: (grant) => buildPiCloudroomProviderEnv(grant),
  "acp-opencode": (grant) =>
    buildOpenCodeCloudroomEnv(
      grant,
      process.env.OPENCODE_CONFIG_CONTENT,
      "OPENCODE_CONFIG_CONTENT",
    ),
  "acp-kilo": (grant) =>
    buildOpenCodeCloudroomEnv(
      grant,
      process.env.KILO_CONFIG_CONTENT,
      "KILO_CONFIG_CONTENT",
    ),
  "acp-a0lite": (grant) => buildA0LiteCloudroomEnv(grant),
  "acp-hermes-agent": async (grant) => {
    await syncHermesCloudroomConfig(grant).catch(() => false);
    return { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
  },
  "acp-omp": async (grant) => {
    await syncOmpCloudroomConfig(grant).catch(() => false);
    return { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
  },
  "acp-kimi": async (grant) => {
    await syncKimiCloudroomConfig(grant).catch(() => false);
    return { [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token };
  },
};

function isLocalPrimaryHost(dataDir: string, hostId: string): boolean {
  return readPrimaryHostIdFromDataDir({ dataDir }) === hostId;
}

async function buildRemoteMachineEnv(
  deps: HostEnvDeps,
  includeGitCreds: boolean,
): Promise<HostDaemonContributedEnvEntry[]> {
  const defaultEntries = includeGitCreds ? await resolveGitCredentials() : [];
  const customEntries = await resolveUserMachineEnvironment(
    deps.db,
    deps.config.dataDir,
  );
  const needsGithubHelper =
    defaultEntries.length === 0 &&
    customEntries.some((entry) => entry.name === "GH_TOKEN");
  const baseEntries = needsGithubHelper
    ? [...defaultEntries, ...githubGitConfiguration()]
    : defaultEntries;
  return mergeHostAndProviderEnvironment(baseEntries, customEntries);
}

export async function resolveHostEnvironment(
  deps: HostEnvDeps,
  context: { hostId: string; projectId: string | null },
): Promise<HostDaemonContributedEnvEntry[]> {
  const host = getHost(deps.db, context.hostId);
  if (host === null || host.destroyedAt !== null) {
    return [];
  }

  const settings = getAppSettings(deps.db);
  const isManagedRemote =
    host.machineProviderId !== null &&
    !isLocalPrimaryHost(deps.config.dataDir, context.hostId);

  const entries = isManagedRemote
    ? await buildRemoteMachineEnv(deps, settings.machineGitCredentialsEnabled)
    : [];

  return settings.stripAiCoAuthorsEnabled
    ? withAiCoAuthorStripping(entries)
    : entries;
}

/** A signed-out Mac's Local Claude threads use the account's cloud Claude login (ADR 0175). */
export function cloudClaudeLoginEnvironment(
  deps: { config: Pick<AppDeps["config"], "dataDir"> },
  context: { hostId: string; providerId: string },
): HostDaemonContributedEnvEntry[] {
  if (
    context.providerId !== "claude-code" ||
    !isLocalPrimaryHost(deps.config.dataDir, context.hostId)
  ) {
    return [];
  }
  return cloudClaudeEnvironment();
}

/** Built-in Cloudroom Inference for signed-in open-source harnesses on this computer (billed to Cloud Credits). */
async function resolveCloudroomInferenceEntries(
  deps: CloudHostDeps,
  context: { hostId: string; providerId: string },
  onAccount?: (id: string) => void,
): Promise<HostDaemonContributedEnvEntry[]> {
  if (
    !supportsCloudroomInference(context.providerId) ||
    !isLocalPrimaryHost(deps.config.dataDir, context.hostId) ||
    !getAppSettings(deps.db).cloudroomInferenceEnabled
  ) {
    return [];
  }

  const { sandboxes } = cloudroom(deps);
  const account = await sandboxes.account().catch(() => null);
  if (!account) {
    return [];
  }
  const grant = parseCloudroomInferenceGrant(
    await sandboxes.inference().catch(() => null),
  );
  if (!grant) {
    return [];
  }

  const vars = await INFERENCE_ENV_BUILDERS[context.providerId](grant);
  onAccount?.(account.userId);
  return Object.entries(vars).map(([name, value]) => ({
    name,
    value,
    source: { core: "machine-environment" },
    reason: "Cloudroom Inference",
  }));
}

/**
 * The login Cloudroom hands a provider's CLI: Cloudroom Inference for open-source harnesses, the picked Codex account,
 * a signed-out Mac's cloud Claude login, or the account the user picked (the Accounts plugin), which wins. Threads get
 * it on every turn. Helper calls (naming, purpose) pass no thread.
 */
export async function providerLoginEnvironment(
  deps: CloudHostDeps,
  context: {
    hostId: string;
    providerId: string;
    threadId?: string;
    projectId?: string;
    model?: string;
  },
  onInferenceAccount?: (id: string) => void,
): Promise<HostDaemonContributedEnvEntry[]> {
  const { providerId, ...pluginContext } = context;

  let baseLogin: HostDaemonContributedEnvEntry[];
  if (providerId === "codex") {
    baseLogin = await cloudroom(deps).codexAccounts.environment();
  } else if (providerId === "claude-code") {
    baseLogin = cloudClaudeLoginEnvironment(deps, context);
  } else {
    baseLogin = await resolveCloudroomInferenceEntries(deps, context, onInferenceAccount);
  }

  const pluginLogin = await resolvePluginProviderEnv({
    providerId,
    context: pluginContext,
  });
  return mergeHostAndProviderEnvironment(baseLogin, pluginLogin);
}

/** The same login as plain variables, for a call outside a thread: a helper's, or listing models. */
export async function providerLoginEnv(
  ...args: Parameters<typeof providerLoginEnvironment>
): Promise<Record<string, string>> {
  const entries = await providerLoginEnvironment(...args);
  const result: Record<string, string> = {};
  for (const entry of entries) {
    if (typeof entry.value === "string") {
      result[entry.name] = entry.value;
    }
  }
  return result;
}

export function mergeHostAndProviderEnvironment(
  host: readonly HostDaemonContributedEnvEntry[],
  provider: readonly HostDaemonContributedEnvEntry[],
): HostDaemonContributedEnvEntry[] {
  if (provider.length === 0) {
    return [...host];
  }
  const overridden = new Set(provider.map((entry) => entry.name));
  const merged: HostDaemonContributedEnvEntry[] = [];
  for (const entry of host) {
    if (!overridden.has(entry.name)) {
      merged.push(entry);
    }
  }
  merged.push(...provider);
  return merged;
}
